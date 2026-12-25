# Technic Direct — assistance à distance par ID unique (hors réseau local)

Technic Direct permet à un technicien Technic Informatique de prendre la main
sur l'ordinateur d'un client **sans être sur le même réseau local et sans VPN**
(Tailscale ou autre), grâce à un **ID unique** affiché sur la machine du client.

```
┌───────────────┐          1. REG <ID> (sortant, TCP/TLS)          ┌──────────────┐
│  PC CLIENT    │◄───────────────────────────────────────────────  │              │
│  Technic      │   aucune configuration de routeur nécessaire    │   RELAIS     │
│  Remote Host  │                                                  │  Technic     │
│  (port 7444)  │◄──────── 3. tunnel HTTP par requête ────────────►│  Direct      │
└──────▲────────┘                                                  │              │
       │ 2. tunnel local                                           │  port 8443   │
       │    (connector.mjs → 127.0.0.1:7444)                       │  port 8444   │
       │                                                    4. /r/<ID>/... │
┌──────┴──────────────────────────────────────────────────────────┐──────────────┘
│  TECHNICIEN : navigateur → https://relais.example.com/          │
│  saisit l'ID TIC-XXXXXX → la session s'ouvre                    │
└─────────────────────────────────────────────────────────────────┘
```

- **Signalisation + interface web** : tunnelées par le relais (HTTP via `/r/<ID>/`).
- **Flux d'écran (média)** : WebRTC pair-à-pair. Le moteur `tailrtc` récupère
  désormais une **adresse publique via STUN** (candidat `srflx`) et le client web
  configure des serveurs STUN : la connexion média traverse Internet en direct
  quand les NAT le permettent (majorité des box/routeurs domestiques).
  Uniquement les NAT « symmetric » des deux côtés peuvent encore l'empêcher.

## Composants

| Fichier | Rôle |
| --- | --- |
| `relay-server.mjs` | Serveur relais : page d'accueil (saisie de l'ID), `/status`, tunnel `/r/<ID>/` vers l'hôte |
| `connector.mjs` | Connecteur installé chez le client : enregistre l'ID, ouvre les tunnels vers le serveur local Technic Remote |
| `technic-direct-connector.service` | Unité systemd pour le connecteur (Linux) |

Sans dépendance npm : Node.js ≥ 18 suffit (`node connector.mjs --help` inutile,
voir usage plus bas).

## 1. Déployer le relais (côté Technic Informatique)

Sur un VPS avec un nom de domaine (ex. `assistance.technic-informatique.fr`) :

```bash
# Node.js >= 18 requis
node relay-server.mjs \
  --public-port 8443 \
  --control-port 8444 \
  --cert /etc/letsencrypt/live/assistance.technic-informatique.fr/fullchain.pem \
  --key  /etc/letsencrypt/live/assistance.technic-informatique.fr/privkey.pem \
  --host-token "JETON-SECRET-DE-VOTRE-ENTREPRISE"
```

- `--cert/--key` : active TLS sur les deux ports (Let's Encrypt). Sans eux, le
  port public est en HTTP brut (à réserver aux tests) et le port de contrôle
  n'est **pas chiffré**.
- `--host-token` : impose le jeton aux connecteurs ; sans lui, l'enregistrement
  des IDs est ouvert (quiconque peut réserver un ID). **À définir en production.**

Ouvrez les ports TCP 8443 et 8444 dans le pare-feu du VPS.

Variante derrière un reverse proxy (Caddy/nginx) : lancez le relais sans
`--cert/--key` (HTTP) et proxifiez le 443 public vers `--public-port` avec le
buffering désactivé :

```
# Caddyfile
assistance.technic-informatique.fr {
  reverse_proxy 127.0.0.1:8443 {
    flush_interval -1
  }
}
```

(le port de contrôle 8444 doit rester joignable directement par les connecteurs.)

Vérification : `https://<relais>/status` renvoie la liste des IDs en ligne.

## 2. Installer le connecteur chez le client

Prérequis : Technic Remote host installé et **mode Direct activé**
(`technic-remote direct on` — écoute HTTP locale `127.0.0.1:7444` avec jeton),
et Node.js ≥ 18.

```bash
node connector.mjs --relay assistance.technic-informatique.fr:8444 --tls
```

Au premier lancement, un **ID unique** `TIC-XXXXXX` est généré et mémorisé dans
`~/.technic-remote/direct.json` (avec le jeton du connecteur) : la machine
conserve le même ID après redémarrage. L'ID s'affiche en clair dans la console
et doit être reporté sur l'ordinateur du client (autocollant, panneau, etc.).

Options utiles :

| Option | Rôle |
| --- | --- |
| `--id TIC-XXXXXX` | Fixer l'ID (sinon généré) |
| `--local-port N` | Port du serveur Technic Remote local (défaut 7444) |
| `--tls` | Connexion chiffrée vers le relais (si le relais a un certificat) |
| `--config chemin.json` | Emplacement du fichier de configuration |

Linux : `technic-direct-connector.service` (systemd) démarre le connecteur en
continu. Windows : créez une tâche planifiée « Au démarrage de session » qui
lance `node.exe connector.mjs --relay ... --tls`, ou utilisez NSSM pour un vrai
service.

## 3. Prendre la main (côté technicien)

1. Ouvrir `https://assistance.technic-informatique.fr/`.
2. Saisir l'ID du client (ex. `TIC-4K7M2Q`) → « Se connecter ».
3. La session s'ouvre : c'est l'interface web habituelle de Technic Remote,
   servie par l'ordinateur du client à travers le relais.
4. Si l'hôte est en mode Direct avec jeton de session, l'interface demande le
   **jeton Direct** de la machine du client (comme en LAN) : c'est voulu — l'ID
   seul ne donne jamais l'accès.

## Sécurité — synthèse

- Le connecteur n'ouvre **que des connexions sortantes** : rien n'est exposé
  sur la box du client.
- Le média reste chiffré de bout en bout (DTLS/SRTP WebRTC).
- L'ID n'est pas un secret : l'accès réel reste protégé par l'authentification
  de l'hôte (jeton de session Direct Network).
- Avec `--host-token`, seuls vos connecteurs peuvent s'enregistrer sur le
  relais ; le relais ne voit que du trafic chiffré si TLS est activé sur les
  deux ports.
- Le relais voit les requêtes HTTP traverser (si le port de contrôle est en
  TLS, elles sont chiffrées sur la jambe relais↔client ; la jambe
  technicien↔relais est en HTTPS). Hébergez le relais sur un serveur dont vous
  avez le contrôle.

## Limites connues

- NAT « symmetric » des deux côtés + relais sans relais média : le pair-à-pair
  peut échouer (rare sur des liaisons domestiques). Un relais média (TURN-like)
  est une extension future naturelle du serveur relais.
- Le connecteur requiert Node.js ≥ 18 sur la machine cliente (livrable en
  binaire autonome avec `pkg`/`bun build --compile` si besoin).
