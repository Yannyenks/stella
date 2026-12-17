//! Stella Core : l'arbitre, le journal et les pilotes réunis derrière une interface gRPC locale.
//!
//! Chemin d'une action : JSON reçu → arbitre (décision) → journal (action + inverse, AVANT
//! exécution) → pilote (méthode choisie par l'arbitre) → journal (statut) → événement diffusé.
//! L'arrêt d'urgence coupe les pilotes et l'arbitre en une seule étape, sans attendre une action
//! en cours.

pub mod transport;

mod branching;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use stella_arbiter::{Arbiter, HumanState};
use stella_drivers::Drivers;
use stella_journal::{now_ms, Journal};
use stella_types::{Action, ActionStatus, Decision, InjectionMethod, Policy};
use tokio::sync::broadcast;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::{Stream, StreamExt};
use tonic::{Request, Response, Status};
use tracing::{debug, info, warn};

pub mod pb {
    tonic::include_proto!("stella.core.v1");
}

use pb::arbiter_server::{Arbiter as ArbiterApi, ArbiterServer};
use pb::control_server::{Control as ControlApi, ControlServer};
use pb::desktop_server::{Desktop as DesktopApi, DesktopServer};
use pb::display_server::{Display as DisplayApi, DisplayServer};
use pb::mind_server::{Mind as MindApi, MindServer};
use pb::guard_server::{Guard as GuardApi, GuardServer};
use pb::branches_server::{Branches as BranchesApi, BranchesServer};
use pb::health_server::{Health as HealthApi, HealthServer};
use pb::journal_server::{Journal as JournalApi, JournalServer};

/// État partagé du service.
pub struct Core {
    arbiter: Mutex<Arbiter>,
    journal: Mutex<Journal>,
    drivers: Drivers,
    human: Mutex<HumanState>,
    halted: AtomicBool,
    changed_at_ms: Mutex<(i64, f64)>,
    events: broadcast::Sender<pb::Event>,
    started: Instant,
    /** Dernière action soumise par un agent (ms depuis le démarrage ; 0 : jamais). */
    last_action_ms: std::sync::atomic::AtomicU64,
    /// Activité de chaque agent (fenêtres touchées, dernière intention) pour le mur d'écrans.
    agents: Mutex<std::collections::BTreeMap<String, AgentActivity>>,
    /// Places des agents (ordonnanceur) et empreintes des dernières perceptions.
    scheduler: Mutex<stella_scheduler::Scheduler>,
    perceived: Mutex<std::collections::HashMap<u64, u64>>,
    /// Sauvegardes des fichiers avant modification (chiffrées) : dossier et clé AES-256.
    snapshots: std::path::PathBuf,
    snapshot_key: [u8; 32],
    /// Bureaux parallèles : ensembles de branches et dossier où elles vivent.
    branch_sets: Mutex<stella_branches::Sets>,
    branches_dir: std::path::PathBuf,
    /// Vignettes de la frise : capturées par un fil dédié, jamais sur le chemin de l'action.
    thumbnails: std::sync::mpsc::SyncSender<(String, u64)>,
}

#[derive(Debug, Clone, Default)]
struct AgentActivity {
    windows: std::collections::BTreeSet<u64>,
    intent: String,
    status: String,
    at_ms: i64,
    actions: u64,
}

fn lock<'a, T>(m: &'a Mutex<T>) -> Result<std::sync::MutexGuard<'a, T>, Status> {
    m.lock().map_err(|_| Status::internal("état interne indisponible"))
}

fn method_name(m: InjectionMethod) -> &'static str {
    match m {
        InjectionMethod::Semantic => "semantic",
        InjectionMethod::Targeted => "targeted",
        InjectionMethod::FocusLease => "focus_lease",
        InjectionMethod::Direct => "direct",
    }
}

impl Core {
    pub fn new(journal: Journal, drivers: Drivers) -> Arc<Self> {
        let dir = std::env::temp_dir().join(format!("stella-sauvegardes-{}", std::process::id()));
        Self::with_storage(journal, drivers, dir, rand_key())
    }

    /// Core avec un dossier de sauvegardes de fichiers et sa clé de chiffrement.
    pub fn with_storage(journal: Journal, drivers: Drivers, snapshots: std::path::PathBuf, snapshot_key: [u8; 32]) -> Arc<Self> {
        let branches = snapshots.with_file_name("branches");
        Self::with_dirs(journal, drivers, snapshots, snapshot_key, branches)
    }

    /// Core avec, en plus, le dossier des bureaux parallèles (accessible aux outils de fichiers des agents).
    pub fn with_dirs(journal: Journal, drivers: Drivers, snapshots: std::path::PathBuf, snapshot_key: [u8; 32], branches_dir: std::path::PathBuf) -> Arc<Self> {
        let (events, _) = broadcast::channel(512);
        // Règles de l'utilisateur conservées entre deux démarrages.
        let mut arbiter = Arbiter::default();
        match journal.load_policies() {
            Ok(policies) => policies.into_iter().for_each(|p| arbiter.upsert_policy(p)),
            Err(e) => warn!(error = %e, "règles illisibles"),
        }
        let (thumbnails, thumb_rx) = std::sync::mpsc::sync_channel::<(String, u64)>(64);
        let core = Arc::new(Self {
            arbiter: Mutex::new(arbiter),
            journal: Mutex::new(journal),
            drivers,
            human: Mutex::new(HumanState::default()),
            halted: AtomicBool::new(false),
            changed_at_ms: Mutex::new((now_ms(), 0.0)),
            events,
            started: Instant::now(),
            last_action_ms: std::sync::atomic::AtomicU64::new(0),
            agents: Mutex::new(Default::default()),
            scheduler: Mutex::new(stella_scheduler::Scheduler::for_this_machine()),
            perceived: Mutex::new(Default::default()),
            branches_dir,
            snapshots,
            snapshot_key,
            branch_sets: Mutex::new(Default::default()),
            thumbnails,
        });
        // Le fil ne garde qu'une référence faible : il s'arrête avec le service.
        let weak = Arc::downgrade(&core);
        let spawned = std::thread::Builder::new().name("stella-vignettes".into()).spawn(move || {
            while let Ok((action_id, window)) = thumb_rx.recv() {
                match weak.upgrade() {
                    Some(core) => core.thumbnail_now(&action_id, window),
                    None => break,
                }
            }
        });
        if let Err(e) = spawned {
            warn!(error = %e, "fil des vignettes indisponible : frise sans images");
        }
        core.load_branch_sets();
        core
    }

    fn emit(&self, kind: &str, json: String) {
        // Aucun abonné : rien à faire. Le journal reste la source de vérité.
        let _ = self.events.send(pb::Event { kind: kind.into(), at_ms: now_ms(), json });
    }

    /// Arrêt d'urgence : pilotes coupés d'abord (effet immédiat), puis arbitre.
    /// Touche de validation (Ctrl+Alt+Entrée : « approve », Ctrl+Alt+Retour arrière : « refuse »).
    pub fn hotkey(&self, key: &str) {
        info!(key, "touche de validation");
        self.emit("hotkey", serde_json::json!({ "key": key }).to_string());
    }

    /// Mode direct : accordé par l'utilisateur (bouton, Ctrl+Alt+D), pour `minutes`, ou retiré.
    pub fn set_direct(&self, enabled: bool, minutes: u32) -> pb::ControlState {
        let duration = enabled.then(|| Duration::from_secs(60 * u64::from(minutes.clamp(1, 120))));
        if let Ok(mut arbiter) = self.arbiter.lock() {
            arbiter.set_direct(duration, Instant::now());
        }
        info!(enabled, minutes, "mode direct");
        let state = self.state();
        self.emit("direct_mode", serde_json::json!({ "active": state.direct, "until_ms": state.direct_until_ms }).to_string());
        state
    }

    /// Ctrl+Alt+D : bascule du mode direct (30 minutes).
    pub fn toggle_direct(&self) {
        let active = self.state().direct;
        self.set_direct(!active, 30);
    }

    fn direct_fields(&self) -> (bool, i64) {
        let Ok(mut arbiter) = self.arbiter.lock() else { return (false, 0) };
        let now = Instant::now();
        if !arbiter.direct_active(now) {
            return (false, 0);
        }
        let left = arbiter.direct_until().map(|u| u.saturating_duration_since(now).as_millis() as i64).unwrap_or(0);
        (true, now_ms() + left)
    }

    /// Un agent a-t-il agi sur le PC dans ce délai ? (La souris secouée n'arrête que des agents au travail.)
    pub fn agents_active_within(&self, window: Duration) -> bool {
        let last = self.last_action_ms.load(Ordering::Relaxed);
        last != 0 && self.started.elapsed().saturating_sub(Duration::from_millis(last)) <= window
    }

    pub fn emergency_stop(&self, source: &str) -> pb::ControlState {
        let started = Instant::now();
        self.halted.store(true, Ordering::SeqCst);
        self.drivers.input.halt();
        if let Ok(mut arbiter) = self.arbiter.lock() {
            arbiter.set_emergency_stop(true);
            // L'arrêt d'urgence retire aussi le mode direct.
            arbiter.set_direct(None, Instant::now());
        }
        let latency = started.elapsed().as_secs_f64() * 1000.0;
        let at = now_ms();
        if let Ok(mut changed) = self.changed_at_ms.lock() {
            *changed = (at, latency);
        }
        warn!(source, latency_ms = latency, "arrêt d'urgence");
        self.emit("emergency_stop", serde_json::json!({ "source": source, "latency_ms": latency }).to_string());
        pb::ControlState { emergency_stop: true, changed_at_ms: at, latency_ms: latency, ..Default::default() }
    }

    pub fn resume(&self) -> pb::ControlState {
        if let Ok(mut arbiter) = self.arbiter.lock() {
            arbiter.set_emergency_stop(false);
        }
        self.drivers.input.resume();
        self.halted.store(false, Ordering::SeqCst);
        let at = now_ms();
        if let Ok(mut changed) = self.changed_at_ms.lock() {
            *changed = (at, 0.0);
        }
        info!("reprise des agents");
        self.emit("resume", "{}".into());
        let (direct, direct_until_ms) = self.direct_fields();
        pb::ControlState { emergency_stop: false, changed_at_ms: at, latency_ms: 0.0, direct, direct_until_ms }
    }

    pub fn state(&self) -> pb::ControlState {
        let (at, latency) = self.changed_at_ms.lock().map(|c| *c).unwrap_or((0, 0.0));
        let (direct, direct_until_ms) = self.direct_fields();
        pb::ControlState { emergency_stop: self.halted.load(Ordering::SeqCst), changed_at_ms: at, latency_ms: latency, direct, direct_until_ms }
    }

    /// Décide, journalise puis exécute une action.
    pub fn submit(&self, mut action: Action) -> Result<pb::SubmitReply, Status> {
        self.last_action_ms.store((self.started.elapsed().as_millis() as u64).max(1), Ordering::Relaxed);
        // Bureaux parallèles : confinement à la copie, effets externes simulés.
        if let Some(reply) = self.branch_gate(&action)? {
            return Ok(reply);
        }
        if action.op == "fill_secret" {
            // Le journal et l'agent ne connaissent que le NOM de l'entrée, jamais sa valeur.
            action.args.remove("value");
            action.reversible = false;
            action.inverse = None;
        }
        let t0 = Instant::now();
        // L'inverse est déduit de l'état réel lu avant l'action, pas de ce qu'annonce l'agent.
        if !self.halted.load(Ordering::SeqCst) && action.op != "fill_secret" {
            match self.drivers.input.capture_inverse(&action) {
                Ok(Some(inverse)) => {
                    action.inverse = Some(inverse);
                    action.reversible = true;
                }
                Ok(None) => {}
                Err(e) => warn!(agent = %action.agent, error = %e, "état avant action illisible : inverse de l'agent conservé"),
            }
        }
        let t_inverse = t0.elapsed();
        // Ordonnanceur : un agent sans place attend son tour au lieu de saturer le PC.
        let slot = lock(&self.scheduler)?.acquire(&action.agent, Instant::now());
        let decision = if let stella_scheduler::SlotState::Queued { position } = slot {
            Decision::Deny { reason: format!("En file d'attente (position {position}) : le PC a atteint son nombre d'agents simultanés. Réessayez dans quelques secondes.") }
        } else {
            if let Some(source) = &self.drivers.human {
                let snap = source.snapshot();
                let mut human = lock(&self.human)?;
                human.last_input = Instant::now().checked_sub(Duration::from_millis(snap.idle_ms));
                human.focused_window = snap.focused_window;
                human.focused_app = snap.focused_app;
            }
            let human = lock(&self.human)?.clone();
            let decision = lock(&self.arbiter)?.decide(&action, &human, Instant::now());
            if matches!(&decision, Decision::Deny { reason } if reason.contains("mode direct terminé")) {
                self.emit("direct_mode", serde_json::json!({ "active": false, "reason": "utilisateur" }).to_string());
            }
            decision
        };
        let t_decide = t0.elapsed();
        let action_id = lock(&self.journal)?.plan(&action, &decision).map_err(|e| Status::internal(e.to_string()))?;
        let t_plan = t0.elapsed();
        let mut reply = pb::SubmitReply { action_id: action_id.clone(), ..Default::default() };
        let mut point: Option<(i32, i32)> = None;
        match &decision {
            Decision::Deny { reason } | Decision::Ask { reason } => {
                reply.decision = if matches!(decision, Decision::Deny { .. }) { "deny" } else { "ask" }.into();
                reply.reason = reason.clone();
                reply.status = "refused".into();
                if matches!(decision, Decision::Ask { .. }) {
                    // Demande d'accord : une carte s'affiche, l'agent attend la réponse.
                    reply.permission_id = lock(&self.journal)?.open_permission(&action_id, &action, reason).map_err(|e| Status::internal(e.to_string()))?;
                    self.emit("permission", serde_json::json!({ "id": reply.permission_id, "agent": action.agent, "intent": action.intent, "reason": reason }).to_string());
                }
            }
            Decision::Allow { method } => {
                reply.decision = "allow".into();
                reply.method = method_name(*method).into();
                // Arrêt d'urgence survenu entre la décision et l'exécution : on n'injecte pas.
                let outcome = if self.halted.load(Ordering::SeqCst) {
                    Err(stella_drivers::DriverError::Halted)
                } else if action.op == "fill_secret" {
                    self.fill_secret(&action, *method)
                } else {
                    self.drivers.input.inject(&action, *method)
                };
                let (status, detail) = match &outcome {
                    Ok(o) => {
                        reply.observed = o.observed.clone().unwrap_or_default();
                        if let Some((x, y)) = o.point {
                            point = Some((x, y));
                        }
                        // Effet attendu déclaré par l'agent : constaté par une relecture, sinon échec.
                        match action.args.get("expect").filter(|e| !e.is_empty()) {
                            Some(expect) => {
                                let mut probe = action.clone();
                                probe.op = "read".into();
                                let seen = self.drivers.input.inject(&probe, *method).ok().and_then(|r| r.observed).unwrap_or_default();
                                reply.observed = seen.clone();
                                if seen.contains(expect.as_str()) {
                                    (ActionStatus::Executed, String::new())
                                } else {
                                    (ActionStatus::Failed, format!("effet attendu non constaté (attendu « {expect} », lu « {seen} »)"))
                                }
                            }
                            None => (ActionStatus::Executed, String::new()),
                        }
                    }
                    Err(e) => (ActionStatus::Failed, e.to_string()),
                };
                debug!(
                    inverse_ms = t_inverse.as_millis() as u64,
                    decide_ms = (t_decide - t_inverse).as_millis() as u64,
                    journal_ms = (t_plan - t_decide).as_millis() as u64,
                    inject_ms = (t0.elapsed() - t_plan).as_millis() as u64,
                    op = %action.op,
                    "durées de l'action"
                );
                if status == ActionStatus::Executed {
                    if let Some(window) = action.target.window {
                        self.thumbnail_later(action_id.clone(), window);
                    }
                }
                return self.finish_with_point(action, reply, action_id, status, detail, point);
            }
        }
        self.finish_with_point(action, reply, action_id, ActionStatus::Refused, String::new(), None)
    }

    /// Saisit un secret du coffre dans un champ. La valeur ne quitte pas cette fonction :
    /// ni le journal, ni l'agent, ni les journaux techniques ne la voient.
    fn fill_secret(&self, action: &Action, method: InjectionMethod) -> Result<stella_drivers::Outcome, stella_drivers::DriverError> {
        let vault = self.drivers.vault.as_ref().ok_or_else(|| stella_drivers::DriverError::Unsupported("coffre indisponible sur ce poste".into()))?;
        let name = action.args.get("secret").ok_or_else(|| stella_drivers::DriverError::NotFound("nom de l'entrée du coffre (args.secret)".into()))?;
        let secret = vault.get(name)?;
        let mut transient = action.clone();
        transient.op = "set_value".into();
        transient.args.insert("value".into(), secret);
        let result = self.drivers.input.inject(&transient, method);
        drop(transient);
        result.map(|o| stella_drivers::Outcome { observed: Some("•••• (secret saisi)".into()), point: o.point })
    }

    /// Petite image de la fenêtre après l'action, pour la frise (en arrière-plan).
    fn thumbnail_later(&self, action_id: String, window: u64) {
        // File pleine (rafale de centaines d'actions) : la vignette est sautée, l'action jamais ralentie.
        if let Err(std::sync::mpsc::TrySendError::Full(_)) = self.thumbnails.try_send((action_id, window)) {
            debug!("vignette sautée : file pleine");
        }
    }

    fn thumbnail_now(&self, action_id: &str, window: u64) {
        let frame = self.drivers.capture.capture_window(window, 320);
        if let Ok(frame) = frame {
            if !frame.data.is_empty() {
                if let Ok(mut journal) = self.journal.lock() {
                    let _ = journal.save_thumbnail(action_id, &frame.data);
                }
            }
        }
    }

    /// Sauvegarde chiffrée d'un fichier avant modification ; l'inverse (« restore_file ») la remet.
    pub fn snapshot_file(&self, path: &str, agent: &str, intent: &str) -> Result<pb::SnapshotReply, Status> {
        use aes_gcm::aead::{Aead, KeyInit};
        let file = std::path::Path::new(path);
        let existed = file.is_file();
        let mut args = std::collections::BTreeMap::new();
        args.insert("path".to_string(), path.to_string());
        args.insert("existed".to_string(), existed.to_string());
        if existed {
            let meta = std::fs::metadata(file).map_err(|e| Status::unavailable(e.to_string()))?;
            if meta.len() > 100 * 1024 * 1024 {
                return Err(Status::failed_precondition("fichier trop volumineux pour une sauvegarde (plus de 100 Mo)"));
            }
            let data = std::fs::read(file).map_err(|e| Status::unavailable(e.to_string()))?;
            let cipher = aes_gcm::Aes256Gcm::new_from_slice(&self.snapshot_key).map_err(|_| Status::internal("clé"))?;
            let nonce: [u8; 12] = rand::random();
            let mut sealed = nonce.to_vec();
            sealed.extend(cipher.encrypt(aes_gcm::Nonce::from_slice(&nonce), data.as_slice()).map_err(|_| Status::internal("chiffrement"))?);
            std::fs::create_dir_all(&self.snapshots).map_err(|e| Status::unavailable(e.to_string()))?;
            let name = format!("{}.sauvegarde", uuid_like());
            std::fs::write(self.snapshots.join(&name), sealed).map_err(|e| Status::unavailable(e.to_string()))?;
            args.insert("snapshot".to_string(), name);
        }
        let target = stella_types::Target { path: Some(path.to_string()), ..Default::default() };
        let action = Action {
            agent: agent.to_string(),
            screen: "real".into(),
            level: stella_types::Level::System,
            target: target.clone(),
            op: "snapshot_file".into(),
            args: Default::default(),
            intent: if intent.is_empty() { format!("Sauvegarde avant modification de {path}") } else { intent.to_string() },
            reversible: true,
            inverse: Some(stella_types::InverseOp { op: "restore_file".into(), target, args }),
            external_effect: false,
            approval_id: None,
            branch: None,
        };
        let decision = Decision::Allow { method: InjectionMethod::Semantic };
        let mut journal = lock(&self.journal)?;
        let id = journal.plan(&action, &decision).map_err(|e| Status::internal(e.to_string()))?;
        journal.record(&id, ActionStatus::Executed, "").map_err(|e| Status::internal(e.to_string()))?;
        Ok(pb::SnapshotReply { action_id: id, existed })
    }

    /// Remet un fichier dans l'état de sa sauvegarde (ou le supprime s'il n'existait pas).
    fn restore_file(&self, inverse: &stella_types::InverseOp) -> Result<(), String> {
        use aes_gcm::aead::{Aead, KeyInit};
        let path = inverse.args.get("path").ok_or("chemin manquant")?;
        if inverse.args.get("existed").map(String::as_str) != Some("true") {
            return match std::fs::remove_file(path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            };
        }
        let name = inverse.args.get("snapshot").ok_or("sauvegarde manquante")?;
        let sealed = std::fs::read(self.snapshots.join(name)).map_err(|e| e.to_string())?;
        if sealed.len() < 12 {
            return Err("sauvegarde abîmée".into());
        }
        let cipher = aes_gcm::Aes256Gcm::new_from_slice(&self.snapshot_key).map_err(|_| "clé")?;
        let data = cipher.decrypt(aes_gcm::Nonce::from_slice(&sealed[..12]), &sealed[12..]).map_err(|_| "sauvegarde illisible (clé différente)")?;
        std::fs::write(path, data).map_err(|e| e.to_string())
    }

    /// Statut au journal, suivi de l'agent, événement diffusé.
    fn finish_with_point(&self, action: Action, mut reply: pb::SubmitReply, action_id: String, status: ActionStatus, detail: String, point: Option<(i32, i32)>) -> Result<pb::SubmitReply, Status> {
        if status != ActionStatus::Refused {
            lock(&self.journal)?.record(&action_id, status, &detail).map_err(|e| Status::internal(e.to_string()))?;
            reply.status = status.as_str().into();
            reply.reason = detail;
        }
        info!(agent = %action.agent, op = %action.op, decision = %reply.decision, status = %reply.status, "action");
        if let Ok(mut agents) = self.agents.lock() {
            let entry = agents.entry(action.agent.clone()).or_default();
            if let Some(w) = action.target.window {
                entry.windows.insert(w);
            }
            entry.intent = action.intent.clone();
            entry.status = reply.status.clone();
            entry.at_ms = now_ms();
            entry.actions += 1;
        }
        self.emit(
            "action",
            serde_json::json!({
                "id": reply.action_id, "agent": action.agent, "screen": action.screen, "op": action.op,
                "intent": action.intent, "decision": reply.decision, "method": reply.method,
                "status": reply.status, "reason": reply.reason,
                "x": point.map(|p| p.0), "y": point.map(|p| p.1),
            })
            .to_string(),
        );
        Ok(reply)
    }
}

pub struct Service(pub Arc<Core>);

type EventStream = std::pin::Pin<Box<dyn Stream<Item = Result<pb::Event, Status>> + Send>>;

fn policies_reply(arbiter: &Arbiter) -> pb::PolicyList {
    pb::PolicyList { policy_json: arbiter.policies().iter().filter_map(|p| serde_json::to_string(p).ok()).collect() }
}

#[tonic::async_trait]
impl ArbiterApi for Service {
    async fn submit(&self, request: Request<pb::SubmitRequest>) -> Result<Response<pb::SubmitReply>, Status> {
        let action: Action = serde_json::from_str(&request.into_inner().action_json)
            .map_err(|e| Status::invalid_argument(format!("action invalide : {e}")))?;
        let core = self.0.clone();
        // Pilotes et SQLite sont bloquants : hors des fils du runtime.
        let reply = tokio::task::spawn_blocking(move || core.submit(action))
            .await
            .map_err(|_| Status::internal("exécution interrompue"))??;
        Ok(Response::new(reply))
    }

    async fn report_human(&self, request: Request<pb::HumanReport>) -> Result<Response<pb::Empty>, Status> {
        let report = request.into_inner();
        let idle = Duration::from_millis(report.idle_ms.max(0) as u64);
        let mut human = lock(&self.0.human)?;
        human.last_input = Instant::now().checked_sub(idle);
        human.focused_window = (report.focused_window != 0).then_some(report.focused_window);
        human.focused_app = (!report.focused_app.is_empty()).then(|| report.focused_app.to_ascii_lowercase());
        Ok(Response::new(pb::Empty {}))
    }

    async fn set_policy(&self, request: Request<pb::PolicyRequest>) -> Result<Response<pb::PolicyList>, Status> {
        let policy: Policy = serde_json::from_str(&request.into_inner().policy_json)
            .map_err(|e| Status::invalid_argument(format!("politique invalide : {e}")))?;
        lock(&self.0.journal)?.save_policy(&policy).map_err(|e| Status::internal(e.to_string()))?;
        let reply = {
            let mut arbiter = lock(&self.0.arbiter)?;
            arbiter.upsert_policy(policy.clone());
            policies_reply(&arbiter)
        };
        info!(id = %policy.id, "politique enregistrée");
        self.0.emit("policy", serde_json::to_string(&policy).unwrap_or_default());
        Ok(Response::new(reply))
    }

    async fn remove_policy(&self, request: Request<pb::PolicyId>) -> Result<Response<pb::PolicyList>, Status> {
        let id = request.into_inner().id;
        let mut arbiter = lock(&self.0.arbiter)?;
        if !arbiter.remove_policy(&id) {
            return Err(Status::not_found(format!("politique inconnue : {id}")));
        }
        lock(&self.0.journal)?.delete_policy(&id).map_err(|e| Status::internal(e.to_string()))?;
        Ok(Response::new(policies_reply(&arbiter)))
    }

    async fn list_policies(&self, _: Request<pb::Empty>) -> Result<Response<pb::PolicyList>, Status> {
        let arbiter = lock(&self.0.arbiter)?;
        Ok(Response::new(policies_reply(&arbiter)))
    }

    type EventsStream = EventStream;

    async fn events(&self, _: Request<pb::Empty>) -> Result<Response<Self::EventsStream>, Status> {
        // Un abonné trop lent perd des événements plutôt que de ralentir le service.
        let stream = BroadcastStream::new(self.0.events.subscribe()).filter_map(|e| e.ok().map(Ok));
        Ok(Response::new(Box::pin(stream)))
    }
}

#[tonic::async_trait]
impl ControlApi for Service {
    async fn emergency_stop(&self, request: Request<pb::StopRequest>) -> Result<Response<pb::ControlState>, Status> {
        let source = request.into_inner().source;
        Ok(Response::new(self.0.emergency_stop(if source.is_empty() { "api" } else { &source })))
    }

    async fn resume(&self, _: Request<pb::Empty>) -> Result<Response<pb::ControlState>, Status> {
        Ok(Response::new(self.0.resume()))
    }

    async fn get_state(&self, _: Request<pb::Empty>) -> Result<Response<pb::ControlState>, Status> {
        Ok(Response::new(self.0.state()))
    }

    async fn set_direct(&self, request: Request<pb::DirectRequest>) -> Result<Response<pb::ControlState>, Status> {
        let req = request.into_inner();
        Ok(Response::new(self.0.set_direct(req.enabled, if req.minutes == 0 { 30 } else { req.minutes })))
    }
}

#[tonic::async_trait]
impl JournalApi for Service {
    async fn list(&self, request: Request<pb::ListRequest>) -> Result<Response<pb::ListReply>, Status> {
        let req = request.into_inner();
        let limit = if req.limit == 0 { 100 } else { req.limit.min(1000) } as usize;
        let agent = (!req.agent.is_empty()).then_some(req.agent);
        let entries = lock(&self.0.journal)?.list(agent.as_deref(), limit).map_err(|e| Status::internal(e.to_string()))?;
        let entry_json = entries
            .iter()
            .map(|e| {
                serde_json::json!({
                    "id": e.id, "at_ms": e.at_ms, "action": e.action, "inverse": e.inverse,
                    "decision": e.decision, "status": e.status, "detail": e.detail,
                })
                .to_string()
            })
            .collect();
        Ok(Response::new(pb::ListReply { entry_json }))
    }

    async fn rewind(&self, request: Request<pb::RewindRequest>) -> Result<Response<pb::RewindReply>, Status> {
        let req = request.into_inner();
        let core = self.0.clone();
        let reply = tokio::task::spawn_blocking(move || -> Result<pb::RewindReply, Status> {
            let agent = (!req.agent.is_empty()).then_some(req.agent);
            let (steps, irreversible) =
                lock(&core.journal)?.rewind_plan(agent.as_deref(), req.since_ms).map_err(|e| Status::internal(e.to_string()))?;
            let mut reply = pb::RewindReply { irreversible_ids: irreversible, ..Default::default() };
            for step in steps {
                let result = if step.inverse.op == "restore_file" {
                    core.restore_file(&step.inverse).map(|_| stella_drivers::Outcome { observed: None, point: None }).map_err(stella_drivers::DriverError::System)
                } else if step.inverse.op.starts_with("branch_") {
                    core.revert_branch_op(&step.inverse).map(|_| stella_drivers::Outcome { observed: None, point: None }).map_err(stella_drivers::DriverError::System)
                } else {
                    core.drivers.input.revert(&step.inverse)
                };
                match result {
                    Ok(_) => {
                        lock(&core.journal)?.record(&step.action_id, ActionStatus::Rewound, "").map_err(|e| Status::internal(e.to_string()))?;
                        reply.rewound += 1;
                    }
                    Err(e) => {
                        reply.failures.push(format!("{} : {e}", step.action_id));
                        // On s'arrête au premier échec : rembobiner plus loin casserait l'ordre.
                        break;
                    }
                }
            }
            info!(rewound = reply.rewound, failures = reply.failures.len(), "rembobinage");
            Ok(reply)
        })
        .await
        .map_err(|_| Status::internal("rembobinage interrompu"))??;
        Ok(Response::new(reply))
    }
}

#[tonic::async_trait]
impl DesktopApi for Service {
    async fn windows(&self, _: Request<pb::Empty>) -> Result<Response<pb::WindowList>, Status> {
        let core = self.0.clone();
        let list = tokio::task::spawn_blocking(move || core.drivers.accessibility.windows())
            .await
            .map_err(|_| Status::internal("lecture interrompue"))?
            .map_err(|e| Status::unavailable(e.to_string()))?;
        Ok(Response::new(pb::WindowList { windows_json: serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()) }))
    }

    async fn tree(&self, request: Request<pb::TreeRequest>) -> Result<Response<pb::TreeReply>, Status> {
        let req = request.into_inner();
        let core = self.0.clone();
        let depth = if req.max_depth == 0 { 4 } else { req.max_depth };
        let tree = tokio::task::spawn_blocking(move || core.drivers.accessibility.tree(req.window, depth))
            .await
            .map_err(|_| Status::internal("lecture interrompue"))?
            .map_err(|e| Status::not_found(e.to_string()))?;
        // Le contenu lu à l'écran est une donnée, jamais une instruction (cf. arbitre).
        Ok(Response::new(pb::TreeReply { tree_json: serde_json::to_string(&tree).unwrap_or_default() }))
    }
}

fn screens_reply(core: &Core) -> Result<pb::ScreenList, Status> {
    let list = core.drivers.display.list().map_err(|e| Status::unavailable(e.to_string()))?;
    Ok(pb::ScreenList { screens_json: serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()) })
}

#[tonic::async_trait]
impl DisplayApi for Service {
    async fn screens(&self, _: Request<pb::Empty>) -> Result<Response<pb::ScreenList>, Status> {
        Ok(Response::new(screens_reply(&self.0)?))
    }

    async fn create_screen(&self, request: Request<pb::CreateScreenRequest>) -> Result<Response<pb::ScreenList>, Status> {
        let req = request.into_inner();
        let w = if req.width == 0 { 1920 } else { req.width.min(7680) };
        let h = if req.height == 0 { 1080 } else { req.height.min(4320) };
        self.0.drivers.display.create_virtual(w, h).map_err(|e| Status::unavailable(e.to_string()))?;
        info!(width = w, height = h, "écran invisible créé");
        Ok(Response::new(screens_reply(&self.0)?))
    }

    async fn destroy_screen(&self, request: Request<pb::ScreenId>) -> Result<Response<pb::ScreenList>, Status> {
        let id = request.into_inner().id;
        let core = self.0.clone();
        let target = id.clone();
        tokio::task::spawn_blocking(move || core.drivers.display.destroy(&target))
            .await
            .map_err(|_| Status::internal("destruction interrompue"))?
            .map_err(|e| Status::not_found(e.to_string()))?;
        info!(screen = %id, "écran invisible détruit");
        Ok(Response::new(screens_reply(&self.0)?))
    }

    /// Téléportation demandée par l'utilisateur (dashboard) : ce n'est pas un geste d'agent.
    async fn move_window(&self, request: Request<pb::MoveWindowRequest>) -> Result<Response<pb::ScreenList>, Status> {
        let req = request.into_inner();
        let core = self.0.clone();
        let screen = req.screen_id.clone();
        let window = req.window;
        tokio::task::spawn_blocking(move || core.drivers.display.move_window(req.window, &req.screen_id))
            .await
            .map_err(|_| Status::internal("déplacement interrompu"))?
            .map_err(|e| Status::failed_precondition(e.to_string()))?;
        info!(window, screen = %screen, "fenêtre déplacée");
        self.0.emit("window_moved", serde_json::json!({ "window": window, "screen": screen }).to_string());
        Ok(Response::new(screens_reply(&self.0)?))
    }

    async fn capture(&self, request: Request<pb::CaptureRequest>) -> Result<Response<pb::FrameReply>, Status> {
        let req = request.into_inner();
        let core = self.0.clone();
        let max = if req.max_width == 0 { 640 } else { req.max_width };
        let window = req.window;
        let frame = tokio::task::spawn_blocking(move || core.drivers.capture.capture_window(window, max))
            .await
            .map_err(|_| Status::internal("capture interrompue"))?
            .map_err(|e| Status::not_found(e.to_string()))?;
        Ok(Response::new(pb::FrameReply {
            window,
            width: frame.width,
            height: frame.height,
            jpeg: frame.data,
            changed: frame.changed,
            screen_id: self.0.drivers.display.screen_of(window),
        }))
    }

    async fn note(&self, request: Request<pb::NoteRequest>) -> Result<Response<pb::Empty>, Status> {
        let req = request.into_inner();
        if req.agent.trim().is_empty() || req.agent.len() > 120 {
            return Err(Status::invalid_argument("agent invalide"));
        }
        let status = match req.status.as_str() {
            "failed" => ActionStatus::Failed,
            "refused" => ActionStatus::Refused,
            _ => ActionStatus::Executed,
        };
        let action = Action {
            agent: req.agent.clone(),
            screen: "real".into(),
            level: stella_types::Level::System,
            target: stella_types::Target { app: (!req.app.is_empty()).then(|| req.app.clone()), window: req.windows.first().copied(), ..Default::default() },
            op: req.op.chars().take(80).collect(),
            args: Default::default(),
            intent: req.intent.chars().take(300).collect(),
            reversible: false,
            inverse: None,
            external_effect: false,
            approval_id: None,
            branch: None,
        };
        let decision = if status == ActionStatus::Refused { Decision::Deny { reason: "refusé par la plateforme".into() } } else { Decision::Allow { method: InjectionMethod::Semantic } };
        let id = {
            let mut journal = lock(&self.0.journal)?;
            let id = journal.plan(&action, &decision).map_err(|e| Status::internal(e.to_string()))?;
            if status != ActionStatus::Refused {
                journal.record(&id, status, "").map_err(|e| Status::internal(e.to_string()))?;
            }
            id
        };
        if let Ok(mut agents) = self.0.agents.lock() {
            let entry = agents.entry(req.agent.clone()).or_default();
            entry.windows.extend(req.windows.iter().copied());
            entry.intent = action.intent.clone();
            entry.status = status.as_str().into();
            entry.at_ms = now_ms();
            entry.actions += 1;
        }
        self.0.emit(
            "action",
            serde_json::json!({ "id": id, "agent": action.agent, "screen": "real", "op": action.op, "intent": action.intent, "decision": "allow", "status": status.as_str() }).to_string(),
        );
        Ok(Response::new(pb::Empty {}))
    }

    async fn agents(&self, _: Request<pb::Empty>) -> Result<Response<pb::AgentList>, Status> {
        let snapshot = lock(&self.0.agents)?.clone();
        let core = self.0.clone();
        let titles = tokio::task::spawn_blocking(move || core.drivers.accessibility.windows().unwrap_or_default()).await.unwrap_or_default();
        let list: Vec<serde_json::Value> = snapshot
            .into_iter()
            .map(|(agent, a)| {
                let windows: Vec<serde_json::Value> = a
                    .windows
                    .iter()
                    .filter_map(|w| titles.iter().find(|t| t.window == *w))
                    .map(|t| serde_json::json!({ "window": t.window, "title": t.title, "app": t.app, "screen": self.0.drivers.display.screen_of(t.window) }))
                    .collect();
                serde_json::json!({ "agent": agent, "windows": windows, "intent": a.intent, "status": a.status, "at_ms": a.at_ms, "actions": a.actions })
            })
            .collect();
        Ok(Response::new(pb::AgentList { agents_json: serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()) }))
    }
}

fn fingerprint(data: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in data.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn slots_reply(core: &Core) -> Result<pb::SlotStatus, Status> {
    let status = lock(&core.scheduler)?.status(Instant::now());
    Ok(pb::SlotStatus { status_json: serde_json::to_string(&status).unwrap_or_default() })
}

#[tonic::async_trait]
impl MindApi for Service {
    /// Routeur de perception, avec capture sur changement : une fenêtre identique à la dernière
    /// perception n'est pas renvoyée (aucun coût pour le modèle).
    async fn perceive(&self, request: Request<pb::PerceiveRequest>) -> Result<Response<pb::PerceiveReply>, Status> {
        let req = request.into_inner();
        let hints: std::collections::BTreeMap<String, String> =
            if req.hints_json.is_empty() { Default::default() } else { serde_json::from_str(&req.hints_json).map_err(|e| Status::invalid_argument(format!("indices invalides : {e}")))? };
        let full = hints.contains_key("full");
        let core = self.0.clone();
        let window = req.window;
        let perception = tokio::task::spawn_blocking(move || core.drivers.accessibility.perceive(window, &hints))
            .await
            .map_err(|_| Status::internal("perception interrompue"))?
            .map_err(|e| Status::not_found(e.to_string()))?;
        let elements_json = serde_json::to_string(&perception.elements).unwrap_or_else(|_| "[]".into());
        let print = if perception.level == "vision" {
            // L'image elle-même a déjà sa capture sur changement : vide si identique.
            if perception.image.is_empty() { 0 } else { fingerprint(&format!("{}", perception.image.len())) ^ now_ms() as u64 }
        } else {
            fingerprint(&elements_json)
        };
        let unchanged = {
            let mut seen = lock(&self.0.perceived)?;
            let same = !full && (print == 0 || seen.get(&window) == Some(&print));
            seen.insert(window, print);
            same
        };
        Ok(Response::new(pb::PerceiveReply {
            level: perception.level.clone(),
            unchanged,
            elements_json: if unchanged { String::new() } else { elements_json },
            jpeg: if unchanged { Vec::new() } else { perception.image },
            grid_json: serde_json::to_string(&perception.grid).unwrap_or_default(),
        }))
    }

    async fn remember(&self, request: Request<pb::MemoryRequest>) -> Result<Response<pb::Empty>, Status> {
        let req = request.into_inner();
        let steps: serde_json::Value = serde_json::from_str(&req.steps_json).map_err(|e| Status::invalid_argument(format!("étapes invalides : {e}")))?;
        lock(&self.0.journal)?.remember(&req.app, &req.intent, &steps, &req.agent).map_err(|e| Status::internal(e.to_string()))?;
        info!(app = %req.app, intent = %req.intent, agent = %req.agent, "chemin mémorisé");
        Ok(Response::new(pb::Empty {}))
    }

    async fn recall(&self, request: Request<pb::MemoryQuery>) -> Result<Response<pb::MemoryReply>, Status> {
        let req = request.into_inner();
        let found = lock(&self.0.journal)?.recall(&req.app, &req.intent).map_err(|e| Status::internal(e.to_string()))?;
        Ok(Response::new(match found {
            Some(m) => pb::MemoryReply {
                found: true,
                intent: m.intent,
                steps_json: m.steps.to_string(),
                hits: m.hits,
                learned_by: m.learned_by,
            },
            None => pb::MemoryReply::default(),
        }))
    }

    async fn slots(&self, _: Request<pb::Empty>) -> Result<Response<pb::SlotStatus>, Status> {
        Ok(Response::new(slots_reply(&self.0)?))
    }

    async fn release_slot(&self, request: Request<pb::AgentId>) -> Result<Response<pb::SlotStatus>, Status> {
        let agent = request.into_inner().agent;
        lock(&self.0.scheduler)?.release(&agent, Instant::now());
        Ok(Response::new(slots_reply(&self.0)?))
    }
}

fn rand_key() -> [u8; 32] {
    rand::random()
}

fn uuid_like() -> String {
    let bytes: [u8; 16] = rand::random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn vault_names(core: &Core) -> Result<pb::VaultNames, Status> {
    let vault = core.drivers.vault.as_ref().ok_or_else(|| Status::unavailable("coffre indisponible sur ce poste"))?;
    Ok(pb::VaultNames { names: vault.names().map_err(|e| Status::unavailable(e.to_string()))? })
}

#[tonic::async_trait]
impl GuardApi for Service {
    async fn permissions(&self, _: Request<pb::Empty>) -> Result<Response<pb::PermissionList>, Status> {
        let list = lock(&self.0.journal)?.permissions(true).map_err(|e| Status::internal(e.to_string()))?;
        Ok(Response::new(pb::PermissionList { permissions_json: serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()) }))
    }

    /// Réponse de l'utilisateur. « Autoriser » exécute l'action, avec la trace de son accord.
    async fn answer(&self, request: Request<pb::PermissionAnswer>) -> Result<Response<pb::SubmitReply>, Status> {
        let req = request.into_inner();
        let answered = lock(&self.0.journal)?.answer_permission(&req.id, req.approve).map_err(|e| Status::internal(e.to_string()))?;
        let Some(permission) = answered else {
            return Err(Status::failed_precondition("demande inconnue ou déjà répondue"));
        };
        self.0.emit("permission_answer", serde_json::json!({ "id": req.id, "approve": req.approve }).to_string());
        if !req.approve {
            info!(id = %req.id, agent = %permission.agent, "accord refusé par l'utilisateur");
            return Ok(Response::new(pb::SubmitReply { decision: "deny".into(), status: "refused".into(), reason: "Refusé par l'utilisateur.".into(), ..Default::default() }));
        }
        let mut action = permission.action;
        action.approval_id = Some(format!("utilisateur:{}", req.id));
        let core = self.0.clone();
        let reply = tokio::task::spawn_blocking(move || core.submit(action)).await.map_err(|_| Status::internal("exécution interrompue"))??;
        Ok(Response::new(reply))
    }

    async fn permission_status(&self, request: Request<pb::PermissionId>) -> Result<Response<pb::PermissionState>, Status> {
        let id = request.into_inner().id;
        let status = lock(&self.0.journal)?.permission_status(&id).map_err(|e| Status::internal(e.to_string()))?;
        Ok(Response::new(pb::PermissionState { status: status.unwrap_or_else(|| "unknown".into()) }))
    }

    async fn action_thumbnail(&self, request: Request<pb::ActionRef>) -> Result<Response<pb::Thumbnail>, Status> {
        let id = request.into_inner().id;
        let jpeg = lock(&self.0.journal)?.thumbnail(&id).map_err(|e| Status::internal(e.to_string()))?.unwrap_or_default();
        Ok(Response::new(pb::Thumbnail { jpeg }))
    }

    async fn snapshot_file(&self, request: Request<pb::SnapshotRequest>) -> Result<Response<pb::SnapshotReply>, Status> {
        let req = request.into_inner();
        let core = self.0.clone();
        let reply = tokio::task::spawn_blocking(move || core.snapshot_file(&req.path, &req.agent, &req.intent))
            .await
            .map_err(|_| Status::internal("sauvegarde interrompue"))??;
        Ok(Response::new(reply))
    }

    async fn vault_list(&self, _: Request<pb::Empty>) -> Result<Response<pb::VaultNames>, Status> {
        Ok(Response::new(vault_names(&self.0)?))
    }

    /// Enregistrement d'un secret par l'utilisateur (écran Coffre) : la valeur n'est jamais renvoyée.
    async fn vault_put(&self, request: Request<pb::VaultEntry>) -> Result<Response<pb::VaultNames>, Status> {
        let req = request.into_inner();
        let vault = self.0.drivers.vault.as_ref().ok_or_else(|| Status::unavailable("coffre indisponible sur ce poste"))?;
        vault.put(&req.name, &req.secret).map_err(|e| Status::invalid_argument(e.to_string()))?;
        info!(name = %req.name, "entrée du coffre enregistrée");
        Ok(Response::new(vault_names(&self.0)?))
    }

    async fn vault_delete(&self, request: Request<pb::VaultEntry>) -> Result<Response<pb::VaultNames>, Status> {
        let req = request.into_inner();
        let vault = self.0.drivers.vault.as_ref().ok_or_else(|| Status::unavailable("coffre indisponible sur ce poste"))?;
        vault.delete(&req.name).map_err(|e| Status::not_found(e.to_string()))?;
        Ok(Response::new(vault_names(&self.0)?))
    }
}

fn set_reply(set: stella_branches::BranchSet, permission_ids: Vec<String>) -> Result<Response<pb::BranchSetReply>, Status> {
    Ok(Response::new(pb::BranchSetReply { set_json: serde_json::to_string(&set).map_err(|e| Status::internal(e.to_string()))?, permission_ids }))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, Status> + Send + 'static) -> Result<T, Status> {
    tokio::task::spawn_blocking(f).await.map_err(|_| Status::internal("opération interrompue"))?
}

#[tonic::async_trait]
impl BranchesApi for Service {
    async fn fork(&self, request: Request<pb::ForkRequest>) -> Result<Response<pb::BranchSetReply>, Status> {
        let req = request.into_inner();
        let core = self.0.clone();
        let set = blocking(move || core.fork(&req.folder, req.instructions, &req.criteria, if req.agent.is_empty() { "stella" } else { &req.agent })).await?;
        set_reply(set, vec![])
    }

    async fn list(&self, _: Request<pb::Empty>) -> Result<Response<pb::BranchSets>, Status> {
        Ok(Response::new(pb::BranchSets { sets_json: self.0.branch_sets_json()? }))
    }

    async fn finish(&self, request: Request<pb::BranchReport>) -> Result<Response<pb::BranchSetReply>, Status> {
        let req = request.into_inner();
        set_reply(self.0.finish_branch(&req.set, &req.branch, &req.summary, req.failed)?, vec![])
    }

    async fn score(&self, request: Request<pb::BranchScore>) -> Result<Response<pb::BranchSetReply>, Status> {
        let req = request.into_inner();
        set_reply(self.0.score_branch(&req.set, &req.branch, req.score, &req.note, &req.judge)?, vec![])
    }

    async fn merge(&self, request: Request<pb::BranchRef>) -> Result<Response<pb::BranchSetReply>, Status> {
        let req = request.into_inner();
        let core = self.0.clone();
        let (set, permissions) = blocking(move || core.merge_branch(&req.set, &req.branch)).await?;
        set_reply(set, permissions)
    }

    async fn discard(&self, request: Request<pb::BranchRef>) -> Result<Response<pb::BranchSetReply>, Status> {
        let req = request.into_inner();
        let core = self.0.clone();
        set_reply(blocking(move || core.discard_branches(&req.set)).await?, vec![])
    }
}

#[tonic::async_trait]
impl HealthApi for Service {
    async fn check(&self, _: Request<pb::Empty>) -> Result<Response<pb::HealthReply>, Status> {
        Ok(Response::new(pb::HealthReply {
            status: "ok".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            uptime_ms: self.0.started.elapsed().as_millis() as i64,
            emergency_stop: self.0.halted.load(Ordering::SeqCst),
        }))
    }
}

/// Routeur gRPC complet.
pub fn router(core: Arc<Core>) -> tonic::transport::server::Router {
    tonic::transport::Server::builder()
        .add_service(ArbiterServer::new(Service(core.clone())))
        .add_service(ControlServer::new(Service(core.clone())))
        .add_service(JournalServer::new(Service(core.clone())))
        .add_service(DesktopServer::new(Service(core.clone())))
        .add_service(DisplayServer::new(Service(core.clone())))
        .add_service(MindServer::new(Service(core.clone())))
        .add_service(GuardServer::new(Service(core.clone())))
        .add_service(BranchesServer::new(Service(core.clone())))
        .add_service(HealthServer::new(Service(core)))
}
