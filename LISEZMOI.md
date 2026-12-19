# BROADCASTING

Messagerie en temps réel : discussions privées et de groupe, invitations de contacts,
fichiers et notes vocales, accusés de lecture, présence en ligne, appels audio/vidéo (WebRTC).

**La base de données se crée et se met à jour toute seule au démarrage** (base, tables,
Groupe Général). Il n'y a aucun script SQL à lancer.

## Fichiers

| Fichier | Rôle |
|---|---|
| `server.js` | Serveur : comptes, messages, contacts, présence |
| `db.js` | Connexion MySQL/TiDB, création et mise à jour automatique de la base |
| `calls.js` | Signalisation des appels |
| `public/` | Pages et scripts du navigateur |
| `.env.example` | Liste des réglages possibles |

## En local

1. Installez Node.js (version 18 ou plus) et démarrez MySQL.
2. Copiez `.env.example` en `.env` et adaptez `DB_USER` / `DB_PASSWORD`.
3. Dans le dossier du projet :

       npm install
       npm start

4. Ouvrez http://localhost:3000 (testez avec deux navigateurs et deux comptes).

## Mise en ligne : GitHub, TiDB Cloud, Railway

**1. TiDB Cloud (la base)** : créez un cluster *Starter*, cliquez sur *Connect* (mode *Public*),
générez le mot de passe et notez Host, Port, User, Password. Inutile de créer la base ou les
tables : choisissez simplement un nom pour `DB_NAME`.

**2. GitHub (le code)** : créez un dépôt privé et envoyez-y le contenu de ce dossier
(`.env` et `node_modules` sont ignorés grâce à `.gitignore`).

**3. Railway (l'application)** : *New Project*, *Deploy from GitHub repo*, choisissez le dépôt.
Dans l'onglet *Variables*, ajoutez :

| Variable | Valeur |
|---|---|
| `NODE_ENV` | `production` |
| `JWT_SECRET` | longue suite aléatoire (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`) |
| `DB_HOST` | Host TiDB |
| `DB_PORT` | Port TiDB (4000) |
| `DB_USER` | User TiDB, en entier (avec le préfixe) |
| `DB_PASSWORD` | mot de passe TiDB |
| `DB_NAME` | un nom neuf, par exemple `broadcast_prod` |
| `DB_SSL` | `true` |
| `MAX_FILE_MB` | `3` |

Puis *Settings*, *Networking*, *Generate Domain*. Dans les *Deploy Logs*, vous devez lire :
`Base « ... » prête.` puis `BroadCastGroup démarré`.

Pour repartir d'une base vierge, changez seulement `DB_NAME` : une base neuve est créée.
Si TiDB refuse la création automatique, lancez une fois dans son *SQL Editor* :
`CREATE DATABASE broadcast_prod CHARACTER SET utf8mb4;`

## Limites

- Les fichiers sont stockés dans la base : gardez `MAX_FILE_MB` petit.
- Appels : HTTPS obligatoire (fourni par Railway). Entre deux réseaux différents, un serveur
  TURN peut être nécessaire (`TURN_URL`, `TURN_USERNAME`, `TURN_PASSWORD`).
- Groupes d'appel limités à 8 personnes. Pas de chiffrement de bout en bout.
- Appels et notifications seulement si l'application est ouverte dans un onglet.
