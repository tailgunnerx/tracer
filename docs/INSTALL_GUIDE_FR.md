<p align="center">
  <img src="../web/ediscovery/assets/logo-tracer-discovery.png" alt="tracer Discovery" width="240" />
</p>

<h1 align="center">Tracer eDiscovery Suite — Guide d'installation et d'administration (Français)</h1>

<p align="center">
  <strong>Version :</strong> <code>v1.0.0</code> &nbsp;·&nbsp;
  <strong>Plateforme :</strong> Ubuntu 24.04 LTS (x86_64) &nbsp;·&nbsp;
  <strong>Langue :</strong> <a href="./INSTALL_GUIDE.md">English</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_HI.md">हिन्दी (Hindi)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_ZH.md">中文 (Chinese)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_BN.md">বাংলা (Bengali)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_AR.md">العربية (Arabic)</a> &nbsp;|&nbsp; <a href="./INSTALL_GUIDE_UK.md">Українська (Ukrainian)</a> &nbsp;|&nbsp; Français (French)
</p>

---

Bienvenue dans **Tracer (`v1.0.0`)**, une plateforme d'entreprise dédiée aux opérations juridiques et à l'eDiscovery, composée de trois applications web intégrées :

- **tracer Desk** (`desk.<your-domain>`) : réception des demandes, gestion des tickets juridiques et suivi des SLA
- **tracer Discovery** (`discovery.<your-domain>`) : ingestion Rust en 9 étapes, OCR, recherche plein texte, revue documentaire, caviardage (Redaction) et productions
- **tracer Drop** (`drop.<your-domain>`) : téléversement sécurisé et préparation des preuves clients

---

## 1. Prérequis serveur

| Composant | Minimum | Recommandé (Production) |
|---|---|---|
| **OS** | Ubuntu 24.04 LTS (x86_64) | Ubuntu 24.04 LTS (x86_64) |
| **CPU** | 4 vCPUs | 8+ vCPUs (pour l'OCR parallèle et le dépaquetage PST) |
| **RAM** | 8 Go | 16–32 Go |
| **Stockage** | 100 Go SSD | 500 Go+ NVMe chiffré / Volume bloc (`/data`) |
| **Ports ouverts** | `80` (HTTP), `443` (HTTPS), `22` (SSH) | `80`, `443`, `22` (restreint aux IP des administrateurs) |

---

## 2. Configuration DNS (avant d'exécuter l'installateur)

Pointez trois enregistrements DNS `A` vers l'adresse IP publique de votre serveur :

- `desk.yourdomain.com` → `<SERVER_IP>`
- `discovery.yourdomain.com` → `<SERVER_IP>`
- `drop.yourdomain.com` → `<SERVER_IP>`

> **HTTPS automatique :** Tracer utilise **Caddy** pour obtenir et renouveler automatiquement des certificats TLS/SSL gratuits pour les trois domaines — aucun renouvellement manuel n'est nécessaire.

---

## 3. Installation en une commande

Téléversez ou clonez le paquet de release Tracer sur votre serveur Ubuntu, puis exécutez :

```bash
sudo DOMAIN=yourdomain.com bash scripts/install.sh
```

À la fin de l'installation, un **code de configuration (setup code)** à usage unique est affiché. Vous pouvez également ignorer l'écran de configuration dans le navigateur en passant :
- `ADMIN_EMAIL=admin@yourdomain.com ADMIN_PASS='ReplaceWithStrongPassword!'` (les deux sont requis ensemble ; `ADMIN_PASS` doit contenir au moins 12 caractères) pour créer directement le premier administrateur.
- `DEMO=1` pour activer les comptes de démonstration à la place.

L'installateur effectue automatiquement les opérations suivantes :
1. Installe tous les outils de traitement requis (`readpst` pour Outlook PST/OST, `7z` pour les archives, `msgconvert` pour `.msg`, `sleuthkit` pour EnCase `.E01/.L01`, `tesseract-ocr` et `caddy`). Tracer vérifie ces programmes au démarrage et consigne un avertissement si l'un d'eux est manquant ; l'écran Ingest affiche le même avertissement avant tout téléversement. `GET /api/system/tools` liste les outils installés. Les images Docker incluent les mêmes outils.
2. Crée un utilisateur système isolé `tracer` et les répertoires de données `/data`.
3. Installe les binaires précompilés depuis `./dist/bin` (ou les compile avec `cargo build --release` si Rust est installé) et démarre les trois services en arrière-plan (`tracer-desk`, `tracer-discovery`, `tracer-drop`).
4. Configure des en-têtes de sécurité HTTPS renforcés (HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`).
5. Active les sauvegardes quotidiennes automatiques à **03:00 UTC** (bases de données SQLite et pièces jointes des étapes de tâches) avec une rétention de 14 jours dans `/data/backups/`.

---

## 4. Première connexion administrateur

1. Ouvrez `https://desk.yourdomain.com` dans votre navigateur.
2. Si vous avez exécuté l'installateur par défaut, saisissez le **code de configuration** affiché à la fin de l'installation pour créer votre premier compte administrateur. Si vous avez défini `ADMIN_EMAIL` et `ADMIN_PASS`, connectez-vous directement avec ces identifiants.
3. Ouvrez `https://discovery.yourdomain.com` et cliquez sur **+ New Matter Setup** pour provisionner votre premier dossier, ou ouvrez **Matter Admin → Users & Permissions** pour gérer les comptes des avocats, réviseurs et équipes de support.

---

## 5. Vérifications, sauvegardes et maintenance

- **Vérifier l'état des services :**
  ```bash
  sudo systemctl status tracer-desk tracer-discovery tracer-drop caddy
  ```
- **Lancer une sauvegarde manuelle à tout moment :**
  ```bash
  sudo /opt/tracer/scripts/backup_tracer.sh
  ```
- **Afficher les journaux en direct :**
  ```bash
  sudo journalctl -u tracer-discovery -f
  ```
