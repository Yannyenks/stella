import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Mode contrôle machine de STELLA : état par utilisateur (Stella a la main, en pause, ou
 * l'utilisateur a repris la main), journal des actions sur la machine et accès accordés.
 *
 * Chaque appel d'outil vers un serveur qui agit sur la machine passe par `guardControlledTool` :
 * il est refusé si l'utilisateur a repris la main ou retiré l'accès, il attend si la session est
 * en pause, et il est tracé dans le journal. Les chemins vers des secrets (mots de passe, `.env`,
 * clés) sont toujours refusés : seul l'utilisateur peut les confier lui-même, hors de ces outils.
 */

export type ControlMode = 'idle' | 'active' | 'paused' | 'stopped';
export type ControlAccess = 'fichiers' | 'terminal' | 'navigateur' | 'bureau';
export type ActionStatus = 'en_cours' | 'reussie' | 'echouee' | 'refusee';

export interface ControlAction {
  id: number;
  at: string;
  server: string;
  tool: string;
  label: string;
  status: ActionStatus;
  detail?: string;
}

export interface ControlSnapshot {
  mode: ControlMode;
  since: string;
  conversationId?: string;
  current?: ControlAction;
  log: ControlAction[];
  access: Record<ControlAccess, boolean>;
}

interface UserControl {
  mode: Exclude<ControlMode, 'idle'> | 'idle';
  since: number;
  lastActivity: number;
  conversationId?: string;
  inFlight: Map<number, ControlAction>;
  log: ControlAction[];
  access: Record<ControlAccess, boolean>;
  waiters: Set<() => void>;
}

/** Serveur MCP → accès qui le gouverne. Les autres serveurs (missions, connecteurs) ne sont pas gardés. */
export const CONTROLLED_SERVERS: Record<string, ControlAccess> = {
  fichiers: 'fichiers',
  terminal: 'terminal',
  navigateur: 'navigateur',
  bureau: 'bureau',
  constellation: 'bureau',
};

const IDLE_AFTER_MS = 20_000;
const PAUSE_LIMIT_MS = 30 * 60_000;
const LOG_LIMIT = 200;
const DEFAULT_ACCESS: Record<ControlAccess, boolean> = {
  fichiers: true,
  terminal: true,
  navigateur: true,
  bureau: true,
};

/** Fichiers et dossiers de secrets : jamais touchés par les outils de la machine. */
const SECRET_PATH =
  /(^|[\\/])(\.env(\.[\w-]+)?|\.ssh|\.gnupg|\.aws|\.azure|\.kube|id_(rsa|ed25519|ecdsa)[^\\/]*|[^\\/]*\.(pem|key|pfx|p12|kdbx|keychain|ovpn)|[^\\/]*(password|passwd|mot[s]?[ _-]?de[ _-]?passe|credentials?|secrets?)[^\\/]*|wallet\.dat|Login Data|Cookies)([\\/]|$)/i;

const states = new Map<string, UserControl>();
const listeners = new Set<(userId: string) => void>();
let nextId = 1;
let accessLoaded = false;
let savedAccess: Record<string, Record<ControlAccess, boolean>> = {};

function accessFile(): string {
  return process.env.STELLA_CONTROL_FILE || path.join(os.homedir(), '.stella', 'controle.json');
}

function loadAccess() {
  if (accessLoaded) return;
  accessLoaded = true;
  try {
    savedAccess = JSON.parse(fs.readFileSync(accessFile(), 'utf8'));
  } catch {
    savedAccess = {};
  }
}

function saveAccess() {
  try {
    fs.mkdirSync(path.dirname(accessFile()), { recursive: true });
    fs.writeFileSync(accessFile(), JSON.stringify(savedAccess, null, 2));
  } catch {
    /* l'accès reste valable pour la session même si le fichier n'est pas écrit */
  }
}

function stateFor(userId: string): UserControl {
  let state = states.get(userId);
  if (!state) {
    loadAccess();
    state = {
      mode: 'idle',
      since: Date.now(),
      lastActivity: 0,
      inFlight: new Map(),
      log: [],
      access: { ...DEFAULT_ACCESS, ...(savedAccess[userId] ?? {}) },
      waiters: new Set(),
    };
    states.set(userId, state);
  }
  return state;
}

function effectiveMode(state: UserControl): ControlMode {
  if (
    state.mode === 'active' &&
    state.inFlight.size === 0 &&
    Date.now() - state.lastActivity > IDLE_AFTER_MS
  ) {
    return 'idle';
  }
  return state.mode;
}

function setMode(userId: string, state: UserControl, mode: UserControl['mode']) {
  if (state.mode === mode) return;
  state.mode = mode;
  state.since = Date.now();
  for (const wake of state.waiters) wake();
  for (const listener of listeners) listener(userId);
}

function record(state: UserControl, action: ControlAction) {
  state.log.unshift(action);
  if (state.log.length > LOG_LIMIT) state.log.length = LOG_LIMIT;
}

export function onControlChange(listener: (userId: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getControlState(userId: string): ControlSnapshot {
  const state = stateFor(userId);
  const current = [...state.inFlight.values()].pop();
  return {
    mode: effectiveMode(state),
    since: new Date(state.since).toISOString(),
    conversationId: state.conversationId,
    current,
    log: state.log.slice(0, 60),
    access: { ...state.access },
  };
}

/** Actions de l'utilisateur : mettre en pause, reprendre, reprendre la main, rendre la main. */
export function applyControlCommand(
  userId: string,
  command: 'pause' | 'resume' | 'takeover' | 'handback',
): ControlSnapshot {
  const state = stateFor(userId);
  const label = {
    pause: 'Mise en pause par vous',
    resume: 'Reprise de la session',
    takeover: 'Vous avez repris la main',
    handback: 'Vous avez rendu la main à Stella',
  }[command];
  const next = {
    pause: 'paused',
    resume: 'active',
    takeover: 'stopped',
    handback: 'idle',
  }[command] as UserControl['mode'];
  if (command === 'resume') state.lastActivity = Date.now();
  if (state.mode !== next) {
    record(state, {
      id: nextId++,
      at: new Date().toISOString(),
      server: 'stella',
      tool: command,
      label,
      status: 'reussie',
    });
  }
  setMode(userId, state, next);
  return getControlState(userId);
}

export function setControlAccess(
  userId: string,
  access: Partial<Record<ControlAccess, boolean>>,
): ControlSnapshot {
  const state = stateFor(userId);
  for (const key of Object.keys(access) as ControlAccess[]) {
    if (key in DEFAULT_ACCESS && typeof access[key] === 'boolean') {
      state.access[key] = access[key] as boolean;
    }
  }
  savedAccess[userId] = { ...state.access };
  saveAccess();
  for (const listener of listeners) listener(userId);
  return getControlState(userId);
}

/** Reprise de la main par la touche Échap : vaut pour toute session qui agit sur cette machine. */
export function takeoverAllActive(): string[] {
  const stopped: string[] = [];
  for (const [userId, state] of states) {
    const mode = effectiveMode(state);
    if (mode === 'active' || mode === 'paused') {
      applyControlCommand(userId, 'takeover');
      stopped.push(userId);
    }
  }
  return stopped;
}

/** Vrai si un outil en cours envoie lui-même la touche Échap (pour ne pas confondre avec l'utilisateur). */
export function isSendingEscape(): boolean {
  for (const state of states.values()) {
    for (const action of state.inFlight.values()) {
      if (action.server === 'bureau' && /\besc(ape)?\b/i.test(action.detail ?? '')) return true;
    }
  }
  return false;
}

/** Arguments qui portent du texte libre (saisie, contenu) et non une cible : jamais lus comme des chemins. */
const FREE_TEXT_KEYS = new Set(['intention', 'intent', 'title', 'titre', 'description', 'reason', 'motif', 'text','content', 'query', 'message', 'body', 'prompt', 'pattern', 'edits', 'new_string', 'old_string']);

function pathCandidates(value: unknown, out: string[] = [], depth = 0, key = ''): string[] {
  if (depth > 4 || FREE_TEXT_KEYS.has(key.toLowerCase())) return out;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => pathCandidates(v, out, depth + 1, key));
  else if (value && typeof value === 'object') {
    Object.entries(value).forEach(([k, v]) => pathCandidates(v, out, depth + 1, k));
  }
  return out;
}

/**
 * Ressemble à un chemin ou à un nom de fichier : séparateur, extension, ou un seul mot.
 * Une phrase (« Je ferme la fenêtre « Enregistrer le mot de passe ? » ») n'en est pas un.
 */
const looksLikePath = (s: string) => /[\\/]/.test(s) || /\.[\w-]{1,8}$/.test(s) || !/\s/.test(s);

/** Renvoie le chemin sensible visé par les arguments, s'il y en a un. */
export function findSecretPath(args: unknown): string | undefined {
  return pathCandidates(args)
    .map((s) => s.trim())
    .find((s) => s.length < 1024 && !s.includes('\n') && looksLikePath(s) && SECRET_PATH.test(s));
}

const TOOL_LABELS: Record<string, string> = {
  click: 'Clique',
  'click-tool': 'Clique',
  type: 'Saisit du texte',
  'type-tool': 'Saisit du texte',
  shortcut: 'Raccourci clavier',
  'shortcut-tool': 'Raccourci clavier',
  scroll: 'Fait défiler',
  move: 'Déplace la souris',
  drag: 'Glisse-dépose',
  app: 'Gère une application',
  'app-tool': 'Gère une application',
  launch: 'Ouvre une application',
  snapshot: "Observe l'écran",
  'state-tool': "Observe l'écran",
  screenshot: "Capture l'écran",
  wait: 'Attend',
  clipboard: 'Presse-papiers',
  read_file: 'Lit un fichier',
  read_text_file: 'Lit un fichier',
  read_multiple_files: 'Lit des fichiers',
  write_file: 'Écrit un fichier',
  edit_file: 'Modifie un fichier',
  edit_block: 'Modifie un fichier',
  create_directory: 'Crée un dossier',
  list_directory: 'Liste un dossier',
  move_file: 'Déplace un fichier',
  search_files: 'Cherche des fichiers',
  start_process: 'Lance une commande',
  interact_with_process: 'Envoie une commande',
  start_search: 'Cherche dans les fichiers',
  browser_navigate: 'Ouvre une page',
  browser_click: 'Clique dans la page',
  browser_type: 'Saisit dans la page',
  browser_snapshot: 'Lit la page',
  browser_take_screenshot: 'Capture la page',
  browser_fill_form: 'Remplit un formulaire',
};

function describe(toolName: string, args: Record<string, unknown> | undefined) {
  const key = toolName.toLowerCase();
  const label = TOOL_LABELS[key] ?? TOOL_LABELS[key.replace(/-tool$/, '')] ?? toolName;
  const parts: string[] = [];
  for (const [name, value] of Object.entries(args ?? {})) {
    if (value == null || value === '') continue;
    let text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text.length > 80) text = `${text.slice(0, 77)}…`;
    parts.push(`${name} : ${text}`);
    if (parts.length >= 3) break;
  }
  return { label, detail: parts.join(' · ') };
}

export class ControlRefusal extends Error {}

/** Outils qui modifient des fichiers : une sauvegarde chiffrée est prise avant, pour le rembobinage. */
const FILE_WRITES = new Set(['write_file', 'edit_file', 'edit_block', 'move_file', 'write_pdf']);
type FileSnapshotter = (path: string, agent: string, intent: string) => Promise<unknown>;
let fileSnapshotter: FileSnapshotter | undefined;

/** Branché par le serveur sur stella-core (SnapshotFile). */
/**
 * Activité des agents vue par Constellation : chaque appel d'outil sur la machine (fichiers,
 * terminal, navigateur, bureau) est déclaré à stella-core, avec les fenêtres qu'il a ouvertes.
 * `begin` relève l'état avant l'outil (fenêtres déjà ouvertes) ; `end` déclare le résultat.
 */
export interface ActivityReport {
  userId: string;
  server: string;
  tool: string;
  label: string;
  detail: string;
}
export interface ActivityReporter {
  begin(report: ActivityReport): Promise<unknown>;
  end(token: unknown, report: ActivityReport, status: 'executed' | 'failed'): void;
}
let activityReporter: ActivityReporter | undefined;

export function setActivityReporter(reporter: ActivityReporter | undefined): void {
  activityReporter = reporter;
}

/** L'état avant l'outil ne doit jamais retarder l'agent de plus de 400 ms. */
async function beginActivity(report: ActivityReport): Promise<unknown> {
  if (!activityReporter) return undefined;
  const timeout = new Promise((resolve) => setTimeout(() => resolve(undefined), 400));
  return Promise.race([activityReporter.begin(report).catch(() => undefined), timeout]);
}

function endActivity(token: unknown, report: ActivityReport, status: 'executed' | 'failed') {
  try {
    activityReporter?.end(token, report, status);
  } catch {
    // le tableau de bord ne doit jamais faire échouer un outil
  }
}

export function setFileSnapshotter(snapshotter: FileSnapshotter | undefined): void {
  fileSnapshotter = snapshotter;
}

/** Dossiers en cours d'exploration en bureaux parallèles : l'original reste intact jusqu'à la fusion. */
let protectedFolders: (() => string[]) | undefined;

export function setProtectedFolders(provider: (() => string[]) | undefined): void {
  protectedFolders = provider;
}

const normalizePath = (p: string) => {
  const n = p.trim().replace(/\//g, '\\').replace(/\\+$/, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
};

/** Dossier protégé visé par l'écriture, s'il y en a un. */
export function findProtectedPath(paths: string[]): string | undefined {
  const folders = (protectedFolders?.() ?? []).map(normalizePath).filter(Boolean);
  if (!folders.length) return undefined;
  return paths.find((p) => {
    const n = normalizePath(p);
    return folders.some((f) => n === f || n.startsWith(`${f}\\`));
  });
}

function writtenPaths(args: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  for (const key of ['path', 'file_path', 'source', 'destination']) {
    const value = args?.[key];
    if (typeof value === 'string' && value.trim()) out.push(value);
  }
  return out;
}

function waitForChange(state: UserControl, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, 5_000);
    function done() {
      clearTimeout(timer);
      state.waiters.delete(done);
      signal?.removeEventListener('abort', aborted);
      resolve();
    }
    function aborted() {
      done();
      reject(new ControlRefusal('Action annulée.'));
    }
    state.waiters.add(done);
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

export interface GuardedInvocation {
  userId?: string;
  serverName: string;
  toolName: string;
  toolArguments?: Record<string, unknown>;
  conversationId?: string;
  signal?: AbortSignal;
}

/** Garde un appel d'outil qui agit sur la machine ; les autres serveurs passent sans changement. */
export async function guardControlledTool<T>(
  invocation: GuardedInvocation,
  run: () => Promise<T>,
): Promise<T> {
  const access = CONTROLLED_SERVERS[invocation.serverName];
  if (!access || !invocation.userId) return run();
  const { userId, serverName, toolName, toolArguments } = invocation;
  const state = stateFor(userId);
  const { label, detail } = describe(toolName, toolArguments);
  const refuse = (reason: string): never => {
    record(state, {
      id: nextId++,
      at: new Date().toISOString(),
      server: serverName,
      tool: toolName,
      label,
      detail: reason,
      status: 'refusee',
    });
    for (const listener of listeners) listener(userId);
    throw new ControlRefusal(reason);
  };

  if (state.mode === 'stopped') {
    refuse(
      "L'utilisateur a repris la main sur son ordinateur. N'agissez plus sur la machine ; expliquez où vous en êtes et attendez qu'il vous rende la main.",
    );
  }
  if (!state.access[access]) {
    refuse(
      `L'utilisateur a retiré l'accès « ${access} » pour cette session. Ne réessayez pas ; proposez une autre façon de faire ou demandez-lui de rétablir l'accès dans Mode contrôle.`,
    );
  }
  const secret = findSecretPath(toolArguments);
  if (secret) {
    refuse(
      `Accès refusé : « ${secret} » contient des secrets (mots de passe, clés, .env). Stella n'y touche jamais ; seul l'utilisateur peut les confier lui-même.`,
    );
  }

  if (FILE_WRITES.has(toolName.toLowerCase())) {
    const locked = findProtectedPath(writtenPaths(toolArguments));
    if (locked) {
      refuse(
        `« ${locked} » est en cours d'exploration en bureaux parallèles : l'original reste intact jusqu'à la fusion. Travaillez dans le dossier de votre branche.`,
      );
    }
  }

  const pausedSince = Date.now();
  while (state.mode === 'paused') {
    if (Date.now() - pausedSince > PAUSE_LIMIT_MS) {
      refuse("La session est en pause depuis trop longtemps. Attendez que l'utilisateur la relance.");
    }
    await waitForChange(state, invocation.signal);
    if ((state.mode as ControlMode) === 'stopped') {
      refuse("L'utilisateur a repris la main pendant la pause. N'agissez plus sur la machine.");
    }
  }

  const action: ControlAction = {
    id: nextId++,
    at: new Date().toISOString(),
    server: serverName,
    tool: toolName,
    label,
    detail,
    status: 'en_cours',
  };
  state.inFlight.set(action.id, action);
  if (invocation.conversationId) state.conversationId = invocation.conversationId;
  state.lastActivity = Date.now();
  setMode(userId, state, 'active');
  record(state, action);
  for (const listener of listeners) listener(userId);
  // Les actions de bureau de Constellation sont déjà tracées par stella-core lui-même.
  const report: ActivityReport = { userId, server: serverName, tool: toolName, label, detail };
  const tracked = serverName !== 'constellation';
  let token: unknown;
  try {
    if (fileSnapshotter && FILE_WRITES.has(toolName.toLowerCase())) {
      for (const file of writtenPaths(toolArguments)) {
        await fileSnapshotter(file, `stella@${userId}`, `Sauvegarde avant : ${label} (${file})`).catch(() => undefined);
      }
    }
    if (tracked) token = await beginActivity(report);
    const result = await run();
    action.status = 'reussie';
    if (tracked) endActivity(token, report, 'executed');
    return result;
  } catch (error) {
    action.status = 'echouee';
    if (tracked) endActivity(token, report, 'failed');
    throw error;
  } finally {
    state.inFlight.delete(action.id);
    state.lastActivity = Date.now();
    for (const listener of listeners) listener(userId);
  }
}

/** Réservé aux tests. */
export function resetControlState(): void {
  states.clear();
  listeners.clear();
  savedAccess = {};
  accessLoaded = true;
}
