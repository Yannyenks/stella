// Essai réel : lance le Studio comme STELLA le fait et crée une image (clé « image » requise).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-studio-smoke-'));
const client = new Client({ name: 'smoke', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(here, '..', 'server.mjs')], env: { ...process.env, STELLA_IMAGES_DIR: out } }));
const tools = await client.listTools();
console.log('outils :', tools.tools.map((t) => t.name).join(', '));
const t0 = Date.now();
const r = await client.callTool({ name: 'creer_image', arguments: { description: 'A premium violet holographic constellation over a modern African city skyline at night, cinematic', format: 'paysage' } });
console.log(r.isError ? 'ÉCHEC' : 'OK', `${Date.now() - t0} ms`, r.content.map((c) => (c.type === 'image' ? `image ${c.mimeType} ${Math.round(c.data.length * 0.75 / 1024)} Ko` : c.text)).join(' | '));
await client.close();
