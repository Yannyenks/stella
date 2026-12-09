const { execFile } = require('child_process');
const { logger } = require('@librechat/data-schemas');

/**
 * STELLA Constellation : tout ce que font les agents est visible, quel que soit l'outil.
 *
 * Chaque appel d'outil sur la machine (fichiers, terminal, navigateur, bureau) est déclaré à
 * stella-core : il apparaît dans la frise, sur le rail et sur l'étoile de l'agent. Les fenêtres
 * qui s'ouvrent pendant l'appel sont rattachées à l'agent et envoyées sur un écran invisible :
 * l'agent continue d'y travailler, l'utilisateur garde son bureau et suit tout en direct.
 *
 * Une fenêtre n'est rattachée que si elle a été lancée par les outils de Stella (filiation des
 * processus) : une fenêtre que l'utilisateur ouvre au même moment n'est jamais déplacée.
 */
const OWN_APPS = /^(electron|stella|stella-core)(\.exe)?$/i;
/** Processus lancés par les outils de Stella : serveurs MCP livrés, navigateur piloté, uv. */
const AGENT_TOOLING = /([\\/]\.runtime[\\/]mcp[\\/]|[\\/]runtime[\\/]mcp[\\/]|desktop-commander|server-filesystem|@playwright|ms-playwright|playwright-core|windows-mcp|[\\/]stella-core[\\/]clients[\\/]|mission-engine|document-index)/i;
const CHECKS_MS = [400, 1200, 2500];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Processus du système : identifiant → { parent, commande } (Windows). */
function processTable() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(new Map());
    const script =
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)" }';
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 8000 }, (error, stdout) => {
      const table = new Map();
      if (!error) {
        for (const line of stdout.split(/\r?\n/)) {
          const [pid, parent, ...rest] = line.split('\t');
          if (pid) table.set(Number(pid), { parent: Number(parent), command: rest.join('\t') });
        }
      }
      resolve(table);
    });
  });
}

/** Vrai si le processus descend d'un outil de Stella. */
function launchedByAgent(pid, table) {
  let current = pid;
  for (let depth = 0; depth < 15 && current; depth++) {
    const entry = table.get(current);
    if (!entry) return false;
    if (AGENT_TOOLING.test(entry.command || '')) return true;
    if (entry.parent === current) return false;
    current = entry.parent;
  }
  return false;
}

function createActivityReporter(core) {
  const agentOf = (report) => `stella@${report.userId}`;

  async function invisibleScreen() {
    const screens = await core.screens();
    return screens.find((s) => s.kind === 'virtual')?.id ?? (await core.createScreen(1920, 1080)).find((s) => s.kind === 'virtual')?.id;
  }

  async function adoptNewWindows(before, report) {
    let table = null;
    for (const wait of CHECKS_MS) {
      await sleep(wait);
      const fresh = (await core.windows()).filter((w) => !before.has(w.window) && !OWN_APPS.test(w.app || '') && !/\bSTELLA\b/.test(w.title || ''));
      if (!fresh.length) continue;
      table = table ?? (await processTable());
      for (const w of fresh) {
        before.add(w.window);
        if (!launchedByAgent(w.pid, table)) continue; // fenêtre de l'utilisateur : on n'y touche pas
        await core.note({
          agent: agentOf(report),
          intent: `Fenêtre ouverte : ${w.title || w.app}`,
          op: 'fenetre.ouverte',
          app: w.app || '',
          windows: [w.window],
        });
        // L'agent continue sur un écran invisible ; l'utilisateur garde son bureau.
        try {
          const screen = await invisibleScreen();
          if (screen) await core.moveWindow(w.window, screen);
        } catch (error) {
          logger.debug(`[STELLA] fenêtre ${w.window} laissée sur l'écran réel : ${error.message}`);
        }
      }
    }
  }

  return {
    /** Fenêtres déjà ouvertes avant l'outil. */
    async begin() {
      return new Set((await core.windows()).map((w) => w.window));
    },
    end(before, report, status) {
      (async () => {
        await core.note({
          agent: agentOf(report),
          intent: `${report.label}${report.detail ? ` — ${report.detail}` : ''}`.slice(0, 300),
          op: `${report.server}.${report.tool}`.slice(0, 80),
          status,
        });
        if (before instanceof Set) await adoptNewWindows(before, report);
      })().catch((error) => logger.debug(`[STELLA] activité non déclarée : ${error.message}`));
    },
  };
}

module.exports = { createActivityReporter, launchedByAgent, AGENT_TOOLING };
