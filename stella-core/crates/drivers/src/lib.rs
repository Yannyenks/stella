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
}

/// Injection d'entrées : sémantique, événement ciblé ou bail de focus.
pub trait InputDriver: Send + Sync {
    fn inject(&self, action: &Action, method: InjectionMethod) -> DriverResult<Outcome>;
    /// Exécute une opération inverse (rembobinage).
    fn revert(&self, inverse: &InverseOp) -> DriverResult<Outcome>;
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
    fn destroy(&self, screen_id: &str) -> DriverResult<()>;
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
}

/// Instantanés copie-sur-écriture de l'espace de travail d'une tâche (bureaux parallèles).
pub trait SnapshotDriver: Send + Sync {
    /// Clone le dossier et renvoie le chemin du clone.
    fn snapshot(&self, folder: &str) -> DriverResult<String>;
    /// Remplace atomiquement `folder` par `clone`.
    fn promote(&self, clone: &str, folder: &str) -> DriverResult<()>;
    fn discard(&self, clone: &str) -> DriverResult<()>;
}

/// L'ensemble des pilotes d'une plateforme.
pub struct Drivers {
    pub input: Box<dyn InputDriver>,
    pub accessibility: Box<dyn AccessibilityDriver>,
    pub display: Box<dyn DisplayDriver>,
    pub capture: Box<dyn CaptureDriver>,
    pub snapshot: Box<dyn SnapshotDriver>,
}
