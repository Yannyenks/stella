//! Suivi des gestes réels de l'utilisateur par crochets bas niveau (WH_MOUSE_LL, WH_KEYBOARD_LL).
//!
//! Les entrées marquées « injectées » (LLMHF_INJECTED, LLKHF_INJECTED) sont ignorées : ce sont
//! celles de Stella ou d'un autre programme, pas de l'humain. Les crochets ne bloquent ni ne
//! modifient jamais une entrée : ils l'observent et passent la main aussitôt.
//!
//! Arrêt d'urgence : Ctrl+Alt+Échap, ou souris secouée (au moins 4 changements de direction
//! horizontale amples en moins de 700 ms).

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use stella_drivers::{HumanSnapshot, HumanSource};
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_BACK, VK_CONTROL, VK_D, VK_ESCAPE, VK_MENU, VK_RETURN};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetForegroundWindow, GetMessageW, SetWindowsHookExW, TranslateMessage, HHOOK, KBDLLHOOKSTRUCT,
    LLKHF_INJECTED, LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_MOUSEMOVE, WM_SYSKEYDOWN,
};

use crate::util::{hwnd_value, process_exe, window_pid};

// Secouer volontairement la souris (6 allers-retours amples en une seconde) arrête tout ; un
// déplacement normal vers un bouton ne doit jamais le faire : l'utilisateur travaille en parallèle.
const SHAKE_WINDOW: Duration = Duration::from_millis(1000);
const SHAKE_REVERSALS: usize = 6;
const SHAKE_MIN_TRAVEL: i32 = 140;

type EmergencyFn = Arc<dyn Fn(&'static str) + Send + Sync>;

struct Shared {
    started: Instant,
    /// Millisecondes (depuis `started`) de la dernière entrée humaine ; 0 = aucune encore.
    last_input_ms: AtomicU64,
    shake: Mutex<ShakeState>,
    on_emergency: EmergencyFn,
}

#[derive(Default)]
struct ShakeState {
    last_x: Option<i32>,
    direction: i32,
    travel: i32,
    reversals: VecDeque<Instant>,
    last_fired: Option<Instant>,
}

static SHARED: OnceLock<Arc<Shared>> = OnceLock::new();

/// Moniteur des gestes humains. Un seul par processus (les crochets sont globaux).
#[derive(Clone)]
pub struct HumanMonitor {
    shared: Arc<Shared>,
}

impl HumanMonitor {
    pub fn start(on_emergency: EmergencyFn) -> std::io::Result<Self> {
        let shared = Arc::new(Shared {
            started: Instant::now(),
            last_input_ms: AtomicU64::new(0),
            shake: Mutex::new(ShakeState::default()),
            on_emergency,
        });
        if SHARED.set(shared.clone()).is_err() {
            return Err(std::io::Error::other("le moniteur des gestes humains est déjà démarré"));
        }
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        std::thread::Builder::new().name("stella-crochets".into()).spawn(move || unsafe {
            let module = GetModuleHandleW(None).unwrap_or_default();
            let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), module, 0);
            let keyboard = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), module, 0);
            let ok = mouse.is_ok() && keyboard.is_ok();
            let _ = ready_tx.send(ok);
            if !ok {
                return;
            }
            // Boucle de messages : indispensable pour que Windows appelle les crochets.
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        })?;
        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(true) => Ok(Self { shared }),
            _ => Err(std::io::Error::other("installation des crochets d'entrée impossible")),
        }
    }

    pub fn idle(&self) -> Duration {
        let last = self.shared.last_input_ms.load(Ordering::Relaxed);
        if last == 0 {
            return Duration::MAX;
        }
        self.shared.started.elapsed().saturating_sub(Duration::from_millis(last))
    }
}

impl HumanSource for HumanMonitor {
    fn snapshot(&self) -> HumanSnapshot {
        let fg = unsafe { GetForegroundWindow() };
        let focused = (!fg.0.is_null()).then(|| hwnd_value(fg));
        HumanSnapshot {
            idle_ms: self.idle().as_millis().min(u64::MAX as u128) as u64,
            focused_window: focused,
            focused_app: focused.and_then(|_| process_exe(window_pid(fg))),
        }
    }
}

fn touch(shared: &Shared) {
    let ms = shared.started.elapsed().as_millis() as u64;
    shared.last_input_ms.store(ms.max(1), Ordering::Relaxed);
}

fn shake(shared: &Shared, x: i32) {
    let Ok(mut s) = shared.shake.try_lock() else { return };
    let now = Instant::now();
    if let Some(last) = s.last_x {
        let dx = x - last;
        if dx != 0 {
            let dir = dx.signum();
            if dir == s.direction {
                s.travel += dx.abs();
            } else {
                if s.travel >= SHAKE_MIN_TRAVEL {
                    s.reversals.push_back(now);
                }
                s.direction = dir;
                s.travel = dx.abs();
            }
        }
    }
    s.last_x = Some(x);
    while s.reversals.front().is_some_and(|t| now.duration_since(*t) > SHAKE_WINDOW) {
        s.reversals.pop_front();
    }
    let cooled = s.last_fired.map_or(true, |t| now.duration_since(t) > Duration::from_secs(2));
    if s.reversals.len() >= SHAKE_REVERSALS && cooled {
        s.reversals.clear();
        s.last_fired = Some(now);
        drop(s);
        (shared.on_emergency)("mouse_shake");
    }
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        if let Some(shared) = SHARED.get() {
            let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            if info.flags & LLMHF_INJECTED == 0 {
                touch(shared);
                if wparam.0 as u32 == WM_MOUSEMOVE {
                    shake(shared, info.pt.x);
                }
            }
        }
    }
    CallNextHookEx(HHOOK::default(), code, wparam, lparam)
}

unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        if let Some(shared) = SHARED.get() {
            let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            if (info.flags & LLKHF_INJECTED).0 == 0 {
                touch(shared);
                let down = matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
                let key = info.vkCode;
                if down && (key == VK_ESCAPE.0 as u32 || key == VK_RETURN.0 as u32 || key == VK_BACK.0 as u32 || key == VK_D.0 as u32) {
                    let ctrl = GetAsyncKeyState(VK_CONTROL.0 as i32) as u16 & 0x8000 != 0;
                    let alt = GetAsyncKeyState(VK_MENU.0 as i32) as u16 & 0x8000 != 0;
                    if ctrl && alt {
                        // Ctrl+Alt+Échap : arrêt d'urgence. Ctrl+Alt+Entrée / Ctrl+Alt+Retour arrière :
                        // autoriser / refuser la validation affichée, sans toucher à la souris. Ces
                        // touches sont gardées par STELLA : elles n'atteignent pas l'application active.
                        // Ctrl+Alt+D : donner / reprendre le mode direct.
                        let source = if key == VK_ESCAPE.0 as u32 {
                            "keyboard"
                        } else if key == VK_RETURN.0 as u32 {
                            "approve"
                        } else if key == VK_D.0 as u32 {
                            "direct"
                        } else {
                            "refuse"
                        };
                        (shared.on_emergency)(source);
                        if source != "keyboard" {
                            return LRESULT(1);
                        }
                    }
                }
            }
        }
    }
    CallNextHookEx(HHOOK::default(), code, wparam, lparam)
}
