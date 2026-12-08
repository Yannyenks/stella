// Scan manuel :  node cli.mjs scan [dossier…]   |   recherche :  node cli.mjs cherche "mots"   |   node cli.mjs etat
import { createIndexStore } from './store.mjs';
import { scan, defaultRoots } from './scanner.mjs';

const [command, ...args] = process.argv.slice(2);
const store = createIndexStore(process.env.STELLA_POSTGRES_URI);
await store.migrate();
try {
  if (command === 'scan') {
    const roots = args.length ? args : defaultRoots();
    console.log('Racines :', roots.join(' | '));
    const started = Date.now();
    const result = await scan(store, { roots, onProgress: (p) => console.log(`  vus ${p.seen} · indexés ${p.indexed} · inchangés ${p.unchanged} · exclus ${p.excluded} · illisibles ${p.failed}`) });
    console.log(`Terminé en ${Math.round((Date.now() - started) / 1000)} s :`, result);
  } else if (command === 'cherche') {
    for (const r of await store.search({ query: args.join(' ') })) console.log(`${r.path}\n   ${r.extrait || ''}`);
  } else {
    console.log(JSON.stringify(await store.stats(), null, 2));
  }
} finally {
  await store.close();
}
