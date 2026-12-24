# KINSHASA MOSOLO — démonstration sur un VPS (Hostinger ou tout Ubuntu)

Démonstration complète (données fictives, non contractuelles) sur **un seul VPS**, pour un coût fixe et faible, à la
place de Google Cloud (décision du 05/10/2026). Aucune base de données : les données de démonstration sont en mémoire
et repartent à zéro à chaque redémarrage — comme sur Cloud Run. Le déploiement de **production** (PostgreSQL,
sauvegardes) reste celui de `../` (README du dossier parent), pour plus tard.

| Conteneur | Rôle |
|---|---|
| `app` | MOSOLO en mode démonstration (image construite depuis le `Dockerfile` du dépôt), lecture seule, sans privilège |
| `caddy` | HTTPS automatique (Let's Encrypt) ; seuls ports ouverts : 80 et 443 |

Taille conseillée : 2 vCPU, 4 à 8 Go de mémoire (la construction de l'application web en demande environ 3 Go).

## Mise en service (une fois)

Dans le panneau Hostinger : système **Ubuntu 22.04 ou 24.04**, puis se connecter en SSH (`ssh root@<adresse-IP>`).

```bash
git clone <URL du dépôt> /opt/mosolo && cd /opt/mosolo
git checkout claude/beautiful-hawking-3tw7gb          # branche de travail actuelle
sudo infra/vps/install.sh                             # Docker, pare-feu (22, 80, 443), mises à jour automatiques
cd infra/vps/demo && ./demo.sh                        # demande l'e-mail du certificat, construit, démarre
```

Sans nom de domaine, l'adresse est `https://<IP-avec-tirets>.sslip.io` (HTTPS valide, sans achat de domaine). Avec un
domaine : enregistrement DNS A vers l'IP du VPS, puis `MOSOLO_DOMAIN=demo.mondomaine.cd` dans `.env` et `./demo.sh`.

## VPS qui héberge déjà d'autres sites (24/12/2026)

Si les ports 80 et 443 sont déjà utilisés (autres sites, nginx…), `./demo.sh` ne les prend **jamais** : il le détecte,
pose `MOSOLO_DERRIERE_PROXY=1` dans `.env` et démarre l'application seule, sur la boucle locale du VPS
(premier port libre à partir de `127.0.0.1:8095`, mémorisé dans `MOSOLO_PORT_LOCAL`), sans Caddy. Puis, une fois :

```bash
./demo.sh nginx      # site nginx propre à l'adresse de MOSOLO + certificat HTTPS (certbot), autres sites intacts
```

Le fichier de site n'est appliqué que si `nginx -t` l'accepte (sinon retour à l'état précédent) ; le certificat ne
concerne que l'adresse de MOSOLO. L'adresse réelle du visiteur est transmise en remplaçant `X-Forwarded-For` (le
bouclier et les limites de débit s'y fient). Autres sites servis par un **conteneur Caddy partagé** (cas du VPS du maître d'ouvrage, `app-caddy-1`) :

```bash
./demo.sh caddy      # le conteneur MOSOLO rejoint le réseau de ce Caddy ; un bloc pour l'adresse de MOSOLO est ajouté
                     # à la fin de son Caddyfile (copie de sauvegarde, « caddy validate », retour arrière sinon), rechargement
```

Retrait : supprimer le bloc « KINSHASA MOSOLO — démonstration » du Caddyfile partagé puis recharger ce Caddy.
Autre serveur web : envoyer la sortie de
`ss -ltnp | grep -E ':(80|443) '` pour un raccordement adapté.

## Clés BitriPay, KODA et IA (facultatives, durables)

```bash
nano .env        # coller chaque clé après le « = », sans espace ; enregistrer (Ctrl+O, Entrée, Ctrl+X)
./demo.sh        # redémarre avec les clés ; refuse un jeu incomplet et dit lequel, sans jamais afficher de valeur
```

Par prestataire, **toutes** ses clés ou aucune : BitriPay (3), KODA (2) ; IA : une suffit. Les clés de `.env` (droits
600, jamais versionné) survivent aux redémarrages et priment sur la console « Clés et raccordements ».

## Exploitation

```bash
./demo.sh            # mise à jour : git pull, reconstruction, redémarrage, contrôle de santé
./demo.sh status     # état et adresse
./demo.sh logs       # messages de l'application (aucune clé n'y figure)
./demo.sh stop       # arrêt
./demo.sh nginx      # raccordement au nginx existant (VPS partagé avec d'autres sites)
./demo.sh caddy      # raccordement au conteneur Caddy partagé (VPS partagé avec d'autres sites)
```

Sans activité, rien n'est facturé en plus : le prix du VPS est fixe.
