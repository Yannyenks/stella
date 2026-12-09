//! Interfaces des pilotes de Stella Constellation, communes à Windows, macOS et Linux.
//!
//! Les pilotes n'ont aucune logique de décision : ils exécutent ce que l'arbitre a autorisé, avec
//! la méthode qu'il a choisie. Les implémentations réelles arrivent par phase (Windows en
//! phase 1) ; [`fake::FakeDrivers`] sert aux tests et au service tant qu'aucun pilote n'est branché.

use serde::{Deserialize, Serialize};
use stella_types::{Action, InjectionMethod, InverseOp};

pub mod fake;

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum DriverError {
    #[error("opération non prise en charge par ce pilote : {0}")]
    Unsupported(String),
    #[error("élément introuvable : {0}")]
    NotFound(String),
    #[error("l'application a refusé l'action : {0}")]
    Rejected(String),
    #[error("pilotes arrêtés (arrêt d'urgence)")]
    Halted,
    #[error("erreur du système : {0}")]
    System(String),
}

pub type DriverResult<T> = Result<T, DriverError>;

/// Résultat d'une injection, vérifiable après coup (principe : vérifier chaque action).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Outcome {
    /// État observé après l'action (valeur d'un champ, titre de fenêtre…), si le pilote le connaît.
    pub observed: Option<String>,
    /// Point de l'écran où l'action a eu lieu (pour afficher le curseur fantôme).
    #[serde(default)]
    pub point: Option<(i32, i32)>,
}

/// Injection d'entrées : sémantique, événement ciblé ou bail de focus.
pub trait InputDriver: Send + Sync {
    fn inject(&self, action: &Action, method: InjectionMethod) -> DriverResult<Outcome>;
    /// Exécute une opération inverse (rembobinage).
    fn revert(&self, inverse: &InverseOp) -> DriverResult<Outcome>;
    /// Lit l'état réel avant l'action et en déduit l'opération inverse exacte (par exemple la
    /// valeur actuelle d'un champ avant `set_value`). `None` : le pilote ne sait pas la déduire,
    /// l'inverse fourni par l'agent est conservé.
    fn capture_inverse(&self, _action: &Action) -> DriverResult<Option<InverseOp>> {
        Ok(None)
    }
    /// Coupe immédiatement toute injection en cours ou à venir (arrêt d'urgence).
    fn halt(&self);
    /// Autorise de nouveau les injections après un arrêt d'urgence.
    fn resume(&self);
}

/// Nœud d'accessibilité réduit (format compact envoyé aux modèles).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessibleNode {
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    /// Position à l'écran (x, y, largeur, hauteur).
    pub bounds: Option<(i32, i32, i32, i32)>,
    pub children: Vec<AccessibleNode>,
}

/// Lecture de l'arbre d'accessibilité (UIA, AX, AT-SPI).
pub trait AccessibilityDriver: Send + Sync {
    fn tree(&self, window: u64, max_depth: u32) -> DriverResult<AccessibleNode>;
    /// Fenêtres de premier niveau visibles (perception, lecture seule).
    fn windows(&self) -> DriverResult<Vec<WindowInfo>>;
    /// Vue la moins coûteuse d'une fenêtre (routeur de perception) : API de l'application,
    /// puis arbre d'accessibilité, puis image en dernier recours.
    fn perceive(&self, window: u64, hints: &std::collections::BTreeMap<String, String>) -> DriverResult<Perception> {
        let _ = hints;
        let tree = self.tree(window, 10)?;
        Ok(Perception::from_tree(&tree))
    }
}

/// Élément perçu, numéroté pour que le modèle puisse le désigner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PerceivedElement {
    pub index: usize,
    pub role: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

/// Résultat du routeur de perception.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Perception {
    /// « api », « accessibility » ou « vision ».
    pub level: String,
    pub elements: Vec<PerceivedElement>,
    /// Image (JPEG) seulement au niveau « vision ».
    #[serde(skip)]
    pub image: Vec<u8>,
    /// Vision : quadrillage numéroté (case → x, y, largeur, hauteur à l'écran).
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub grid: Vec<(usize, i32, i32, i32, i32)>,
}

const USEFUL_ROLES: &[&str] = &[
    "button", "edit", "document", "checkbox", "combobox", "list_item", "menu_item", "hyperlink", "tab_item", "text", "data_item",
];

impl Perception {
    /// Arbre d'accessibilité réduit aux éléments utiles (nommés ou porteurs d'une valeur).
    pub fn from_tree(tree: &AccessibleNode) -> Self {
        fn walk(node: &AccessibleNode, out: &mut Vec<PerceivedElement>) {
            if out.len() >= 300 {
                return;
            }
            let has_text = !node.name.trim().is_empty() || node.value.as_deref().is_some_and(|v| !v.is_empty());
            if has_text && USEFUL_ROLES.contains(&node.role.as_str()) {
                out.push(PerceivedElement {
                    index: out.len() + 1,
                    role: node.role.clone(),
                    name: node.name.clone(),
                    value: node.value.clone().map(|v| v.chars().take(200).collect()),
                });
            }
            for child in &node.children {
                walk(child, out);
            }
        }
        let mut elements = Vec::new();
        walk(tree, &mut elements);
        Perception { level: "accessibility".into(), elements, ..Default::default() }
    }

    /// Assez d'éléments pour agir sans image ?
    pub fn is_usable(&self) -> bool {
        self.elements.len() >= 2
    }
}

/// Description d'un écran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenInfo {
    pub id: String,
    /// « real », « virtual » ou « isolated ».
    pub kind: String,
    pub width: u32,
    pub height: u32,
}

/// Écrans invisibles créés à la demande (IddCx, CGVirtualDisplay, compositeur headless).
pub trait DisplayDriver: Send + Sync {
    fn list(&self) -> DriverResult<Vec<ScreenInfo>>;
    fn create_virtual(&self, width: u32, height: u32) -> DriverResult<ScreenInfo>;
    /// Détruit l'écran ; ses fenêtres reviennent sur l'écran réel.
    fn destroy(&self, screen_id: &str) -> DriverResult<()>;
    /// Place une fenêtre sur un écran (« real » : retour à sa position d'origine).
    fn move_window(&self, _window: u64, _screen_id: &str) -> DriverResult<()> {
        Err(DriverError::Unsupported("déplacement de fenêtre".into()))
    }
    /// Écran actuel d'une fenêtre (« real » par défaut).
    fn screen_of(&self, _window: u64) -> String {
        "real".into()
    }
}

/// Image capturée (JPEG ou PNG encodé).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub screen_id: String,
    pub width: u32,
    pub height: u32,
    pub mime: &'static str,
    pub data: Vec<u8>,
    /// Faux si l'écran n'a pas changé depuis la capture précédente (capture sur changement).
    pub changed: bool,
}

pub trait CaptureDriver: Send + Sync {
    fn capture(&self, screen_id: &str) -> DriverResult<Frame>;
    /// Image d'une fenêtre (même cachée ou hors de l'écran), réduite à `max_width` pixels.
    /// `changed` est faux si l'image est identique à la précédente capture de cette fenêtre.
    fn capture_window(&self, _window: u64, _max_width: u32) -> DriverResult<Frame> {
        Err(DriverError::Unsupported("capture de fenêtre".into()))
    }
}

/// Instantanés copie-sur-écriture de l'espace de travail d'une tâche (bureaux parallèles).
pub trait SnapshotDriver: Send + Sync {
    /// Clone un fichier en copie-sur-écriture (blocs ReFS, clonefile APFS, reflink Btrfs).
    /// `Ok(false)` : le volume ne le permet pas, l'appelant copie le fichier.
    fn clone_file(&self, src: &std::path::Path, dst: &std::path::Path) -> DriverResult<bool>;
    /// Octets libres sur le volume qui contient `path` (`None` : inconnu).
    fn free_space(&self, path: &std::path::Path) -> Option<u64>;
}

/// Ce que la plateforme observe de l'humain (entrées réelles, hors injections).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HumanSnapshot {
    /// Millisecondes depuis la dernière entrée réelle de souris ou de clavier.
    pub idle_ms: u64,
    pub focused_window: Option<u64>,
    pub focused_app: Option<String>,
}

/// Source des gestes humains (crochets bas niveau sous Windows, CGEventTap, libinput…).
pub trait HumanSource: Send + Sync {
    fn snapshot(&self) -> HumanSnapshot;
}

/// Fenêtre de premier niveau visible.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowInfo {
    pub window: u64,
    pub title: String,
    pub app: String,
    pub pid: u32,
}

/// Coffre des secrets (Gestionnaire d'identifiants Windows, Trousseau, libsecret). Les secrets
/// ne sortent jamais de stella-core : `get` ne sert qu'à les saisir dans un champ.
pub trait VaultDriver: Send + Sync {
    fn names(&self) -> DriverResult<Vec<String>>;
    fn put(&self, name: &str, secret: &str) -> DriverResult<()>;
    fn get(&self, name: &str) -> DriverResult<String>;
    fn delete(&self, name: &str) -> DriverResult<()>;
}

/// L'ensemble des pilotes d'une plateforme.
pub struct Drivers {
    pub input: Box<dyn InputDriver>,
    pub accessibility: Box<dyn AccessibilityDriver>,
    pub display: Box<dyn DisplayDriver>,
    pub capture: Box<dyn CaptureDriver>,
    pub snapshot: Box<dyn SnapshotDriver>,
    /// Absent avec les pilotes factices : l'état humain vient alors de ReportHuman.
    pub human: Option<Box<dyn HumanSource>>,
    /// Coffre des secrets (absent : la saisie par référence est refusée).
    pub vault: Option<Box<dyn VaultDriver>>,
}
