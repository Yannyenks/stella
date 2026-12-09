const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const forge = require('node-forge');
const QRCode = require('qrcode');
const { logger } = require('@librechat/data-schemas');

/**
 * STELLA : accès à distance au tableau de bord, chiffré en TLS mutuel (mTLS).
 *
 * - Autorité de certification propre à ce PC ; sa clé privée est protégée par la session Windows (DPAPI).
 * - Serveur HTTPS sur le réseau local (3443 par défaut) qui exige un certificat d'appareil signé par
 *   cette autorité ET présent dans la liste des appareils (la révocation le retire). Il relaie vers
 *   STELLA (127.0.0.1:3080), WebSocket compris ; le compte STELLA reste demandé en plus.
 * - Appairage : un certificat d'appareil (PKCS#12 protégé par un code à usage unique) est servi une
 *   seule fois, pendant 10 minutes, par un petit serveur HTTPS dédié (3444) ; le QR code y mène.
 * Désactivé par défaut ; STELLA lui-même n'écoute qu'en local.
 */
const DIR = () => process.env.STELLA_REMOTE_DIR || path.join(os.homedir(), '.stella', 'distant');
const PAIR_TTL_MS = 10 * 60_000;

/** Protection d'un secret par la session Windows (DPAPI) ; ailleurs, fichier lisible par l'utilisateur seul. */
function dpapi(mode, data) {
  if (process.platform !== 'win32') return data;
  const script =
    'Add-Type -AssemblyName System.Security; $in=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
    `$out=[Security.Cryptography.ProtectedData]::${mode}($in,$null,'CurrentUser'); [Console]::Out.Write([Convert]::ToBase64String($out))`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input: data.toString('base64'), windowsHide: true });
  if (r.status !== 0) throw new Error(`protection DPAPI impossible : ${String(r.stderr).trim().slice(0, 200)}`);
  return Buffer.from(String(r.stdout).trim(), 'base64');
}

function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data, { mode: 0o600 });
}

function serial() {
  // Numéro de série positif (premier octet < 0x80), 16 octets.
  const bytes = crypto.randomBytes(16);
  bytes[0] &= 0x7f;
  return bytes.toString('hex');
}

/** Paire de clés RSA générée par OpenSSL (Node), rapide, puis convertie pour node-forge. */
function newKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKey: forge.pki.privateKeyFromPem(privateKey), publicKey: forge.pki.publicKeyFromPem(publicKey) };
}

function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

function makeCert({ subject, issuer, issuerKey, publicKey, days, ca = false, client = false, altNames = [] }) {
  const cert = forge.pki.createCertificate();
  cert.publicKey = publicKey;
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + days * 86_400_000);
  cert.setSubject(subject);
  cert.setIssuer(issuer);
  const extensions = [{ name: 'basicConstraints', cA: ca, critical: true }];
  if (ca) extensions.push({ name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true });
  else {
    extensions.push({ name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true });
    extensions.push({ name: 'extKeyUsage', serverAuth: !client, clientAuth: client });
  }
  if (altNames.length) extensions.push({ name: 'subjectAltName', altNames });
  cert.setExtensions(extensions);
  cert.sign(issuerKey, forge.md.sha256.create());
  return cert;
}

/** Noms en UTF-8 (accents des noms d'appareils) ; node-forge les corromprait sinon. */
const attrs = (cn) => [
  { name: 'commonName', value: forge.util.encodeUtf8(cn), valueTagClass: forge.asn1.Type.UTF8 },
  { name: 'organizationName', value: 'STELLA' },
];

function createRemote({ target = { host: '127.0.0.1', port: 3080 }, port = 3443, pairPort = 3444 } = {}) {
  let server = null;
  let pairServer = null;
  let pending = null; // { token, p12, code, name, serial, expires }

  const files = {
    caKey: () => path.join(DIR(), 'autorite.cle'),
    caCert: () => path.join(DIR(), 'autorite.pem'),
    devices: () => path.join(DIR(), 'appareils.json'),
    settings: () => path.join(DIR(), 'reglages.json'),
  };

  const readJson = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  };
  const devices = () => readJson(files.devices(), []);
  const saveDevices = (list) => writePrivate(files.devices(), JSON.stringify(list, null, 2));

  /** Autorité de certification de ce PC (créée au premier usage). */
  function authority() {
    if (fs.existsSync(files.caKey()) && fs.existsSync(files.caCert())) {
      const keyPem = dpapi('Unprotect', fs.readFileSync(files.caKey())).toString('utf8');
      return { key: forge.pki.privateKeyFromPem(keyPem), cert: forge.pki.certificateFromPem(fs.readFileSync(files.caCert(), 'utf8')) };
    }
    const keys = newKeys();
    // Nom en ASCII : il est recopié tel quel comme émetteur de chaque certificat signé.
    const subject = attrs(`STELLA ${os.hostname().replace(/[^ -~]/g, '')} - autorite locale`);
    const cert = makeCert({ subject, issuer: subject, issuerKey: keys.privateKey, publicKey: keys.publicKey, days: 3650, ca: true });
    writePrivate(files.caKey(), dpapi('Protect', Buffer.from(forge.pki.privateKeyToPem(keys.privateKey))));
    writePrivate(files.caCert(), forge.pki.certificateToPem(cert));
    return { key: keys.privateKey, cert };
  }

  /** Certificat du serveur pour les adresses de ce PC sur le réseau local (régénéré à chaque démarrage). */
  function serverIdentity(ca) {
    const keys = newKeys();
    const ips = ['127.0.0.1', ...lanAddresses()];
    const altNames = [{ type: 2, value: 'localhost' }, { type: 2, value: os.hostname() }, ...ips.map((ip) => ({ type: 7, ip }))];
    const cert = makeCert({ subject: attrs(os.hostname()), issuer: ca.cert.subject.attributes, issuerKey: ca.key, publicKey: keys.publicKey, days: 30, altNames });
    return { key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(cert), ca: forge.pki.certificateToPem(ca.cert) };
  }

  /** Seuls les appareils appairés et non révoqués passent. */
  function allowed(socket) {
    const peer = socket.getPeerCertificate?.();
    if (!socket.authorized || !peer?.serialNumber) return null;
    const serialNumber = peer.serialNumber.toLowerCase().replace(/^0+/, '');
    return devices().find((d) => d.serial.replace(/^0+/, '') === serialNumber && !d.revoked) ?? null;
  }

  function proxyRequest(req, res, device) {
    const headers = { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress, 'x-forwarded-proto': 'https', 'x-stella-device': device.id };
    const upstream = http.request({ ...target, method: req.method, path: req.url, headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('STELLA est indisponible sur ce PC.');
    });
    req.pipe(upstream);
  }

  function proxyUpgrade(req, socket, head, device) {
    const up = net.connect(target.port, target.host, () => {
      const headers = { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress, 'x-forwarded-proto': 'https', 'x-stella-device': device.id };
      const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), '', ''];
      up.write(lines.join('\r\n'));
      if (head?.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    const close = () => {
      up.destroy();
      socket.destroy();
    };
    up.on('error', close);
    socket.on('error', close);
  }

  function start() {
    if (server) return;
    const ca = authority();
    const identity = serverIdentity(ca);
    server = https.createServer({ ...identity, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2' });
    server.on('request', (req, res) => {
      const device = allowed(req.socket);
      if (!device) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Appareil non autorisé : appairez-le depuis Mode contrôle sur le PC.');
      }
      touch(device.id);
      proxyRequest(req, res, device);
    });
    server.on('upgrade', (req, socket, head) => {
      const device = allowed(socket);
      if (!device) return socket.destroy();
      proxyUpgrade(req, socket, head, device);
    });
    server.on('tlsClientError', () => undefined);
    server.listen(port, '0.0.0.0');
    logger.info(`[STELLA] accès à distance mTLS ouvert sur le port ${port}`);
  }

  let lastTouch = 0;
  function touch(id) {
    if (Date.now() - lastTouch < 60_000) return;
    lastTouch = Date.now();
    saveDevices(devices().map((d) => (d.id === id ? { ...d, lastSeen: new Date().toISOString() } : d)));
  }

  function stop() {
    server?.close();
    server?.closeAllConnections?.();
    server = null;
    closePairing();
  }

  function closePairing() {
    pairServer?.close();
    pairServer?.closeAllConnections?.();
    pairServer = null;
    pending = null;
  }

  /** Crée le certificat d'un nouvel appareil et ouvre la page d'appairage pour 10 minutes. */
  async function pair(name) {
    const label = String(name || '').trim().slice(0, 60) || 'Téléphone';
    const ca = authority();
    const keys = newKeys();
    const cert = makeCert({ subject: attrs(`${label} (STELLA)`), issuer: ca.cert.subject.attributes, issuerKey: ca.key, publicKey: keys.publicKey, days: 365, client: true });
    // Code à usage unique, lisible et facile à saisir sur un téléphone.
    const code = Array.from(crypto.randomBytes(8), (b) => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 31]).join('').replace(/(.{4})/, '$1-');
    const p12 = forge.asn1
      .toDer(forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert, ca.cert], code, { algorithm: '3des', friendlyName: `STELLA — ${label}` }))
      .getBytes();
    const id = crypto.randomUUID();
    saveDevices([...devices(), { id, name: label, serial: cert.serialNumber.toLowerCase(), created: new Date().toISOString(), expires: cert.validity.notAfter.toISOString(), revoked: false }]);

    closePairing();
    const token = crypto.randomBytes(18).toString('base64url');
    pending = { token, p12: Buffer.from(p12, 'binary'), expires: Date.now() + PAIR_TTL_MS, ca: forge.pki.certificateToPem(ca.cert) };
    const identity = serverIdentity(ca);
    pairServer = https.createServer(identity, (req, res) => {
      const url = new URL(req.url, 'https://stella');
      if (!pending || Date.now() > pending.expires) {
        res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Lien d’appairage expiré : recommencez depuis le PC.');
      }
      if (url.pathname === `/appairage/${pending.token}/autorite.crt`) {
        res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="stella-autorite.crt"' });
        return res.end(pending.ca);
      }
      if (url.pathname === `/appairage/${pending.token}/appareil.p12` && pending.p12) {
        res.writeHead(200, { 'content-type': 'application/x-pkcs12', 'content-disposition': 'attachment; filename="stella-appareil.p12"' });
        res.end(pending.p12);
        // Servi une seule fois ; l'autorité reste téléchargeable jusqu'à la fin du délai.
        pending.p12 = null;
        return;
      }
      if (url.pathname === `/appairage/${pending.token}`) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(pairingPage(pending.token, Boolean(pending.p12)));
      }
      res.writeHead(404).end();
    });
    pairServer.listen(pairPort, '0.0.0.0');
    setTimeout(closePairing, PAIR_TTL_MS).unref();

    const host = lanAddresses()[0] ?? '127.0.0.1';
    const link = `https://${host}:${pairPort}/appairage/${token}`;
    return { id, name: label, code, link, qr: await QRCode.toString(link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }), expiresInMinutes: 10, address: `https://${host}:${port}` };
  }

  function revoke(id) {
    const list = devices();
    if (!list.some((d) => d.id === id)) return false;
    saveDevices(list.map((d) => (d.id === id ? { ...d, revoked: true } : d)));
    return true;
  }

  const settings = () => readJson(files.settings(), { enabled: false });

  return {
    status: () => ({
      enabled: Boolean(server),
      port,
      addresses: lanAddresses().map((ip) => `https://${ip}:${port}`),
      devices: devices().map(({ id, name, created, expires, revoked, lastSeen }) => ({ id, name, created, expires, revoked, lastSeen })),
      pairing: Boolean(pending && Date.now() < pending.expires),
    }),
    setEnabled(value) {
      writePrivate(files.settings(), JSON.stringify({ enabled: Boolean(value) }));
      if (value) start();
      else stop();
    },
    restore() {
      if (settings().enabled) {
        try {
          start();
        } catch (error) {
          logger.warn(`[STELLA] accès à distance non démarré : ${error.message}`);
        }
      }
    },
    pair,
    revoke,
    stop,
  };
}

function pairingPage(token, available) {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Appairage STELLA</title><style>
body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#0e0720;color:#efe9ff;padding:24px 16px}
main{max-width:520px;margin:auto}h1{font-size:24px;margin:0 0 8px}ol{padding-left:20px}li{margin:10px 0}
a.btn{display:block;text-align:center;margin:12px 0;padding:14px;border-radius:999px;background:#7c3aed;color:#fff;text-decoration:none;font-weight:600}
small{color:#a99cc8}</style></head><body><main>
<h1>Appairer cet appareil avec STELLA</h1>
<p><small>Ce lien ne marche que 10 minutes, et le certificat ne se télécharge qu'une fois.</small></p>
<ol>
<li>Installez l'autorité de STELLA, pour que votre appareil reconnaisse le PC :<a class="btn" href="/appairage/${token}/autorite.crt">1. Autorité de STELLA</a>
<small>iPhone : Réglages → Profil téléchargé → Installer, puis Réglages → Général → Informations → Réglages des certificats → activer « STELLA ». Android : Paramètres → Sécurité → Installer un certificat → Certificat CA.</small></li>
<li>${available ? `Installez le certificat de cet appareil. Le code affiché sur le PC vous sera demandé :<a class="btn" href="/appairage/${token}/appareil.p12">2. Certificat de l'appareil</a>` : 'Le certificat de cet appareil a déjà été téléchargé.'}
<small>Android : Paramètres → Sécurité → Installer un certificat → Certificat utilisateur VPN et applis.</small></li>
<li>Ouvrez l'adresse indiquée sur le PC, choisissez le certificat « STELLA » si on vous le demande, puis connectez-vous à votre compte.</li>
</ol></main></body></html>`;
}

module.exports = { createRemote };
