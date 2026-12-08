import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import type { ChildProcessWithoutNullStreams } from 'child_process';

/**
 * Assistant Windows du mode contrôle : capture l'écran principal (pour la vue en direct) et
 * surveille la touche Échap au niveau du système, pour que l'utilisateur reprenne la main même
 * quand la fenêtre de STELLA n'a pas le focus. Un seul processus PowerShell, gardé ouvert.
 */

export interface ScreenFrame {
  image: string;
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  cursor: { x: number; y: number };
  at: string;
}

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class StellaKeys {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[StellaKeys]::SetProcessDPIAware() | Out-Null
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$params = New-Object System.Drawing.Imaging.EncoderParameters 1
$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [long]72)
$reader = [Console]::In
$pending = $reader.ReadLineAsync()
$wasDown = $false
[Console]::Out.WriteLine('READY')
while ($true) {
  $down = ([StellaKeys]::GetAsyncKeyState(0x1B) -band 0x8000) -ne 0
  if ($down -and -not $wasDown) { [Console]::Out.WriteLine('ESC') }
  $wasDown = $down
  if (-not $pending.IsCompleted) { Start-Sleep -Milliseconds 50; continue }
  $line = $pending.Result
  if ($null -eq $line -or $line -eq 'QUIT') { break }
  if ($line -like 'CAP*') {
    try {
      $max = [int]($line.Substring(3).Trim()); if ($max -lt 320) { $max = 1280 }
      $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $full = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
      $g = [System.Drawing.Graphics]::FromImage($full)
      $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
      $g.Dispose()
      $scale = [Math]::Min(1.0, $max / $bounds.Width)
      $w = [int]($bounds.Width * $scale); $h = [int]($bounds.Height * $scale)
      $small = New-Object System.Drawing.Bitmap $w, $h
      $g2 = [System.Drawing.Graphics]::FromImage($small)
      $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear
      $g2.DrawImage($full, 0, 0, $w, $h)
      $g2.Dispose(); $full.Dispose()
      $ms = New-Object System.IO.MemoryStream
      $small.Save($ms, $codec, $params); $small.Dispose()
      $pos = [System.Windows.Forms.Cursor]::Position
      $b64 = [Convert]::ToBase64String($ms.ToArray()); $ms.Dispose()
      [Console]::Out.WriteLine("CAP $w $h $($bounds.Width) $($bounds.Height) $($pos.X - $bounds.X) $($pos.Y - $bounds.Y) $b64")
    } catch { [Console]::Out.WriteLine('CAPERR ' + $_.Exception.Message.Replace([char]10, ' ')) }
  }
  $pending = $reader.ReadLineAsync()
}
`;

type CaptureWaiter = { resolve: (frame: ScreenFrame | null) => void; timer: NodeJS.Timeout };

let child: ChildProcessWithoutNullStreams | null = null;
let buffer = '';
let waiters: CaptureWaiter[] = [];
let escapeHandler: (() => void) | null = null;
let restartAt = 0;
let lastFrame: ScreenFrame | null = null;

function settle(frame: ScreenFrame | null) {
  const waiter = waiters.shift();
  if (!waiter) return;
  clearTimeout(waiter.timer);
  waiter.resolve(frame);
}

function onLine(line: string) {
  if (line === 'ESC') {
    escapeHandler?.();
    return;
  }
  if (line.startsWith('CAPERR')) {
    settle(null);
    return;
  }
  if (!line.startsWith('CAP ')) return;
  const [, w, h, sw, sh, cx, cy, b64] = line.split(' ');
  lastFrame = {
    image: `data:image/jpeg;base64,${b64}`,
    width: Number(w),
    height: Number(h),
    screenWidth: Number(sw),
    screenHeight: Number(sh),
    cursor: { x: Number(cx), y: Number(cy) },
    at: new Date().toISOString(),
  };
  settle(lastFrame);
}

function ensureHelper(): ChildProcessWithoutNullStreams | null {
  if (process.platform !== 'win32') return null;
  if (child && child.exitCode === null) return child;
  if (Date.now() < restartAt) return null;
  restartAt = Date.now() + 5_000;
  const file = path.join(os.tmpdir(), 'stella-desktop-helper.ps1');
  fs.writeFileSync(file, `﻿${SCRIPT}`, 'utf8');
  const proc = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
    { windowsHide: true },
  );
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      onLine(line);
    }
  });
  proc.stderr.resume();
  proc.on('exit', () => {
    if (child === proc) child = null;
    buffer = '';
    while (waiters.length) settle(null);
  });
  child = proc;
  return proc;
}

/** Démarre la surveillance de la touche Échap (Windows). */
export function watchEscapeKey(handler: () => void): void {
  escapeHandler = handler;
  ensureHelper();
}

/** Capture l'écran principal, réduit à `maxWidth` pixels de large. `null` hors Windows ou en cas d'échec. */
export function captureScreen(maxWidth = 1280): Promise<ScreenFrame | null> {
  const proc = ensureHelper();
  if (!proc) return Promise.resolve(null);
  if (waiters.length > 2) return Promise.resolve(lastFrame);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiters = waiters.filter((w) => w.timer !== timer);
      resolve(null);
    }, 8_000);
    waiters.push({ resolve, timer });
    proc.stdin.write(`CAP ${Math.round(maxWidth)}\n`);
  });
}

export function stopDesktopHelper(): void {
  if (child && child.exitCode === null) {
    child.stdin.write('QUIT\n');
    child.kill();
  }
  child = null;
}
