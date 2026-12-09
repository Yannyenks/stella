// Phase 6 : accès à distance chiffré en TLS mutuel. Sans certificat, avec un certificat d'une autre
// autorité ou révoqué : refusé. Avec le certificat d'un appareil appairé : relayé vers STELLA,
// WebSocket compris. Le certificat d'appairage ne se télécharge qu'une fois.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const platform = path.join(__dirname, '..', '..', 'platform');
const forge = require(require.resolve('node-forge', { paths: [path.join(platform, 'api')] }));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-distant-'));
process.env.STELLA_REMOTE_DIR = dir;
const { createRemote } = require(path.join(platform, 'api', 'server', 'services', 'stellaRemote.js'));

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let backend;
let remote;
let ports;
let device; // { key, cert, ca }

/** STELLA simulé : répond en HTTP et accepte une mise à niveau WebSocket (écho brut). */
function startBackend(port) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ path: req.url, device: req.headers['x-stella-device'], proto: req.headers['x-forwarded-proto'] }));
  });
  server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(d));
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

function get(options) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', rejectUnauthorized: true, servername: 'localhost', ...options }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function fetchBinary(url, ca) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { ca, rejectUnauthorized: true, servername: 'localhost' }, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      })
      .on('error', reject);
  });
}

test.before(async () => {
  ports = { backend: await freePort(), remote: await freePort(), pair: await freePort() };
  backend = await startBackend(ports.backend);
  remote = createRemote({ target: { host: '127.0.0.1', port: ports.backend }, port: ports.remote, pairPort: ports.pair });
  remote.setEnabled(true);
  await new Promise((r) => setTimeout(r, 300));
});

test.after(() => {
  remote?.stop();
  backend?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('la clé de l’autorité est protégée sur le disque', () => {
  const sealed = fs.readFileSync(path.join(dir, 'autorite.cle'));
  if (process.platform === 'win32') assert.ok(!sealed.includes('PRIVATE KEY'), 'clé chiffrée par DPAPI, pas un PEM en clair');
  assert.equal(remote.status().enabled, true);
});

test('appairage : certificat d’appareil servi une seule fois, protégé par le code', async () => {
  const pairing = await remote.pair('Téléphone de test');
  assert.match(pairing.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.match(pairing.qr, /^<svg/);
  const token = pairing.link.split('/appairage/')[1];
  const ca = fs.readFileSync(path.join(dir, 'autorite.pem'), 'utf8');
  const base = `https://127.0.0.1:${ports.pair}/appairage/${token}`;

  const page = await fetchBinary(base, ca);
  assert.equal(page.status, 200);
  assert.match(page.body.toString(), /Appairer cet appareil/);
  const first = await fetchBinary(`${base}/appareil.p12`, ca);
  assert.equal(first.status, 200);
  const second = await fetchBinary(`${base}/appareil.p12`, ca);
  assert.equal(second.status, 404, 'servi une seule fois');
  const wrong = await fetchBinary(`https://127.0.0.1:${ports.pair}/appairage/mauvais-jeton/appareil.p12`, ca);
  assert.equal(wrong.status, 404);

  // Sans le code, le fichier est illisible ; avec, on obtient la clé et le certificat de l'appareil.
  const asn1 = forge.asn1.fromDer(first.body.toString('binary'));
  assert.throws(() => forge.pkcs12.pkcs12FromAsn1(asn1, 'MAUVAIS-CODE'));
  const p12 = forge.pkcs12.pkcs12FromAsn1(asn1, pairing.code);
  const key = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag][0].key;
  const certs = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag].map((b) => b.cert);
  const own = certs.find((c) => !c.extensions.find((e) => e.name === 'basicConstraints')?.cA);
  device = { key: forge.pki.privateKeyToPem(key), cert: forge.pki.certificateToPem(own), ca, id: pairing.id };
});

test('sans certificat d’appareil : connexion refusée', async () => {
  const ca = fs.readFileSync(path.join(dir, 'autorite.pem'), 'utf8');
  await assert.rejects(get({ port: ports.remote, path: '/', ca }));
});

test('certificat d’une autre autorité : refusé', async () => {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: 'commonName', value: 'intrus' }]);
  cert.setIssuer([{ name: 'commonName', value: 'intrus' }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  await assert.rejects(
    get({ port: ports.remote, path: '/', ca: device.ca, key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(cert) }),
  );
});

test('appareil appairé : requête et WebSocket relayés vers STELLA', async () => {
  const res = await get({ port: ports.remote, path: '/api/test?x=1', ca: device.ca, key: device.key, cert: device.cert });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.path, '/api/test?x=1');
  assert.equal(body.device, device.id);
  assert.equal(body.proto, 'https');

  const echo = await new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port: ports.remote,
      path: '/api/stella/live',
      servername: 'localhost',
      ca: device.ca,
      key: device.key,
      cert: device.cert,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), 'Sec-WebSocket-Version': '13' },
    });
    req.on('upgrade', (_res, socket) => {
      socket.once('data', (d) => {
        resolve(d.toString());
        socket.destroy();
      });
      socket.write('bonjour');
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(echo, 'bonjour');
  assert.ok(remote.status().devices.find((d) => d.id === device.id).lastSeen, 'dernière connexion notée');
});

test('appareil révoqué : refusé, même avec son certificat', async () => {
  assert.equal(remote.revoke(device.id), true);
  const res = await get({ port: ports.remote, path: '/', ca: device.ca, key: device.key, cert: device.cert });
  assert.equal(res.status, 403);
  assert.equal(remote.status().devices.find((d) => d.id === device.id).revoked, true);
});

test('désactivé : plus rien n’écoute sur le réseau', async () => {
  remote.setEnabled(false);
  await new Promise((r) => setTimeout(r, 200));
  await assert.rejects(get({ port: ports.remote, path: '/', ca: device.ca, key: device.key, cert: device.cert }), /ECONNREFUSED/);
});
