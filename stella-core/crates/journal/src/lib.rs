//! Journal des actions de Stella Constellation.
//!
//! SQLite en mode WAL, en ajout seul : une action est écrite avec son opération inverse AVANT
//! son exécution (statut « planned »). Chaque changement de statut est un nouvel événement ; rien
//! n'est jamais modifié ni effacé. Des déclencheurs SQLite refusent toute modification.
//! Le rembobinage renvoie les opérations inverses dans l'ordre contraire d'exécution.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use stella_types::{Action, ActionStatus, Decision, InverseOp, Policy};

/// Préfixe des valeurs chiffrées (les lignes plus anciennes, en clair, restent lisibles).
const SEALED: &str = "enc1:";

#[derive(Debug, thiserror::Error)]
pub enum JournalError {
    #[error("base du journal : {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("données du journal : {0}")]
    Json(#[from] serde_json::Error),
    #[error("action inconnue : {0}")]
    UnknownAction(String),
    #[error("statut invalide dans le journal : {0}")]
    BadStatus(String),
    #[error("déchiffrement impossible : clé différente ou données altérées")]
    Crypto,
}

pub type Result<T> = std::result::Result<T, JournalError>;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS actions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  at_ms INTEGER NOT NULL,
  agent TEXT NOT NULL,
  screen TEXT NOT NULL,
  action_json TEXT NOT NULL,
  inverse_json TEXT,
  reversible INTEGER NOT NULL,
  decision_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS action_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  action_id TEXT NOT NULL REFERENCES actions(id),
  at_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS action_events_action ON action_events (action_id, seq);
CREATE INDEX IF NOT EXISTS actions_at ON actions (at_ms);
CREATE TABLE IF NOT EXISTS ui_memory (
  app TEXT NOT NULL,
  intent_key TEXT NOT NULL,
  intent TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  learned_by TEXT NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (app, intent_key)
);
CREATE TABLE IF NOT EXISTS branch_sets (
  id TEXT PRIMARY KEY,
  set_json TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS policies (
  id TEXT PRIMARY KEY,
  policy_json TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS permissions (
  id TEXT PRIMARY KEY,
  action_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  reason TEXT NOT NULL,
  action_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  answered_ms INTEGER
);
CREATE TABLE IF NOT EXISTS thumbnails (
  action_id TEXT PRIMARY KEY,
  jpeg TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS actions_no_update BEFORE UPDATE ON actions
  BEGIN SELECT RAISE(ABORT, 'journal en ajout seul'); END;
CREATE TRIGGER IF NOT EXISTS actions_no_delete BEFORE DELETE ON actions
  BEGIN SELECT RAISE(ABORT, 'journal en ajout seul'); END;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON action_events
  BEGIN SELECT RAISE(ABORT, 'journal en ajout seul'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON action_events
  BEGIN SELECT RAISE(ABORT, 'journal en ajout seul'); END;
"#;

/// Une entrée du journal, avec son dernier statut.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub id: String,
    pub at_ms: i64,
    pub action: Action,
    pub inverse: Option<InverseOp>,
    pub decision: Decision,
    pub status: ActionStatus,
    pub detail: String,
}

/// Étape de rembobinage : l'opération inverse d'une action exécutée.
#[derive(Debug, Clone, PartialEq)]
pub struct RewindStep {
    pub action_id: String,
    pub agent: String,
    pub inverse: InverseOp,
}

pub struct Journal {
    db: Connection,
    cipher: Option<Aes256Gcm>,
}

/// Demande d'accord en attente (ou répondue) : une action que l'arbitre soumet à l'utilisateur.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct PermissionRequest {
    pub id: String,
    pub action_id: String,
    pub agent: String,
    pub created_ms: i64,
    pub reason: String,
    pub action: Action,
    pub status: String,
}

/// Chemin appris dans un logiciel : la suite d'éléments qui a réalisé une intention.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct UiMemory {
    pub app: String,
    pub intent: String,
    pub steps: serde_json::Value,
    pub hits: i64,
    pub learned_by: String,
}

/// Clé d'intention normalisée : minuscules, sans accents ni ponctuation, mots triés.
/// « Enregistrer le fichier » et « enregistrer fichier » donnent des clés proches.
pub fn intent_key(intent: &str) -> String {
    const STOP: &[&str] = &["le", "la", "les", "un", "une", "des", "de", "du", "d", "l", "au", "aux", "et", "a", "je", "j", "sur", "dans", "the", "a", "an", "to"];
    let folded: String = intent
        .to_lowercase()
        .chars()
        .map(|c| match c {
            'à' | 'â' | 'ä' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'î' | 'ï' => 'i',
            'ô' | 'ö' => 'o',
            'ù' | 'û' | 'ü' => 'u',
            'ç' => 'c',
            c if c.is_alphanumeric() => c,
            _ => ' ',
        })
        .collect();
    let mut words: Vec<&str> = folded.split_whitespace().filter(|w| !STOP.contains(w)).collect();
    words.sort_unstable();
    words.dedup();
    words.join(" ")
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl Journal {
    pub fn open(path: &Path) -> Result<Self> {
        Self::init(Connection::open(path)?, None)
    }

    /// Journal chiffré (AES-256-GCM) avec une clé de 32 octets.
    pub fn open_encrypted(path: &Path, key: &[u8; 32]) -> Result<Self> {
        Self::init(Connection::open(path)?, Some(key))
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?, None)
    }

    pub fn open_in_memory_encrypted(key: &[u8; 32]) -> Result<Self> {
        Self::init(Connection::open_in_memory()?, Some(key))
    }

    /// Chiffre une valeur (si une clé est configurée).
    fn seal(&self, plain: &str) -> Result<String> {
        let Some(cipher) = &self.cipher else { return Ok(plain.to_string()) };
        let nonce_bytes: [u8; 12] = rand::random();
        let sealed = cipher.encrypt(Nonce::from_slice(&nonce_bytes), plain.as_bytes()).map_err(|_| JournalError::Crypto)?;
        let mut out = nonce_bytes.to_vec();
        out.extend_from_slice(&sealed);
        Ok(format!("{SEALED}{}", base64::engine::general_purpose::STANDARD.encode(out)))
    }

    /// Déchiffre une valeur scellée ; une valeur en clair (ancienne) est rendue telle quelle.
    fn unseal(&self, stored: &str) -> Result<String> {
        let Some(rest) = stored.strip_prefix(SEALED) else { return Ok(stored.to_string()) };
        let cipher = self.cipher.as_ref().ok_or(JournalError::Crypto)?;
        let raw = base64::engine::general_purpose::STANDARD.decode(rest).map_err(|_| JournalError::Crypto)?;
        if raw.len() < 12 {
            return Err(JournalError::Crypto);
        }
        let plain = cipher.decrypt(Nonce::from_slice(&raw[..12]), &raw[12..]).map_err(|_| JournalError::Crypto)?;
        String::from_utf8(plain).map_err(|_| JournalError::Crypto)
    }

    fn init(db: Connection, key: Option<&[u8; 32]>) -> Result<Self> {
        let cipher = key.map(|k| Aes256Gcm::new_from_slice(k).expect("clé de 32 octets"));
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "NORMAL")?;
        db.pragma_update(None, "foreign_keys", "ON")?;
        db.execute_batch(SCHEMA)?;
        Ok(Self { db, cipher })
    }

    /// Enregistre l'action et son inverse avant l'exécution. Renvoie son identifiant.
    pub fn plan(&mut self, action: &Action, decision: &Decision) -> Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        let at = now_ms();
        let action_sealed = self.seal(&serde_json::to_string(action)?)?;
        let inverse_sealed = match &action.inverse {
            Some(i) => Some(self.seal(&serde_json::to_string(i)?)?),
            None => None,
        };
        let decision_sealed = self.seal(&serde_json::to_string(decision)?)?;
        let status = if matches!(decision, Decision::Allow { .. }) { ActionStatus::Planned } else { ActionStatus::Refused };
        let detail = match decision {
            Decision::Allow { .. } => String::new(),
            Decision::Ask { reason } | Decision::Deny { reason } => self.seal(reason)?,
        };
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO actions (id, at_ms, agent, screen, action_json, inverse_json, reversible, decision_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id,
                at,
                action.agent,
                action.screen,
                action_sealed,
                inverse_sealed,
                action.reversible,
                decision_sealed,
            ],
        )?;
        tx.execute(
            "INSERT INTO action_events (action_id, at_ms, status, detail) VALUES (?1, ?2, ?3, ?4)",
            params![id, at, status.as_str(), detail],
        )?;
        tx.commit()?;
        Ok(id)
    }

    /// Ajoute un changement de statut (exécutée, échouée, rembobinée).
    pub fn record(&mut self, action_id: &str, status: ActionStatus, detail: &str) -> Result<()> {
        let exists: Option<i64> = self.db.query_row("SELECT 1 FROM actions WHERE id = ?1", [action_id], |r| r.get(0)).optional()?;
        if exists.is_none() {
            return Err(JournalError::UnknownAction(action_id.to_string()));
        }
        self.db.execute(
            "INSERT INTO action_events (action_id, at_ms, status, detail) VALUES (?1, ?2, ?3, ?4)",
            params![action_id, now_ms(), status.as_str(), if detail.is_empty() { String::new() } else { self.seal(detail)? }],
        )?;
        Ok(())
    }

    /// Les dernières actions (les plus récentes d'abord), éventuellement pour un seul agent.
    pub fn list(&self, agent: Option<&str>, limit: usize) -> Result<Vec<Entry>> {
        let mut stmt = self.db.prepare(
            "SELECT a.id, a.at_ms, a.action_json, a.inverse_json, a.decision_json,
                    (SELECT status FROM action_events e WHERE e.action_id = a.id ORDER BY e.seq DESC LIMIT 1),
                    (SELECT detail FROM action_events e WHERE e.action_id = a.id ORDER BY e.seq DESC LIMIT 1)
             FROM actions a WHERE (?1 IS NULL OR a.agent = ?1) ORDER BY a.seq DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![agent, limit as i64], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?, r.get::<_, String>(6)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, at_ms, action, inverse, decision, status, detail) = row?;
            out.push(Entry {
                id,
                at_ms,
                action: serde_json::from_str(&self.unseal(&action)?)?,
                inverse: match inverse {
                    Some(i) => Some(serde_json::from_str(&self.unseal(&i)?)?),
                    None => None,
                },
                decision: serde_json::from_str(&self.unseal(&decision)?)?,
                status: ActionStatus::parse(&status).ok_or(JournalError::BadStatus(status))?,
                detail: self.unseal(&detail)?,
            });
        }
        Ok(out)
    }

    /// Enregistre (ou met à jour) le chemin qui a réalisé `intent` dans `app`.
    pub fn remember(&mut self, app: &str, intent: &str, steps: &serde_json::Value, agent: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO ui_memory (app, intent_key, intent, steps_json, hits, learned_by, updated_ms)
             VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)
             ON CONFLICT (app, intent_key) DO UPDATE SET steps_json = excluded.steps_json, intent = excluded.intent,
               learned_by = excluded.learned_by, updated_ms = excluded.updated_ms",
            params![app.to_lowercase(), intent_key(intent), intent, serde_json::to_string(steps)?, agent, now_ms()],
        )?;
        Ok(())
    }

    /// Chemin connu pour `intent` dans `app` : clé exacte, sinon la plus proche (mots communs).
    pub fn recall(&mut self, app: &str, intent: &str) -> Result<Option<UiMemory>> {
        let key = intent_key(intent);
        let wanted: std::collections::BTreeSet<&str> = key.split(' ').filter(|w| !w.is_empty()).collect();
        let mut stmt = self.db.prepare("SELECT intent_key, intent, steps_json, hits, learned_by FROM ui_memory WHERE app = ?1")?;
        let rows = stmt.query_map([app.to_lowercase()], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?, r.get::<_, String>(4)?)))?;
        let mut best: Option<(f64, String, String, String, i64, String)> = None;
        for row in rows {
            let (k, intent, steps, hits, by) = row?;
            let have: std::collections::BTreeSet<&str> = k.split(' ').filter(|w| !w.is_empty()).collect();
            let common = wanted.intersection(&have).count() as f64;
            let union = wanted.union(&have).count().max(1) as f64;
            let score = common / union;
            if score >= 0.6 && best.as_ref().map_or(true, |b| score > b.0) {
                best = Some((score, k, intent, steps, hits, by));
            }
        }
        drop(stmt);
        let Some((_, k, intent, steps, hits, by)) = best else { return Ok(None) };
        self.db.execute("UPDATE ui_memory SET hits = hits + 1 WHERE app = ?1 AND intent_key = ?2", params![app.to_lowercase(), k])?;
        Ok(Some(UiMemory { app: app.to_lowercase(), intent, steps: serde_json::from_str(&steps)?, hits: hits + 1, learned_by: by }))
    }

    // ── Règles de l'utilisateur (conservées entre deux démarrages) ──

    pub fn save_policy(&mut self, policy: &Policy) -> Result<()> {
        self.db.execute(
            "INSERT INTO policies (id, policy_json, updated_ms) VALUES (?1, ?2, ?3)
             ON CONFLICT (id) DO UPDATE SET policy_json = excluded.policy_json, updated_ms = excluded.updated_ms",
            params![policy.id, serde_json::to_string(policy)?, now_ms()],
        )?;
        Ok(())
    }

    pub fn delete_policy(&mut self, id: &str) -> Result<()> {
        self.db.execute("DELETE FROM policies WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn load_policies(&self) -> Result<Vec<Policy>> {
        let mut stmt = self.db.prepare("SELECT policy_json FROM policies ORDER BY updated_ms")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(serde_json::from_str(&row?)?);
        }
        Ok(out)
    }

    // ── Bureaux parallèles (phase 5) : consignes et effets simulés, chiffrés ──

    pub fn save_branch_set(&mut self, id: &str, set_json: &str) -> Result<()> {
        let sealed = self.seal(set_json)?;
        self.db.execute(
            "INSERT INTO branch_sets (id, set_json, updated_ms) VALUES (?1, ?2, ?3)
             ON CONFLICT (id) DO UPDATE SET set_json = excluded.set_json, updated_ms = excluded.updated_ms",
            params![id, sealed, now_ms()],
        )?;
        Ok(())
    }

    pub fn load_branch_sets(&self) -> Result<Vec<String>> {
        let mut stmt = self.db.prepare("SELECT set_json FROM branch_sets ORDER BY updated_ms")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(self.unseal(&row?)?);
        }
        Ok(out)
    }

    // ── Demandes d'accord ──

    pub fn open_permission(&mut self, action_id: &str, action: &Action, reason: &str) -> Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        let sealed = self.seal(&serde_json::to_string(action)?)?;
        self.db.execute(
            "INSERT INTO permissions (id, action_id, agent, created_ms, reason, action_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, action_id, action.agent, now_ms(), reason, sealed],
        )?;
        Ok(id)
    }

    fn permission_row(&self, r: &rusqlite::Row<'_>) -> rusqlite::Result<(String, String, String, i64, String, String, String)> {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))
    }

    pub fn permissions(&self, only_pending: bool) -> Result<Vec<PermissionRequest>> {
        let sql = if only_pending {
            "SELECT id, action_id, agent, created_ms, reason, action_json, status FROM permissions WHERE status = 'pending' ORDER BY created_ms"
        } else {
            "SELECT id, action_id, agent, created_ms, reason, action_json, status FROM permissions ORDER BY created_ms DESC LIMIT 100"
        };
        let mut stmt = self.db.prepare(sql)?;
        let rows = stmt.query_map([], |r| self.permission_row(r))?;
        let mut out = Vec::new();
        for row in rows {
            let (id, action_id, agent, created_ms, reason, action, status) = row?;
            out.push(PermissionRequest { id, action_id, agent, created_ms, reason, action: serde_json::from_str(&self.unseal(&action)?)?, status });
        }
        Ok(out)
    }

    /// Répond à une demande en attente ; renvoie la demande (ou None si déjà répondue).
    pub fn answer_permission(&mut self, id: &str, approve: bool) -> Result<Option<PermissionRequest>> {
        let changed = self.db.execute(
            "UPDATE permissions SET status = ?2, answered_ms = ?3 WHERE id = ?1 AND status = 'pending'",
            params![id, if approve { "approved" } else { "refused" }, now_ms()],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        Ok(self.permissions(false)?.into_iter().find(|p| p.id == id))
    }

    pub fn permission_status(&self, id: &str) -> Result<Option<String>> {
        Ok(self.db.query_row("SELECT status FROM permissions WHERE id = ?1", [id], |r| r.get(0)).optional()?)
    }

    // ── Petites images des actions (frise) ──

    pub fn save_thumbnail(&mut self, action_id: &str, jpeg: &[u8]) -> Result<()> {
        let encoded = base64::engine::general_purpose::STANDARD.encode(jpeg);
        let sealed = self.seal(&encoded)?;
        self.db.execute("INSERT OR REPLACE INTO thumbnails (action_id, jpeg) VALUES (?1, ?2)", params![action_id, sealed])?;
        Ok(())
    }

    pub fn thumbnail(&self, action_id: &str) -> Result<Option<Vec<u8>>> {
        let stored: Option<String> = self.db.query_row("SELECT jpeg FROM thumbnails WHERE action_id = ?1", [action_id], |r| r.get(0)).optional()?;
        match stored {
            Some(s) => Ok(Some(base64::engine::general_purpose::STANDARD.decode(self.unseal(&s)?).map_err(|_| JournalError::Crypto)?)),
            None => Ok(None),
        }
    }

    /// Opérations inverses des actions exécutées depuis `since_ms`, de la plus récente à la plus
    /// ancienne, pour un agent ou pour tous. Les actions non réversibles sont signalées à part.
    pub fn rewind_plan(&self, agent: Option<&str>, since_ms: i64) -> Result<(Vec<RewindStep>, Vec<String>)> {
        let mut steps = Vec::new();
        let mut irreversible = Vec::new();
        for entry in self.list(agent, usize::MAX >> 1)? {
            if entry.at_ms < since_ms || entry.status != ActionStatus::Executed {
                continue;
            }
            match (entry.action.reversible, entry.inverse) {
                (true, Some(inverse)) => steps.push(RewindStep { action_id: entry.id, agent: entry.action.agent, inverse }),
                _ => irreversible.push(entry.id),
            }
        }
        Ok((steps, irreversible))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use stella_types::{InjectionMethod, Level, Target};

    fn action(agent: &str, n: u32) -> Action {
        Action {
            agent: agent.into(),
            screen: "virt-1".into(),
            level: Level::Accessibility,
            target: Target { app: Some("notepad.exe".into()), ..Default::default() },
            op: "set_value".into(),
            args: [("value".to_string(), format!("texte {n}"))].into(),
            intent: format!("étape {n}"),
            reversible: true,
            inverse: Some(InverseOp { op: "set_value".into(), target: Target::default(), args: [("value".to_string(), format!("avant {n}"))].into() }),
            external_effect: false,
            approval_id: None,
            branch: None,
        }
    }

    const ALLOW: Decision = Decision::Allow { method: InjectionMethod::Semantic };

    #[test]
    fn l_inverse_est_enregistre_avant_l_execution() {
        let mut j = Journal::open_in_memory().unwrap();
        let id = j.plan(&action("nova", 1), &ALLOW).unwrap();
        let entry = &j.list(None, 10).unwrap()[0];
        assert_eq!(entry.id, id);
        assert_eq!(entry.status, ActionStatus::Planned);
        assert_eq!(entry.inverse.as_ref().unwrap().args["value"], "avant 1");
        j.record(&id, ActionStatus::Executed, "").unwrap();
        assert_eq!(j.list(None, 10).unwrap()[0].status, ActionStatus::Executed);
    }

    #[test]
    fn le_journal_refuse_toute_modification() {
        let mut j = Journal::open_in_memory().unwrap();
        j.plan(&action("nova", 1), &ALLOW).unwrap();
        assert!(j.db.execute("UPDATE actions SET agent = 'pirate'", []).is_err());
        assert!(j.db.execute("DELETE FROM action_events", []).is_err());
    }

    #[test]
    fn refus_journalise_avec_motif() {
        let mut j = Journal::open_in_memory().unwrap();
        j.plan(&action("nova", 1), &Decision::Deny { reason: "interdit".into() }).unwrap();
        let entry = &j.list(None, 1).unwrap()[0];
        assert_eq!(entry.status, ActionStatus::Refused);
        assert_eq!(entry.detail, "interdit");
    }

    #[test]
    fn rembobinage_dans_l_ordre_inverse_et_par_agent() {
        let mut j = Journal::open_in_memory().unwrap();
        for (agent, n) in [("nova", 1), ("orion", 2), ("nova", 3)] {
            let id = j.plan(&action(agent, n), &ALLOW).unwrap();
            j.record(&id, ActionStatus::Executed, "").unwrap();
        }
        let failed = j.plan(&action("nova", 4), &ALLOW).unwrap();
        j.record(&failed, ActionStatus::Failed, "boom").unwrap();
        let mut irreversible = action("nova", 5);
        irreversible.reversible = false;
        irreversible.inverse = None;
        let id = j.plan(&irreversible, &ALLOW).unwrap();
        j.record(&id, ActionStatus::Executed, "").unwrap();

        let (steps, irr) = j.rewind_plan(None, 0).unwrap();
        let values: Vec<_> = steps.iter().map(|s| s.inverse.args["value"].clone()).collect();
        assert_eq!(values, ["avant 3", "avant 2", "avant 1"]);
        assert_eq!(irr, [id]);
        let (nova, _) = j.rewind_plan(Some("nova"), 0).unwrap();
        assert_eq!(nova.len(), 2);
    }

    #[test]
    fn memoire_d_interface_partagee_entre_agents() {
        let mut j = Journal::open_in_memory().unwrap();
        let steps = serde_json::json!([{ "role": "menu_item", "name": "Fichier" }, { "role": "menu_item", "name": "Enregistrer sous" }]);
        j.remember("EXCEL.EXE", "Enregistrer le classeur sous un autre nom", &steps, "orion").unwrap();
        let found = j.recall("excel.exe", "enregistrer classeur sous autre nom").unwrap().expect("chemin retrouvé");
        assert_eq!(found.steps, steps);
        assert_eq!(found.learned_by, "orion");
        assert_eq!(found.hits, 1);
        assert!(j.recall("excel.exe", "imprimer").unwrap().is_none());
        assert!(j.recall("winword.exe", "enregistrer classeur sous autre nom").unwrap().is_none());
    }

    #[test]
    fn journal_chiffre_illisible_sans_la_cle() {
        let key = [7u8; 32];
        let mut j = Journal::open_in_memory_encrypted(&key).unwrap();
        let mut act = action("nova", 1);
        act.intent = "Remplir la fiche de paie de Fatou".into();
        let id = j.plan(&act, &ALLOW).unwrap();
        j.save_thumbnail(&id, b"\xff\xd8jpeg").unwrap();
        let raw: String = j.db.query_row("SELECT action_json FROM actions", [], |r| r.get(0)).unwrap();
        assert!(raw.starts_with(SEALED));
        assert!(!raw.contains("Fatou"));
        // Relu avec la bonne clé.
        assert_eq!(j.list(None, 1).unwrap()[0].action.intent, "Remplir la fiche de paie de Fatou");
        assert_eq!(j.thumbnail(&id).unwrap().unwrap(), b"\xff\xd8jpeg");
        // Mauvaise clé : refus explicite, aucune donnée en clair.
        j.cipher = Some(Aes256Gcm::new_from_slice(&[9u8; 32]).unwrap());
        assert!(matches!(j.list(None, 1), Err(JournalError::Crypto)));
    }

    #[test]
    fn regles_et_demandes_d_accord_conservees() {
        let mut j = Journal::open_in_memory_encrypted(&[1u8; 32]).unwrap();
        let rule = Policy { id: "photos".into(), scope: stella_types::PolicyScope::Folder("C:/Users/Fatou/Pictures".into()), level: stella_types::PolicyLevel::Deny };
        j.save_policy(&rule).unwrap();
        assert_eq!(j.load_policies().unwrap(), vec![rule]);
        j.delete_policy("photos").unwrap();
        assert!(j.load_policies().unwrap().is_empty());

        let act = action("lyra", 1);
        let id = j.open_permission("a1", &act, "effet externe").unwrap();
        assert_eq!(j.permissions(true).unwrap().len(), 1);
        let answered = j.answer_permission(&id, true).unwrap().unwrap();
        assert_eq!(answered.status, "approved");
        assert!(j.answer_permission(&id, false).unwrap().is_none(), "une seule réponse");
        assert!(j.permissions(true).unwrap().is_empty());
    }

    #[test]
    fn fichier_sur_disque_en_wal() {
        let dir = std::env::temp_dir().join(format!("stella-journal-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("journal.db");
        {
            let mut j = Journal::open(&path).unwrap();
            j.plan(&action("nova", 1), &ALLOW).unwrap();
            let mode: String = j.db.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
            assert_eq!(mode, "wal");
        }
        assert_eq!(Journal::open(&path).unwrap().list(None, 10).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
