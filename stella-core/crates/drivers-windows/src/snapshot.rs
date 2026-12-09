//! Branches de bureaux parallèles (phase 5) : clonage de fichiers en copie-sur-écriture.
//!
//! Sur un volume ReFS (Dev Drive), un fichier est cloné par blocs (`FSCTL_DUPLICATE_EXTENTS_TO_FILE`) :
//! la copie est instantanée et ne consomme presque rien tant qu'elle n'est pas modifiée. Sur NTFS,
//! le clonage n'existe pas : le pilote répond `Ok(false)` et l'appelant copie le fichier.

use std::os::windows::io::AsRawHandle;
use std::path::Path;

use stella_drivers::{DriverResult, SnapshotDriver};
use tracing::debug;
use windows::core::PCWSTR;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDiskFreeSpaceW, GetVolumeInformationByHandleW, GetVolumePathNameW};
use windows::Win32::System::Ioctl::{DUPLICATE_EXTENTS_DATA, FSCTL_DUPLICATE_EXTENTS_TO_FILE};
use windows::Win32::System::IO::DeviceIoControl;

/// Le volume sait partager des blocs entre fichiers (ReFS).
const FILE_SUPPORTS_BLOCK_REFCOUNTING: u32 = 0x0800_0000;
/// Taille maximale d'un appel de duplication (doit rester sous 4 Gio).
const CHUNK: i64 = 1 << 30;

fn wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

fn handle(file: &std::fs::File) -> HANDLE {
    HANDLE(file.as_raw_handle())
}

fn supports_block_clone(file: &std::fs::File) -> bool {
    let mut flags = 0u32;
    unsafe { GetVolumeInformationByHandleW(handle(file), None, None, None, Some(&mut flags), None) }.is_ok()
        && flags & FILE_SUPPORTS_BLOCK_REFCOUNTING != 0
}

fn cluster_size(path: &Path) -> Option<i64> {
    let mut root = [0u16; 261];
    unsafe { GetVolumePathNameW(PCWSTR(wide(path).as_ptr()), &mut root) }.ok()?;
    let (mut sectors, mut bytes) = (0u32, 0u32);
    unsafe { GetDiskFreeSpaceW(PCWSTR(root.as_ptr()), Some(&mut sectors), Some(&mut bytes), None, None) }.ok()?;
    Some(i64::from(sectors) * i64::from(bytes)).filter(|c| *c > 0)
}

/// Pilote d'instantanés Windows.
#[derive(Default)]
pub struct WindowsSnapshot;

impl WindowsSnapshot {
    fn try_block_clone(src: &Path, dst: &Path) -> std::io::Result<bool> {
        let source = std::fs::File::open(src)?;
        if !supports_block_clone(&source) {
            return Ok(false);
        }
        let len = source.metadata()?.len() as i64;
        let Some(cluster) = dst.parent().and_then(cluster_size) else {
            return Ok(false);
        };
        let target = std::fs::OpenOptions::new().read(true).write(true).create_new(true).open(dst)?;
        if len == 0 {
            return Ok(true);
        }
        target.set_len(len as u64)?;
        // La duplication porte sur des clusters entiers ; la fin de fichier reste celle de la source.
        let rounded = (len + cluster - 1) / cluster * cluster;
        let mut offset = 0i64;
        while offset < rounded {
            let count = (rounded - offset).min(CHUNK);
            let data = DUPLICATE_EXTENTS_DATA { FileHandle: handle(&source), SourceFileOffset: offset, TargetFileOffset: offset, ByteCount: count };
            let mut returned = 0u32;
            unsafe {
                DeviceIoControl(
                    handle(&target),
                    FSCTL_DUPLICATE_EXTENTS_TO_FILE,
                    Some(&data as *const _ as *const core::ffi::c_void),
                    std::mem::size_of::<DUPLICATE_EXTENTS_DATA>() as u32,
                    None,
                    0,
                    Some(&mut returned),
                    None,
                )
            }
            .map_err(|e| std::io::Error::other(e.message()))?;
            offset += count;
        }
        Ok(true)
    }
}

impl SnapshotDriver for WindowsSnapshot {
    fn clone_file(&self, src: &Path, dst: &Path) -> DriverResult<bool> {
        match Self::try_block_clone(src, dst) {
            Ok(cloned) => Ok(cloned),
            Err(e) => {
                // Volumes différents, fichier clairsemé, ancien ReFS… : on retombe sur la copie.
                debug!(error = %e, file = %src.display(), "clonage par blocs impossible, copie");
                let _ = std::fs::remove_file(dst);
                Ok(false)
            }
        }
    }

    fn free_space(&self, path: &Path) -> Option<u64> {
        let dir = path.ancestors().find(|p| p.is_dir())?;
        let mut free = 0u64;
        unsafe { GetDiskFreeSpaceExW(PCWSTR(wide(dir).as_ptr()), Some(&mut free), None, None) }.ok()?;
        Some(free)
    }
}
