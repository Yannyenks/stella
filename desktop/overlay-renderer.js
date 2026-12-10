// Rendu des curseurs fantômes : un curseur par agent (couleur et nom), traînée lumineuse violette,
// halo au moment de l'action, bulle d'intention. Disparaît après quelques secondes d'inactivité.
'use strict';

const PALETTE = ['#8b5cf6', '#22d3ee', '#f472b6', '#facc15', '#34d399', '#fb923c'];
const NAMES = new Map();
const agents = new Map();
const canvas = document.getElementById('traine');
const ctx = canvas.getContext('2d');
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

function resize() {
  canvas.width = innerWidth * devicePixelRatio;
  canvas.height = innerHeight * devicePixelRatio;
  ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
}
addEventListener('resize', resize);
resize();

function colorOf(name) {
  if (!NAMES.has(name)) NAMES.set(name, PALETTE[NAMES.size % PALETTE.length]);
  return NAMES.get(name);
}

const label = (name) => name.charAt(0).toUpperCase() + name.slice(1);

function agentFor(name) {
  let a = agents.get(name);
  if (a) return a;
  const color = colorOf(name);
  const el = document.createElement('div');
  el.className = 'agent';
  el.innerHTML =
    `<svg viewBox="0 0 24 24"><path d="M4 2l16 9-7 2-3 7z" fill="${color}" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>` +
    `<div class="nom" style="background:${color}"></div><div class="bulle"></div>`;
  el.querySelector('.nom').textContent = label(name);
  document.body.appendChild(el);
  a = { el, color, x: innerWidth / 2, y: innerHeight / 2, tx: innerWidth / 2, ty: innerHeight / 2, trail: [], seen: performance.now() };
  agents.set(name, a);
  return a;
}

function halo(x, y, color) {
  const h = document.createElement('div');
  h.className = 'halo';
  h.style.left = `${x}px`;
  h.style.top = `${y}px`;
  h.style.borderColor = color;
  document.body.appendChild(h);
  setTimeout(() => h.remove(), 800);
}

let frozen = false;

window.stellaOverlay.onEvent((e) => {
  if (e.kind === 'emergency_stop') {
    frozen = true;
    document.getElementById('arret').style.display = 'block';
    return;
  }
  if (e.kind === 'direct_mode') {
    document.getElementById('direct').style.display = e.active && !frozen ? 'block' : 'none';
    return;
  }
  if (e.kind === 'resume') {
    frozen = false;
    document.getElementById('arret').style.display = 'none';
    return;
  }
  if (e.kind !== 'action' || !e.agent) return;
  const a = agentFor(e.agent);
  a.seen = performance.now();
  a.el.style.opacity = '1';
  const bubble = a.el.querySelector('.bulle');
  // L'intention est affichée comme du texte, jamais interprétée.
  bubble.textContent = e.decision === 'allow' ? e.intent || e.op : `${e.intent || e.op} — ${e.decision === 'ask' ? 'votre accord est nécessaire' : 'refusé'}`;
  a.el.classList.toggle('refus', e.decision !== 'allow');
  a.el.classList.add('parle');
  clearTimeout(a.bubbleTimer);
  a.bubbleTimer = setTimeout(() => a.el.classList.remove('parle'), 3500);
  if (e.x != null && e.y != null) {
    a.tx = e.x;
    a.ty = e.y;
    if (e.status === 'executed') setTimeout(() => halo(e.x, e.y, a.color), reduced ? 0 : 450);
  }
});

function frame(now) {
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  for (const [name, a] of agents) {
    if (!frozen) {
      const k = reduced ? 1 : 0.14;
      a.x += (a.tx - a.x) * k;
      a.y += (a.ty - a.y) * k;
    }
    a.trail.push({ x: a.x, y: a.y });
    if (a.trail.length > 22) a.trail.shift();
    if (!reduced && a.trail.length > 1) {
      for (let i = 1; i < a.trail.length; i++) {
        const t = i / a.trail.length;
        ctx.strokeStyle = `rgba(169, 120, 255, ${t * 0.55})`;
        ctx.lineWidth = 6 * t;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(a.trail[i - 1].x, a.trail[i - 1].y);
        ctx.lineTo(a.trail[i].x, a.trail[i].y);
        ctx.stroke();
      }
    }
    a.el.style.transform = `translate(${a.x - 4}px, ${a.y - 3}px)`;
    if (now - a.seen > 6000) {
      a.el.style.opacity = '0';
      if (now - a.seen > 7000) {
        a.el.remove();
        agents.delete(name);
      }
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
