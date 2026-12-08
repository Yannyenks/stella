//! Navigateurs Chromium (Chrome, Edge, applications Electron) par le Chrome DevTools Protocol.
//!
//! Stella ne pilote que les navigateurs qu'elle a lancés elle-même avec un port de débogage local
//! et un profil séparé (jamais le profil personnel de l'utilisateur). L'onglet est choisi par
//! `target.path` (morceau d'URL ou de titre) ; l'élément par son nom accessible (aria-label,
//! libellé, texte d'un bouton, placeholder, name ou id). Le contenu de la page est une donnée :
//! il n'est jamais exécuté ni interprété comme une consigne.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use stella_drivers::{DriverError, DriverResult};
use stella_types::Target;
use tungstenite::Message;

pub const DEFAULT_PORT: u16 = 9222;

fn err(e: impl std::fmt::Display) -> DriverError {
    DriverError::System(format!("navigateur : {e}"))
}

/// Port du navigateur : argument `cdp_port`, sinon STELLA_CDP_PORT, sinon 9222. Local uniquement.
pub fn port(args: &BTreeMap<String, String>) -> u16 {
    args.get("cdp_port")
        .and_then(|p| p.parse().ok())
        .or_else(|| std::env::var("STELLA_CDP_PORT").ok().and_then(|p| p.parse().ok()))
        .unwrap_or(DEFAULT_PORT)
}

fn http_get(port: u16, path: &str) -> DriverResult<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| DriverError::NotFound(format!("aucun navigateur piloté sur le port {port} ({e})")))?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).map_err(err)?;
    write!(stream, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").map_err(err)?;
    // Chrome peut garder la connexion ouverte : on lit l'en-tête puis exactement Content-Length.
    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    let header_end = loop {
        let n = stream.read(&mut chunk).map_err(err)?;
        if n == 0 {
            return Err(err("réponse HTTP incomplète"));
        }
        raw.extend_from_slice(&chunk[..n]);
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if raw.len() > 64 * 1024 {
            return Err(err("en-tête HTTP trop long"));
        }
    };
    let headers = String::from_utf8_lossy(&raw[..header_end]).to_ascii_lowercase();
    let length = headers
        .lines()
        .find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok()))
        .ok_or_else(|| err("réponse HTTP sans longueur"))?;
    while raw.len() < header_end + length {
        let n = stream.read(&mut chunk).map_err(err)?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..n]);
    }
    let end = (header_end + length).min(raw.len());
    Ok(String::from_utf8_lossy(&raw[header_end..end]).into_owned())
}

/// Adresse WebSocket de l'onglet dont l'URL ou le titre contient `hint`.
fn page_socket(port: u16, hint: &str) -> DriverResult<String> {
    let list: serde_json::Value = serde_json::from_str(&http_get(port, "/json/list")?).map_err(err)?;
    let pages = list.as_array().ok_or_else(|| err("liste des onglets invalide"))?;
    pages
        .iter()
        .filter(|p| p["type"] == "page")
        .find(|p| hint.is_empty() || p["url"].as_str().unwrap_or("").contains(hint) || p["title"].as_str().unwrap_or("").contains(hint))
        .and_then(|p| p["webSocketDebuggerUrl"].as_str().map(str::to_string))
        .ok_or_else(|| DriverError::NotFound(format!("onglet « {hint} »")))
}

/// Évalue une expression dans la page et renvoie sa valeur JSON.
fn evaluate(port: u16, hint: &str, expression: &str) -> DriverResult<serde_json::Value> {
    let url = page_socket(port, hint)?;
    let (mut socket, _) = tungstenite::connect(url.as_str()).map_err(err)?;
    if let tungstenite::stream::MaybeTlsStream::Plain(s) = socket.get_mut() {
        let _ = s.set_read_timeout(Some(Duration::from_secs(10)));
    }
    let request = serde_json::json!({
        "id": 1,
        "method": "Runtime.evaluate",
        "params": { "expression": expression, "returnByValue": true, "awaitPromise": true, "userGesture": true }
    });
    socket.send(Message::Text(request.to_string())).map_err(err)?;
    loop {
        let message = socket.read().map_err(err)?;
        let Message::Text(text) = message else { continue };
        let reply: serde_json::Value = serde_json::from_str(&text).map_err(err)?;
        if reply["id"] != 1 {
            continue;
        }
        let _ = socket.close(None);
        if let Some(e) = reply["result"]["exceptionDetails"].as_object() {
            return Err(DriverError::Rejected(e.get("text").and_then(|t| t.as_str()).unwrap_or("erreur dans la page").to_string()));
        }
        return Ok(reply["result"]["result"]["value"].clone());
    }
}

/// Fonctions injectées dans la page : recherche par nom accessible, écriture, clic, position.
const HELPERS: &str = r#"
const __stellaFind = (name, role) => {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const wanted = norm(name);
  const pool = [...document.querySelectorAll('input, textarea, select, button, a, [role], [contenteditable="true"]')];
  const label = (el) => {
    const byFor = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
    return [el.getAttribute('aria-label'), byFor && byFor.textContent, el.closest('label') && el.closest('label').textContent,
      el.getAttribute('placeholder'), el.getAttribute('name'), el.id, el.tagName === 'BUTTON' || el.tagName === 'A' ? el.textContent : null, el.value && el.type === 'submit' ? el.value : null];
  };
  const fits = (el) => !role || (role === 'button' ? el.matches('button, [role=button], input[type=submit], a') : role === 'edit' ? el.matches('input, textarea, [contenteditable=true]') : true);
  return pool.find((el) => fits(el) && label(el).some((l) => norm(l) === wanted)) || pool.find((el) => fits(el) && label(el).some((l) => norm(l).includes(wanted)));
};
const __stellaPoint = (el) => {
  const r = el.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const chromeTop = window.outerHeight - window.innerHeight;
  return [Math.round((window.screenX + r.left + r.width / 2) * dpr), Math.round((window.screenY + chromeTop + r.top + r.height / 2) * dpr)];
};
"#;

fn js_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// Opération sur un élément de page. Renvoie la valeur observée après coup et le point à l'écran.
pub fn perform(op: &str, target: &Target, args: &BTreeMap<String, String>) -> DriverResult<(Option<String>, Option<(i32, i32)>)> {
    let port = port(args);
    let hint = target.path.clone().unwrap_or_default();
    let name = js_str(target.name.as_deref().unwrap_or(""));
    let role = js_str(target.role.as_deref().unwrap_or(""));
    let body = match op {
        "set_value" => {
            let value = js_str(args.get("value").map(String::as_str).unwrap_or(""));
            format!(
                "const el = __stellaFind({name}, {role}); if (!el) throw new Error('élément introuvable');
                 el.focus({{preventScroll: false}});
                 const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                 const setter = Object.getOwnPropertyDescriptor(proto, 'value');
                 if (el.isContentEditable) el.textContent = {value}; else if (setter) setter.set.call(el, {value}); else el.value = {value};
                 el.dispatchEvent(new Event('input', {{ bubbles: true }})); el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                 return {{ value: el.isContentEditable ? el.textContent : el.value, point: __stellaPoint(el) }};"
            )
        }
        "invoke" | "click" | "press" => format!(
            "const el = __stellaFind({name}, {role}); if (!el) throw new Error('élément introuvable');
             const point = __stellaPoint(el); el.click(); return {{ value: null, point }};"
        ),
        "read" | "get_value" => format!(
            "const el = __stellaFind({name}, {role}); if (!el) throw new Error('élément introuvable');
             return {{ value: el.isContentEditable ? el.textContent : (el.value ?? el.textContent), point: __stellaPoint(el) }};"
        ),
        "navigate" => {
            let url = args.get("url").map(String::as_str).unwrap_or("");
            if !(url.starts_with("https://") || url.starts_with("http://") || url.starts_with("file:///")) {
                return Err(DriverError::Rejected("adresse non autorisée (http, https ou fichier local uniquement)".into()));
            }
            format!("location.href = {}; return {{ value: null, point: null }};", js_str(url))
        }
        other => return Err(DriverError::Unsupported(format!("opération navigateur inconnue : {other}"))),
    };
    let expression = format!("(() => {{ {HELPERS} {body} }})()");
    let result = evaluate(port, &hint, &expression)?;
    let value = result["value"].as_str().map(str::to_string);
    let point = result["point"].as_array().and_then(|p| Some((p.first()?.as_i64()? as i32, p.get(1)?.as_i64()? as i32)));
    Ok((value, point))
}

/// Éléments interactifs et titres de la page : (rôle, nom, valeur).
pub fn elements(target: &Target, args: &BTreeMap<String, String>) -> DriverResult<Vec<(String, String, Option<String>)>> {
    let port = port(args);
    let hint = target.path.clone().unwrap_or_default();
    let body = r#"
      const out = [];
      const nameOf = (el) => (el.getAttribute('aria-label') || (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent)
        || el.closest('label')?.textContent || el.getAttribute('placeholder') || el.getAttribute('name') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      for (const el of document.querySelectorAll('h1, h2, h3, input, textarea, select, button, a[href], [role=button], [role=link], [contenteditable=true]')) {
        if (out.length >= 150) break;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        const role = el.matches('h1,h2,h3') ? 'text' : el.matches('button,[role=button],input[type=submit]') ? 'button'
          : el.matches('a,[role=link]') ? 'hyperlink' : el.matches('select') ? 'combobox' : 'edit';
        const value = el.matches('input,textarea,select') ? String(el.value ?? '').slice(0, 200) : null;
        out.push([role, nameOf(el), value]);
      }
      return out;"#;
    let value = evaluate(port, &hint, &format!("(() => {{ {body} }})()"))?;
    Ok(value
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|r| Some((r[0].as_str()?.to_string(), r[1].as_str().unwrap_or("").to_string(), r[2].as_str().map(str::to_string))))
                .filter(|(_, name, value)| !name.is_empty() || value.is_some())
                .collect()
        })
        .unwrap_or_default())
}

/// Vrai si l'action vise un navigateur piloté par CDP.
pub fn handles(target: &Target, level: stella_types::Level) -> bool {
    level == stella_types::Level::Api
        && target.app.as_deref().is_some_and(|a| matches!(a.to_ascii_lowercase().as_str(), "chrome.exe" | "msedge.exe" | "chrome" | "msedge" | "electron.exe"))
}
