#!/usr/bin/env bash
# =====================================================================================================================
# KINSHASA MOSOLO — démonstration sur un VPS (Hostinger ou tout Ubuntu 22.04 / 24.04). À lancer depuis infra/vps/demo/.
#
#   ./demo.sh            première mise en service ou mise à jour : git pull, construction, démarrage, contrôle de santé
#   ./demo.sh status     état des conteneurs et adresse du site
#   ./demo.sh logs       derniers messages de l'application (aucune clé n'y figure)
#   ./demo.sh stop       arrêt (les données de démonstration, en mémoire, repartent à zéro au prochain démarrage)
#   ./demo.sh nginx      VPS qui héberge déjà d'autres sites (24/12/2026) : raccorde MOSOLO au nginx existant (site
#                        propre à l'adresse de MOSOLO, certificat HTTPS par certbot) sans toucher aux autres sites
#   ./demo.sh caddy      idem quand les autres sites passent par un conteneur Caddy partagé : un bloc pour l'adresse de
#                        MOSOLO seulement (copie de sauvegarde, validation par Caddy, retour arrière sinon)
#
# Les clés des prestataires se placent dans .env (droits 600) ; elles survivent aux redémarrages. Aucune valeur n'est
# jamais affichée par ce script. Variables : SKIP_PULL=1 (pas de git pull), HEALTH_TIMEOUT=300 (secondes).
# =====================================================================================================================
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
DEMO_DIR="$(pwd)"
REPO_ROOT="$(cd ../../.. && pwd)"
ENV_FILE="${DEMO_DIR}/.env"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-300}"

etape() { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
erreur() { printf 'ERREUR : %s\n' "$*" >&2; }
# Derrière le serveur web existant (MOSOLO_DERRIERE_PROXY=1) : fichier complémentaire, Caddy non démarré (24/12/2026).
derriere_proxy() { [[ -f "$ENV_FILE" && "$(lire MOSOLO_DERRIERE_PROXY)" == "1" ]]; }
compose() {
  local f=(-f "$DEMO_DIR/docker-compose.yml")
  if derriere_proxy; then f+=(-f "$DEMO_DIR/docker-compose.proxy.yml"); fi
  docker compose --project-directory "$DEMO_DIR" "${f[@]}" "$@"
}
port_local() { local p; p="$(lire MOSOLO_PORT_LOCAL)"; printf '%s' "${p:-8095}"; }
# Premier port local libre à partir de 8095 (d'autres sites du VPS utilisent déjà 8090, 3001…), mémorisé dans .env.
choisir_port_local() {
  [[ -n "$(lire MOSOLO_PORT_LOCAL)" ]] && return 0
  local p=8095
  while ss -ltnH 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${p}$"; do p=$((p + 1)); done
  ecrire MOSOLO_PORT_LOCAL "$p"
}
# Port 80 ou 443 déjà pris par autre chose que la démonstration MOSOLO (autres sites du VPS) ?
ports_pris_par_autrui() {
  # Un autre conteneur (hors démonstration MOSOLO) publie 80 ou 443 : autres sites.
  if docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | awk '$1 !~ /^mosolo-demo-/ && $0 ~ /:(80|443)->/ {f=1} END {exit !f}'; then
    return 0
  fi
  command -v ss >/dev/null || return 1
  local occupe; occupe="$(ss -ltnpH 2>/dev/null | awk '$4 ~ /:(80|443)$/' || true)"
  [[ -z "$occupe" ]] && return 1
  # Ports tenus par le Caddy de la démonstration lui-même (qui les publie vraiment) : pas « autrui ».
  if docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | awk '$1 == "mosolo-demo-caddy-1" && $0 ~ /:443->/ {f=1} END {exit !f}'; then return 1; fi
  return 0
}

# Lit une variable de .env sans l'afficher.
lire() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }
# Écrit (ou remplace) une variable NON secrète dans .env.
ecrire() {
  if grep -q "^$1=" "$ENV_FILE"; then sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"; else printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"; fi
}

preparer_env() {
  if [[ ! -f "$ENV_FILE" ]]; then
    cp "$DEMO_DIR/.env.example" "$ENV_FILE"
    info ".env créé à partir de .env.example"
  fi
  chmod 600 "$ENV_FILE"

  local domaine; domaine="$(lire MOSOLO_DOMAIN)"
  if [[ -z "$domaine" ]]; then
    # Sans nom de domaine : <IP>.sslip.io pointe vers l'adresse du VPS, ce qui permet un certificat HTTPS valide.
    local ip; ip="$(curl -fsS4 --max-time 10 https://api.ipify.org || true)"
    if [[ -z "$ip" ]]; then erreur "adresse IP publique introuvable : renseigner MOSOLO_DOMAIN dans .env"; exit 1; fi
    domaine="${ip//./-}.sslip.io"
    ecrire MOSOLO_DOMAIN "$domaine"
    info "Aucun domaine : adresse ${domaine} (HTTPS automatique, sans achat de domaine)"
  fi
  ecrire MOSOLO_PUBLIC_URL "https://${domaine}"

  # Mot de passe d'accès commun (audit du 24/10/2026) : sans lui, tout visiteur pourrait se présenter sous n'importe quel
  # rôle de démonstration, y compris super-administrateur. Généré une fois, affiché une fois, conservé dans .env (600).
  if [[ -z "$(lire MOSOLO_DEMO_ACCESS_PASSWORD)" ]]; then
    local mdp; mdp="$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 20)"
    ecrire MOSOLO_DEMO_ACCESS_PASSWORD "$mdp"
    info "Mot de passe d'accès à la démonstration (à donner aux visiteurs autorisés) : ${mdp}"
    info "Identifiant : n'importe lequel. Il reste dans .env (MOSOLO_DEMO_ACCESS_PASSWORD)."
  fi

  # Clé maîtresse stable de la console des clés (24/10/2026) : sans elle, les clés saisies dans le compte
  # d'administration seraient illisibles après chaque redémarrage. Générée une fois, jamais affichée.
  if [[ -z "$(lire MOSOLO_CONFIG_MASTER_KEY)" ]]; then
    ecrire MOSOLO_CONFIG_MASTER_KEY "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    info "Clé maîtresse de la console générée (conservée dans .env, jamais affichée)."
  fi
  [[ -n "$(lire MOSOLO_CONSOLE_FILE)" ]] || ecrire MOSOLO_CONSOLE_FILE /var/lib/mosolo/console-cles.json

  if [[ -z "$(lire MOSOLO_ACME_EMAIL)" ]]; then
    local email=""
    read -r -p "    Adresse e-mail pour le certificat HTTPS (Let's Encrypt) : " email
    if [[ -z "$email" ]]; then erreur "adresse e-mail requise pour le certificat"; exit 1; fi
    ecrire MOSOLO_ACME_EMAIL "$email"
  fi

  # Jeux de clés incomplets : l'application refuserait de démarrer. On le dit AVANT (noms seulement, jamais de valeur).
  local manque=0
  verifier_jeu() {
    local nom="$1"; shift
    local presentes=0 absentes=()
    for v in "$@"; do if [[ -n "$(lire "$v")" ]]; then presentes=$((presentes + 1)); else absentes+=("$v"); fi; done
    if (( presentes == 0 )); then info "${nom} : aucune clé — paiement simulé (démonstration)"
    elif (( ${#absentes[@]} == 0 )); then info "${nom} : clés présentes — mode réel (essai)"
    else erreur "${nom} : jeu incomplet, il manque ${absentes[*]} (renseigner toutes ses clés ou aucune)"; manque=1; fi
  }
  verifier_jeu "BitriPay" BITRIPAY_API_KEY BITRIPAY_WEBHOOK_SECRET BITRIPAY_ED25519_PUBLIC_KEY
  verifier_jeu "KODA" KODA_API_KEY KODA_WEBHOOK_SECRET
  local ia=0; for v in ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY; do [[ -n "$(lire "$v")" ]] && ia=$((ia + 1)); done
  info "IA : ${ia} fournisseur(s) configuré(s)$( (( ia == 0 )) && printf ' — règles internes, aucun appel externe')"
  if (( manque )); then erreur "corriger .env (nano .env) puis relancer ./demo.sh"; exit 1; fi
}

adresse() { printf 'https://%s' "$(lire MOSOLO_DOMAIN)"; }

deployer() {
  command -v docker >/dev/null || { erreur "Docker absent : lancer d'abord « sudo ../install.sh »"; exit 1; }
  etape "Configuration (.env)"
  preparer_env
  if [[ "${SKIP_PULL:-0}" != "1" ]]; then
    etape "Mise à jour du code (git pull)"
    git -C "$REPO_ROOT" pull --ff-only
    # Le script vient peut-être d'être mis à jour : bash exécute encore l'ancienne version déjà lue. On relance la
    # nouvelle (sans nouveau git pull) pour que la mise à jour s'applique dès ce passage (24/12/2026).
    SKIP_PULL=1 exec "$DEMO_DIR/demo.sh" deploy
  fi
  etape "Construction de l'image mosolo:demo (plusieurs minutes la première fois)"
  docker build --pull -t mosolo:demo -f "$REPO_ROOT/Dockerfile" "$REPO_ROOT"
  etape "Démarrage"
  if ! derriere_proxy && ports_pris_par_autrui; then
    # Ports 80/443 déjà utilisés par d'autres sites : on ne les prend jamais ; MOSOLO passe derrière le serveur existant.
    ecrire MOSOLO_DERRIERE_PROXY 1
    info "Ports 80/443 déjà utilisés par d'autres sites : MOSOLO se place derrière le serveur web existant (aucun autre site touché)."
  fi
  if derriere_proxy; then
    choisir_port_local
    docker rm -f mosolo-demo-caddy-1 >/dev/null 2>&1 || true
    compose up -d --remove-orphans app
  else
    compose up -d --remove-orphans
  fi
  etape "Contrôle de santé (jusqu'à ${HEALTH_TIMEOUT} s)"
  local t=0
  until [[ "$(docker inspect -f '{{.State.Health.Status}}' "$(compose ps -q app)" 2>/dev/null)" == "healthy" ]]; do
    if (( t >= HEALTH_TIMEOUT )); then
      erreur "l'application n'a pas démarré. Derniers messages (aucune clé n'y figure) :"
      compose logs --tail 40 app >&2
      exit 1
    fi
    sleep 5; t=$((t + 5))
  done
  if derriere_proxy; then
    etape "Application en service sur 127.0.0.1:$(port_local) (boucle locale du VPS seulement)"
    local cp; cp="$(caddy_partage)"
    if [[ -n "$cp" ]]; then
      joindre_caddy_partage "$cp" >/dev/null || true
      info "Les autres sites passent par le conteneur Caddy « ${cp} »."
      info "Dernière étape, une seule fois : « ./demo.sh caddy » (bloc pour l'adresse de MOSOLO + certificat HTTPS)."
    else
      info "Dernière étape, une seule fois : « ./demo.sh nginx » (raccordement au nginx existant + certificat HTTPS)."
    fi
    info "Adresse publique ensuite : $(adresse)"
    return 0
  fi
  etape "En service : $(adresse)"
  info "Premier accès : le certificat HTTPS peut prendre une minute."
  info "Webhooks à communiquer : $(adresse)/v1/providers/bitripay/webhooks et $(adresse)/v1/providers/koda/webhooks"
}

# Conteneur Caddy partagé qui tient le port 443 (autres sites du VPS), hors démonstration MOSOLO elle-même.
caddy_partage() {
  docker ps --format '{{.Names}} {{.Image}} {{.Ports}}' 2>/dev/null \
    | awk '$2 ~ /caddy/ && $0 ~ /:443->/ && $1 != "mosolo-demo-caddy-1" {print $1; exit}'
}
# Le conteneur de MOSOLO rejoint le réseau du Caddy partagé (nom stable « mosolo-demo-app ») — à chaque déploiement.
joindre_caddy_partage() {
  local c="$1" reseau
  reseau="$(docker inspect "$c" --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')"
  [[ -n "$reseau" ]] || return 1
  docker network connect --alias mosolo-demo-app "$reseau" "$(compose ps -q app)" 2>/dev/null || true
  printf '%s' "$reseau"
}

# Raccordement à un Caddy partagé (24/12/2026) : un bloc ajouté À LA FIN de son Caddyfile pour l'adresse de MOSOLO
# seulement ; copie de sauvegarde, écriture en place (le fichier monté garde son inode), « caddy validate » puis
# « caddy reload » ; au moindre refus, le Caddyfile d'origine est remis tel quel. Les autres sites ne changent pas.
raccorder_caddy() {
  [[ -f "$ENV_FILE" ]] || { erreur "lancer d'abord ./demo.sh"; exit 1; }
  local c fichier domaine reseau sauvegarde
  c="$(caddy_partage)"
  [[ -n "$c" ]] || { erreur "aucun conteneur Caddy partagé sur le port 443"; exit 1; }
  fichier="$(docker inspect "$c" --format '{{range .Mounts}}{{if eq .Destination "/etc/caddy/Caddyfile"}}{{.Source}}{{end}}{{end}}')"
  [[ -n "$fichier" && -f "$fichier" ]] || { erreur "Caddyfile de ${c} introuvable sur le VPS"; exit 1; }
  domaine="$(lire MOSOLO_DOMAIN)"
  [[ -n "$domaine" ]] || { erreur "MOSOLO_DOMAIN vide dans .env"; exit 1; }
  etape "Réseau : le conteneur MOSOLO rejoint celui de ${c}"
  reseau="$(joindre_caddy_partage "$c")" || { erreur "réseau de ${c} introuvable"; exit 1; }
  info "réseau ${reseau}, nom interne mosolo-demo-app"
  if grep -q "^# KINSHASA MOSOLO — démonstration (demo.sh caddy)" "$fichier"; then
    info "bloc MOSOLO déjà présent dans ${fichier} : aucun ajout"
  else
    etape "Ajout du bloc ${domaine} à la fin de ${fichier} (copie de sauvegarde d'abord)"
    sauvegarde="${fichier}.avant-mosolo-$(date +%Y%m%d-%H%M%S)"
    cp -p "$fichier" "$sauvegarde"
    info "copie : ${sauvegarde}"
    cat >> "$fichier" <<CADDY

# KINSHASA MOSOLO — démonstration (demo.sh caddy). Ne concerne que ${domaine} ; retrait : supprimer ce bloc.
${domaine} {
	encode zstd gzip
	reverse_proxy mosolo-demo-app:8080
}
CADDY
    if ! docker exec "$c" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
      erreur "Caddy refuse la configuration : Caddyfile d'origine remis tel quel, rien n'a changé pour les autres sites"
      cat "$sauvegarde" > "$fichier"
      docker exec "$c" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -3 >&2 || true
      exit 1
    fi
  fi
  etape "Rechargement de ${c} (sans coupure des autres sites)"
  if ! docker exec -w /etc/caddy "$c" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
    erreur "rechargement refusé : Caddyfile d'origine remis"
    [[ -n "${sauvegarde:-}" ]] && cat "$sauvegarde" > "$fichier"
    exit 1
  fi
  etape "En service : $(adresse)"
  info "Premier accès : le certificat HTTPS peut prendre une minute."
}

# Raccordement au nginx déjà présent (24/12/2026) : un fichier de site propre à MOSOLO, vérifié par « nginx -t » avant
# rechargement (sinon rien n'est appliqué), puis certificat HTTPS par certbot pour la seule adresse de MOSOLO.
raccorder_nginx() {
  [[ -f "$ENV_FILE" ]] || { erreur "lancer d'abord ./demo.sh"; exit 1; }
  command -v nginx >/dev/null || { erreur "nginx introuvable sur ce VPS : envoyer la sortie de « ss -ltnp | grep -E ':(80|443) ' » pour un autre raccordement"; exit 1; }
  local domaine port site
  domaine="$(lire MOSOLO_DOMAIN)"; port="$(port_local)"
  [[ -n "$domaine" ]] || { erreur "MOSOLO_DOMAIN vide dans .env"; exit 1; }
  site="/etc/nginx/sites-available/mosolo-demo.conf"
  [[ -d /etc/nginx/sites-available ]] || site="/etc/nginx/conf.d/mosolo-demo.conf"
  etape "Site nginx pour ${domaine} → 127.0.0.1:${port}"
  # IPv6 seulement si le VPS le prend en charge (sinon nginx refuserait la configuration).
  local ecoute_ipv6=""; [[ -s /proc/net/if_inet6 ]] && ecoute_ipv6="    listen [::]:80;"
  local tmp; tmp="$(mktemp)"
  cat > "$tmp" <<NGINX
# KINSHASA MOSOLO — démonstration (créé par infra/vps/demo/demo.sh nginx). Ne concerne que ${domaine}.
server {
    listen 80;
${ecoute_ipv6}
    server_name ${domaine};
    client_max_body_size 12m;
    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        # Adresse réelle du visiteur, remplacée (jamais ajoutée) : le bouclier et les limites s'y fient.
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 120s;
    }
}
NGINX
  local ancien=""; [[ -f "$site" ]] && ancien="$(mktemp)" && cp "$site" "$ancien"
  cp "$tmp" "$site"; rm -f "$tmp"
  [[ "$site" == /etc/nginx/sites-available/* ]] && ln -sf "$site" /etc/nginx/sites-enabled/mosolo-demo.conf
  if ! nginx -t; then
    erreur "configuration nginx refusée : rien n'est appliqué, retour à l'état précédent"
    if [[ -n "$ancien" ]]; then cp "$ancien" "$site"; else rm -f "$site" /etc/nginx/sites-enabled/mosolo-demo.conf; fi
    exit 1
  fi
  systemctl reload nginx
  etape "Certificat HTTPS (Let's Encrypt) pour ${domaine} seulement"
  if ! command -v certbot >/dev/null; then apt-get update -qq && apt-get install -y -qq certbot python3-certbot-nginx; fi
  certbot --nginx -n --agree-tos --redirect -m "$(lire MOSOLO_ACME_EMAIL)" -d "$domaine"
  etape "En service : $(adresse)"
}

case "${1:-deploy}" in
  deploy) deployer ;;
  nginx) raccorder_nginx ;;
  caddy) raccorder_caddy ;;
  status) compose ps; [[ -f "$ENV_FILE" ]] && info "Adresse : $(adresse)" ;;
  logs) compose logs --tail "${2:-100}" app ;;
  stop) compose down ;;
  *) erreur "commande inconnue : $1 (deploy | status | logs | stop | nginx | caddy)"; exit 1 ;;
esac
