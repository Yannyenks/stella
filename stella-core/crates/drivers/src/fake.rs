//! Pilotes factices : n'agissent pas sur le PC, enregistrent ce qu'on leur demande.
//! Utilisés par les tests et par le service tant qu'aucun pilote réel n'est branché.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use stella_types::{Action, InjectionMethod, InverseOp};

use crate::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Call {
    Inject { op: String, method: InjectionMethod },
    Revert { op: String },
}

#[derive(Default)]
struct Shared {
    halted: AtomicBool,
    calls: Mutex<Vec<Call>>,
    screens: Mutex<Vec<ScreenInfo>>,
    vault: Mutex<std::collections::BTreeMap<String, String>>,
}

/// Pilotes factices partageant un même état (inspectable par les tests).
#[derive(Clone, Default)]
pub struct FakeDrivers {
    shared: Arc<Shared>,
}

impl FakeDrivers {
    pub fn calls(&self) -> Vec<Call> {
        self.shared.calls.lock().map(|c| c.clone()).unwrap_or_default()
    }

    pub fn halted(&self) -> bool {
        self.shared.halted.load(Ordering::SeqCst)
    }

    pub fn into_drivers(self) -> Drivers {
        Drivers {
            input: Box::new(self.clone()),
            accessibility: Box::new(self.clone()),
            display: Box::new(self.clone()),
            capture: Box::new(self.clone()),
            snapshot: Box::new(self.clone()),
            human: None,
            vault: Some(Box::new(self)),
        }
    }

    fn push(&self, call: Call) {
        if let Ok(mut calls) = self.shared.calls.lock() {
            calls.push(call);
        }
    }
}

impl InputDriver for FakeDrivers {
    fn inject(&self, action: &Action, method: InjectionMethod) -> DriverResult<Outcome> {
        if self.halted() {
            return Err(DriverError::Halted);
        }
        if action.op == "fail" {
            return Err(DriverError::Rejected("échec simulé".into()));
        }
        self.push(Call::Inject { op: action.op.clone(), method });
        Ok(Outcome { observed: action.args.get("value").cloned(), point: None })
    }

    fn capture_inverse(&self, action: &Action) -> DriverResult<Option<InverseOp>> {
        // Simule la lecture de l'état réel : « before » si l'agent l'indique.
        Ok(action.args.get("before").map(|before| InverseOp {
            op: "set_value".into(),
            target: action.target.clone(),
            args: [("value".to_string(), before.clone())].into(),
        }))
    }

    fn revert(&self, inverse: &InverseOp) -> DriverResult<Outcome> {
        if self.halted() {
            return Err(DriverError::Halted);
        }
        self.push(Call::Revert { op: inverse.op.clone() });
        Ok(Outcome { observed: inverse.args.get("value").cloned(), point: None })
    }

    fn halt(&self) {
        self.shared.halted.store(true, Ordering::SeqCst);
    }

    fn resume(&self) {
        self.shared.halted.store(false, Ordering::SeqCst);
    }
}

impl VaultDriver for FakeDrivers {
    fn names(&self) -> DriverResult<Vec<String>> {
        Ok(self.shared.vault.lock().map(|v| v.keys().cloned().collect()).unwrap_or_default())
    }
    fn put(&self, name: &str, secret: &str) -> DriverResult<()> {
        self.shared.vault.lock().map_err(|_| DriverError::System("verrou".into()))?.insert(name.into(), secret.into());
        Ok(())
    }
    fn get(&self, name: &str) -> DriverResult<String> {
        self.shared.vault.lock().ok().and_then(|v| v.get(name).cloned()).ok_or_else(|| DriverError::NotFound(name.into()))
    }
    fn delete(&self, name: &str) -> DriverResult<()> {
        self.shared.vault.lock().map_err(|_| DriverError::System("verrou".into()))?.remove(name).map(|_| ()).ok_or_else(|| DriverError::NotFound(name.into()))
    }
}

impl AccessibilityDriver for FakeDrivers {
    fn tree(&self, _window: u64, _max_depth: u32) -> DriverResult<AccessibleNode> {
        Ok(AccessibleNode { role: "window".into(), name: "Fenêtre factice".into(), value: None, bounds: None, children: vec![] })
    }

    fn windows(&self) -> DriverResult<Vec<WindowInfo>> {
        Ok(vec![WindowInfo { window: 7, title: "Sans titre - Bloc-notes".into(), app: "notepad.exe".into(), pid: 1 }])
    }
}

impl DisplayDriver for FakeDrivers {
    fn list(&self) -> DriverResult<Vec<ScreenInfo>> {
        let mut screens = vec![ScreenInfo { id: "real".into(), kind: "real".into(), width: 1920, height: 1080 }];
        screens.extend(self.shared.screens.lock().map(|s| s.clone()).unwrap_or_default());
        Ok(screens)
    }

    fn create_virtual(&self, width: u32, height: u32) -> DriverResult<ScreenInfo> {
        let mut screens = self.shared.screens.lock().map_err(|_| DriverError::System("verrou".into()))?;
        let info = ScreenInfo { id: format!("virt-{}", screens.len() + 1), kind: "virtual".into(), width, height };
        screens.push(info.clone());
        Ok(info)
    }

    fn destroy(&self, screen_id: &str) -> DriverResult<()> {
        let mut screens = self.shared.screens.lock().map_err(|_| DriverError::System("verrou".into()))?;
        let before = screens.len();
        screens.retain(|s| s.id != screen_id);
        if before == screens.len() {
            return Err(DriverError::NotFound(screen_id.into()));
        }
        Ok(())
    }
}

impl CaptureDriver for FakeDrivers {
    fn capture(&self, screen_id: &str) -> DriverResult<Frame> {
        Ok(Frame { screen_id: screen_id.into(), width: 1, height: 1, mime: "image/png", data: vec![], changed: false })
    }
}

impl SnapshotDriver for FakeDrivers {
    fn snapshot(&self, folder: &str) -> DriverResult<String> {
        Ok(format!("{folder}.branche"))
    }

    fn promote(&self, _clone: &str, _folder: &str) -> DriverResult<()> {
        Ok(())
    }

    fn discard(&self, _clone: &str) -> DriverResult<()> {
        Ok(())
    }
}
