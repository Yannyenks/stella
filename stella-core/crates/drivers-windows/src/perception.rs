//! Routeur de perception Windows : le moyen le moins coûteux de « voir » une fenêtre.
//!
//! 1. API de l'application : Excel (cellules par COM), navigateur piloté (éléments par CDP) ;
//! 2. arbre d'accessibilité (UI Automation), réduit aux éléments utiles ;
//! 3. vision en dernier recours : image de la fenêtre et quadrillage numéroté (3 × 4 cases) pour
//!    que le modèle désigne une zone. Le contenu perçu est une donnée, jamais une consigne.

use std::collections::BTreeMap;

use stella_drivers::{AccessibilityDriver, CaptureDriver, DriverResult, PerceivedElement, Perception};
use windows::Win32::Foundation::RECT;
use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

use crate::util::{hwnd, process_exe, window_pid, window_title};

/// Excel : cellules non vides de la feuille active du classeur de cette fenêtre.
fn excel(window: u64) -> Option<Perception> {
    let title = window_title(hwnd(window));
    let book = title.split(" - ").next()?.trim().to_string();
    let cells = crate::office::used_cells(&book, 300).ok()?;
    let elements = cells
        .into_iter()
        .enumerate()
        .map(|(i, (address, text))| PerceivedElement { index: i + 1, role: "cell".into(), name: address, value: Some(text) })
        .collect();
    Some(Perception { level: "api".into(), elements, ..Default::default() })
}

/// Navigateur piloté : éléments interactifs et titres de la page (CDP).
fn browser(hints: &BTreeMap<String, String>) -> Option<Perception> {
    hints.get("cdp_port")?;
    let target = stella_types::Target { path: hints.get("page").cloned(), ..Default::default() };
    let list = crate::cdp::elements(&target, hints).ok()?;
    let elements = list
        .into_iter()
        .enumerate()
        .map(|(i, (role, name, value))| PerceivedElement { index: i + 1, role, name, value })
        .collect();
    Some(Perception { level: "api".into(), elements, ..Default::default() })
}

fn vision(window: u64, capture: &dyn CaptureDriver) -> DriverResult<Perception> {
    let frame = capture.capture_window(window, 1280)?;
    let mut r = RECT::default();
    unsafe {
        let _ = GetWindowRect(hwnd(window), &mut r);
    }
    let (w, h) = ((r.right - r.left) / 4, (r.bottom - r.top) / 3);
    let mut grid = Vec::new();
    for row in 0..3 {
        for col in 0..4 {
            grid.push((row * 4 + col + 1, r.left + col as i32 * w, r.top + row as i32 * h, w, h));
        }
    }
    Ok(Perception { level: "vision".into(), elements: Vec::new(), image: frame.data, grid })
}

/// Perception d'une fenêtre, du moins coûteux au plus coûteux.
pub fn perceive(accessibility: &dyn AccessibilityDriver, capture: &dyn CaptureDriver, window: u64, hints: &BTreeMap<String, String>) -> DriverResult<Perception> {
    let app = process_exe(window_pid(hwnd(window))).unwrap_or_default();
    if hints.get("force").map(String::as_str) != Some("vision") {
        if app == "excel.exe" {
            if let Some(p) = excel(window).filter(|p| !p.elements.is_empty()) {
                return Ok(p);
            }
        }
        if matches!(app.as_str(), "chrome.exe" | "msedge.exe") {
            if let Some(p) = browser(hints).filter(Perception::is_usable) {
                return Ok(p);
            }
        }
        let tree = accessibility.tree(window, 10)?;
        let p = Perception::from_tree(&tree);
        if p.is_usable() {
            return Ok(p);
        }
    }
    // Capture forcée ou application sans accessibilité : image (la capture sur changement
    // renvoie une image vide si rien n'a bougé depuis la dernière fois).
    vision(window, capture)
}
