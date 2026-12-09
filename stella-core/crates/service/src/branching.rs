//! Bureaux parallèles (phase 5) côté service : bifurcation, effets externes simulés, évaluation,
//! fusion atomique avec rejeu des effets après votre accord, nettoyage et rembobinage.

use std::path::{Path, PathBuf};
use std::time::Instant;

use stella_branches::{BranchError, BranchSet, BranchStatus, Limits, SetStatus};
use stella_types::{Action, ActionStatus, Decision, InjectionMethod, InverseOp, Level, Target};
use tonic::Status;
use tracing::{info, warn};

use crate::{lock, pb, Core};

/// Ancien état conservé après une fusion, pour le rembobinage : 7 jours.
const KEEP_MS: i64 = 7 * 24 * 3600 * 1000;

fn branch_error(e: BranchError) -> Status {
    match e {
        BranchError::Invalid(m) => Status::invalid_argument(m),
        e @ (BranchError::TooLarge(_) | BranchError::NoSpace { .. } | BranchError::Locked(_)) => Status::failed_precondition(e.to_string()),
        BranchError::Io(e) => Status::unavailable(e.to_string()),
    }
}

fn internal(e: impl std::fmt::Display) -> Status {
    Status::internal(e.to_string())
}

fn short_id() -> String {
    let bytes: [u8; 4] = rand::random();
    format!("br-{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>())
}

fn system_action(agent: &str, op: &str, folder: &str, intent: String, inverse: Option<InverseOp>) -> Action {
    Action {
        agent: agent.to_string(),
        screen: "real".into(),
        level: Level::System,
        target: Target { path: Some(folder.to_string()), ..Default::default() },
        op: op.into(),
        args: Default::default(),
        intent,
        reversible: inverse.is_some(),
        inverse,
        external_effect: false,
        approval_id: None,
        branch: None,
    }
}

impl Core {
    /// Recharge les ensembles de branches et efface les anciens états trop vieux.
    pub(crate) fn load_branch_sets(&self) {
        let rows = match lock(&self.journal).and_then(|j| j.load_branch_sets().map_err(internal)) {
            Ok(rows) => rows,
            Err(e) => return warn!(error = %e.message(), "branches illisibles"),
        };
        let now = stella_journal::now_ms();
        let mut sets = match lock(&self.branch_sets) {
            Ok(sets) => sets,
            Err(_) => return,
        };
        for row in rows {
            let Ok(mut set) = serde_json::from_str::<BranchSet>(&row) else { continue };
            if set.status != SetStatus::Exploring && now - set.created_ms > KEEP_MS && set.kept.is_some() {
                let _ = stella_branches::remove(Path::new(&set.root));
                set.kept = None;
            }
            sets.insert(set.id.clone(), set);
        }
    }

    fn save_set(&self, set: &BranchSet) -> Result<(), Status> {
        let json = serde_json::to_string(set).map_err(internal)?;
        lock(&self.journal)?.save_branch_set(&set.id, &json).map_err(internal)?;
        self.emit("branches", serde_json::json!({ "set": set.id, "status": set.status }).to_string());
        Ok(())
    }

    fn journal_executed(&self, action: &Action) -> Result<String, Status> {
        let mut journal = lock(&self.journal)?;
        let id = journal.plan(action, &Decision::Allow { method: InjectionMethod::Semantic }).map_err(internal)?;
        journal.record(&id, ActionStatus::Executed, "").map_err(internal)?;
        Ok(id)
    }

    pub fn branch_sets_json(&self) -> Result<String, Status> {
        let sets = lock(&self.branch_sets)?;
        serde_json::to_string(&sets.values().rev().collect::<Vec<_>>()).map_err(internal)
    }

    /// 1. Bifurcation : une copie du dossier par consigne (2 à 4, dans la limite des places du PC).
    pub fn fork(&self, folder: &str, instructions: Vec<String>, criteria: &str, agent: &str) -> Result<BranchSet, Status> {
        let started = Instant::now();
        let instructions: Vec<String> = instructions.into_iter().map(|i| i.trim().to_string()).filter(|i| !i.is_empty()).collect();
        if !(2..=4).contains(&instructions.len()) {
            return Err(Status::invalid_argument("de 2 à 4 consignes, une par branche"));
        }
        let slots = lock(&self.scheduler)?.status(Instant::now()).slots;
        if instructions.len() > slots {
            return Err(Status::failed_precondition(format!(
                "Ce PC fait travailler {slots} agent(s) à la fois : {slots} branche(s) au plus. Réduisez le nombre d'approches."
            )));
        }
        let source = PathBuf::from(folder.trim());
        if !source.is_absolute() || !source.is_dir() {
            return Err(Status::invalid_argument(format!("dossier introuvable : {folder}")));
        }
        let folder = source.display().to_string();
        let name = source.file_name().map(|n| n.to_string_lossy().into_owned()).ok_or_else(|| Status::invalid_argument("dossier racine refusé"))?;
        if stella_branches::is_secret_name(&name) {
            return Err(Status::permission_denied("dossier sensible : jamais copié dans une branche"));
        }
        if stella_branches::is_within(&folder, &self.branches_dir.display().to_string()) || stella_branches::is_within(&self.branches_dir.display().to_string(), &folder) {
            return Err(Status::invalid_argument("ce dossier contient les données de Stella"));
        }
        {
            let sets = lock(&self.branch_sets)?;
            if let Some(busy) = sets.values().find(|s| s.status == SetStatus::Exploring && (stella_branches::is_within(&folder, &s.folder) || stella_branches::is_within(&s.folder, &folder))) {
                return Err(Status::failed_precondition(format!("ce dossier est déjà en exploration ({}) : fusionnez ou abandonnez d'abord", busy.id)));
            }
        }
        let limits = Limits::default();
        let inventory = stella_branches::inventory(&source, &limits).map_err(branch_error)?;
        let id = short_id();
        let root = stella_branches::branches_root(&source, &self.branches_dir).join(&id);
        let check_space = |copies: u64| -> Result<(), Status> {
            let needed = inventory.bytes.saturating_mul(copies) + limits.disk_margin;
            match self.drivers.snapshot.free_space(&root) {
                Some(free) if free < needed => Err(branch_error(BranchError::NoSpace { needed: needed >> 20, free: free >> 20 })),
                _ => Ok(()),
            }
        };

        // Les copies des branches se font en parallèle. Si la place manque pour N copies, on clone
        // d'abord une branche : sur un volume ReFS, le clonage par blocs ne consomme rien.
        let paths: Vec<PathBuf> = (1..=instructions.len()).map(|i| root.join(format!("b{i}")).join(&name)).collect();
        let driver = self.drivers.snapshot.as_ref();
        let clone_all = |paths: &[PathBuf]| -> Vec<stella_branches::Result<bool>> {
            std::thread::scope(|scope| {
                let handles: Vec<_> = paths.iter().map(|p| scope.spawn(|| stella_branches::clone_tree(&source, p, driver))).collect();
                handles.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(BranchError::Invalid("copie interrompue".into())))).collect()
            })
        };
        let results = if check_space(instructions.len() as u64).is_ok() {
            clone_all(&paths)
        } else {
            let first = stella_branches::clone_tree(&source, &paths[0], driver);
            if !matches!(first, Ok(true)) {
                let _ = stella_branches::remove(&root);
                return Err(first.err().map(branch_error).unwrap_or_else(|| check_space(instructions.len() as u64).unwrap_err()));
            }
            std::iter::once(first).chain(clone_all(&paths[1..])).collect()
        };
        let mut block_cloned = true;
        for result in results {
            match result {
                Ok(cloned) => block_cloned &= cloned,
                Err(e) => {
                    let _ = stella_branches::remove(&root);
                    return Err(branch_error(e));
                }
            }
        }
        let branches = instructions
            .iter()
            .zip(&paths)
            .enumerate()
            .map(|(i, (instruction, path))| stella_branches::Branch {
                id: format!("b{}", i + 1),
                instruction: instruction.clone(),
                path: path.display().to_string(),
                status: BranchStatus::Exploring,
                summary: String::new(),
                score: None,
                judge_note: String::new(),
                judge: String::new(),
                simulated: Vec::new(),
            })
            .collect();
        let set = BranchSet {
            id: id.clone(),
            agent: agent.to_string(),
            folder: folder.clone(),
            root: root.display().to_string(),
            criteria: criteria.trim().to_string(),
            created_ms: stella_journal::now_ms(),
            status: SetStatus::Exploring,
            branches,
            winner: None,
            kept: None,
            files: inventory.files,
            bytes: inventory.bytes,
            block_cloned: block_cloned && inventory.files > 0,
            fork_ms: started.elapsed().as_millis() as u64,
            skipped_secrets: inventory.secrets,
        };
        let mut inverse_args = std::collections::BTreeMap::new();
        inverse_args.insert("set".to_string(), id.clone());
        let inverse = InverseOp { op: "branch_discard".into(), target: Target { path: Some(folder.clone()), ..Default::default() }, args: inverse_args };
        self.journal_executed(&system_action(agent, "branch_fork", &folder, format!("Bifurcation en {} branches de {name}", set.branches.len()), Some(inverse)))?;
        lock(&self.branch_sets)?.insert(id.clone(), set.clone());
        self.save_set(&set)?;
        info!(set = %id, branches = set.branches.len(), files = set.files, ms = set.fork_ms, block = set.block_cloned, "bifurcation");
        Ok(set)
    }

    fn update_set<R>(&self, set_id: &str, f: impl FnOnce(&mut BranchSet) -> Result<R, Status>) -> Result<(BranchSet, R), Status> {
        let mut sets = lock(&self.branch_sets)?;
        let set = sets.get_mut(set_id).ok_or_else(|| Status::not_found(format!("ensemble de branches inconnu : {set_id}")))?;
        let result = f(set)?;
        let copy = set.clone();
        drop(sets);
        self.save_set(&copy)?;
        Ok((copy, result))
    }

    /// 2. Fin d'exploration d'une branche, avec le résumé de l'agent.
    pub fn finish_branch(&self, set_id: &str, branch: &str, summary: &str, failed: bool) -> Result<BranchSet, Status> {
        self.update_set(set_id, |set| {
            if set.status != SetStatus::Exploring {
                return Err(Status::failed_precondition("ces branches sont déjà fusionnées ou abandonnées"));
            }
            let b = set.branch_mut(branch).ok_or_else(|| Status::not_found(format!("branche inconnue : {branch}")))?;
            b.status = if failed { BranchStatus::Failed } else { BranchStatus::Done };
            b.summary = summary.chars().take(4000).collect();
            Ok(())
        })
        .map(|(s, _)| s)
    }

    /// 3. Note du juge (modèle local ou grand modèle) ou de l'utilisateur.
    pub fn score_branch(&self, set_id: &str, branch: &str, score: f32, note: &str, judge: &str) -> Result<BranchSet, Status> {
        if !(0.0..=10.0).contains(&score) {
            return Err(Status::invalid_argument("note de 0 à 10"));
        }
        self.update_set(set_id, |set| {
            let b = set.branch_mut(branch).ok_or_else(|| Status::not_found(format!("branche inconnue : {branch}")))?;
            b.score = Some(score);
            b.judge_note = note.chars().take(2000).collect();
            b.judge = judge.chars().take(80).collect();
            Ok(())
        })
        .map(|(s, _)| s)
    }

    /// 4 et 5. Fusion de la branche gagnante (opération atomique), suppression des autres, et
    /// demandes d'accord pour rejouer pour de vrai ses effets externes simulés.
    pub fn merge_branch(&self, set_id: &str, branch: &str) -> Result<(BranchSet, Vec<String>), Status> {
        let set = lock(&self.branch_sets)?.get(set_id).cloned().ok_or_else(|| Status::not_found(format!("ensemble de branches inconnu : {set_id}")))?;
        if set.status != SetStatus::Exploring {
            return Err(Status::failed_precondition("ces branches sont déjà fusionnées ou abandonnées"));
        }
        let winner = set.branch(branch).cloned().ok_or_else(|| Status::not_found(format!("branche inconnue : {branch}")))?;
        let original = PathBuf::from(&set.folder);
        let name = original.file_name().map(|n| n.to_os_string()).unwrap_or_default();
        let kept = Path::new(&set.root).join("ancien").join(&name);
        stella_branches::swap_in(&original, Path::new(&winner.path), &kept).map_err(branch_error)?;

        for other in set.branches.iter().filter(|b| b.id != branch) {
            if let Some(dir) = Path::new(&other.path).parent() {
                if let Err(e) = stella_branches::remove(dir) {
                    warn!(set = %set_id, branch = %other.id, error = %e, "branche non supprimée");
                }
            }
        }
        let mut args = std::collections::BTreeMap::new();
        args.insert("set".to_string(), set_id.to_string());
        args.insert("original".to_string(), set.folder.clone());
        args.insert("kept".to_string(), kept.display().to_string());
        let inverse = InverseOp { op: "branch_unmerge".into(), target: Target { path: Some(set.folder.clone()), ..Default::default() }, args };
        let intent = format!("Fusion de la branche {branch} dans {}", set.folder);
        self.journal_executed(&system_action(&set.agent, "branch_merge", &set.folder, intent, Some(inverse)))?;

        // Effets simulés de la gagnante : chaque envoi devient une carte d'accord, sur l'original.
        let mut permissions = Vec::new();
        for simulated in &winner.simulated {
            let mut action = simulated.clone();
            action.branch = None;
            action.approval_id = None;
            if let Some(path) = &action.target.path {
                action.target.path = Some(stella_branches::rebase(path, &winner.path, &set.folder));
            }
            for value in action.args.values_mut() {
                if stella_branches::is_within(value, &winner.path) {
                    *value = stella_branches::rebase(value, &winner.path, &set.folder);
                }
            }
            let reason = format!("Effet simulé dans la branche {branch} : à exécuter pour de vrai maintenant que la branche est gardée ?");
            let decision = Decision::Ask { reason: reason.clone() };
            let mut journal = lock(&self.journal)?;
            let action_id = journal.plan(&action, &decision).map_err(internal)?;
            let id = journal.open_permission(&action_id, &action, &reason).map_err(internal)?;
            drop(journal);
            self.emit("permission", serde_json::json!({ "id": id, "agent": action.agent, "intent": action.intent, "reason": reason }).to_string());
            permissions.push(id);
        }

        let (set, _) = self.update_set(set_id, |set| {
            set.status = SetStatus::Merged;
            set.winner = Some(branch.to_string());
            set.kept = Some(kept.display().to_string());
            for b in &mut set.branches {
                b.status = if b.id == branch { BranchStatus::Kept } else { BranchStatus::Dropped };
            }
            Ok(())
        })?;
        info!(set = %set_id, branch, effects = permissions.len(), "fusion");
        Ok((set, permissions))
    }

    /// Abandon : toutes les branches sont supprimées, l'original n'a jamais été touché.
    pub fn discard_branches(&self, set_id: &str) -> Result<BranchSet, Status> {
        let set = lock(&self.branch_sets)?.get(set_id).cloned().ok_or_else(|| Status::not_found(format!("ensemble de branches inconnu : {set_id}")))?;
        if set.status == SetStatus::Exploring {
            stella_branches::remove(Path::new(&set.root)).map_err(branch_error)?;
        }
        self.update_set(set_id, |set| {
            if set.status == SetStatus::Exploring {
                set.status = SetStatus::Discarded;
                for b in &mut set.branches {
                    b.status = BranchStatus::Dropped;
                }
            }
            Ok(())
        })
        .map(|(s, _)| s)
    }

    /// Rembobinage d'une bifurcation ou d'une fusion.
    pub(crate) fn revert_branch_op(&self, inverse: &InverseOp) -> Result<(), String> {
        let set_id = inverse.args.get("set").ok_or("ensemble manquant")?;
        match inverse.op.as_str() {
            "branch_discard" => self.discard_branches(set_id).map(|_| ()).map_err(|e| e.message().to_string()),
            "branch_unmerge" => {
                let original = inverse.args.get("original").ok_or("dossier manquant")?;
                let kept = inverse.args.get("kept").ok_or("ancien état manquant")?;
                let name = Path::new(original).file_name().map(|n| n.to_os_string()).unwrap_or_default();
                let aside = Path::new(kept).parent().and_then(Path::parent).ok_or("dossier des branches introuvable")?.join(format!("fusion-annulee-{}", stella_journal::now_ms())).join(name);
                stella_branches::swap_back(Path::new(original), Path::new(kept), &aside).map_err(|e| e.to_string())?;
                let _ = self.update_set(set_id, |set| {
                    set.kept = None;
                    Ok(())
                });
                Ok(())
            }
            other => Err(format!("opération inconnue : {other}")),
        }
    }

    /// Contrôle d'une action d'agent dans une branche. `Some(réponse)` : l'action s'arrête là
    /// (refus, ou effet externe simulé) ; `None` : elle suit le circuit normal de l'arbitre.
    pub(crate) fn branch_gate(&self, action: &Action) -> Result<Option<pb::SubmitReply>, Status> {
        let Some(reference) = action.branch.as_deref() else { return Ok(None) };
        let (set_id, branch_id) = reference.split_once('/').ok_or_else(|| Status::invalid_argument("branche attendue sous la forme « ensemble/bN »"))?;
        let set = lock(&self.branch_sets)?.get(set_id).cloned();
        let refusal = |reason: String| -> Result<Option<pb::SubmitReply>, Status> {
            let decision = Decision::Deny { reason: reason.clone() };
            let action_id = lock(&self.journal)?.plan(action, &decision).map_err(internal)?;
            Ok(Some(pb::SubmitReply { action_id, decision: "deny".into(), status: "refused".into(), reason, ..Default::default() }))
        };
        let Some(set) = set else { return refusal(format!("branche inconnue : {reference}")) };
        let Some(branch) = set.branch(branch_id) else { return refusal(format!("branche inconnue : {reference}")) };
        if set.status != SetStatus::Exploring || !matches!(branch.status, BranchStatus::Exploring | BranchStatus::Done) {
            return refusal("cette branche est terminée (fusionnée, abandonnée ou en échec)".into());
        }
        // Dans une branche, on ne touche qu'à sa copie : jamais à l'original.
        let paths = action.target.path.iter().chain(action.args.values());
        if let Some(outside) = paths.into_iter().find(|p| stella_branches::is_within(p, &set.folder)) {
            return refusal(format!("{outside} est dans le dossier original : travaillez dans la copie de la branche ({})", branch.path));
        }
        if !action.external_effect {
            return Ok(None);
        }
        // Règle de sûreté : un effet externe dans une branche est simulé, jamais exécuté.
        let reason = format!("Simulé dans la branche {branch_id} : rejoué pour de vrai seulement après la fusion et votre accord.");
        let mut journal = lock(&self.journal)?;
        let action_id = journal.plan(action, &Decision::Ask { reason: reason.clone() }).map_err(internal)?;
        journal.record(&action_id, ActionStatus::Simulated, &reason).map_err(internal)?;
        drop(journal);
        self.update_set(set_id, |set| {
            if let Some(b) = set.branch_mut(branch_id) {
                b.simulated.push(action.clone());
            }
            Ok(())
        })?;
        Ok(Some(pb::SubmitReply { action_id, decision: "simulated".into(), status: "simulated".into(), reason, ..Default::default() }))
    }
}
