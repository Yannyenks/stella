// STELLA — Studio : création et retouche d'images avec FLUX (NVIDIA), au format JPEG.
import fs from 'node:fs';
import path from 'node:path';

export const FLUX_URL = 'https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux-3-image-klein';
export const FORMATS = {
  carre: { width: 1024, height: 1024 },
  paysage: { width: 1344, height: 768 },
  portrait: { width: 768, height: 1344 },
};
export const QUALITY = { rapide: 4, soignee: 20 };
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

export class StudioError extends Error {}

/**
 * Mots que le filtre de NVIDIA prend pour des prénoms (« violet » bloque « a violet flower ») :
 * remplacés par un synonyme de même sens avant l'envoi. Le violet est la couleur de STELLA.
 */
const FILTER_SAFE = [[/\bviolet(s)?\b/gi, 'purple']];
export function safePrompt(prompt) {
  return FILTER_SAFE.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), prompt);
}

/** Image de référence (retouche, déclinaison) : fichier local lu en data URL. */
export function sourceToDataUrl(file) {
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!mime) throw new StudioError(`Format non pris en charge : ${path.basename(file)} (PNG, JPEG ou WebP).`);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new StudioError(`Image introuvable : ${file}`);
  }
  if (stat.size > MAX_SOURCE_BYTES) throw new StudioError(`Image trop lourde (plus de 8 Mo) : ${path.basename(file)}`);
  return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
}

/**
 * Génère une image. Clé saturée (429) ou refusée : la suivante de la réserve prend le relais.
 * Image bloquée par le filtre de NVIDIA : une seconde tentative (ses faux positifs sont
 * fréquents), puis un refus clair.
 */
export async function generateImage(
  { prompt, format = 'carre', quality = 'soignee', sources = [] },
  { pool, fetchImpl = fetch, url = FLUX_URL, timeoutMs = 180_000 } = {},
) {
  const size = FORMATS[format];
  if (!size) throw new StudioError(`Format inconnu : ${format}`);
  if (!pool?.size) {
    throw new StudioError('Aucune clé NVIDIA pour le domaine « image ». Ajoutez NVIDIA_KEY_IMAGE dans ~/.stella/cles.env.');
  }
  const body = { prompt: safePrompt(prompt), ...size, steps: QUALITY[quality] ?? QUALITY.soignee };
  if (sources.length) body.image = sources.map(sourceToDataUrl);
  const attempts = Math.max(2, pool.size + 1);
  let filtered = 0;
  let lastError;
  for (let i = 0; i < attempts; i++) {
    const key = pool.next();
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      lastError = new StudioError(`Service d'images injoignable (${error.name === 'TimeoutError' ? 'délai dépassé' : error.message}).`);
      continue;
    }
    if (response.status === 429) {
      pool.rest(key, 60_000);
      lastError = new StudioError("Service d'images saturé : réessayez dans une minute.");
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      pool.rest(key, 3_600_000);
      lastError = new StudioError('Clé NVIDIA « image » refusée : vérifiez-la sur build.nvidia.com.');
      continue;
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      throw new StudioError(`Le service d'images a refusé la demande (${response.status}) ${detail}`);
    }
    const json = await response.json();
    const artifact = json?.artifacts?.[0];
    if (artifact?.finishReason === 'CONTENT_FILTERED' || !artifact?.base64) {
      if (++filtered >= 2) {
        throw new StudioError('Image bloquée par le filtre de NVIDIA. Reformulez la description (plus neutre, sans marque ni personne réelle).');
      }
      continue;
    }
    return { buffer: Buffer.from(artifact.base64, 'base64'), mimeType: 'image/jpeg', ...size, steps: body.steps };
  }
  throw lastError ?? new StudioError('Image non générée.');
}

/** Nom de fichier lisible et unique : 2026-12-14-1830-bureau-a-douala.jpg */
export function imageFileName(prompt, date = new Date()) {
  const stamp = date.toISOString().slice(0, 16).replace('T', '-').replace(':', '');
  const slug = prompt
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return `${stamp}-${slug || 'image'}.jpg`;
}
