// Génère stella-design-system.html : une page autonome qui présente tout le design system
// (charte, couleurs dans les deux thèmes, typographie, espacements, composants en direct).
// Usage : node design-system/build.mjs
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(dir, p), 'utf8');
const tokens = JSON.parse(read('tokens.json'));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// --- tokens → CSS (thème Jour par défaut, Nuit selon le système ou le choix explicite) ---
const [light, dark] = tokens.color.themes.map((t) => t.id);
const colorVal = (t, theme) => {
  const v = typeof t.value === 'string' ? t.value : t.value[theme] ?? t.value[light];
  return v.startsWith('{') ? `var(--${v.slice(1, -1)})` : v;
};
const decl = (theme) =>
  [...tokens.color.tokens.map((t) => `--${t.name}: ${colorVal(t, theme)};`),
   ...tokens.shadow.tokens.map((t) => `--${t.name}: ${typeof t.value === 'string' ? t.value : t.value[theme] ?? t.value[light]};`)].join(' ');
const fixed = [
  ...tokens.spacing.tokens.map((t) => `--${t.name}: ${t.value};`),
  ...tokens.radius.tokens.map((t) => `--${t.name}: ${t.value};`),
  ...Object.entries(tokens.type.families).map(([k, v]) => `--font-${k}: ${v};`),
].join(' ');
const typeClasses = tokens.type.groups
  .flatMap((g) => g.styles.map((s) => `.${s.name} { font-family: var(--font-${s.family ?? g.family}); font-size: ${s.fontSize}; line-height: ${s.lineHeight}; font-weight: ${s.fontWeight};${s.letterSpacing ? ` letter-spacing: ${s.letterSpacing};` : ''} }`))
  .join('\n');
const tokensCss = `:root { ${decl(light)} ${fixed} color-scheme: light; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${decl(dark)} color-scheme: dark; } }
:root[data-theme="dark"] { ${decl(dark)} color-scheme: dark; }
${typeClasses}`;

// --- markdown minimal (titres, listes, paragraphes, code, gras) ---
const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*\s][^*]*)\*/g, '<em>$1</em>');
function md(text) {
  const out = [];
  let list = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^- /.test(line)) {
      if (!list) { out.push('<ul>'); list = true; }
      out.push(`<li>${inline(line.slice(2))}</li>`);
      continue;
    }
    if (list) { out.push('</ul>'); list = false; }
    if (/^## /.test(line)) out.push(`<h3 class="h3">${inline(line.slice(3))}</h3>`);
    else if (/^# /.test(line)) continue;
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push('</ul>');
  return out.join('\n');
}

// --- composants : corps et script de chaque aperçu ---
const order = JSON.parse(/@ds-bundle: (\{.*\}) \*\//.exec(read('components/bundle.js'))[1]).components.map((c) => c.name);
const components = order.map((name) => {
  const html = read(`components/${name}/preview.html`);
  const body = /<body[^>]*>([\s\S]*?)<script>/.exec(html)[1].trim().replace('id="root"', `id="root-${name}"`);
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1].replace("getElementById('root')", `getElementById('root-${name}')`);
  const subtitle = /subtitle="([^"]*)"/.exec(html)?.[1] ?? '';
  const guide = read(`components/${name}/README.md`);
  return { name, body, script, subtitle, guide };
});
const cover = read('components/Cover/preview.html');
const coverStyle = /<style>([\s\S]*?)<\/style>/.exec(cover)[1].replace(/html, body \{[^}]*\}/, '');
const coverBody = /<body>([\s\S]*?)<\/body>/.exec(cover)[1];
const logo = existsSync(join(dir, 'assets/Logos/stella-plume.svg')) ? read('assets/Logos/stella-plume.svg') : '';

const swatches = tokens.color.tokens
  .map((t) => `<div class="sw"><span class="sw-chip" style="background: var(--${t.name})"></span>
  <div class="sw-text"><code>${t.name}</code><span class="caption sw-vals">${esc(colorVal(t, light))} · ${esc(colorVal(t, dark))}</span><span class="caption">${esc(t.usage)}</span></div></div>`)
  .join('\n');
const typeRows = tokens.type.groups
  .flatMap((g) => g.styles.map((s) => `<div class="ty"><div class="ty-meta"><code>${s.name}</code><span class="caption">${s.fontSize} / ${s.lineHeight} · ${s.fontWeight}</span></div>
  <div class="${s.name} ty-sample">${esc(s.sample ?? s.name)}</div><p class="caption ty-use">${esc(s.usage ?? '')}</p></div>`))
  .join('\n');
const spaceRows = tokens.spacing.tokens
  .map((t) => `<div class="sp"><code>${t.name}</code><span class="sp-bar" style="width: var(--${t.name})"></span><span class="caption">${t.value} · ${esc(t.usage)}</span></div>`)
  .join('\n');
const radiusRows = tokens.radius.tokens
  .map((t) => `<div class="ra"><span class="ra-box" style="border-radius: var(--${t.name})"></span><code>${t.name}</code><span class="caption">${t.value}</span></div>`)
  .join('\n');
const componentSections = components
  .map((c) => `<article class="comp" id="c-${c.name}">
  <header class="comp-head"><h3 class="h2">${c.name}</h3><span class="caption">${esc(c.subtitle)}</span></header>
  <div class="comp-stage">${c.body}</div>
  <div class="comp-guide body">${md(c.guide)}</div>
</article>`)
  .join('\n');

const page = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>STELLA Design System</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Outfit:wght@500;600;700&family=Inter:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">
<style>
${tokensCss}
${read('components/bundle.css').replace(/@import[^;]+;/, '')}
${coverStyle}
* { box-sizing: border-box; }
body { margin: 0; background: var(--surface-000); color: var(--ink); font-family: var(--font-sans); font-size: 15px; line-height: 23px; }
.wrap { max-width: 1120px; margin: 0 auto; padding-inline: var(--space-4); padding-block: var(--space-6) var(--space-16); }
.bar { position: sticky; top: env(safe-area-inset-top, 0px); z-index: 5; background: var(--surface-000); border-bottom: 1px solid var(--line); }
.bar-in { max-width: 1120px; margin: 0 auto; padding: var(--space-3) var(--space-4); display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: var(--space-2); font: 600 17px/1 var(--font-display); letter-spacing: 0.06em; }
.brand svg { width: 28px; height: 28px; }
.nav { display: flex; gap: var(--space-1); flex-wrap: wrap; }
.nav a { color: var(--ink-muted); text-decoration: none; font: 600 13px/18px var(--font-sans); padding: 6px 10px; border-radius: var(--radius-sm); }
.nav a:hover, .nav a:focus-visible { color: var(--ink); background: var(--surface-200); outline: none; }
.cover-frame .cover { margin: 0 auto; }
.cover-frame { overflow-x: auto; margin-block: var(--space-6) var(--space-12); border: 1px solid var(--line); border-radius: var(--radius-lg); }
section { margin-top: var(--space-16); }
section > h2 { margin: 0 0 var(--space-2); }
.lede { color: var(--ink-muted); max-width: 68ch; margin: 0 0 var(--space-8); }
.book { max-width: 72ch; }
.book p, .book li { color: var(--ink); }
.book ul { padding-left: 20px; display: grid; gap: var(--space-2); }
.book h3 { margin: var(--space-8) 0 var(--space-3); }
code { font-family: var(--font-mono); font-size: 13px; background: var(--surface-200); padding: 1px 6px; border-radius: var(--radius-sm); overflow-wrap: anywhere; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: var(--space-4); }
.sw { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: var(--space-3); align-items: start; }
.sw-chip { width: 56px; height: 56px; border-radius: var(--radius-md); border: 1px solid var(--line); }
.sw-text { display: grid; gap: 2px; min-width: 0; }
.sw-vals { font-family: var(--font-mono); }
.caption { color: var(--ink-muted); }
.ty { display: grid; grid-template-columns: 180px minmax(0, 1fr); gap: var(--space-2) var(--space-6); padding-block: var(--space-4); border-top: 1px solid var(--line); }
.ty-meta { display: grid; gap: var(--space-1); align-content: start; }
.ty-sample { min-width: 0; overflow-wrap: anywhere; }
.ty-use { grid-column: 2; margin: 0; }
.sp, .ra { display: flex; align-items: center; gap: var(--space-4); padding-block: var(--space-2); flex-wrap: wrap; }
.sp code { width: 88px; }
.sp-bar { height: 12px; background: var(--brass); border-radius: 2px; }
.ra-row { display: flex; gap: var(--space-8); flex-wrap: wrap; }
.ra { flex-direction: column; align-items: flex-start; }
.ra-box { width: 72px; height: 72px; background: var(--surface-100); border: 2px solid var(--line-strong); }
.comp { padding-block: var(--space-8); border-top: 1px solid var(--line); display: grid; gap: var(--space-4); }
.comp-head { display: flex; align-items: baseline; gap: var(--space-3); flex-wrap: wrap; }
.comp-head h3 { margin: 0; }
.comp-stage { background: var(--surface-000); border: 1px dashed var(--line); border-radius: var(--radius-lg); padding: var(--space-6); min-width: 0; }
.comp-guide { max-width: 72ch; }
.comp-guide ul { padding-left: 20px; display: grid; gap: var(--space-2); }
.theme { display: inline-flex; border: 1px solid var(--line-strong); border-radius: var(--radius-pill); padding: 2px; }
.theme button { border: 0; background: transparent; color: var(--ink-muted); font: 600 12px/16px var(--font-sans); padding: 6px 12px; border-radius: var(--radius-pill); cursor: pointer; }
.theme button[aria-pressed="true"] { background: var(--night); color: var(--ink-on-night); }
.theme button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
@media (max-width: 640px) { .ty { grid-template-columns: minmax(0, 1fr); } .ty-use { grid-column: 1; } }
</style>
</head>
<body>
<header class="bar"><div class="bar-in">
  <div class="brand">${logo}<span>STELLA</span><span class="caption" style="font: 400 12px/16px var(--font-sans); letter-spacing: 0">Design System</span></div>
  <nav class="nav" aria-label="Sections">
    <a href="#charte">Charte</a><a href="#couleurs">Couleurs</a><a href="#typographie">Typographie</a><a href="#espace">Espace</a><a href="#composants">Composants</a>
  </nav>
  <div class="theme" role="group" aria-label="Thème">
    <button type="button" data-set="system" aria-pressed="true">Système</button>
    <button type="button" data-set="light" aria-pressed="false">Jour</button>
    <button type="button" data-set="dark" aria-pressed="false">Nuit</button>
  </div>
</div></header>
<main class="wrap">
  <div class="cover-frame">${coverBody}</div>
  <section id="charte"><h2 class="h1">Charte</h2><div class="book body">${md(read('README.md'))}</div></section>
  <section id="couleurs"><h2 class="h1">Couleurs</h2><p class="lede">Chaque token a une valeur pour le thème Jour et une pour le thème Nuit, affichées dans cet ordre. Changez de thème en haut de la page pour les voir appliquées.</p><div class="grid">${swatches}</div></section>
  <section id="typographie"><h2 class="h1">Typographie</h2><p class="lede">Outfit pour les titres, Inter pour le texte, IBM Plex Mono pour les données exactes.</p>${typeRows}</section>
  <section id="espace"><h2 class="h1">Espace et formes</h2><p class="lede">Une grille de 4 px, quatre rayons et une seule surface flottante à la fois.</p>${spaceRows}<div class="ra-row" style="margin-top: var(--space-8)">${radiusRows}</div></section>
  <section id="composants"><h2 class="h1">Composants</h2><p class="lede">Les composants propres à STELLA, rendus en direct à partir du bundle. Les données affichées sont des exemples.</p>${componentSections}</section>
</main>
<script src="https://cdn.jsdelivr.net/npm/react@18.3.1/umd/react.production.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/react-dom@18.3.1/umd/react-dom.production.min.js"></script>
<script>
${read('components/bundle.js')}
</script>
<script>
  var S = window.Stella, h = React.createElement;
${components.map((c) => c.script).join('\n')}
  (function () {
    var buttons = document.querySelectorAll('.theme button');
    function apply(mode) {
      if (mode === 'system') document.documentElement.removeAttribute('data-theme');
      else document.documentElement.setAttribute('data-theme', mode);
      buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.set === mode)); });
      try { localStorage.setItem('stella-ds-theme', mode); } catch (e) {}
    }
    buttons.forEach(function (b) { b.addEventListener('click', function () { apply(b.dataset.set); }); });
    try { var saved = localStorage.getItem('stella-ds-theme'); if (saved) apply(saved); } catch (e) {}
  })();
</script>
</body>
</html>
`;
writeFileSync(join(dir, 'stella-design-system.html'), page);
console.log('stella-design-system.html généré :', Math.round(page.length / 1024), 'Ko,', components.length, 'composants');
