//! Injection Windows selon la méthode choisie par l'arbitre.
//!
//! - Sémantique : UI Automation ([`crate::uia`]).
//! - Ciblée : PostMessage vers la fenêtre (ou son contrôle natif) : ni curseur global, ni focus.
//! - Bail de focus : SendInput pendant 300 ms au plus, seulement si l'humain est inactif depuis
//!   2 s ; abandon immédiat s'il touche sa souris ou son clavier ; curseur et fenêtre au premier
//!   plan restaurés à l'identique.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use stella_drivers::{DriverError, DriverResult, InputDriver, Outcome};
use stella_types::{Action, InjectionMethod, InverseOp, Target};
use tracing::debug;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::human::HumanMonitor;
use crate::uia;
use crate::util::hwnd;

pub const LEASE_MAX: Duration = Duration::from_millis(300);
pub const LEASE_IDLE: Duration = Duration::from_secs(2);

pub struct WindowsInput {
    halted: AtomicBool,
    human: HumanMonitor,
}

impl WindowsInput {
    pub fn new(human: HumanMonitor) -> Self {
        Self { halted: AtomicBool::new(false), human }
    }

    fn check(&self) -> DriverResult<()> {
        if self.halted.load(Ordering::SeqCst) {
            Err(DriverError::Halted)
        } else {
            Ok(())
        }
    }
}

fn makelparam(x: i32, y: i32) -> LPARAM {
    LPARAM(((y as u16 as u32) << 16 | x as u16 as u32) as isize)
}

/// Fenêtre native qui reçoit les messages : celle de l'élément visé si elle existe, sinon la
/// fenêtre de premier niveau. Renvoie aussi le centre de l'élément à l'écran.
fn message_target(target: &Target) -> DriverResult<(HWND, Option<(i32, i32)>)> {
    let top = hwnd(target.window.ok_or_else(|| DriverError::NotFound("fenêtre non précisée (target.window)".into()))?);
    if target.name.is_none() && target.role.is_none() {
        return Ok((top, None));
    }
    let auto = uia::automation()?;
    let element = uia::find(&auto, target)?;
    let native = unsafe { element.CurrentNativeWindowHandle() }.ok().filter(|h| !h.0.is_null());
    Ok((native.unwrap_or(top), uia::center(&element)))
}

fn point_arg(args: &BTreeMap<String, String>) -> Option<(i32, i32)> {
    Some((args.get("x")?.parse().ok()?, args.get("y")?.parse().ok()?))
}

fn post(h: HWND, msg: u32, w: usize, l: LPARAM) -> DriverResult<()> {
    unsafe { PostMessageW(h, msg, WPARAM(w), l) }.map_err(|e| DriverError::Rejected(e.message().to_string()))
}

fn targeted(action: &Action) -> DriverResult<Outcome> {
    let (h, center) = message_target(&action.target)?;
    // Point écran : argument explicite (coordonnées écran) ou centre de l'élément.
    let screen = point_arg(&action.args).or(center);
    match action.op.as_str() {
        "click" | "double_click" | "right_click" => {
            let (sx, sy) = screen.ok_or_else(|| DriverError::NotFound("point du clic inconnu (x, y ou élément)".into()))?;
            let mut p = POINT { x: sx, y: sy };
            unsafe {
                let _ = ScreenToClient(h, &mut p);
            }
            let l = makelparam(p.x, p.y);
            let (down, up, mk) = if action.op == "right_click" {
                (WM_RBUTTONDOWN, WM_RBUTTONUP, 0x0002usize /* MK_RBUTTON */)
            } else {
                (WM_LBUTTONDOWN, WM_LBUTTONUP, 0x0001usize /* MK_LBUTTON */)
            };
            post(h, WM_MOUSEMOVE, 0, l)?;
            post(h, down, mk, l)?;
            post(h, up, 0, l)?;
            if action.op == "double_click" {
                post(h, WM_LBUTTONDBLCLK, mk, l)?;
                post(h, up, 0, l)?;
            }
            Ok(Outcome { observed: None, point: Some((sx, sy)) })
        }
        "type" => {
            let text = action.args.get("text").or_else(|| action.args.get("value")).cloned().unwrap_or_default();
            for unit in text.encode_utf16() {
                post(h, WM_CHAR, unit as usize, LPARAM(1))?;
            }
            Ok(Outcome { observed: None, point: screen })
        }
        "key" => {
            let vk: u16 = action.args.get("vk").and_then(|v| v.parse().ok()).ok_or_else(|| DriverError::Unsupported("code de touche (vk) manquant".into()))?;
            post(h, WM_KEYDOWN, vk as usize, LPARAM(1))?;
            post(h, WM_KEYUP, vk as usize, LPARAM(0xC000_0001u32 as isize))?;
            Ok(Outcome { observed: None, point: screen })
        }
        other => Err(DriverError::Unsupported(format!("événement ciblé inconnu : {other}"))),
    }
}

fn mouse(flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dwFlags: flags, ..Default::default() } } }
}

fn key_unicode(unit: u16, up: bool) -> INPUT {
    let flags = if up { KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } else { KEYEVENTF_UNICODE };
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wScan: unit, dwFlags: flags, ..Default::default() } } }
}

fn send(inputs: &[INPUT]) -> DriverResult<()> {
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize == inputs.len() {
        Ok(())
    } else {
        Err(DriverError::Rejected("Windows a refusé l'injection (fenêtre protégée ou bureau sécurisé)".into()))
    }
}

impl WindowsInput {
    fn focus_lease(&self, action: &Action) -> DriverResult<Outcome> {
        if self.human.idle() < LEASE_IDLE {
            return Err(DriverError::Rejected("l'utilisateur est actif : bail de focus refusé".into()));
        }
        let (h, center) = message_target(&action.target)?;
        let point = point_arg(&action.args).or(center);
        let text: Vec<u16> = match action.op.as_str() {
            "type" => action.args.get("text").or_else(|| action.args.get("value")).cloned().unwrap_or_default().encode_utf16().collect(),
            _ => Vec::new(),
        };
        let started = Instant::now();
        let mut saved = POINT::default();
        let previous = unsafe { GetForegroundWindow() };
        unsafe {
            let _ = GetCursorPos(&mut saved);
            let _ = SetForegroundWindow(h);
        }
        let result = (|| -> DriverResult<()> {
            match action.op.as_str() {
                "click" | "double_click" | "right_click" => {
                    let (x, y) = point.ok_or_else(|| DriverError::NotFound("point du clic inconnu".into()))?;
                    unsafe { SetCursorPos(x, y) }.map_err(|e| DriverError::System(e.message().to_string()))?;
                    let (down, up) = if action.op == "right_click" {
                        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
                    } else {
                        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
                    };
                    let clicks = if action.op == "double_click" { 2 } else { 1 };
                    for _ in 0..clicks {
                        send(&[mouse(down), mouse(up)])?;
                    }
                    Ok(())
                }
                "type" => {
                    for chunk in text.chunks(16) {
                        // Bail dépassé ou humain revenu : on rend la main immédiatement.
                        if started.elapsed() >= LEASE_MAX {
                            return Err(DriverError::Rejected("bail de focus de 300 ms dépassé : utilisez set_value pour un long texte".into()));
                        }
                        if self.human.idle() < Duration::from_millis(50) || self.halted.load(Ordering::SeqCst) {
                            return Err(DriverError::Rejected("l'utilisateur a repris la main pendant le bail".into()));
                        }
                        let inputs: Vec<INPUT> = chunk.iter().flat_map(|u| [key_unicode(*u, false), key_unicode(*u, true)]).collect();
                        send(&inputs)?;
                    }
                    Ok(())
                }
                other => Err(DriverError::Unsupported(format!("bail de focus : opération inconnue {other}"))),
            }
        })();
        // Restitution à l'identique, quoi qu'il arrive.
        unsafe {
            let _ = SetCursorPos(saved.x, saved.y);
            if !previous.0.is_null() && previous != h {
                let _ = SetForegroundWindow(previous);
            }
        }
        debug!(elapsed_ms = started.elapsed().as_millis() as u64, "bail de focus rendu");
        result.map(|_| Outcome { observed: None, point })
    }
}

impl InputDriver for WindowsInput {
    fn inject(&self, action: &Action, method: InjectionMethod) -> DriverResult<Outcome> {
        self.check()?;
        // Excel par COM (niveau API) : cellule écrite dans le classeur, sans l'affichage.
        if crate::office::handles(&action.target, action.level) {
            let (observed, point) = crate::office::perform(&action.op, &action.target, &action.args)?;
            return Ok(Outcome { observed, point });
        }
        // Navigateur piloté (CDP) : action dans la page, sans focus ni curseur.
        if crate::cdp::handles(&action.target, action.level) {
            let (observed, point) = crate::cdp::perform(&action.op, &action.target, &action.args)?;
            return Ok(Outcome { observed, point });
        }
        match method {
            InjectionMethod::Semantic => {
                let (observed, point) = uia::perform(&action.op, &action.target, &action.args)?;
                Ok(Outcome { observed, point })
            }
            InjectionMethod::Targeted => targeted(action),
            InjectionMethod::FocusLease => self.focus_lease(action),
        }
    }

    fn capture_inverse(&self, action: &Action) -> DriverResult<Option<InverseOp>> {
        if action.op != "set_value" {
            return Ok(None);
        }
        if crate::office::handles(&action.target, action.level) {
            return Ok(Some(InverseOp {
                op: "set_value".into(),
                target: action.target.clone(),
                args: [("value".to_string(), crate::office::before(&action.target)?), ("office".to_string(), "excel".to_string())].into(),
            }));
        }
        if crate::cdp::handles(&action.target, action.level) {
            let mut read = action.args.clone();
            read.remove("value");
            let (before, _) = crate::cdp::perform("read", &action.target, &read)?;
            return Ok(before.map(|before| InverseOp {
                op: "set_value".into(),
                target: action.target.clone(),
                args: [("value".to_string(), before), ("cdp_port".to_string(), crate::cdp::port(&action.args).to_string())].into(),
            }));
        }
        let auto = uia::automation()?;
        let element = uia::find(&auto, &action.target)?;
        Ok(uia::read_value(&element).map(|before| InverseOp {
            op: "set_value".into(),
            target: action.target.clone(),
            args: [("value".to_string(), before)].into(),
        }))
    }

    fn revert(&self, inverse: &InverseOp) -> DriverResult<Outcome> {
        self.check()?;
        let (observed, point) = if inverse.args.contains_key("office") {
            crate::office::perform(&inverse.op, &inverse.target, &inverse.args)?
        } else if inverse.args.contains_key("cdp_port") {
            crate::cdp::perform(&inverse.op, &inverse.target, &inverse.args)?
        } else {
            uia::perform(&inverse.op, &inverse.target, &inverse.args)?
        };
        Ok(Outcome { observed, point })
    }

    fn halt(&self) {
        self.halted.store(true, Ordering::SeqCst);
    }

    fn resume(&self) {
        self.halted.store(false, Ordering::SeqCst);
    }
}
