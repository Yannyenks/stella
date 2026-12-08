//! Écrans invisibles logiciels (étape A de la phase 2, sans pilote) : chaque « écran » est une
//! zone hors de la surface visible du bureau. Les fenêtres d'un agent y sont déplacées ; elles
//! continuent d'être dessinées et capturées, et les pilotes sémantiques y agissent sans souris.
//! « Téléporter » une fenêtre vers l'écran réel la remet exactement à sa position d'origine.
//! Les vrais écrans virtuels (pilote IddCx) remplaceront ces zones à l'étape B.

use std::collections::HashMap;
use std::sync::Mutex;

use stella_drivers::{DisplayDriver, DriverError, DriverResult, ScreenInfo};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::util::hwnd;

#[derive(Default)]
struct State {
    screens: Vec<ScreenInfo>,
    /// fenêtre → (écran, position d'origine sur l'écran réel)
    placed: HashMap<u64, (String, RECT)>,
    next: u32,
}

#[derive(Default)]
pub struct SoftwareDisplays {
    state: Mutex<State>,
}

fn real_screen() -> ScreenInfo {
    let (w, h) = unsafe { (GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)) };
    ScreenInfo { id: "real".into(), kind: "real".into(), width: w.max(0) as u32, height: h.max(0) as u32 }
}

/// Origine de la zone d'un écran invisible : à droite de tous les moniteurs, avec une marge.
fn origin(index: u32) -> (i32, i32) {
    let (x, y, w) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN)) };
    (x + w + 400 + index as i32 * 4200, y)
}

fn set_pos(h: HWND, x: i32, y: i32) -> DriverResult<()> {
    unsafe { SetWindowPos(h, None, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE) }
        .map_err(|e| DriverError::Rejected(format!("déplacement refusé : {}", e.message())))
}

impl DisplayDriver for SoftwareDisplays {
    fn list(&self) -> DriverResult<Vec<ScreenInfo>> {
        let state = self.state.lock().map_err(|_| DriverError::System("verrou".into()))?;
        let mut list = vec![real_screen()];
        list.extend(state.screens.iter().cloned());
        Ok(list)
    }

    fn create_virtual(&self, width: u32, height: u32) -> DriverResult<ScreenInfo> {
        let mut state = self.state.lock().map_err(|_| DriverError::System("verrou".into()))?;
        state.next += 1;
        let info = ScreenInfo { id: format!("virt-{}", state.next), kind: "virtual".into(), width, height };
        state.screens.push(info.clone());
        Ok(info)
    }

    fn destroy(&self, screen_id: &str) -> DriverResult<()> {
        let windows: Vec<u64> = {
            let state = self.state.lock().map_err(|_| DriverError::System("verrou".into()))?;
            if !state.screens.iter().any(|s| s.id == screen_id) {
                return Err(DriverError::NotFound(format!("écran {screen_id}")));
            }
            state.placed.iter().filter(|(_, (s, _))| s == screen_id).map(|(w, _)| *w).collect()
        };
        for window in windows {
            // Une fenêtre fermée entre-temps n'empêche pas la destruction de l'écran.
            let _ = self.move_window(window, "real");
        }
        let mut state = self.state.lock().map_err(|_| DriverError::System("verrou".into()))?;
        state.screens.retain(|s| s.id != screen_id);
        Ok(())
    }

    fn move_window(&self, window: u64, screen_id: &str) -> DriverResult<()> {
        let h = hwnd(window);
        if !unsafe { IsWindow(h) }.as_bool() {
            return Err(DriverError::NotFound(format!("fenêtre {window}")));
        }
        let mut state = self.state.lock().map_err(|_| DriverError::System("verrou".into()))?;
        if screen_id == "real" {
            if let Some((_, rect)) = state.placed.remove(&window) {
                set_pos(h, rect.left, rect.top)?;
            }
            return Ok(());
        }
        let index = state.screens.iter().position(|s| s.id == screen_id).ok_or_else(|| DriverError::NotFound(format!("écran {screen_id}")))?;
        if !state.placed.contains_key(&window) {
            let mut rect = RECT::default();
            unsafe {
                // Une fenêtre agrandie ou réduite ne se déplace pas : on la restaure d'abord.
                if IsIconic(h).as_bool() || IsZoomed(h).as_bool() {
                    let _ = ShowWindow(h, SW_RESTORE);
                }
                GetWindowRect(h, &mut rect).map_err(|e| DriverError::System(e.message().to_string()))?;
            }
            state.placed.insert(window, (screen_id.to_string(), rect));
        } else if let Some(entry) = state.placed.get_mut(&window) {
            entry.0 = screen_id.to_string();
        }
        let (x, y) = origin(index as u32);
        let offset = state.placed.values().filter(|(s, _)| s == screen_id).count() as i32 - 1;
        set_pos(h, x + offset * 40, y + offset * 40)
    }

    fn screen_of(&self, window: u64) -> String {
        self.state.lock().ok().and_then(|s| s.placed.get(&window).map(|(id, _)| id.clone())).unwrap_or_else(|| "real".into())
    }
}
