//! Action sémantique et lecture par UI Automation : on appelle directement le bouton ou le champ,
//! sans focus et sans curseur.

use stella_drivers::{AccessibilityDriver, AccessibleNode, DriverError, DriverResult, WindowInfo};
use stella_types::Target;
use windows::core::{BSTR, VARIANT};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::UI::Accessibility::*;

use crate::util::{com_init, hwnd, hwnd_value, process_exe, top_windows, window_pid, window_title};

fn sys(e: windows::core::Error) -> DriverError {
    DriverError::System(e.message().to_string())
}

pub fn automation() -> DriverResult<IUIAutomation> {
    com_init();
    unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.map_err(sys)
}

/// Rôle (« button », « edit »…) vers type de contrôle UIA.
fn control_type(role: &str) -> Option<UIA_CONTROLTYPE_ID> {
    Some(match role.to_ascii_lowercase().as_str() {
        "button" => UIA_ButtonControlTypeId,
        "edit" | "textbox" => UIA_EditControlTypeId,
        "document" => UIA_DocumentControlTypeId,
        "checkbox" => UIA_CheckBoxControlTypeId,
        "combobox" => UIA_ComboBoxControlTypeId,
        "list_item" | "listitem" => UIA_ListItemControlTypeId,
        "menu_item" | "menuitem" => UIA_MenuItemControlTypeId,
        "hyperlink" | "link" => UIA_HyperlinkControlTypeId,
        "tab_item" | "tab" => UIA_TabItemControlTypeId,
        "text" => UIA_TextControlTypeId,
        "data_item" | "cell" => UIA_DataItemControlTypeId,
        "window" => UIA_WindowControlTypeId,
        _ => return None,
    })
}

fn role_name(id: UIA_CONTROLTYPE_ID) -> &'static str {
    match id {
        x if x == UIA_ButtonControlTypeId => "button",
        x if x == UIA_EditControlTypeId => "edit",
        x if x == UIA_DocumentControlTypeId => "document",
        x if x == UIA_CheckBoxControlTypeId => "checkbox",
        x if x == UIA_ComboBoxControlTypeId => "combobox",
        x if x == UIA_ListItemControlTypeId => "list_item",
        x if x == UIA_MenuItemControlTypeId => "menu_item",
        x if x == UIA_HyperlinkControlTypeId => "hyperlink",
        x if x == UIA_TabItemControlTypeId => "tab_item",
        x if x == UIA_TextControlTypeId => "text",
        x if x == UIA_DataItemControlTypeId => "data_item",
        x if x == UIA_WindowControlTypeId => "window",
        x if x == UIA_PaneControlTypeId => "pane",
        x if x == UIA_GroupControlTypeId => "group",
        x if x == UIA_ListControlTypeId => "list",
        x if x == UIA_MenuBarControlTypeId => "menu_bar",
        x if x == UIA_ToolBarControlTypeId => "tool_bar",
        x if x == UIA_TitleBarControlTypeId => "title_bar",
        _ => "other",
    }
}

/// Élément visé : la fenêtre, puis le premier descendant qui correspond au nom et au rôle.
pub fn find(auto: &IUIAutomation, target: &Target) -> DriverResult<IUIAutomationElement> {
    let window = target.window.ok_or_else(|| DriverError::NotFound("fenêtre non précisée (target.window)".into()))?;
    let root = unsafe { auto.ElementFromHandle(hwnd(window)) }.map_err(|_| DriverError::NotFound(format!("fenêtre {window}")))?;
    let mut conditions: Vec<IUIAutomationCondition> = Vec::new();
    unsafe {
        if let Some(name) = target.name.as_deref().filter(|n| !n.is_empty()) {
            conditions.push(auto.CreatePropertyCondition(UIA_NamePropertyId, &VARIANT::from(BSTR::from(name))).map_err(sys)?);
        }
        if let Some(ct) = target.role.as_deref().and_then(control_type) {
            conditions.push(auto.CreatePropertyCondition(UIA_ControlTypePropertyId, &VARIANT::from(ct.0)).map_err(sys)?);
        }
        let condition = match conditions.len() {
            0 => return Ok(root),
            1 => conditions.remove(0),
            _ => auto.CreateAndCondition(&conditions[0], &conditions[1]).map_err(sys)?,
        };
        root.FindFirst(TreeScope_Subtree, &condition).map_err(|_| {
            DriverError::NotFound(format!("{} « {} »", target.role.as_deref().unwrap_or("élément"), target.name.as_deref().unwrap_or("")))
        })
    }
}

/// Centre de l'élément à l'écran.
pub fn center(element: &IUIAutomationElement) -> Option<(i32, i32)> {
    let r = unsafe { element.CurrentBoundingRectangle() }.ok()?;
    (r.right > r.left && r.bottom > r.top).then(|| ((r.left + r.right) / 2, (r.top + r.bottom) / 2))
}

pub fn read_value(element: &IUIAutomationElement) -> Option<String> {
    unsafe {
        if let Ok(value) = element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
            return value.CurrentValue().ok().map(|b| b.to_string());
        }
        if let Ok(text) = element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
            return text.DocumentRange().and_then(|r| r.GetText(-1)).ok().map(|b| b.to_string());
        }
    }
    None
}

/// Exécute une opération sémantique. Renvoie la valeur observée après coup et le point visé.
pub fn perform(action_op: &str, target: &Target, args: &std::collections::BTreeMap<String, String>) -> DriverResult<(Option<String>, Option<(i32, i32)>)> {
    let auto = automation()?;
    let element = find(&auto, target)?;
    let point = center(&element);
    unsafe {
        match action_op {
            "invoke" | "press" => {
                let invoke: IUIAutomationInvokePattern = element
                    .GetCurrentPatternAs(UIA_InvokePatternId)
                    .map_err(|_| DriverError::Unsupported("cet élément ne peut pas être activé directement".into()))?;
                invoke.Invoke().map_err(|e| DriverError::Rejected(e.message().to_string()))?;
                Ok((None, point))
            }
            "set_value" => {
                let text = args.get("value").cloned().unwrap_or_default();
                let value: IUIAutomationValuePattern = element
                    .GetCurrentPatternAs(UIA_ValuePatternId)
                    .map_err(|_| DriverError::Unsupported("ce champ n'accepte pas de valeur directe".into()))?;
                value.SetValue(&BSTR::from(text.as_str())).map_err(|e| DriverError::Rejected(e.message().to_string()))?;
                // Vérification après action : certaines applications (Excel) confirment avant
                // d'enregistrer. On relit depuis une recherche neuve ; une seule réécriture si besoin.
                // Relecture immédiate, puis toutes les 10 ms pendant 150 ms au plus : la plupart des
                // champs confirment tout de suite, on n'attend que ceux qui en ont besoin.
                let verify = || -> Option<String> {
                    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(150);
                    loop {
                        let seen = read_value(&element).filter(|v| v == &text).or_else(|| find(&auto, target).ok().and_then(|fresh| read_value(&fresh)));
                        if seen.as_deref() == Some(text.as_str()) || std::time::Instant::now() >= deadline {
                            return seen;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                };
                let mut observed = verify();
                if observed.as_deref() != Some(text.as_str()) {
                    value.SetValue(&BSTR::from(text.as_str())).map_err(|e| DriverError::Rejected(e.message().to_string()))?;
                    observed = verify();
                }
                if observed.as_deref() != Some(text.as_str()) {
                    return Err(DriverError::Rejected(format!(
                        "valeur non retenue par l'application (lu : « {} »)",
                        observed.unwrap_or_default()
                    )));
                }
                Ok((observed, point))
            }
            "toggle" => {
                let toggle: IUIAutomationTogglePattern =
                    element.GetCurrentPatternAs(UIA_TogglePatternId).map_err(|_| DriverError::Unsupported("élément non basculable".into()))?;
                toggle.Toggle().map_err(|e| DriverError::Rejected(e.message().to_string()))?;
                Ok((None, point))
            }
            "select" => {
                let item: IUIAutomationSelectionItemPattern = element
                    .GetCurrentPatternAs(UIA_SelectionItemPatternId)
                    .map_err(|_| DriverError::Unsupported("élément non sélectionnable".into()))?;
                item.Select().map_err(|e| DriverError::Rejected(e.message().to_string()))?;
                Ok((None, point))
            }
            "read" | "get_value" => Ok((read_value(&element), point)),
            other => Err(DriverError::Unsupported(format!("opération sémantique inconnue : {other}"))),
        }
    }
}

fn node(walker: &IUIAutomationTreeWalker, element: &IUIAutomationElement, depth: u32) -> AccessibleNode {
    let (role, name, bounds) = unsafe {
        let role = element.CurrentControlType().map(role_name).unwrap_or("other");
        let name = element.CurrentName().map(|b| b.to_string()).unwrap_or_default();
        let bounds = element.CurrentBoundingRectangle().ok().map(|r| (r.left, r.top, r.right - r.left, r.bottom - r.top));
        (role, name, bounds)
    };
    let mut children = Vec::new();
    if depth > 0 {
        let mut child = unsafe { walker.GetFirstChildElement(element) }.ok();
        while let Some(c) = child {
            if children.len() >= 200 {
                break;
            }
            children.push(node(walker, &c, depth - 1));
            child = unsafe { walker.GetNextSiblingElement(&c) }.ok();
        }
    }
    AccessibleNode { role: role.into(), name, value: read_value(element), bounds, children }
}

#[derive(Default)]
pub struct WindowsAccessibility {
    /// Capture propre à la perception (vision en dernier recours), avec sa mémoire des images.
    vision: crate::capture::WindowsCapture,
}

impl AccessibilityDriver for WindowsAccessibility {
    fn tree(&self, window: u64, max_depth: u32) -> DriverResult<AccessibleNode> {
        let auto = automation()?;
        let root = unsafe { auto.ElementFromHandle(hwnd(window)) }.map_err(|_| DriverError::NotFound(format!("fenêtre {window}")))?;
        let walker = unsafe { auto.ControlViewWalker() }.map_err(sys)?;
        Ok(node(&walker, &root, max_depth.min(12)))
    }

    fn perceive(&self, window: u64, hints: &std::collections::BTreeMap<String, String>) -> DriverResult<stella_drivers::Perception> {
        crate::perception::perceive(self, &self.vision, window, hints)
    }

    fn windows(&self) -> DriverResult<Vec<WindowInfo>> {
        Ok(top_windows()
            .into_iter()
            .map(|h| {
                let pid = window_pid(h);
                WindowInfo { window: hwnd_value(h), title: window_title(h), app: process_exe(pid).unwrap_or_default(), pid }
            })
            .collect())
    }
}
