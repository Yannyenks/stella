// Télécharge, pour le système de la machine de fabrication, les composants livrés avec STELLA :
// PostgreSQL 16, MongoDB, les outils MCP (fichiers, terminal, navigateur) et le petit modèle vocal
// français de l'orbe (Vosk). Résultat dans ../.runtime,
// la même disposition que sur la machine de développement, puis lu par build-resources.mjs.
//
// Versions : STELLA_MONGO_VERSION (8.2.6), STELLA_PG_WINDOWS (16.16-1), PostgreSQL macOS/Linux :
// dernière 16.x publiée par le projet zonky « embedded-postgres-binaries » (Maven Central).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rt = path.resolve(here, '..', '.runtime');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-runtime-'));
const platform = process.platform;
const arch = process.arch;
const MONGO = process.env.STELLA_MONGO_VERSION || '8.2.6';
const PG_WINDOWS = process.env.STELLA_PG_WINDOWS || '16.16-1';

async function download(url, name) {
  const file = path.join(tmp, name);
  console.log(`  téléchargement ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Téléchargement impossible (${res.status}) : ${url}`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}

/** `tar` (bsdtar sous Windows et macOS) sait extraire .zip, .tgz et .txz. */
const extract = (archive, to) => {
  fs.mkdirSync(to, { recursive: true });
  execFileSync('tar', ['-xf', archive, '-C', to], { stdio: 'inherit' });
};

async function postgres() {
  const target = path.join(rt, 'pgsql');
  if (fs.existsSync(path.join(target, 'bin'))) return console.log('PostgreSQL déjà présent');
  if (platform === 'win32') {
    const zip = await download(`https://get.enterprisedb.com/postgresql/postgresql-${PG_WINDOWS}-windows-x64-binaries.zip`, 'pg.zip');
    extract(zip, rt); // l'archive contient déjà le dossier pgsql/
    return;
  }
  const artifact = `embedded-postgres-binaries-${platform === 'darwin' ? 'darwin' : 'linux'}-${arch === 'arm64' ? 'arm64v8' : 'amd64'}`;
  const base = `https://repo1.maven.org/maven2/io/zonky/test/postgres/${artifact}`;
  const meta = await (await fetch(`${base}/maven-metadata.xml`)).text();
  const version = [...meta.matchAll(/<version>(16\.[0-9.]+)<\/version>/g)]
    .map((m) => m[1])
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .pop();
  if (!version) throw new Error(`Aucune version 16 de PostgreSQL trouvée pour ${artifact}`);
  const jar = await download(`${base}/${version}/${artifact}-${version}.jar`, 'pg.jar');
  const unpacked = path.join(tmp, 'pg-jar');
  extract(jar, unpacked);
  const txz = fs.readdirSync(unpacked).find((f) => f.endsWith('.txz'));
  extract(path.join(unpacked, txz), target);
  console.log(`PostgreSQL ${version}`);
}

async function mongo() {
  const target = path.join(rt, 'mongodb', 'bin');
  if (fs.existsSync(target)) return console.log('MongoDB déjà présent');
  const url =
    platform === 'win32'
      ? `https://fastdl.mongodb.org/windows/mongodb-windows-x86_64-${MONGO}.zip`
      : platform === 'darwin'
        ? `https://fastdl.mongodb.org/osx/mongodb-macos-${arch === 'arm64' ? 'arm64' : 'x86_64'}-${MONGO}.tgz`
        : `https://fastdl.mongodb.org/linux/mongodb-linux-x86_64-ubuntu2204-${MONGO}.tgz`;
  const archive = await download(url, path.basename(url));
  const unpacked = path.join(tmp, 'mongo');
  extract(archive, unpacked);
  const dir = fs.readdirSync(unpacked).find((d) => d.startsWith('mongodb'));
  fs.mkdirSync(target, { recursive: true });
  const exe = platform === 'win32' ? 'mongod.exe' : 'mongod';
  fs.copyFileSync(path.join(unpacked, dir, 'bin', exe), path.join(target, exe));
  fs.chmodSync(path.join(target, exe), 0o755);
  console.log(`MongoDB ${MONGO}`);
}

/** Modèle Vosk de l'écoute des mots-clés (« stop », « autoriser », « refuser »), 41 Mo. */
const VOSK_MODEL = 'vosk-model-small-fr-0.22';
async function voskModel() {
  const target = path.join(rt, 'voice', 'modeles');
  if (fs.existsSync(path.join(target, VOSK_MODEL, 'am', 'final.mdl'))) return console.log('Modèle vocal déjà présent');
  const zip = await download(`https://alphacephei.com/vosk/models/${VOSK_MODEL}.zip`, 'vosk.zip');
  extract(zip, target);
  if (!fs.existsSync(path.join(target, VOSK_MODEL, 'am', 'final.mdl'))) throw new Error('Modèle vocal incomplet');
  console.log('Modèle vocal prêt');
}

/** Voix rapide de STELLA (Piper, français, 63 Mo) : parole fluide sur processeur, hors ligne. */
const PIPER_VOICE = 'fr_FR-siwis-medium';
async function piperVoice() {
  const target = path.join(rt, 'piper');
  if (fs.existsSync(path.join(target, `${PIPER_VOICE}.onnx`))) return console.log('Voix rapide déjà présente');
  fs.mkdirSync(target, { recursive: true });
  for (const ext of ['.onnx', '.onnx.json']) {
    const file = await download(`https://huggingface.co/rhasspy/piper-voices/resolve/main/fr/fr_FR/siwis/medium/${PIPER_VOICE}${ext}`, `${PIPER_VOICE}${ext}`);
    fs.copyFileSync(file, path.join(target, `${PIPER_VOICE}${ext}`));
  }
  console.log('Voix rapide prête');
}

function mcpTools() {
  const target = path.join(rt, 'mcp');
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(path.join(here, 'runtime-mcp', 'package.json'), path.join(target, 'package.json'));
  execFileSync(platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: target, stdio: 'inherit', shell: platform === 'win32' });
  console.log('Outils MCP installés');
}

await postgres();
await mongo();
await voskModel();
await piperVoice();
mcpTools();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`Composants prêts dans ${rt}`);
