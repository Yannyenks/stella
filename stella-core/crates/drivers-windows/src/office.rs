//! Excel par COM (niveau « API » du cahier) : écriture et lecture de cellules dans un classeur
//! ouvert, sans passer par l'affichage ni par le curseur.
//!
//! Cible : `target.app = "excel.exe"`, `target.path` = nom du classeur ouvert (ou un morceau),
//! `target.name` = adresse de la cellule (« B2 », « Feuil1!C4 »).

use std::collections::BTreeMap;

use stella_drivers::{DriverError, DriverResult};
use stella_types::Target;
use windows::core::{Interface, BSTR, GUID, HSTRING, PCWSTR, VARIANT};
use windows::Win32::System::Com::{CLSIDFromProgID, IDispatch, DISPATCH_FLAGS, DISPATCH_METHOD, DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPPARAMS};
use windows::Win32::System::Ole::{GetActiveObject, DISPID_PROPERTYPUT};

use crate::util::com_init;

fn err(e: windows::core::Error) -> DriverError {
    DriverError::System(format!("Excel : {}", e.message()))
}

fn dispid(obj: &IDispatch, name: &str) -> DriverResult<i32> {
    let wide = HSTRING::from(name);
    let names = [PCWSTR(wide.as_ptr())];
    let mut id = 0i32;
    unsafe { obj.GetIDsOfNames(&GUID::zeroed(), names.as_ptr(), 1, 0x0400, &mut id) }.map_err(err)?;
    Ok(id)
}

/// Appel IDispatch avec des arguments dans l'ordre naturel (COM les attend à l'envers).
fn call(obj: &IDispatch, name: &str, flags: DISPATCH_FLAGS, args: &[VARIANT]) -> DriverResult<VARIANT> {
    let id = dispid(obj, name)?;
    let mut reversed: Vec<VARIANT> = args.iter().rev().cloned().collect();
    let mut put = DISPID_PROPERTYPUT;
    let mut params = DISPPARAMS {
        rgvarg: if reversed.is_empty() { std::ptr::null_mut() } else { reversed.as_mut_ptr() },
        rgdispidNamedArgs: if flags == DISPATCH_PROPERTYPUT { &mut put } else { std::ptr::null_mut() },
        cArgs: reversed.len() as u32,
        cNamedArgs: if flags == DISPATCH_PROPERTYPUT { 1 } else { 0 },
    };
    let mut result = VARIANT::default();
    unsafe { obj.Invoke(id, &GUID::zeroed(), 0x0400, flags, &mut params, Some(&mut result), None, None) }.map_err(err)?;
    Ok(result)
}

fn get(obj: &IDispatch, name: &str, args: &[VARIANT]) -> DriverResult<IDispatch> {
    let v = call(obj, name, DISPATCH_PROPERTYGET | DISPATCH_METHOD, args)?;
    IDispatch::try_from(&v).map_err(|_| DriverError::NotFound(format!("Excel : {name}")))
}

fn excel() -> DriverResult<IDispatch> {
    com_init();
    unsafe {
        let clsid = CLSIDFromProgID(&HSTRING::from("Excel.Application")).map_err(err)?;
        let mut unknown = None;
        GetActiveObject(&clsid, None, &mut unknown).map_err(|_| DriverError::NotFound("aucun Excel ouvert".into()))?;
        unknown.ok_or_else(|| DriverError::NotFound("aucun Excel ouvert".into()))?.cast::<IDispatch>().map_err(err)
    }
}

/// Classeur ouvert dont le nom contient `hint`.
fn workbook(app: &IDispatch, hint: &str) -> DriverResult<IDispatch> {
    let books = get(app, "Workbooks", &[])?;
    let count = i32::try_from(&call(&books, "Count", DISPATCH_PROPERTYGET, &[])?).unwrap_or(0);
    for i in 1..=count {
        let book = get(&books, "Item", &[VARIANT::from(i)])?;
        let name = BSTR::try_from(&call(&book, "Name", DISPATCH_PROPERTYGET, &[])?).map(|b| b.to_string()).unwrap_or_default();
        if hint.is_empty() || name.to_lowercase().contains(&hint.to_lowercase()) {
            return Ok(book);
        }
    }
    Err(DriverError::NotFound(format!("classeur « {hint} »")))
}

fn range(target: &Target) -> DriverResult<IDispatch> {
    let address = target.name.as_deref().filter(|a| !a.is_empty()).ok_or_else(|| DriverError::NotFound("cellule non précisée (target.name)".into()))?;
    let book = workbook(&excel()?, target.path.as_deref().unwrap_or(""))?;
    let (sheet, cell) = match address.split_once('!') {
        Some((s, c)) => (get(&get(&book, "Worksheets", &[])?, "Item", &[VARIANT::from(BSTR::from(s))])?, c),
        None => (get(&book, "ActiveSheet", &[])?, address),
    };
    get(&sheet, "Range", &[VARIANT::from(BSTR::from(cell))])
}

fn read(cell: &IDispatch) -> DriverResult<String> {
    let v = call(cell, "Text", DISPATCH_PROPERTYGET, &[])?;
    Ok(BSTR::try_from(&v).map(|b| b.to_string()).unwrap_or_default())
}

/// Vrai si l'action vise Excel au niveau API.
pub fn handles(target: &Target, level: stella_types::Level) -> bool {
    level == stella_types::Level::Api && target.app.as_deref().is_some_and(|a| a.eq_ignore_ascii_case("excel.exe"))
}

pub fn perform(op: &str, target: &Target, args: &BTreeMap<String, String>) -> DriverResult<(Option<String>, Option<(i32, i32)>)> {
    let cell = range(target)?;
    match op {
        "set_value" => {
            let value = args.get("value").cloned().unwrap_or_default();
            // Formule (« =SOMME(B2:B4) ») ou valeur : Excel interprète comme une saisie.
            call(&cell, "Formula", DISPATCH_PROPERTYPUT, &[VARIANT::from(BSTR::from(value.as_str()))])?;
            Ok((Some(read(&cell)?), None))
        }
        "read" | "get_value" => Ok((Some(read(&cell)?), None)),
        "formula" => {
            let v = call(&cell, "Formula", DISPATCH_PROPERTYGET, &[])?;
            Ok((BSTR::try_from(&v).map(|b| b.to_string()).ok(), None))
        }
        other => Err(DriverError::Unsupported(format!("opération Excel inconnue : {other}"))),
    }
}

/// Cellules non vides de la feuille active d'un classeur : (adresse, texte affiché).
pub fn used_cells(book_hint: &str, max: usize) -> DriverResult<Vec<(String, String)>> {
    let book = workbook(&excel()?, book_hint)?;
    let sheet = get(&book, "ActiveSheet", &[])?;
    let used = get(&sheet, "UsedRange", &[])?;
    let rows = get(&used, "Rows", &[])?;
    let cols = get(&used, "Columns", &[])?;
    let n_rows = i32::try_from(&call(&rows, "Count", DISPATCH_PROPERTYGET, &[])?).unwrap_or(0);
    let n_cols = i32::try_from(&call(&cols, "Count", DISPATCH_PROPERTYGET, &[])?).unwrap_or(0);
    let mut out = Vec::new();
    'rows: for r in 1..=n_rows {
        for c in 1..=n_cols {
            let cell = get(&used, "Cells", &[VARIANT::from(r), VARIANT::from(c)])?;
            let text = read(&cell)?;
            if text.is_empty() {
                continue;
            }
            let address = BSTR::try_from(&call(&cell, "Address", DISPATCH_PROPERTYGET, &[VARIANT::from(false), VARIANT::from(false)])?)
                .map(|b| b.to_string())
                .unwrap_or_default();
            out.push((address, text));
            if out.len() >= max {
                break 'rows;
            }
        }
    }
    Ok(out)
}

/// Contenu exact (formule ou valeur) avant modification, pour l'inverse.
pub fn before(target: &Target) -> DriverResult<String> {
    let v = call(&range(target)?, "Formula", DISPATCH_PROPERTYGET, &[])?;
    Ok(BSTR::try_from(&v).map(|b| b.to_string()).unwrap_or_default())
}
