// Règles du scan : ce qui est un document, ce qu'on ne parcourt jamais et ce qu'on n'ouvre jamais.
//
// Consigne d'Axe Holding : Stella a accès à tous les documents SAUF les éléments sensibles
// (mots de passe, fichiers .env, clés…), à moins que l'utilisateur ne les lui confie lui-même.
// Ces fichiers ne sont ni ouverts, ni listés : ils n'apparaissent pas dans l'index.
import path from 'node:path';

/** Types de documents indexés. `text` : le contenu est extrait ; sinon seuls le nom et le dossier le sont. */
export const KINDS = {
  document: { exts: ['pdf', 'docx', 'doc', 'odt', 'rtf', 'txt', 'md', 'html', 'htm', 'pages'], text: ['pdf', 'docx', 'odt', 'rtf', 'txt', 'md', 'html', 'htm'] },
  tableur: { exts: ['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv', 'numbers'], text: ['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv'] },
  presentation: { exts: ['pptx', 'ppt', 'odp', 'key'], text: ['pptx', 'odp'] },
  // Photos et scans : lus par la lecture des scans quand elle est disponible (clé « documents »).
  image: { exts: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'tif', 'tiff', 'bmp', 'svg', 'psd', 'ai'], text: ['jpg', 'jpeg', 'png'] },
  video: { exts: ['mp4', 'mov', 'avi', 'mkv', 'webm', 'wmv', 'm4v'], text: [] },
  audio: { exts: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus'], text: [] },
};

const EXT_KIND = new Map();
for (const [kind, { exts }] of Object.entries(KINDS)) for (const ext of exts) EXT_KIND.set(ext, kind);

export function kindOf(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const kind = EXT_KIND.get(ext);
  return kind ? { kind, ext, extract: KINDS[kind].text.includes(ext) } : null;
}

/** Dossiers jamais parcourus : système, programmes, caches, dépendances de code. */
const SKIP_DIRS = new Set(
  [
    'windows', 'program files', 'program files (x86)', 'programdata', 'appdata', '$recycle.bin', '$windows.~bt', '$windows.~ws',
    'system volume information', 'recovery', 'perflogs', 'msocache', 'config.msi', 'intel', 'amd', 'nvidia',
    'node_modules', '.git', '.svn', '.hg', '.venv', 'venv', '__pycache__', '.cache', '.npm', '.yarn', '.pnpm-store',
    '.next', '.nuxt', '.gradle', '.m2', '.cargo', '.rustup', '.vscode', '.idea', '.docker', '.local', '.config',
    'library', 'applications', 'system', 'private', 'proc', 'sys', 'dev', 'snap',
  ],
);

/** Dossiers et fichiers de secrets : jamais ouverts ni listés. */
const SECRET_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.password-store', 'keepass', 'bitwarden', '1password', 'lastpass']);
const SECRET_FILE =
  /^(\.env(\..+)?|.*\.(pem|key|pfx|p12|kdbx|kdb|keychain|keychain-db|ovpn|asc|gpg|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|wallet\.dat|.*(password|passwd|mot[s]?[ _-]?de[ _-]?passe|identifiant|credential|secret|seed[ _-]?phrase|phrase[ _-]?de[ _-]?recup|cle[ _-]?api|api[ _-]?key|token|2fa|backup[ _-]?codes?|codes?[ _-]?de[ _-]?secours).*)$/i;

/** Contenus qui révèlent un secret : le texte n'est alors pas indexé (le fichier reste invisible). */
const SECRET_CONTENT =
  /-----BEGIN ((RSA|DSA|EC|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY|\bsk-(ant-|proj-|live_)?[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bgh[pousr]_[A-Za-z0-9]{36}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}|\b(pdl_(live|sdbx)_apikey|sk_live|rk_live)_[A-Za-z0-9_]{10,}|^\s*(password|passwd|mot de passe|pwd|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}/im;

export function skipDir(name) {
  const lower = name.toLowerCase();
  // Dossiers cachés (« .claude », « .vscode »…) : configuration d'applications, pas des documents.
  return SKIP_DIRS.has(lower) || SECRET_DIRS.has(lower) || lower.startsWith('$') || lower.startsWith('.');
}

export function isSecretDir(name) {
  return SECRET_DIRS.has(String(name).toLowerCase());
}

export function isSecretFile(name) {
  return SECRET_FILE.test(name);
}

export function hasSecretContent(text) {
  return SECRET_CONTENT.test(text);
}
