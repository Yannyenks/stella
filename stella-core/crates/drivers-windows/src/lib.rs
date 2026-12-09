//! Pilotes Windows de Stella Constellation.
//!
//! - [`uia`] : action sémantique et lecture par UI Automation (aucun focus, aucun curseur) ;
//! - [`input`] : événements ciblés (PostMessage vers une fenêtre) et bail de focus (SendInput,
//!   300 ms au plus, curseur et fenêtre au premier plan restaurés) ;
//! - [`human`] : crochets bas niveau qui suivent les gestes réels de l'utilisateur (les entrées
//!   injectées, par Stella ou un autre programme, sont ignorées), l'arrêt d'urgence au clavier
//!   (Ctrl+Alt+Échap) et la souris secouée.

/// Navigateurs Chromium par CDP (portable : aucun appel Win32).
pub mod cdp;
#[cfg(windows)]
pub mod capture;
#[cfg(windows)]
pub mod display;
#[cfg(windows)]
pub mod human;
#[cfg(windows)]
pub mod input;
#[cfg(windows)]
pub mod office;
#[cfg(windows)]
pub mod perception;
#[cfg(windows)]
pub mod secure;
#[cfg(windows)]
pub mod snapshot;
#[cfg(windows)]
pub mod uia;
#[cfg(windows)]
mod util;

#[cfg(windows)]
pub use human::HumanMonitor;

/// Construit l'ensemble des pilotes Windows. `on_emergency` reçoit la source de l'arrêt
/// (« keyboard » ou « mouse_shake ») depuis le fil des crochets : il doit rendre la main vite.
#[cfg(windows)]
pub fn windows_drivers(on_emergency: std::sync::Arc<dyn Fn(&'static str) + Send + Sync>) -> std::io::Result<stella_drivers::Drivers> {
    let monitor = HumanMonitor::start(on_emergency)?;
    let input = input::WindowsInput::new(monitor.clone());
    Ok(stella_drivers::Drivers {
        input: Box::new(input),
        accessibility: Box::new(uia::WindowsAccessibility::default()),
        // Écrans invisibles logiciels et capture par fenêtre (phase 2, étape A).
        display: Box::new(display::SoftwareDisplays::default()),
        capture: Box::new(capture::WindowsCapture::default()),
        // Branches : clonage par blocs ReFS, sinon copie (phase 5).
        snapshot: Box::new(snapshot::WindowsSnapshot),
        human: Some(Box::new(monitor)),
        vault: Some(Box::new(secure::WindowsVault)),
    })
}
