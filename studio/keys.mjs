// STELLA — clés d'API rangées par domaine (image, code, vision…), jamais dans le dépôt.
// Sources : variables d'environnement, puis ~/.stella/cles.env (une ligne « NOM=valeur »).
// Un domaine peut avoir plusieurs clés (NVIDIA_KEY_IMAGE, NVIDIA_KEY_IMAGE_2…) : elles tournent,
// et une clé saturée (429) se repose pendant que les autres servent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const KEYS_FILE = process.env.STELLA_KEYS_FILE || path.join(os.homedir(), '.stella', 'cles.env');

export function readKeysFile(file = KEYS_FILE) {
  const out = {};
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

/** Réserve de clés d'un domaine, dans l'ordre : NVIDIA_KEY_<DOMAINE>, puis _2, _3… */
export function createKeyPool(domain, { provider = 'NVIDIA', env = process.env, file = KEYS_FILE, now = Date.now } = {}) {
  const prefix = `${provider}_KEY_${domain.toUpperCase()}`;
  const numbered = new RegExp(`^${prefix}_(\\d+)$`);
  const all = { ...readKeysFile(file), ...env };
  const rank = (name) => (name === prefix ? 1 : Number(numbered.exec(name)?.[1] ?? Infinity));
  const keys = Object.keys(all)
    .filter((name) => name === prefix || numbered.test(name))
    .sort((a, b) => rank(a) - rank(b))
    .map((name) => all[name])
    .filter(Boolean);
  const restUntil = new Map();
  let turn = 0;
  return {
    domain,
    size: keys.length,
    /** Prochaine clé disponible, tour à tour ; null si aucune n'est configurée. */
    next() {
      if (!keys.length) return null;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[(turn + i) % keys.length];
        if ((restUntil.get(key) ?? 0) <= now()) {
          turn = (turn + i + 1) % keys.length;
          return key;
        }
      }
      // Toutes au repos : celle qui se libère le plus tôt.
      return [...keys].sort((a, b) => restUntil.get(a) - restUntil.get(b))[0];
    },
    rest(key, ms) {
      restUntil.set(key, now() + ms);
    },
  };
}
