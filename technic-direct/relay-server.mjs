#!/usr/bin/env node
/**
 * Technic Direct — serveur relais (rendez-vous + tunnel TCP)
 *
 * Permet l'assistance à distance HORS réseau local par ID unique :
 *   - l'ordinateur du client (hôte Technic Remote) se connecte SORTANT vers ce
 *     relais via technic-direct/connector.mjs avec son ID unique (aucun
 *     redport-forwarding / NAT config nécessaire chez le client) ;
 *   - le technicien ouvre https://<relais>/, saisit l'ID, et toute la session
 *     HTTP (interface web + signalisation WebRTC) est tunnelée vers l'hôte.
 *   - le flux média reste en pair-à-pair (WebRTC + STUN public intégré).
 *
 * Sans dépendance npm — uniquement des modules Node intégrés (node >= 18).
 *
 * Utilisation :
 *   node relay-server.mjs [--public-port 8443] [--control-port 8444]
 *                         [--cert fullchain.pem] [--key privkey.pem]
 *                         [--host-token SECRET]        # inscrit les hôtes avec ce jeton
 *                         [--logo logo.png]
 *
 * Sécurité :
 *   - avec --cert/--key, le port public ET le port de contrôle passent en TLS ;
 *     sinon le port public est en HTTP brut (à placer derrière Caddy/nginx) et
 *     le port de contrôle reste en clair (déconseillé en production).
 *   - les URL publiques sont de la forme /r/<ID>/... ; l'ID seul ne suffit pas
 *     à contrôler l'hôte : la session reste protégée par l'authentification de
 *     l'hôte Technic Remote (jeton de session Direct Network).
 */

import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ------------------------------------------------------------------ args */
const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  return fallback;
}
function argBool(name) {
  return args.includes(`--${name}`);
}

const PUBLIC_PORT = parseInt(argValue('public-port', process.env.TECHNIC_RELAY_PUBLIC_PORT || '8443'), 10);
const CONTROL_PORT = parseInt(argValue('control-port', process.env.TECHNIC_RELAY_CONTROL_PORT || '8444'), 10);
const CERT_FILE = argValue('cert', process.env.TECHNIC_RELAY_CERT || '');
const KEY_FILE = argValue('key', process.env.TECHNIC_RELAY_KEY || '');
const HOST_TOKEN = argValue('host-token', process.env.TECHNIC_RELAY_HOST_TOKEN || '');
const LOGO_FILE = argValue('logo', path.join(__dirname, '..', 'docs', 'assets', 'logo.png'));
const RELAY_NAME = argValue('name', 'Technic Remote - Assistance à distance Technic Informatique');
const MAX_ID_AGE_MS = 1000 * 60 * 60 * 24 * 7; // connexion control inutile au-delà : keepalive la maintient

const useTls = Boolean(CERT_FILE && KEY_FILE);
let tlsOptions = null;
if (useTls) {
  tlsOptions = {
    cert: fs.readFileSync(CERT_FILE),
    key: fs.readFileSync(KEY_FILE),
  };
}

/* ------------------------------------------------------------------ state */
/** id -> { id, token, control: Socket, since: number } */
const hosts = new Map();
/** connId -> { id, data: Socket, ready: Promise, resolve } */
const pendingData = new Map();
let logoDataUri = '';
try {
  const b64 = fs.readFileSync(LOGO_FILE).toString('base64');
  logoDataUri = `data:image/png;base64,${b64}`;
} catch {
  /* logo absent : la page d'accueil fonctionne sans */
}

function log(...msg) {
  console.log(new Date().toISOString(), '[relay]', ...msg);
}

function safeId(id) {
  return /^[A-Z0-9-]{3,24}$/.test(id);
}

/** Drain a request and rebuild its raw HTTP/1.1 bytes (head + body). */
function collectRequest(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const head =
        `${req.method} ${req.url} HTTP/1.1\r\n` +
        Object.entries(req.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\r\n') +
        '\r\n\r\n';
      resolve(Buffer.concat([Buffer.from(head, 'utf8'), ...chunks]));
    };
    if (req.complete && !req.readableLength) {
      finish();
      return;
    }
    req.on('data', (c) => chunks.push(c));
    req.on('end', finish);
    req.on('error', finish);
    req.resume();
  });
}

/* ------------------------------------------------------- landing page HTML */
function landingPage(message = '', error = '') {
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${RELAY_NAME}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: radial-gradient(1200px 600px at 50% -10%, #1c2530 0%, #09090b 60%);
    color: #e7eaf0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
    padding: clamp(16px, 4vw, 48px);
  }
  .card {
    width: 100%; max-width: 460px; background: #101318; border: 1px solid #232a33;
    border-radius: 18px; padding: clamp(24px, 5vw, 40px); text-align: center;
    box-shadow: 0 20px 60px rgba(0,0,0,.5);
  }
  .logo { width: clamp(72px, 18vw, 96px); height: auto; margin-bottom: 18px; }
  h1 { font-size: clamp(1.15rem, 3.5vw, 1.45rem); margin: 0 0 6px; }
  p.sub { color: #9aa4b2; font-size: .92rem; margin: 0 0 26px; line-height: 1.5; }
  label { display: block; text-align: left; font-size: .85rem; color: #9aa4b2; margin-bottom: 8px; }
  input {
    width: 100%; font-size: clamp(1.05rem, 4vw, 1.3rem); letter-spacing: .08em; text-transform: uppercase;
    padding: 14px 16px; border-radius: 12px; border: 1px solid #2b3440; background: #0b0e12; color: #fff;
    outline: none; text-align: center;
  }
  input:focus { border-color: #3f8cff; }
  button {
    width: 100%; margin-top: 14px; padding: 14px 16px; font-size: 1rem; font-weight: 600;
    border: 0; border-radius: 12px; background: #2563eb; color: #fff; cursor: pointer;
  }
  button:hover { background: #1d4ed8; }
  .error { color: #ff7b72; font-size: .9rem; margin-top: 12px; min-height: 1.2em; }
  .offline { color: #f0b429; font-size: .9rem; margin-top: 12px; }
  footer { margin-top: 26px; color: #5c6673; font-size: .78rem; line-height: 1.5; }
</style>
</head>
<body>
<main class="card">
  ${logoDataUri ? `<img class="logo" src="${logoDataUri}" alt="Technic Remote">` : ''}
  <h1>Technic Remote</h1>
  <p class="sub">Assistance à distance Technic Informatique<br>Saisissez l'ID unique affiché sur l'ordinateur de votre client.</p>
  <form method="GET" action="/go" autocomplete="off">
    <label for="id">ID de l'ordinateur à assister</label>
    <input id="id" name="id" inputmode="latin" placeholder="TIC-XXXXXX" required maxlength="24" autofocus>
    <button type="submit">Se connecter</button>
  </form>
  <div class="error">${error}</div>
  ${message ? `<div class="offline">${message}</div>` : ''}
  <footer>Connexion chiffrée · le flux d'écran reste en pair-à-pair quand le réseau le permet.</footer>
</main>
<script>
  const input = document.getElementById('id');
  input.addEventListener('input', () => {
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9-]/g, '');
  });
</script>
</body>
</html>`;
}

/* ------------------------------------------------------------- relay core */
function hostOnline(id) {
  const h = hosts.get(id);
  return Boolean(h && !h.control.destroyed);
}

function sendControl(host, line) {
  if (!host || host.control.destroyed) return false;
  host.control.write(`${line}\n`);
  return true;
}

/** Tunnel one viewer connection to the host's local Technic Remote server.
 * `initialData` re-injects the request bytes already consumed by the HTTP parser. */
function tunnelViewer(viewerSock, id, host, initialData) {  const connId = crypto.randomBytes(8).toString('hex');
  const entry = { data: null, resolve: null };
  const ready = new Promise((resolve) => { entry.resolve = resolve; });
  pendingData.set(connId, entry);
  const timer = setTimeout(() => {
    if (pendingData.get(connId) === entry) pendingData.delete(connId);
    entry.resolve(null);
  }, 10000);

  if (!sendControl(host, `OPEN ${connId}`)) {
    clearTimeout(timer);
    pendingData.delete(connId);
    entry.resolve(null);
  }

  ready.then((dataSock) => {
    clearTimeout(timer);
    if (!dataSock) {
      viewerSock.destroy();
      return;
    }
    if (initialData && initialData.length) {
      dataSock.write(initialData);
    }
    viewerSock.pipe(dataSock);
    dataSock.pipe(viewerSock);
    const cleanup = () => { viewerSock.destroy(); dataSock.destroy(); };
    viewerSock.on('error', cleanup);
    dataSock.on('error', cleanup);
    viewerSock.on('close', cleanup);
    dataSock.on('close', cleanup);
  });
}

/* ------------------------------------------------------- control (hosts) */
function handleControlSocket(sock) {
  sock.setKeepAlive(true, 15000);
  let registered = null;
  let buf = '';

  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;

      const parts = line.split(' ');
      // A DATA connection is unregistered by design: pair it immediately.
      if (!registered && parts[0] === 'DATA') {
        const connId = parts[1] || '';
        const entry = pendingData.get(connId);
        if (entry && !entry.data) {
          entry.data = sock;
          pendingData.delete(connId);
          entry.resolve(sock);
        } else {
          sock.destroy();
        }
        return;
      }

      if (!registered) {
        if (parts[0] !== 'REG' || parts.length < 2) {
          sock.write('ERR expected REG <id> <token>\n');
          sock.destroy();
          return;
        }
        const id = parts[1].toUpperCase();
        const token = parts[2] || '';
        if (!safeId(id)) {
          sock.write('ERR invalid id\n');
          sock.destroy();
          return;
        }
        if (HOST_TOKEN && token !== HOST_TOKEN) {
          log('registration refused (bad token)', id);
          sock.write('ERR bad token\n');
          sock.destroy();
          return;
        }
        const existing = hosts.get(id);
        if (existing && !existing.control.destroyed) {
          log('registration replaced (old connection dropped)', id);
          try { existing.control.destroy(); } catch { /* ignore */ }
        }
        registered = { id, token, control: sock, since: Date.now() };
        hosts.set(id, registered);
        sock.write(`OK ${id}\n`);
        log('host registered', id, `(${sock.remoteAddress})`, HOST_TOKEN ? 'token=ok' : 'open-registration');
        return;
      }

      if (line.startsWith('PONG')) continue;
      if (line.startsWith('DATA')) {
        const connId = line.split(' ')[1] || '';
        const entry = pendingData.get(connId);
        if (entry && !entry.data) {
          entry.data = sock;
          pendingData.delete(connId);
          entry.resolve(sock);
        } else {
          sock.destroy();
        }
        return;
      }
      if (line === 'QUIT') {
        sock.destroy();
        return;
      }
    }
  });

  const drop = () => {
    if (registered && hosts.get(registered.id) === registered) {
      hosts.delete(registered.id);
      log('host disconnected', registered.id);
    }
  };
  sock.on('close', drop);
  sock.on('error', drop);
}

setInterval(() => {
  for (const [id, h] of hosts) {
    if (h.control.destroyed) {
      hosts.delete(id);
      continue;
    }
    sendControl(h, 'PING');
  }
}, 25000).unref();

/* ------------------------------------------------------- public HTTP(S) */
function onRequest(req, res) {
  const url = new URL(req.url, 'http://local');

  if (url.pathname === '/' || url.pathname === '/index.html') {
    const err = url.searchParams.get('err');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(landingPage('', err === 'offline' ? 'Aucun ordinateur en ligne avec cet ID. Vérifiez l\'ID et que le logiciel Technic Remote est démarré chez le client.' : ''));
    return;
  }

  if (url.pathname === '/status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      relay: RELAY_NAME,
      online: [...hosts.keys()],
      uptime_s: Math.round(process.uptime()),
    }));
    return;
  }

  if (url.pathname === '/go') {
    const id = (url.searchParams.get('id') || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
    if (!safeId(id)) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(landingPage('', 'ID invalide.'));
      return;
    }
    res.writeHead(302, { location: `/r/${id}/` });
    res.end();
    return;
  }

  const m = url.pathname.match(/^\/r\/([A-Z0-9-]{3,24})(\/|$)/);
  if (m) {
    const id = m[1];
    // Canonical /r/<ID>/ — relative asset URLs inside the host's web app need
    // the trailing slash to resolve under the ID path prefix.
    if (!m[2]) {
      res.writeHead(302, { location: `/r/${id}/${url.search}` });
      res.end();
      return;
    }
    const host = hosts.get(id);
    if (!hostOnline(id)) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' });
      res.end(landingPage('', `Aucun ordinateur en ligne avec l'ID ${id}. Vérifiez l'ID et que le logiciel Technic Remote est démarré chez le client.`));
      return;
    }
    // Fully drain the request (head was consumed by the node HTTP parser, the
    // body may still be streaming), re-synthesize the raw bytes, then detach
    // the socket and hand it to the tunnel. The Technic Remote web app uses
    // small request bodies (offer/answer SDP, control JSON), so buffering is safe.
    collectRequest(req).then((raw) => {
      tunnelViewer(req.socket, id, host, raw);
      req.socket.removeAllListeners('data');
      req.socket.removeAllListeners('end');
      req.socket.removeAllListeners('close');
      req.socket.removeAllListeners('error');
      res.detachSocket(req.socket);
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

let publicServer;
if (useTls) {
  publicServer = https.createServer(tlsOptions, onRequest);
} else {
  publicServer = http.createServer(onRequest);
}
publicServer.listen(PUBLIC_PORT, () => {
  log(`port public ${useTls ? 'https' : 'http'}://0.0.0.0:${PUBLIC_PORT} (page d'accueil + tunnel /r/<ID>)`);
});

let controlServer;
if (useTls) {
  controlServer = tls.createServer(tlsOptions, handleControlSocket);
} else {
  controlServer = net.createServer(handleControlSocket);
}
controlServer.listen(CONTROL_PORT, () => {
  log(`port contrôle ${useTls ? 'tls' : 'tcp'}://0.0.0.0:${CONTROL_PORT} (connecteurs hôtes)`);
  if (!useTls) log('ATTENTION: port de contrôle sans TLS — fournissez --cert/--key en production.');
});

if (!HOST_TOKEN) {
  log('ATTENTION: enregistrement ouvert (pas de --host-token) : quiconque peut réserver un ID.');
}
