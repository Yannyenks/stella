//! Capture d'une fenêtre précise, même cachée derrière d'autres ou placée hors de l'écran
//! (PrintWindow avec rendu complet), réduite puis encodée en JPEG. Une empreinte de l'image
//! évite d'envoyer une image identique à la précédente (capture sur changement).

use std::collections::HashMap;
use std::sync::Mutex;

use stella_drivers::{CaptureDriver, DriverError, DriverResult, Frame};
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsWindow};

use crate::util::hwnd;

const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);

#[derive(Default)]
pub struct WindowsCapture {
    last: Mutex<HashMap<u64, u64>>,
}

/// Image BGRA brute d'une fenêtre (largeur, hauteur, pixels).
fn grab(window: u64) -> DriverResult<(u32, u32, Vec<u8>)> {
    let h = hwnd(window);
    unsafe {
        if !IsWindow(h).as_bool() {
            return Err(DriverError::NotFound(format!("fenêtre {window}")));
        }
        let mut r = RECT::default();
        GetWindowRect(h, &mut r).map_err(|e| DriverError::System(e.message().to_string()))?;
        let (w, ht) = ((r.right - r.left).max(1), (r.bottom - r.top).max(1));
        if w > 8192 || ht > 8192 {
            return Err(DriverError::Rejected("fenêtre trop grande pour la capture".into()));
        }
        let screen = GetDC(None);
        let mem = CreateCompatibleDC(screen);
        let bitmap = CreateCompatibleBitmap(screen, w, ht);
        let old = SelectObject(mem, bitmap);
        let printed = PrintWindow(h, mem, PW_RENDERFULLCONTENT).as_bool();
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -ht, // lignes de haut en bas
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut pixels = vec![0u8; (w * ht * 4) as usize];
        let lines = GetDIBits(mem, bitmap, 0, ht as u32, Some(pixels.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS);
        SelectObject(mem, old);
        let _ = DeleteObject(bitmap);
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        if !printed || lines == 0 {
            return Err(DriverError::Rejected("l'application refuse la capture de sa fenêtre".into()));
        }
        Ok((w as u32, ht as u32, pixels))
    }
}

/// Réduction par moyenne de blocs (rapide, propre pour des vignettes).
fn downscale(w: u32, h: u32, px: &[u8], max_width: u32) -> (u32, u32, Vec<u8>) {
    if w <= max_width {
        return (w, h, px.to_vec());
    }
    let nw = max_width.max(1);
    let nh = ((h as u64 * nw as u64) / w as u64).max(1) as u32;
    let mut out = vec![0u8; (nw * nh * 4) as usize];
    for y in 0..nh {
        let y0 = (y as u64 * h as u64 / nh as u64) as u32;
        let y1 = (((y + 1) as u64 * h as u64 / nh as u64) as u32).max(y0 + 1).min(h);
        for x in 0..nw {
            let x0 = (x as u64 * w as u64 / nw as u64) as u32;
            let x1 = (((x + 1) as u64 * w as u64 / nw as u64) as u32).max(x0 + 1).min(w);
            let mut acc = [0u32; 4];
            let mut n = 0u32;
            for sy in y0..y1 {
                let row = (sy * w) as usize * 4;
                for sx in x0..x1 {
                    let i = row + sx as usize * 4;
                    for c in 0..4 {
                        acc[c] += px[i + c] as u32;
                    }
                    n += 1;
                }
            }
            let o = ((y * nw + x) * 4) as usize;
            for c in 0..4 {
                out[o + c] = (acc[c] / n.max(1)) as u8;
            }
        }
    }
    (nw, nh, out)
}

/// Empreinte FNV-1a sur un échantillon des pixels : suffisante pour détecter un changement.
fn fingerprint(px: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for chunk in px.chunks(64) {
        for b in &chunk[..chunk.len().min(4)] {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    }
    h
}

impl CaptureDriver for WindowsCapture {
    fn capture(&self, screen_id: &str) -> DriverResult<Frame> {
        Err(DriverError::Unsupported(format!("capture d'écran entier ({screen_id}) : utilisez la capture par fenêtre")))
    }

    fn capture_window(&self, window: u64, max_width: u32) -> DriverResult<Frame> {
        let (w, h, px) = grab(window)?;
        let (w, h, px) = downscale(w, h, &px, max_width.clamp(160, 3840));
        let print = fingerprint(&px);
        let changed = {
            let mut last = self.last.lock().map_err(|_| DriverError::System("verrou".into()))?;
            last.insert(window, print) != Some(print)
        };
        let mut data = Vec::with_capacity(px.len() / 8);
        if changed {
            jpeg_encoder::Encoder::new(&mut data, 72)
                .encode(&px, w as u16, h as u16, jpeg_encoder::ColorType::Bgra)
                .map_err(|e| DriverError::System(format!("encodage JPEG : {e}")))?;
        }
        Ok(Frame { screen_id: window.to_string(), width: w, height: h, mime: "image/jpeg", data, changed })
    }
}
