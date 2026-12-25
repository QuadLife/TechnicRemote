#!/usr/bin/env node
/**
 * Technic Direct — connecteur hôte
 *
 * À exécuter sur l'ordinateur du CLIENT (celui qu'on assiste). Il :
 *   - ouvre une connexion sortante persistante vers le relais Technic Direct
 *     (aucune configuration de routeur / redirection de port nécessaire) ;
 *   - enregistre l'ID unique de la machine ;
 *   - à chaque technicien qui entre cet ID, il ouvre un tunnel vers le serveur
 *     HTTP local de Technic Remote (écouteur "Direct Network", port 7444).
 *
 * Sans dépendance npm — uniquement des modules Node intégrés (node >= 18).
 *
 * Utilisation :
 *   node connector.mjs [--relay relay.technic.example:8444] [--id TIC-XXXXXX]
 *                      [--token JETON] [--local-port 7444] [--tls]
 *                      [--config chemin.json]
 *
 * La configuration (ID, jeton, relais) est persistée dans
 *   ~/.technic-remote/direct.json
 * pour retrouver le même ID au redémarrage.
 */

import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  return fallback;
}
function argBool(name) {
  return args.includes(`--${name}`);
}

/* ----------------------------------------------------------------- config */
const CONFIG_DIR = path.join(os.homedir(), '.technic-remote');
const CONFIG_FILE = path.resolve(argValue('config', path.join(CONFIG_DIR, 'direct.json')));

// ID lisible et dicutable au téléphone : TIC- + 6 caractères sans ambiguïté.
const ID_ALPHABET = 'ACDEFGHJKLMNPQRSTUVWXYZ2345679';

function generateId() {
  let id = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return `TIC-${id}`;
}

let cfg = { id: '', token: '', relay: '', localPort: 7444, tls: false };
try {
  cfg = { ...cfg, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
} catch {
  /* première exécution */
}

cfg.relay = argValue('relay', process.env.TECHNIC_DIRECT_RELAY || cfg.relay || '');
cfg.id = (argValue('id', cfg.id) || '').toUpperCase();
cfg.token = argValue('token', process.env.TECHNIC_DIRECT_TOKEN || cfg.token || '');
cfg.localPort = parseInt(argValue('local-port', String(cfg.localPort || 7444)), 10);
cfg.tls = argBool('tls') || Boolean(cfg.tls);

let saveWarning = '';
if (!cfg.id) cfg.id = generateId();
if (!cfg.token) cfg.token = crypto.randomBytes(24).toString('hex');
if (!cfg.relay) {
  console.error('Erreur: aucun relais configuré. Utilisez --relay host:port ou TECHNIC_DIRECT_RELAY.');
  process.exit(1);
}
try {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
} catch (e) {
  saveWarning = ` (impossible d'écrire ${CONFIG_FILE}: ${e.message})`;
}

function log(...msg) {
  console.log(new Date().toISOString(), '[connector]', ...msg);
}

/* ------------------------------------------------------------ local probe */
function probeLocal(cb) {
  const s = net.connect(cfg.localPort, '127.0.0.1');
  s.on('connect', () => { s.destroy(); cb(true); });
  s.on('error', () => cb(false));
}

/* --------------------------------------------------------------- control */
let control = null;
let reconnectDelay = 2000;

function parseRelay(spec) {
  const [host, port] = spec.split(':');
  return { host, port: parseInt(port || (cfg.tls ? '443' : '8444'), 10) };
}
const relay = parseRelay(cfg.relay);

function connectControl() {
  const sock = cfg.tls
    ? tls.connect({ host: relay.host, port: relay.port, rejectUnauthorized: false })
    : net.connect(relay.port, relay.host);

  sock.on('secureConnect' in sock ? 'secureConnect' : 'connect', () => {
    sock.write(`REG ${cfg.id} ${cfg.token}\n`);
  });

  sock.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      const l = line.trim();
      if (!l) continue;
      if (l.startsWith('OK')) {
        reconnectDelay = 2000;
        log(`enregistré auprès du relais ${cfg.relay} — ID ${cfg.id}`);
        console.log('');
        console.log('==========================================================');
        console.log('  Technic Remote - Assistance à distance Technic Informatique');
        console.log(`  Votre ID unique : ${cfg.id}`);
        console.log(`  Communiquez cet ID à votre technicien Technic Informatique.`);
        console.log('==========================================================');
        console.log('');
        probeLocal((ok) => {
          if (!ok) {
            console.log(`ATTENTION: le serveur Technic Remote local ne répond pas sur le port ${cfg.localPort}.`);
            console.log("Démarrez le mode Direct (technic-remote direct on) ou ajustez --local-port.");
          }
        });
      } else if (l.startsWith('ERR')) {
        log('refus du relais:', l);
        console.error(`Le relais a refusé l'enregistrement: ${l}`);
        process.exit(1);
      } else if (l.startsWith('OPEN')) {
        openDataTunnel(l.split(' ')[1]);
      } else if (l === 'PING') {
        sock.write('PONG\n');
      }
    }
  });

  sock.on('error', (e) => log('erreur contrôle:', e.message));
  sock.on('close', () => {
    if (control === sock) control = null;
    log(`déconnecté du relais — reconnexion dans ${Math.round(reconnectDelay / 1000)} s`);
    setTimeout(connectControl, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 60000);
  });

  control = sock;
}

/* ------------------------------------------------------- data (per viewer) */
function openDataTunnel(connId) {
  if (!connId) return;
  const sock = cfg.tls
    ? tls.connect({ host: relay.host, port: relay.port, rejectUnauthorized: false })
    : net.connect(relay.port, relay.host);

  sock.on(cfg.tls ? 'secureConnect' : 'connect', () => {
    sock.write(`DATA ${connId} ${cfg.id}\n`);
  });

  let headerDone = false;
  let local = null;

  sock.on('data', (chunk) => {
    if (!headerDone) {
      // Le relais ne renvoie rien avant l'appairage : le premier octet reçu
      // appartient déjà au flux HTTP du technicien.
      headerDone = true;
      local = net.connect(cfg.localPort, '127.0.0.1');
      local.on('error', () => sock.destroy());
      sock.pipe(local);
      local.pipe(sock);
      local.write(chunk);
      return;
    }
    if (local) local.write(chunk);
  });

  const cleanup = () => { sock.destroy(); if (local) local.destroy(); };
  sock.on('error', cleanup);
  sock.on('close', () => { if (local) local.destroy(); });
}

/* ------------------------------------------------------------------- run */
console.log('Technic Direct — connecteur hôte');
console.log(`Relais     : ${cfg.relay}${cfg.tls ? ' (TLS)' : ''}`);
console.log(`Serveur local : 127.0.0.1:${cfg.localPort}`);
console.log(`ID         : ${cfg.id}${saveWarning}`);
console.log(`Config     : ${CONFIG_FILE}`);
console.log('Ctrl+C pour quitter.');
connectControl();

// Affiche l'ID sur stdin (les systèmes de service sans tty ignorent ceci).
if (process.stdin.isTTY) {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (l) => {
    if (l.trim() === 'id') console.log(`ID actuel : ${cfg.id}`);
    if (l.trim() === 'q') process.exit(0);
  });
}
