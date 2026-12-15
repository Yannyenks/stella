// Parcours de la machine : dossiers de l'utilisateur et autres disques, en sautant le système,
// les programmes et les secrets. Incrémental : un fichier inchangé (taille et date) n'est pas relu.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { kindOf, skipDir, isSecretDir, isSecretFile, hasSecretContent } from './rules.mjs';
import { extractText } from './extract.mjs';
import { createOcr } from './ocr.mjs';

/** Racines par défaut : le dossier de l'utilisateur, puis les autres disques fixes (Windows). */
export function defaultRoots() {
  if (process.env.STELLA_SCAN_ROOTS) return process.env.STELLA_SCAN_ROOTS.split(';').map((r) => r.trim()).filter(Boolean);
  const roots = [os.homedir()];
  if (process.platform === 'win32') {
    const system = (process.env.SystemDrive || 'C:').toUpperCase();
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', "(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -ne $null }).Root"], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      });
      for (const root of out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        if (!root.toUpperCase().startsWith(system)) roots.push(root);
      }
    } catch {
      /* disques supplémentaires ignorés */
    }
  }
  return roots;
}

/** Dossier d'installation de STELLA : jamais indexé (code, base de données, journaux). */
const STELLA_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function scan(store, { roots = defaultRoots(), exclude = [STELLA_HOME], concurrency = 4, onProgress = () => {}, signal, ocr = createOcr() } = {}) {
  const excluded = exclude.map((p) => path.resolve(p).toLowerCase());
  const scanId = await store.startScan(roots);
  const counts = { seen: 0, indexed: 0, unchanged: 0, failed: 0, excluded: 0, removed: 0 };
  let lastReport = Date.now();
  const report = (force = false) => {
    if (force || Date.now() - lastReport > 2000) {
      lastReport = Date.now();
      onProgress({ ...counts });
    }
  };

  try {
    for (const root of roots) {
      // Une racine située dans un dossier de secrets (.ssh, coffre de mots de passe…) n'est jamais parcourue.
      if (path.resolve(root).split(/[\\/]/).some((seg) => isSecretDir(seg))) {
        counts.excluded++;
        continue;
      }
      const known = await store.known(root);
      const unchanged = [];
      const queue = [];

      async function indexFile(file, stat, info) {
        const doc = {
          path: file,
          name: path.basename(file),
          folder: path.dirname(file),
          ext: info.ext,
          kind: info.kind,
          size: stat.size,
          modified: stat.mtimeMs,
          status: 'nom',
          content: '',
        };
        if (info.extract) {
          try {
            const text = await extractText(file, info.ext, stat.size, { ocr });
            if (text && hasSecretContent(text)) {
              // Contenu sensible : le fichier ne figure pas dans l'index.
              counts.excluded++;
              await store.remove(file);
              return;
            }
            doc.content = text;
            doc.status = text ? 'texte' : 'nom';
          } catch {
            doc.status = 'illisible';
            counts.failed++;
          }
        }
        await store.upsert(doc, scanId);
        counts.indexed++;
      }

      async function drain(limit) {
        while (queue.length > limit) await queue.shift();
      }

      async function walk(dir, depth) {
        if (signal?.aborted || depth > 40) return;
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return; // dossier protégé ou disparu
        }
        for (const entry of entries) {
          if (signal?.aborted) return;
          const full = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            if (skipDir(entry.name) || excluded.includes(full.toLowerCase())) {
              counts.excluded++;
              continue;
            }
            await walk(full, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          const info = kindOf(entry.name);
          if (!info) continue;
          if (isSecretFile(entry.name) || entry.name.startsWith('~$')) {
            counts.excluded++;
            continue;
          }
          counts.seen++;
          let stat;
          try {
            stat = await fs.stat(full);
          } catch {
            continue;
          }
          const previous = known.get(full);
          if (previous && previous.size === stat.size && Math.abs(previous.modified - stat.mtimeMs) < 1000) {
            counts.unchanged++;
            unchanged.push(full);
            if (unchanged.length >= 500) await store.touch(unchanged.splice(0), scanId);
          } else {
            queue.push(indexFile(full, stat, info).catch(() => counts.failed++));
            await drain(concurrency);
          }
          report();
        }
      }

      await walk(root, 0);
      await drain(0);
      await store.touch(unchanged, scanId);
      if (!signal?.aborted) counts.removed += await store.prune(root, scanId);
    }
    await store.finishScan(scanId, counts, signal?.aborted ? 'interrompu' : 'termine');
  } catch (error) {
    await store.finishScan(scanId, counts, 'echec').catch(() => undefined);
    throw error;
  }
  report(true);
  return { scanId, ...counts };
}
