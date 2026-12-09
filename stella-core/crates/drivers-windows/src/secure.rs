//! Sécurité Windows : clé du journal protégée par DPAPI (liée à la session de l'utilisateur) et
//! coffre des mots de passe (Gestionnaire d'identifiants Windows, entrées « STELLA/… »).
//! Les secrets du coffre ne sortent jamais de stella-core : ni vers les agents, ni dans le journal.

use std::path::Path;

use stella_drivers::{DriverError, DriverResult, VaultDriver};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{LocalFree, HLOCAL};
use windows::Win32::Security::Credentials::*;
use windows::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};

const PREFIX: &str = "STELLA/";

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 }
}

unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
    let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
    let _ = LocalFree(HLOCAL(out.pbData as *mut core::ffi::c_void));
    bytes
}

/// Clé AES-256 du journal : créée au premier lancement, conservée chiffrée par DPAPI. Seule la
/// même session Windows peut la relire ; copier le fichier sur un autre PC ne sert à rien.
pub fn journal_key(path: &Path) -> std::io::Result<[u8; 32]> {
    unsafe {
        if let Ok(sealed) = std::fs::read(path) {
            let mut out = CRYPT_INTEGER_BLOB::default();
            CryptUnprotectData(&blob(&sealed), None, None, None, None, 0, &mut out)
                .map_err(|e| std::io::Error::other(format!("clé du journal illisible (autre session ?) : {}", e.message())))?;
            let key = take(out);
            return key.try_into().map_err(|_| std::io::Error::other("clé du journal invalide"));
        }
        let key: [u8; 32] = rand::random();
        let mut out = CRYPT_INTEGER_BLOB::default();
        CryptProtectData(&blob(&key), PCWSTR(wide("STELLA journal").as_ptr()), None, None, None, 0, &mut out)
            .map_err(|e| std::io::Error::other(format!("protection de la clé impossible : {}", e.message())))?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(path, take(out))?;
        Ok(key)
    }
}

/// Coffre des mots de passe : Gestionnaire d'identifiants Windows.
pub struct WindowsVault;

fn valid_name(name: &str) -> DriverResult<()> {
    if name.trim().is_empty() || name.len() > 200 || name.contains(['/', '\\']) {
        return Err(DriverError::Rejected("nom d'entrée invalide (1 à 200 caractères, sans / ni \\)".into()));
    }
    Ok(())
}

impl VaultDriver for WindowsVault {
    fn names(&self) -> DriverResult<Vec<String>> {
        unsafe {
            let mut count = 0u32;
            let mut list: *mut *mut CREDENTIALW = std::ptr::null_mut();
            let filter = wide(&format!("{PREFIX}*"));
            if CredEnumerateW(PCWSTR(filter.as_ptr()), CRED_ENUMERATE_FLAGS(0), &mut count, &mut list).is_err() {
                return Ok(Vec::new()); // aucun élément
            }
            let mut names = Vec::new();
            for i in 0..count as usize {
                let cred = &**list.add(i);
                if let Ok(target) = cred.TargetName.to_string() {
                    if let Some(name) = target.strip_prefix(PREFIX) {
                        names.push(name.to_string());
                    }
                }
            }
            CredFree(list as *const core::ffi::c_void);
            names.sort();
            Ok(names)
        }
    }

    fn put(&self, name: &str, secret: &str) -> DriverResult<()> {
        valid_name(name)?;
        let mut target = wide(&format!("{PREFIX}{name}"));
        let mut user = wide("STELLA");
        let bytes = secret.as_bytes();
        let cred = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(target.as_mut_ptr()),
            CredentialBlobSize: bytes.len() as u32,
            CredentialBlob: bytes.as_ptr() as *mut u8,
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            UserName: PWSTR(user.as_mut_ptr()),
            ..Default::default()
        };
        unsafe { CredWriteW(&cred, 0) }.map_err(|e| DriverError::System(format!("coffre : {}", e.message())))
    }

    fn get(&self, name: &str) -> DriverResult<String> {
        valid_name(name)?;
        unsafe {
            let mut out: *mut CREDENTIALW = std::ptr::null_mut();
            let target = wide(&format!("{PREFIX}{name}"));
            CredReadW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, 0, &mut out).map_err(|_| DriverError::NotFound(format!("entrée du coffre « {name} »")))?;
            let cred = &*out;
            let secret = String::from_utf8_lossy(std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)).into_owned();
            CredFree(out as *const core::ffi::c_void);
            Ok(secret)
        }
    }

    fn delete(&self, name: &str) -> DriverResult<()> {
        valid_name(name)?;
        let target = wide(&format!("{PREFIX}{name}"));
        unsafe { CredDeleteW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, 0) }.map_err(|_| DriverError::NotFound(format!("entrée du coffre « {name} »")))
    }
}
