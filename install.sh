#!/usr/bin/env bash
# FlowSphera installer — https://github.com/telesphera/flowsphera
#
#   curl -fsSL https://raw.githubusercontent.com/telesphera/flowsphera/main/install.sh | sudo bash
#
# Installs FlowSphera (collector + ClickHouse + web UI) with its dependencies, asking a few
# questions on the way. Afterwards: sudo flowsphera upgrade | reconfigure | uninstall (or re-run this command).
#
# Options:  --yes          no questions: defaults, or values from FT_* variables below
#           --upgrade      update code of an existing install, keep settings
#           --uninstall    remove FlowSphera (asks whether to keep the data)
#           --lang en|uk   installer language
#           --accept-eula  accept the FlowSphera License Agreement without the question (needed with --yes on a new
#                          install and with --license): https://telesphera.net/legal/eula/en/  (or FT_ACCEPT_EULA=yes)
#           --core FILE          the compiled FlowSphera core (ftcore-<version>-linux-<arch>.so from the GitHub release)
#                                for servers without access to github.com; it must match ftcore.lock
#           --backup-dir DIR     where backups are kept on this server (default /var/backups/flowsphera); a disk
#                                mounted from a NAS works too. Copies to S3 / SFTP / FTP: Settings → Backups
#           --license KEY|CODE|FILE  activate a license key (FTK-…, online) or a license (FTL-…) issued for this
#                                server's activation request: sudo flowsphera-license request (also in Settings → License)
#                          e.g. … | sudo bash -s -- --upgrade --license ./flowsphera.lic --accept-eula
#           --size XS|S|M|L|auto the server size (or FT_SIZE): the database memory measured for its records/s —
#                                XS ≤500/s 4 GB, S ≤2,500/s 8 GB, M ≤5,000/s 8 GB, L ≤10,000/s 16 GB (sizes in the docs);
#                                above M only with FlowSphera Pro for more records/s (--license)
#           --ch-memory MB|auto  memory for the database (ClickHouse) in MiB, kept through upgrades (or FT_CH_MEMORY);
#                                auto = sized by the installer from the server's RAM again
# Variables for --yes:  FT_NETFLOW_PORT FT_WEB_PORT FT_NETFLOW_IFACE FT_WEB_IFACE (interface name, IP or
#                       'all'; default: the interface of the default route) FT_EXPORTER_IP FT_VENDOR FT_DEVICE_NAME
#                       FT_WAN_IFS FT_CITY FT_COUNTRY FT_ADMIN_PASSWORD FT_OPEN_FIREWALL=yes|no
#                       FT_INSTALL_DOCKER=yes|no
# HTTPS is on by default with a self-signed certificate; FT_TLS=no keeps plain HTTP.
# Own certificate: put it in /etc/flowsphera/tls/{cert,key}.pem — the installer keeps it.
# Source override (testing): FT_SOURCE=<tar.gz URL>  FT_REF=<branch or tag>  FT_CORE_URL=<dir with ftcore-*.so>
#
# Everything is wrapped in main() so a partially downloaded script never runs.

main() {
set -Eeuo pipefail

FT_REPO=${FT_REPO:-telesphera/flowsphera}
FT_REF=${FT_REF:-main}
FT_SOURCE=${FT_SOURCE:-https://codeload.github.com/$FT_REPO/tar.gz/refs/heads/$FT_REF}
FT_CORE_URL=${FT_CORE_URL:-}        # default: the GitHub release named in ftcore.lock
PREFIX=/opt/flowsphera
ETC=/etc/flowsphera
STATE=/var/lib/flowsphera
BACKUP_DIR_OPT=""
CH_MEMORY_OPT=${FT_CH_MEMORY:-}     # (2.13.1) --ch-memory: the database's memory chosen by the administrator
SIZE_OPT=${FT_SIZE:-}               # (2.13.1) --size: a server size (deploy/sizes.json)
COMMUNITY_RPS=5000                  # (2.14.1) = ftcore.COMMUNITY_RPS: the sizes a Community server may get (deploy/ch-memory.sh reads the core)
SIZE_AFTER_LICENSE=""; MEM_NOTES=""    # (2.14.1) notes about the database memory, shown in the summary
LOG=/var/log/flowsphera-install.log
CH_IMAGE=clickhouse/clickhouse-server:24.8
CH_NAME=flowsphera-ch
UNITS="flowsphera-collector flowsphera-web"
TLS_DIR=$ETC/tls
USE_TLS=yes; case "${FT_TLS:-yes}" in no|NO|0|false|off) USE_TLS=no ;; esac
PROTO=https; [ "$USE_TLS" = yes ] || PROTO=http

YES=0; MODE=""; LANG_SEL=""; CORE_SRC=""; LIC_SRC=""
# (2.12.2) the FlowSphera License Agreement: accepted on a new install and whenever a license is entered
EULA_VERSION=1.0
EULA_URL_UK=https://telesphera.net/legal/eula/
EULA_URL_EN=https://telesphera.net/legal/eula/en/
ACCEPT_EULA=0; case "${FT_ACCEPT_EULA:-}" in yes|YES|1|true) ACCEPT_EULA=1 ;; esac
EULA_NOW=0         # 1 = accepted during this run: recorded on the installation once its state directory exists
while [ $# -gt 0 ]; do
  case "$1" in
    --core) CORE_SRC=${2:-}; shift ;;
    --core=*) CORE_SRC=${1#--core=} ;;
    --backup-dir) BACKUP_DIR_OPT=${2:-}; shift ;;
    --backup-dir=*) BACKUP_DIR_OPT=${1#--backup-dir=} ;;
    --size) SIZE_OPT=${2:-}; shift ;;
    --size=*) SIZE_OPT=${1#--size=} ;;
    --ch-memory) CH_MEMORY_OPT=${2:-}; shift ;;
    --ch-memory=*) CH_MEMORY_OPT=${1#--ch-memory=} ;;
    --license) LIC_SRC=${2:-}; shift ;;
    --license=*) LIC_SRC=${1#--license=} ;;
    --yes|-y) YES=1 ;;
    --accept-eula) ACCEPT_EULA=1 ;;
    --upgrade) MODE=upgrade ;;
    --uninstall) MODE=uninstall ;;
    --lang) LANG_SEL=${2:-}; shift ;;
    --lang=*) LANG_SEL=${1#--lang=} ;;
    -h|--help) sed -n '2,25p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
# resolve local paths now (relative to where the command was typed); a license may be given as a file
if [ -n "$CORE_SRC" ]; then
  [ -f "$CORE_SRC" ] || { echo "--core: file not found: $CORE_SRC" >&2; exit 2; }
  CORE_SRC=$(cd "$(dirname "$CORE_SRC")" && pwd)/$(basename "$CORE_SRC")
fi
case "$CH_MEMORY_OPT" in
  ''|auto) ;;
  *[!0-9]*) echo "--ch-memory: a number of MiB (e.g. 5120) or auto is expected: $CH_MEMORY_OPT" >&2; exit 2 ;;
  *) [ "$CH_MEMORY_OPT" -ge 1024 ] || { echo "--ch-memory: at least 1024 MiB: $CH_MEMORY_OPT" >&2; exit 2; } ;;
esac
# (2.13.1) the server sizes as measured in the FlowSphera Lab — a copy of deploy/sizes.json (the questions come before
# the code is downloaded; tests/test_chmemory_2131.py keeps the two equal): NAME RECORDS/S RAM_MB VCPU CLICKHOUSE_MB
SIZES_TABLE="XS 500 4096 2 2048
S 2500 8192 4 4096
M 5000 8192 4 4096
L 10000 16384 6 6144"
SIZE_OPT=$(printf '%s' "$SIZE_OPT" | tr a-z A-Z)
case "$SIZE_OPT" in
  ''|AUTO) ;;
  *) printf '%s\n' "$SIZES_TABLE" | awk -v n="$SIZE_OPT" '$1 == n {f = 1} END {exit !f}' \
       || { echo "--size: one of $(printf '%s\n' "$SIZES_TABLE" | awk '{printf "%s ", $1}')or auto: $SIZE_OPT" >&2; exit 2; } ;;
esac
[ -n "$SIZE_OPT" ] && [ -n "$CH_MEMORY_OPT" ] && { echo "--size and --ch-memory: choose one" >&2; exit 2; }
if [ "$SIZE_OPT" = AUTO ]; then CH_MEMORY_OPT=auto; SIZE_OPT=""
elif [ -n "$SIZE_OPT" ]; then CH_MEMORY_OPT=$SIZE_OPT; fi   # deploy/ch-memory.sh set takes a size too (checks the server fits it)
LIC_KEY=""
if [ -n "$LIC_SRC" ]; then
  if [ -f "$LIC_SRC" ]; then LIC_KEY=$(grep -v '^[[:space:]]*#' "$LIC_SRC" | tr -d '[:space:]'); else LIC_KEY=$(printf '%s' "$LIC_SRC" | tr -d '[:space:]'); fi
  case "$LIC_KEY" in [Ff][Tt][LlKk]-*) ;; *) echo "--license: not a FlowSphera license key or code (expected FTK-… or FTL-…): $LIC_SRC" >&2; exit 2 ;; esac
fi

# ------------------------------------------------------------------ output helpers
if [ -t 1 ]; then B=$'\e[1m'; D=$'\e[2m'; R=$'\e[31m'; G=$'\e[32m'; Y=$'\e[33m'; C=$'\e[36m'; N=$'\e[0m'; else B= D= R= G= Y= C= N=; fi
# questions are read from the terminal even when the script itself arrives through a pipe
TTY=""
if [ "$YES" = 0 ]; then
  if [ -t 0 ]; then TTY=/dev/stdin
  elif { : < /dev/tty; } 2>/dev/null; then TTY=/dev/tty
  else YES=1; fi
fi
case "${LANG_SEL:-${LC_ALL:-${LANG:-}}}" in uk*|UK*) L=uk ;; *) L=en ;; esac
t() { if [ "$L" = uk ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }
say()  { printf '%s\n' "$*"; }
info() { printf '%s\n' "${C}›${N} $*"; }
ok()   { printf '%s\n' "${G}✓${N} $*"; }
warn() { printf '%s\n' "${Y}!${N} $*"; }
die()  { printf '%s\n' "${R}✗ $*${N}" >&2; exit 1; }
CURRENT_STEP=""
on_error() {
  local code=$?
  printf '\n%s\n' "${R}✗ $(t 'Installation stopped at step' 'Встановлення зупинилось на кроці'): ${CURRENT_STEP:-?}${N}" >&2
  [ -s "$LOG" ] && printf '%s\n' "  $(tail -n 1 "$LOG" | cut -c1-300)" >&2      # usually the reason
  printf '%s\n' "  $(t 'Details' 'Подробиці'): ${B}tail -n 40 $LOG${N}" >&2
  printf '%s\n' "  $(t 'You can safely run the installer again.' 'Інсталятор можна спокійно запустити ще раз.')" >&2
  exit "$code"
}
trap on_error ERR
# run a step: output goes to the log, the user sees one line
step() {
  CURRENT_STEP=$1; shift
  printf '%s' "${C}›${N} $CURRENT_STEP … "
  if "$@" >>"$LOG" 2>&1; then printf '%s\n' "${G}✓${N}"; else printf '%s\n' "${R}✗${N}"; return 1; fi
}

# ------------------------------------------------------------------ input helpers
# ask VAR "question" "default" validator "hint shown on bad input" [env var for --yes]
ask() {
  local __var=$1 q=$2 def=$3 check=$4 hint=$5 envv=${6:-} ans tries=0
  if [ "$YES" = 1 ]; then
    ans=${!envv:-$def}
    "$check" "$ans" || die "$q: $(t 'invalid value' 'некоректне значення') '$ans' — $hint"
    printf -v "$__var" '%s' "$ans"; return
  fi
  while :; do
    if [ -n "$def" ]; then printf '%s' "  ${B}$q${N} ${D}[$def]${N}: "; else printf '%s' "  ${B}$q${N}: "; fi
    IFS= read -r ans < "$TTY" || ans=""
    ans=$(printf '%s' "$ans" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    [ -z "$ans" ] && ans=$def
    if "$check" "$ans"; then printf -v "$__var" '%s' "$ans"; return; fi
    tries=$((tries+1)); printf '%s\n' "    ${Y}$hint${N}"
    [ $tries -ge 6 ] && die "$(t 'Too many invalid answers' 'Забагато некоректних відповідей')"
  done
}
ask_yn() {   # ask_yn VAR "question" y|n [env var]
  local __var=$1 q=$2 def=$3 envv=${4:-} ans
  if [ "$YES" = 1 ]; then ans=${!envv:-$def}; case "$ans" in y*|Y*|1|t*|T*) ans=y ;; *) ans=n ;; esac; printf -v "$__var" '%s' "$ans"; return; fi
  while :; do
    printf '%s' "  ${B}$q${N} ${D}[$( [ "$def" = y ] && echo 'Y/n' || echo 'y/N')]${N}: "
    IFS= read -r ans < "$TTY" || ans=""
    case "${ans:-$def}" in y|Y|yes|Yes|т|Т|так|Так|д|Д) printf -v "$__var" y; return ;; n|N|no|No|н|Н|ні|Ні) printf -v "$__var" n; return ;; esac
    printf '%s\n' "    ${Y}$(t 'Answer y (yes) or n (no).' 'Відповідайте y (так) або n (ні).')${N}"
  done
}
ask_secret() {   # ask_secret VAR "question" [env var]  — empty answer keeps the default password
  local __var=$1 q=$2 envv=${3:-} a b
  if [ "$YES" = 1 ]; then a=${!envv:-}; [ -z "$a" ] || [ ${#a} -ge 8 ] || die "FT_ADMIN_PASSWORD: $(t 'at least 8 characters' 'щонайменше 8 символів')"; printf -v "$__var" '%s' "$a"; return; fi
  while :; do
    printf '%s' "  ${B}$q${N} ${D}[$(t 'Enter = keep "flowsphera"' 'Enter — залишити «flowsphera»')]${N}: "
    IFS= read -rs a < "$TTY" || a=""; printf '\n'
    [ -z "$a" ] && { printf -v "$__var" ''; return; }
    if [ ${#a} -lt 8 ]; then printf '%s\n' "    ${Y}$(t 'At least 8 characters, please.' 'Щонайменше 8 символів.')${N}"; continue; fi
    printf '%s' "  ${B}$(t 'Repeat the password' 'Повторіть пароль')${N}: "
    IFS= read -rs b < "$TTY" || b=""; printf '\n'
    [ "$a" = "$b" ] && { printf -v "$__var" '%s' "$a"; return; }
    printf '%s\n' "    ${Y}$(t 'Passwords do not match — try again.' 'Паролі не збігаються — спробуйте ще раз.')${N}"
  done
}

# ------------------------------------------------------------------ validators
is_port()   { [[ $1 =~ ^[0-9]+$ ]] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }
is_ipv4()   { local IFS=.; local -a oct; [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1; read -ra oct <<< "$1"; for x in "${oct[@]}"; do [ "$x" -le 255 ] || return 1; done; }
is_ip()     { is_ipv4 "$1" || [[ $1 =~ ^[0-9a-fA-F:]+:[0-9a-fA-F:.]*$ ]]; }
opt_ip()    { [ -z "$1" ] || [ "$1" = "-" ] || is_ip "$1"; }
opt_ints()  { [ -z "$1" ] || [ "$1" = "-" ] || [[ $1 =~ ^[0-9]+([[:space:]]*,[[:space:]]*[0-9]+)*$ ]]; }
opt_cc()    { [ -z "$1" ] || [ "$1" = "-" ] || [[ $1 =~ ^[A-Za-z]{2}$ ]]; }
opt_text()  { local re='["\\]'; [ ${#1} -le 64 ] && ! [[ $1 =~ $re ]]; }
is_choice() { [[ $1 =~ ^[1-6]$ ]]; }
udp_busy()  { [ -n "$(ss -Hlun "sport = :$1" 2>/dev/null)" ]; }
tcp_busy()  { [ -n "$(ss -Hltn "sport = :$1" 2>/dev/null)" ]; }
port_owner(){ ss -Hlpn "sport = :$2" 2>/dev/null | grep -i "^$1" | grep -o 'users:(("[^"]*"' | head -1 | sed 's/users:(("//' || true; }
free_from() { local kind=$1 p=$2; while "${kind}_busy" "$p"; do p=$((p+1)); done; echo "$p"; }
# a port is acceptable if free, or already used by our own service (upgrade / reconfigure)
NF_OWN=""; WEB_OWN=""; SF_OWN=""
ok_udp() { is_port "$1" && { [ "$1" = "$NF_OWN" ] || ! udp_busy "$1"; }; }
ok_tcp() { is_port "$1" && { [ "$1" = "$WEB_OWN" ] || ! tcp_busy "$1"; }; }

# ------------------------------------------------------------------ preflight
[ "$(id -u)" = 0 ] || die "$(t 'Run as root:' 'Запустіть від root:') curl -fsSL https://raw.githubusercontent.com/$FT_REPO/main/install.sh | sudo bash"
# (2.14.1) the installer runs: the web service's database-memory follow waits (deploy/flowsphera web-chmem reads this pid —
# a pipe `curl … | sudo bash` has no «install.sh» on its command line; a pid left by a power cut is a dead one, ignored)
# — only into a folder that exists (never made here: a 1.x migration below moves /var/lib/flowtrack TO this name)
if [ -d "$STATE" ] && [ ! -L "$STATE" ]; then { echo $$ > "$STATE/installer.pid"; } 2>/dev/null || true; fi
: > "$LOG" 2>/dev/null || LOG=/tmp/flowsphera-install.log
echo "=== FlowSphera installer $(date -Is) mode=${MODE:-auto} ===" >> "$LOG"

if [ "$YES" = 0 ] && [ -z "$LANG_SEL" ]; then
  printf '%s' "${B}Language / Мова${N}: 1) English  2) Українська ${D}[$([ "$L" = uk ] && echo 2 || echo 1)]${N}: "
  IFS= read -r a < "$TTY" || a=""
  case "$a" in 1) L=en ;; 2) L=uk ;; esac
fi

say ""
say "${B}FlowSphera$(t ' installer' ' — встановлення')${N}  ${D}github.com/$FT_REPO${N}"
say "${D}$(t 'Log' 'Лог'): $LOG${N}"
say ""

if [ -r /etc/os-release ]; then . /etc/os-release; fi
OS_ID=${ID:-unknown}; OS_LIKE=${ID_LIKE:-}
# (2.13.0, forum #142) FT_PKG=none: another distribution (openSUSE, Arch…) — the user installs the packages listed in
# docs/install.md#other-linux-distributions, the installer checks they are there and does the rest (the old link
# «#manual-install» pointed at a section that did not exist)
OTHER_URL="https://github.com/$FT_REPO/blob/main/docs/install.md#other-linux-distributions"
if [ "${FT_PKG:-}" = none ]; then PKG=none
elif command -v apt-get >/dev/null 2>&1; then PKG=apt
elif command -v dnf >/dev/null 2>&1; then PKG=dnf
else die "$(t "This system ($OS_ID) has neither apt nor dnf. Install the packages listed at $OTHER_URL yourself, then run the installer again with FT_PKG=none." "У цій системі ($OS_ID) немає ні apt, ні dnf. Встановіть пакети зі списку $OTHER_URL самостійно, потім запустіть інсталятор ще раз із FT_PKG=none.")"; fi
command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] || die "$(t 'systemd is required.' 'Потрібен systemd.')"
ARCH=$(uname -m); case "$ARCH" in x86_64|aarch64|arm64) ;; *) die "$(t "Unsupported CPU architecture: $ARCH (ClickHouse needs x86_64 or arm64)" "Непідтримувана архітектура: $ARCH (ClickHouse потребує x86_64 або arm64)")" ;; esac
ok "$(t 'System' 'Система'): ${PRETTY_NAME:-$OS_ID} ($ARCH)"

# ---- earlier layouts on this machine -------------------------------------------------
# (a) the SQLite-era FlowSphera used /opt/flowtrack, /etc/flowtrack.env and units flowtrack/flowtrack-web —
#     the same names this version needs, so it is stopped and moved aside (with consent);
# (b) installs made before the rename used /opt/flowtrack-v2, /etc/flowtrack-v2, /var/lib/flowtrack-v2 and
#     flowtrack2-* units — moved to the current names automatically, data and settings kept.
legacy_unit() { [ -f "/etc/systemd/system/$1.service" ] && grep -qE '/opt/flowtrack/(collector|web)\.py' "/etc/systemd/system/$1.service"; }
if [ "$MODE" != uninstall ] && { [ -f /etc/flowtrack.env ] || { [ -f /opt/flowtrack/collector.py ] && [ ! -d /opt/flowtrack/app ]; } || legacy_unit flowtrack || legacy_unit flowtrack-web; }; then
  STAMP=$(date +%Y%m%d-%H%M%S)
  say ""; warn "$(t 'An older FlowSphera (SQLite collector) is installed in /opt/flowtrack.' 'Знайдено стару версію FlowSphera (колектор із SQLite) в /opt/flowtrack.')"
  say "  $(t "It will be stopped and its files moved to /opt/flowtrack.legacy-$STAMP (nothing is deleted)." "Її буде зупинено, а файли перенесено в /opt/flowtrack.legacy-$STAMP (нічого не видаляється).")"
  ask_yn retire "$(t 'Continue?' 'Продовжити?')" y FT_RETIRE_LEGACY
  [ "$retire" = y ] || die "$(t 'Both versions use the same names, so they cannot be installed side by side.' 'Обидві версії використовують ті самі імена, тож встановити їх поруч неможливо.')"
  retire_legacy() {
    for u in flowtrack flowtrack-web; do
      if legacy_unit "$u"; then systemctl disable --now "$u" || true; rm -f "/etc/systemd/system/$u.service"; fi
    done
    systemctl daemon-reload
    if [ -d /opt/flowtrack ]; then mv /opt/flowtrack "/opt/flowtrack.legacy-$STAMP"; else mkdir -p "/opt/flowtrack.legacy-$STAMP"; fi
    [ -f /etc/flowtrack.env ] && mv /etc/flowtrack.env "/opt/flowtrack.legacy-$STAMP/flowtrack.env"
    return 0
  }
  step "$(t 'Moving the older version aside' 'Перенесення старої версії')" retire_legacy
fi
OLD_PREFIX=/opt/flowtrack-v2; OLD_ETC=/etc/flowtrack-v2; OLD_STATE=/var/lib/flowtrack-v2
V1_PREFIX=/opt/flowtrack; V1_ETC=/etc/flowtrack; V1_STATE=/var/lib/flowtrack; V1_CH=flowtrack-ch
if [ -f "$OLD_ETC/env" ] && [ ! -f "$V1_ETC/env" ] && [ ! -f "$ETC/env" ]; then
  info "$(t 'Moving the existing installation to the current paths (data and settings are kept)' 'Перенесення наявного встановлення на нові шляхи (дані й налаштування зберігаються)')"
  command -v docker >/dev/null 2>&1 || die "$(t 'Docker is missing, but the existing installation needs it.' 'Docker відсутній, а наявне встановлення його потребує.')"
  migrate_layout() {
    systemctl disable --now flowtrack2-collector flowtrack2-web flowtrack2-geoip.timer 2>/dev/null || true
    rm -f /etc/systemd/system/flowtrack2-collector.service /etc/systemd/system/flowtrack2-web.service \
          /etc/systemd/system/flowtrack2-geoip.service /etc/systemd/system/flowtrack2-geoip.timer
    systemctl daemon-reload
    # keep the ClickHouse version that created the data; recreate the container with the new data path
    if docker inspect "$V1_CH" >/dev/null 2>&1; then
      CH_PREV=$(docker inspect -f '{{.Config.Image}}' "$V1_CH")
      docker stop "$V1_CH" && docker rm "$V1_CH"
    fi
    [ -e "$V1_PREFIX" ] && { echo "$V1_PREFIX already exists"; return 1; }
    mv "$OLD_PREFIX" "$V1_PREFIX"
    rm -rf "$V1_PREFIX/venv"          # a venv hard-codes its own path; make_venv rebuilds it
    [ -e "$V1_ETC" ] && { echo "$V1_ETC already exists"; return 1; }
    mv "$OLD_ETC" "$V1_ETC"
    sed -i -e "s|$OLD_ETC|$V1_ETC|g" -e "s|$OLD_PREFIX|$V1_PREFIX|g" "$V1_ETC/env"
    if [ -n "${CH_PREV:-}" ] && ! grep -q '^FT_CH_IMAGE=' "$V1_ETC/env"; then echo "FT_CH_IMAGE=$CH_PREV" >> "$V1_ETC/env"; fi
    if [ -d "$OLD_STATE" ]; then [ -e "$V1_STATE" ] && rm -rf "$V1_STATE.empty" && mv "$V1_STATE" "$V1_STATE.empty"; mv "$OLD_STATE" "$V1_STATE"; fi
    rm -rf "$V1_STATE.empty"
    return 0
  }
  step "$(t 'Migrating to the current paths' 'Міграція на нові шляхи')" migrate_layout
  [ -z "$MODE" ] && MODE=upgrade
fi
# (c) (2.0) FlowSphera 1.x (and FlowTrack before it) used the names flowtrack: /opt/flowtrack, /etc/flowtrack,
#     /var/lib/flowtrack, the user, units flowtrack-*, the container flowtrack-ch and the database flowtrack. They
#     move to flowsphera here (same disk: renames, no copies); the database is renamed once ClickHouse runs again
#     (clickhouse_up). The old names stay as synonyms until 3.0: links to the folders, the flowtrack command,
#     systemd aliases. The Instance ID comes from /etc/machine-id, so the license stays valid — checked after start.
MIGRATED_V1=0; ID_BEFORE=""
if [ -f "$V1_ETC/env" ] && [ ! -L "$V1_ETC" ] && [ ! -f "$ETC/env" ]; then
  info "$(t 'FlowSphera 2.0 renames the installation from flowtrack to flowsphera (data, settings and the license are kept)' 'FlowSphera 2.0 перейменовує встановлення з flowtrack на flowsphera (дані, налаштування й ліцензія зберігаються)')"
  command -v docker >/dev/null 2>&1 || die "$(t 'Docker is missing, but the existing installation needs it.' 'Docker відсутній, а наявне встановлення його потребує.')"
  if systemctl is-active -q flowtrack-backup.service 2>/dev/null; then
    die "$(t 'A backup is running right now; run the upgrade again when it has finished.' 'Саме зараз іде бекап; запустіть оновлення ще раз, коли він закінчиться.')"
  fi
  ID_BEFORE=$(runuser -u flowtrack -- env FT_STATE_DIR="$V1_STATE" "$V1_PREFIX/venv/bin/python" -c "import sys; sys.path.insert(0, '$V1_PREFIX/app'); import licensing; print(licensing.instance_id())" 2>/dev/null || true)
  migrate_v1() {
    local u bdir
    systemctl disable --now flowtrack-collector flowtrack-web flowtrack-geoip.timer flowtrack-backup.timer flowtrack-backup.path 2>/dev/null || true
    systemctl stop flowtrack-backup.service flowtrack-geoip.service 2>/dev/null || true
    for u in flowtrack-collector.service flowtrack-web.service flowtrack-geoip.service flowtrack-geoip.timer \
             flowtrack-backup.service flowtrack-backup.timer flowtrack-backup.path; do rm -f "/etc/systemd/system/$u"; done
    for u in collector web; do
      # drop-ins (test switches, own limits) follow their unit
      [ -d "/etc/systemd/system/flowtrack-$u.service.d" ] && [ ! -e "/etc/systemd/system/flowsphera-$u.service.d" ] && mv "/etc/systemd/system/flowtrack-$u.service.d" "/etc/systemd/system/flowsphera-$u.service.d"
    done
    systemctl daemon-reload
    # the ClickHouse version that created the data stays; the container is made again as $CH_NAME
    if docker inspect "$V1_CH" >/dev/null 2>&1; then
      CH_PREV=$(docker inspect -f '{{.Config.Image}}' "$V1_CH")
      docker stop -t 30 "$V1_CH" >/dev/null && docker rm "$V1_CH" >/dev/null
    fi
    for u in "$PREFIX" "$ETC" "$STATE"; do [ -e "$u" ] && { echo "$u already exists"; return 1; }; done
    mv "$V1_PREFIX" "$PREFIX"; rm -rf "$PREFIX/venv"          # a venv hard-codes its own path; make_venv rebuilds it
    mv "$V1_ETC" "$ETC"; [ -d "$V1_STATE" ] && mv "$V1_STATE" "$STATE"
    rm -f "$ETC/clickhouse/flowtrack.xml"                     # clickhouse_up puts flowsphera.xml there
    sed -i -e "s|$V1_ETC|$ETC|g" -e "s|$V1_PREFIX|$PREFIX|g" -e "s|$V1_STATE|$STATE|g" \
           -e 's|^FT_CH_USER=flowtrack$|FT_CH_USER=flowsphera|' -e 's|^FT_CH_DB=flowtrack$|FT_CH_DB=flowsphera|' "$ETC/env"
    if [ -n "${CH_PREV:-}" ] && ! grep -q '^FT_CH_IMAGE=' "$ETC/env"; then echo "FT_CH_IMAGE=$CH_PREV" >> "$ETC/env"; fi
    # backups: the default folder moves with the rest; a folder chosen by hand (a NAS) stays where it is
    bdir=$(sed -n 's/^FT_BACKUP_DIR=//p' "$ETC/env" | tail -1)
    if [ -z "$bdir" ] || [ "$bdir" = /var/backups/flowtrack ]; then
      if [ -d /var/backups/flowtrack ] && [ ! -L /var/backups/flowtrack ]; then
        if [ ! -e /var/backups/flowsphera ]; then mv /var/backups/flowtrack /var/backups/flowsphera
        else
          # a folder left by an earlier 2.0 (its uninstall keeps the backups): the 1.x backups join it, or a 2.0 would
          # not see them
          for u in /var/backups/flowtrack/* /var/backups/flowtrack/.[!.]*; do
            [ -e "$u" ] && [ ! -e "/var/backups/flowsphera/${u##*/}" ] && mv "$u" /var/backups/flowsphera/
          done
          rmdir /var/backups/flowtrack 2>/dev/null || echo "/var/backups/flowtrack: some backups have the same names as in /var/backups/flowsphera — left there"
        fi
        [ -e /var/backups/flowtrack ] || ln -s /var/backups/flowsphera /var/backups/flowtrack
      fi
      sed -i '/^FT_BACKUP_DIR=/d' "$ETC/env"; echo "FT_BACKUP_DIR=/var/backups/flowsphera" >> "$ETC/env"
    fi
    [ -f /etc/sysctl.d/60-flowtrack.conf ] && mv /etc/sysctl.d/60-flowtrack.conf /etc/sysctl.d/60-flowsphera.conf
    # the service user: same UID and GID, so every file keeps its owner
    if id flowtrack >/dev/null 2>&1 && ! id flowsphera >/dev/null 2>&1; then
      usermod -l flowsphera flowtrack
      getent group flowtrack >/dev/null && groupmod -n flowsphera flowtrack
    fi
    # the old names as links until 3.0 (scripts, habits, notes that say /etc/flowtrack)
    ln -sfn "$PREFIX" "$V1_PREFIX"; ln -sfn "$ETC" "$V1_ETC"; ln -sfn "$STATE" "$V1_STATE"
    echo 2.0 > "$ETC/migrated-from-flowtrack"
    return 0
  }
  step "$(t 'Renaming flowtrack to flowsphera' 'Перейменування flowtrack на flowsphera')" migrate_v1
  MIGRATED_V1=1
  [ -z "$MODE" ] && MODE=upgrade
fi

EXISTING=0; [ -f "$ETC/env" ] && EXISTING=1
if [ "$EXISTING" = 1 ] && [ -z "$MODE" ]; then
  if [ "$YES" = 1 ]; then MODE=upgrade
  else
    say ""; say "$(t 'FlowSphera is already installed. What do you want to do?' 'FlowSphera уже встановлено. Що зробити?')"
    say "  1) $(t 'Upgrade to the latest version (keep settings)' 'Оновити до останньої версії (налаштування збережуться)')"
    say "  2) $(t 'Reconfigure (answer the questions again)' 'Переналаштувати (відповісти на питання знову)')"
    say "  3) $(t 'Uninstall' 'Видалити')"
    say "  4) $(t 'Exit' 'Вийти')"
    ask choice "$(t 'Choice' 'Ваш вибір')" 1 is_choice "$(t 'Enter 1, 2, 3 or 4.' 'Введіть 1, 2, 3 або 4.')"
    case "$choice" in 1) MODE=upgrade ;; 2) MODE=reconfigure ;; 3) MODE=uninstall ;; *) exit 0 ;; esac
  fi
fi
[ "$MODE" = upgrade ] && [ "$EXISTING" = 0 ] && MODE=""
[ "$MODE" = uninstall ] && { uninstall; exit 0; }

# ------------------------------------------------------------------ license agreement (2.12.2)
# A new installation, or a license entered with --license, needs the License Agreement accepted — before anything is
# installed. Upgrades and reconfiguring an existing installation are not asked (installations from before 2.12.2 too).
if { [ "$EXISTING" = 0 ] || [ -n "$LIC_KEY" ]; } && [ "$MODE" != uninstall ]; then
  if [ "$ACCEPT_EULA" = 1 ]; then EULA_NOW=1
  elif [ "$YES" = 1 ]; then
    die "$(t "FlowSphera is installed under the FlowSphera License Agreement: $EULA_URL_EN
  Read it, then run the command again with --accept-eula (or FT_ACCEPT_EULA=yes)." "FlowSphera встановлюється на умовах Ліцензійної угоди FlowSphera: $EULA_URL_UK
  Прочитайте її та запустіть команду ще раз з --accept-eula (або FT_ACCEPT_EULA=yes).")"
  else
    say ""; say "${B}$(t 'FlowSphera License Agreement' 'Ліцензійна угода FlowSphera')${N}"
    say "  $(t "$EULA_URL_EN" "$EULA_URL_UK")"
    say "  ${D}$(t 'FlowSphera (Community and Pro) is used under this agreement: please read it before you continue.' 'FlowSphera (Community і Pro) використовується на умовах цієї угоди: прочитайте її, перш ніж продовжити.')${N}"
    ask_yn eula_ans "$(t 'Do you accept the License Agreement?' 'Ви приймаєте Ліцензійну угоду?')" n
    [ "$eula_ans" = y ] || { say "$(t 'Nothing was installed.' 'Нічого не встановлено.')"; exit 1; }
    EULA_NOW=1
  fi
fi

# ------------------------------------------------------------------ dependencies
pkg_install() {   # installs only what is missing — never upgrades the user's existing packages
  local missing=()
  if [ "$PKG" = none ]; then   # (2.13.0) FT_PKG=none: only check — the user installed them (docs/install.md)
    for c in curl python3 openssl ss tar gzip; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
    python3 -m venv --help >/dev/null 2>&1 || missing+=("python3 venv module")
    python3 -m pip --version >/dev/null 2>&1 || python3 -m ensurepip --version >/dev/null 2>&1 || missing+=("python3 pip")
    [ ${#missing[@]} -eq 0 ] || { echo "missing: ${missing[*]} — see $OTHER_URL"; return 1; }
    command -v snmpget >/dev/null 2>&1 || echo "snmpget not found: SNMP polling of devices will not work until net-snmp tools are installed"
    echo "all required commands present"; return 0
  fi
  if [ "$PKG" = apt ]; then
    for p in curl ca-certificates python3 python3-venv python3-pip openssl iproute2 tar gzip snmp; do
      dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p"); done
    [ ${#missing[@]} -eq 0 ] && { echo "all packages present"; return 0; }
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -q && apt-get install -yq --no-upgrade "${missing[@]}"
  else
    for p in curl ca-certificates python3 python3-pip openssl iproute tar gzip net-snmp-utils; do
      rpm -q "$p" >/dev/null 2>&1 || missing+=("$p"); done
    [ ${#missing[@]} -eq 0 ] && { echo "all packages present"; return 0; }
    dnf install -yq "${missing[@]}"
  fi
}
# (2.13.0, forum #142) enough disk before anything is installed: the database image alone is ~0.8 GB, with the system
# packages, the Python environment and the GeoIP databases a new install needs ~3 GB — a small cloud image (2–3.5 GB
# root) used to fail deep in the database step with no clear reason. Checked where the database image and the data go.
disk_free_gb() { local d=$1; while [ ! -d "$d" ]; do d=$(dirname "$d"); done; df -Pk "$d" 2>/dev/null | awk 'NR==2 {printf "%.1f", $4 / 1048576}'; }
if [ -z "${FT_SKIP_DISK_CHECK:-}" ]; then
  if [ "$MODE" = upgrade ] || [ "$MODE" = reconfigure ]; then need=2; else need=4; fi
  for d in /var/lib/docker "$PREFIX"; do
    f=$(disk_free_gb "$d")
    [ -n "$f" ] && awk -v f="$f" -v n="$need" 'BEGIN {exit !(f < n)}' && die "$(t "Not enough disk space: $f GB free for $d — FlowSphera needs at least $need GB to install (the database image ~0.8 GB, packages, Python, GeoIP), plus room for the flow records (see «Requirements»: https://github.com/$FT_REPO/blob/main/docs/install.md#requirements). Grow the disk and run the installer again (FT_SKIP_DISK_CHECK=1 skips this check)." "Замало місця на диску: для $d вільно $f ГБ — FlowSphera для встановлення потрібно щонайменше $need ГБ (образ бази ~0,8 ГБ, пакети, Python, GeoIP), плюс місце для записів потоків (див. «Requirements»: https://github.com/$FT_REPO/blob/main/docs/install.md#requirements). Збільште диск і запустіть інсталятор ще раз (FT_SKIP_DISK_CHECK=1 пропускає цю перевірку).")"
  done
fi
# (1.17.1) an installation interrupted earlier (a lost SSH session, a power cut) leaves packages unpacked but not
# configured: apt then refuses to install anything until they are finished
if [ "$PKG" = apt ] && [ -n "$(dpkg --audit 2>/dev/null)" ]; then
  say "$(t 'An earlier package installation was interrupted: finishing it first (dpkg --configure -a).' 'Попереднє встановлення пакетів було перерване: спершу його завершимо (dpkg --configure -a).')"
  dpkg_finish() { DEBIAN_FRONTEND=noninteractive dpkg --configure -a && DEBIAN_FRONTEND=noninteractive apt-get install -f -yq; }
  step "$(t 'Finishing the interrupted installation' 'Завершення перерваного встановлення')" dpkg_finish
fi
step "$(t 'Installing system packages' 'Встановлення системних пакетів')" pkg_install
for tool in openssl curl ss tar; do
  command -v "$tool" >/dev/null 2>&1 || die "$(t "'$tool' is still missing after installing packages — install it manually and re-run." "'$tool' досі відсутній після встановлення пакетів — встановіть його вручну й запустіть ще раз.")"
done
PYV=$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])')
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' || die "$(t "Python 3.8+ is required, found $PYV" "Потрібен Python 3.8+, знайдено $PYV")"
ok "Python $PYV"

# (1.17.1) Docker is there only with its engine: the docker command alone (docker-ce-cli without docker-ce — an
# installation interrupted half-way) has no docker.service to start
docker_engine() { command -v docker >/dev/null 2>&1 && systemctl cat docker.service >/dev/null 2>&1; }
if ! docker_engine; then
  say ""
  if command -v docker >/dev/null 2>&1; then
    say "$(t 'Docker is only partly installed: the docker command is there, but not its engine (docker.service) — an earlier installation was probably interrupted. It will be installed again.' 'Docker встановлено лише частково: команда docker є, а її рушія (docker.service) немає — мабуть, попереднє встановлення перервали. Його буде встановлено ще раз.')"
  else
    say "$(t 'FlowSphera stores flows in ClickHouse, which runs in Docker. Docker is not installed.' 'FlowSphera зберігає потоки в ClickHouse, який працює в Docker. Docker не встановлено.')"
  fi
  ask_yn want_docker "$(t 'Install Docker now (official get.docker.com script)?' 'Встановити Docker зараз (офіційний скрипт get.docker.com)?')" y FT_INSTALL_DOCKER
  [ "$want_docker" = y ] || die "$(t 'Docker is required. Install it and run this installer again.' 'Docker потрібен. Встановіть його й запустіть інсталятор ще раз.')"
  install_docker() { curl -fsSL https://get.docker.com | sh; }
  step "$(t 'Installing Docker' 'Встановлення Docker')" install_docker
fi
docker_start() { systemctl daemon-reload; systemctl enable --now docker; }
step "$(t 'Starting Docker' 'Запуск Docker')" docker_start
docker info >/dev/null 2>&1 || die "$(t 'Docker is installed but not responding. Check: systemctl status docker' 'Docker встановлено, але він не відповідає. Перевірте: systemctl status docker')"
ok "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo)"

# ------------------------------------------------------------------ configuration
LAN_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)
[ -n "$LAN_IP" ] || LAN_IP=$(hostname -I 2>/dev/null | awk '{print $1}')
envget() { [ -f "$ETC/env" ] || return 0; sed -n "s/^$1=//p" "$ETC/env" | tail -1; }

# ------------------------------------------------------------------ network interfaces
# real interfaces with their global addresses: "name<TAB>addr, addr" (containers, bridges of VMs and loopback left out)
list_ifaces() {
  ip -o addr show scope global 2>/dev/null | awk '{split($4, a, "/"); print $2, a[1]}' \
    | grep -Ev '^(lo|docker[0-9]*|veth[^ ]*|br-[0-9a-f]{12}|virbr[0-9]*|vnet[0-9]*|cni[^ ]*|flannel[^ ]*) ' \
    | awk '{ if (!($1 in ips)) order[++n] = $1; ips[$1] = ips[$1] (ips[$1] ? ", " : "") $2 } END { for (i = 1; i <= n; i++) print order[i] "\t" ips[order[i]] }'
}
mapfile -t IFACE_ROWS < <(list_ifaces)
IFACES=(); for r in "${IFACE_ROWS[@]}"; do IFACES+=("${r%%$'\t'*}"); done
DEF_IFACE=$(ip route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')
printf '%s\n' "${IFACES[@]}" | grep -qx "${DEF_IFACE:-none}" || DEF_IFACE=${IFACES[0]:-all}
# answer -> value for FT_BIND / FT_WEB_BIND: a number from the list, 0 / all, an interface name or an IP address
iface_value() {
  local a=$1
  case "$a" in 0|all|ALL|any|'*'|0.0.0.0|::) echo 0.0.0.0; return ;; esac
  if [[ $a =~ ^[0-9]+$ ]] && [ "$a" -ge 1 ] && [ "$a" -le ${#IFACES[@]} ]; then echo "${IFACES[$((a-1))]}"; return; fi
  echo "$a"
}
is_iface() {
  local v; v=$(iface_value "$1")
  [ "$v" = 0.0.0.0 ] || is_ip "$v" || ip link show dev "$v" >/dev/null 2>&1
}
iface_number() {   # value -> its number in the list (default answer), or the value itself
  local i; case "$1" in ''|0.0.0.0|::|all) echo 0; return ;; esac
  for i in "${!IFACES[@]}"; do [ "${IFACES[$i]}" = "$1" ] && { echo $((i+1)); return; }; done
  echo "$1"
}
# IPv4 addresses a bind value is reachable at (for URLs and device snippets)
bind_ips() {
  local v=$1
  if [ "$v" = 0.0.0.0 ] || [ -z "$v" ]; then ip -4 -o addr show scope global 2>/dev/null | awk '$2 !~ /^(docker|br-|virbr|veth|cni|flannel|vnet)/ {split($4, a, "/"); print a[1]}'
  elif is_ip "$v"; then echo "$v"
  else ip -4 -o addr show dev "$v" scope global 2>/dev/null | awk '{split($4, a, "/"); print a[1]}'; fi
}
bind_label() { [ "$1" = 0.0.0.0 ] && t 'all interfaces' 'усі інтерфейси' || printf '%s' "$1"; }
iface_of() {   # interface that carries a bind value (for per-interface firewall rules), empty = all
  local v=$1
  [ "$v" = 0.0.0.0 ] && return 0
  if is_ip "$v"; then ip -o addr show 2>/dev/null | awk -v ip="$v" '{split($4, a, "/"); if (a[1] == ip) { print $2; exit }}'; else echo "$v"; fi
}

if [ "$MODE" = upgrade ]; then
  NF_PORT=$(envget FT_PORT); WEB_PORT=$(envget FT_WEB_PORT); CH_PORT=$(envget FT_CH_URL | sed -n 's/.*:\([0-9]*\)$/\1/p')
  NF_PORT=${NF_PORT:-2055}; WEB_PORT=${WEB_PORT:-3030}; CH_PORT=${CH_PORT:-8123}
  CH_PASSWORD=$(envget FT_CH_PASSWORD); ADMIN_PW=""; WRITE_DEVICE=n; OPEN_FW=n
  NF_BIND=$(envget FT_BIND); WEB_BIND=$(envget FT_WEB_BIND); NF_BIND=${NF_BIND:-0.0.0.0}; WEB_BIND=${WEB_BIND:-0.0.0.0}
  SF_PORT=$(envget FT_SFLOW_PORT); SF_PORT=${SF_PORT:-6343}     # before 1.7.0 not in the env: the collector's default
  info "$(t 'Upgrading, settings are kept' 'Оновлення, налаштування збережено') (NetFlow UDP $NF_PORT, sFlow UDP $SF_PORT, web $WEB_PORT)"
else
  if [ "$EXISTING" = 1 ]; then NF_OWN=$(envget FT_PORT); WEB_OWN=$(envget FT_WEB_PORT); SF_OWN=$(envget FT_SFLOW_PORT); fi
  say ""; say "${B}$(t 'A few questions — press Enter to accept the value in [brackets].' 'Кілька питань — Enter приймає значення в [дужках].')${N}"
  say ""
  say "${B}1/5 $(t 'Ports' 'Порти')${N}"
  def=${NF_OWN:-2055}; ok_udp "$def" || { o=$(port_owner udp "$def"); warn "$(t "UDP $def is in use${o:+ by $o}" "UDP $def зайнятий${o:+ програмою $o}")"; def=$(free_from udp "$def"); }
  ask NF_PORT "$(t 'UDP port for NetFlow/IPFIX from your devices' 'UDP-порт для NetFlow/IPFIX від ваших пристроїв')" "$def" ok_udp \
      "$(t 'Use a free port number 1–65535 (this one is invalid or busy).' 'Введіть вільний порт 1–65535 (цей некоректний або зайнятий).')" FT_NETFLOW_PORT
  # sFlow's own port (no question): 6343 when free; otherwise off — sFlow sent to the NetFlow port is taken as well
  SF_PORT=${FT_SFLOW_PORT:-${SF_OWN:-6343}}
  if [ "$SF_PORT" != 0 ] && { [ "$SF_PORT" = "$NF_PORT" ] || { [ "$SF_PORT" != "$SF_OWN" ] && udp_busy "$SF_PORT"; }; }; then
    warn "$(t "UDP $SF_PORT (sFlow) is in use — devices can send sFlow to UDP $NF_PORT instead" "UDP $SF_PORT (sFlow) зайнятий — пристрої можуть надсилати sFlow на UDP $NF_PORT")"; SF_PORT=0
  fi
  def=${WEB_OWN:-3030}; ok_tcp "$def" || { o=$(port_owner tcp "$def"); warn "$(t "TCP $def is in use${o:+ by $o}" "TCP $def зайнятий${o:+ програмою $o}")"; def=$(free_from tcp "$def"); }
  ask WEB_PORT "$(t 'TCP port for the web interface' 'TCP-порт вебінтерфейсу')" "$def" ok_tcp \
      "$(t 'Use a free port number 1–65535 (this one is invalid or busy).' 'Введіть вільний порт 1–65535 (цей некоректний або зайнятий).')" FT_WEB_PORT

  say ""; say "${B}2/5 $(t 'Network interfaces' 'Мережеві інтерфейси')${N}"
  say "  ${D}$(t 'Devices send NetFlow to one interface; the web interface can listen on another (e.g. only the internal network).' 'Пристрої надсилають NetFlow на один інтерфейс, а вебінтерфейс може слухати інший (наприклад, лише внутрішню мережу).')${N}"
  for i in "${!IFACE_ROWS[@]}"; do
    n=${IFACES[$i]}; a=${IFACE_ROWS[$i]#*$'\t'}
    say "  $((i+1))) ${B}$n${N}  ${D}$a$([ "$n" = "$DEF_IFACE" ] && t '  (default route)' '  (маршрут за замовчуванням)')${N}"
  done
  say "  0) $(t 'all interfaces' 'усі інтерфейси')"
  ihint=$(t 'A number from the list, 0 for all, an interface name or an IP address of this server.' 'Номер зі списку, 0 — усі, назва інтерфейсу або IP-адреса цього сервера.')
  if [ "$EXISTING" = 1 ]; then d1=$(iface_number "$(envget FT_BIND)"); d2=$(iface_number "$(envget FT_WEB_BIND)")
  else d1=$(iface_number "$DEF_IFACE"); d2=$d1; fi
  ask a "$(t 'Receive NetFlow/IPFIX on' 'Приймати NetFlow/IPFIX на')" "$d1" is_iface "$ihint" FT_NETFLOW_IFACE; NF_BIND=$(iface_value "$a")
  ask a "$(t 'Web interface on' 'Вебінтерфейс на')" "$d2" is_iface "$ihint" FT_WEB_IFACE; WEB_BIND=$(iface_value "$a")
  [ "$WEB_BIND" = 0.0.0.0 ] || say "  ${D}$(t 'The web interface also answers on localhost (SSH tunnel: ssh -L' 'Вебінтерфейс також відповідає на localhost (SSH-тунель: ssh -L') $WEB_PORT:localhost:$WEB_PORT …)${N}"

  say ""; say "${B}3/5 $(t 'Your exporter (router / firewall)' 'Ваш експортер (роутер / фаєрвол)')${N}"
  say "  1) FortiGate   2) Cisco   3) MikroTik   4) Juniper   5) Linux / pmacct   6) $(t 'Other / skip' 'Інше / пропустити')"
  def=1; case "${FT_VENDOR:-}" in [Ff]orti*) def=1 ;; [Cc]isco*) def=2 ;; [Mm]ikro*) def=3 ;; [Jj]uni*) def=4 ;; [Ll]inux*|pmacct) def=5 ;; ?*) def=6 ;; esac
  FT_VENDOR_N=$def
  ask vchoice "$(t 'Device type' 'Тип пристрою')" "$def" is_choice "$(t 'Enter a number from 1 to 6.' 'Введіть число від 1 до 6.')" FT_VENDOR_N
  VENDORS=(Fortinet Cisco MikroTik Juniper "Linux / pmacct" "")
  VENDOR=${VENDORS[$((vchoice-1))]}
  ask EXP_IP "$(t 'IP address the device sends NetFlow from (Enter = accept from any device)' 'IP-адреса, з якої пристрій надсилає NetFlow (Enter — приймати від будь-якого)')" "" opt_ip \
      "$(t 'An IPv4/IPv6 address like 10.0.0.1, or leave empty.' 'IPv4/IPv6-адреса на кшталт 10.0.0.1, або залиште порожнім.')" FT_EXPORTER_IP
  [ "$EXP_IP" = "-" ] && EXP_IP=""
  WRITE_DEVICE=n; DEV_NAME=""; WAN_IFS=""; CITY=""; COUNTRY=""
  if [ -n "$EXP_IP" ] && [ -n "$VENDOR" ]; then
    WRITE_DEVICE=y
    ask DEV_NAME "$(t 'Short name for the device' 'Коротка назва пристрою')" "fw-main" opt_text "$(t 'Up to 64 characters, no quotes.' 'До 64 символів, без лапок.')" FT_DEVICE_NAME
    case "$VENDOR" in
      Fortinet) wan_def=1; wan_hint=$(t 'FortiGate CLI: show system interface wan | grep snmp-index' 'FortiGate CLI: show system interface wan | grep snmp-index') ;;
      Cisco) wan_def=""; wan_hint="Cisco: show snmp mib ifmib ifindex" ;;
      MikroTik) wan_def=""; wan_hint="MikroTik: /interface print detail (ifindex)" ;;
      *) wan_def=""; wan_hint=$(t 'interface index of the internet uplink' 'індекс інтерфейсу, що веде в інтернет') ;;
    esac
    say "  ${D}$(t 'WAN interface index tells FlowSphera which traffic goes to the internet. Leave empty if unsure — private/public addresses are used instead.' 'Індекс WAN-інтерфейсу підказує FlowSphera, який трафік іде в інтернет. Якщо не впевнені — залиште порожнім, тоді напрямок визначиться за приватними/публічними адресами.')${N}"
    say "  ${D}$wan_hint${N}"
    ask WAN_IFS "$(t 'WAN interface index(es), comma-separated' 'Індекс(и) WAN-інтерфейсу через кому')" "$wan_def" opt_ints "$(t 'Numbers separated by commas, e.g. 1 or 1,5 — or leave empty.' 'Числа через кому, напр. 1 або 1,5 — або залиште порожнім.')" FT_WAN_IFS
    [ "$WAN_IFS" = "-" ] && WAN_IFS=""
    ask CITY "$(t 'City where the device is (for the map, optional)' 'Місто, де стоїть пристрій (для карти, необов’язково)')" "" opt_text "$(t 'Up to 64 characters, no quotes.' 'До 64 символів, без лапок.')" FT_CITY
    ask COUNTRY "$(t 'Country code, 2 letters (e.g. UA, optional)' 'Код країни, 2 літери (напр. UA, необов’язково)')" "" opt_cc "$(t 'Two Latin letters like UA, PL, DE — or leave empty.' 'Дві латинські літери, напр. UA, PL, DE — або залиште порожнім.')" FT_COUNTRY
    [ "$COUNTRY" = "-" ] && COUNTRY=""
    COUNTRY=$(printf '%s' "$COUNTRY" | tr '[:lower:]' '[:upper:]')
  fi

  say ""; say "${B}4/5 $(t 'Administrator password' 'Пароль адміністратора')${N}"
  say "  ${D}$(t 'Login is "admin". You can change the password later in the web interface.' 'Логін — «admin». Пароль можна змінити пізніше у вебінтерфейсі.')${N}"
  ask_secret ADMIN_PW "$(t 'New password (min. 8 characters)' 'Новий пароль (щонайменше 8 символів)')" FT_ADMIN_PASSWORD
  # unattended without FT_ADMIN_PASSWORD: a random one (shown at the end), never the well-known default
  if [ "$YES" = 1 ] && [ -z "$ADMIN_PW" ]; then ADMIN_PW=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-16); ADMIN_PW_MADE=1; fi

  say ""; say "${B}5/5 $(t 'Firewall' 'Фаєрвол')${N}"
  OPEN_FW=n
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then FW=ufw
  elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then FW=firewalld
  else FW=""; fi
  if [ -n "$FW" ]; then
    UDPS=$NF_PORT; [ "$SF_PORT" != 0 ] && UDPS="$NF_PORT, $SF_PORT"
    ask_yn OPEN_FW "$(t "Open UDP $UDPS ($(bind_label "$NF_BIND")) and TCP $WEB_PORT ($(bind_label "$WEB_BIND")) in $FW?" "Відкрити UDP $UDPS ($(bind_label "$NF_BIND")) і TCP $WEB_PORT ($(bind_label "$WEB_BIND")) у $FW?")" y FT_OPEN_FIREWALL
  else say "  ${D}$(t 'No active firewall (ufw/firewalld) found — nothing to open.' 'Активного фаєрвола (ufw/firewalld) не знайдено — відкривати нічого.')${N}"; fi

  CH_PASSWORD=$(envget FT_CH_PASSWORD); [ -n "$CH_PASSWORD" ] || CH_PASSWORD=$(openssl rand -hex 16)
  CH_PORT=$(envget FT_CH_URL | sed -n 's/.*:\([0-9]*\)$/\1/p')
  if [ -z "$CH_PORT" ]; then CH_PORT=$(free_from tcp 8123); fi

  # (2.13.1) the server size: the sizes this server has the RAM (95 %) and processors for, the largest of them offered
  if [ -z "$CH_MEMORY_OPT" ] && [ "$YES" = 0 ] && [ "$EXISTING" != 1 ]; then
    ram=$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo); cpu=$(nproc 2>/dev/null || echo 1); fit=""
    say ""; say "  ${B}$(t 'Server size' 'Розмір сервера')${N} ${D}($(t "this server: $((ram / 1024)) GB RAM, $cpu processors" "цей сервер: $((ram / 1024)) GB RAM, $cpu процесорів"))${N}"
    # (2.14.1, Yegor 17.12) without --license the server is Community: a size for more records/s is FlowSphera Pro's
    lic_ok() { [ -n "$LIC_KEY" ] || [ "$1" -le "$COMMUNITY_RPS" ]; }
    while read -r n r m c k; do
      if [ "$ram" -ge $((m * 95 / 100)) ] && [ "$cpu" -ge "$c" ] && lic_ok "$r"; then ok=1; fit=$n; else ok=0; fi
      pro=0; lic_ok "$r" || pro=1
      say "    $([ $ok = 1 ] && printf '%s' "${G}✓${N}" || printf '%s' "${D}·${N}") ${B}$n${N}  $(t "up to $r records/s · server $((m / 1024)) GB, $c processors · database $((k / 1024)) GiB" "до $r записів/с · сервер $((m / 1024)) GB, $c процесорів · база даних $((k / 1024)) GiB")$([ $ok = 1 ] || { [ $pro = 1 ] && t ' — needs FlowSphera Pro' ' — потрібна FlowSphera Pro'; } || t ' — needs a bigger server' ' — потрібен більший сервер')"
    done <<< "$SIZES_TABLE"
    say "    ${D}$(t "More than 10,000 records/s was not measured: ask flowsphera@telesphera.net. auto = half of the RAM$([ -n "$LIC_KEY" ] || t ", at most size M without FlowSphera Pro" ", без FlowSphera Pro щонайбільше розмір M")." "Понад 10 000 записів/с не вимірювали: напишіть на flowsphera@telesphera.net. auto — половина пам'яті$([ -n "$LIC_KEY" ] || printf '%s' ", без FlowSphera Pro щонайбільше розмір M").")${N}"
    ok_size() { [ "$1" = auto ] && return 0; printf '%s\n' "$SIZES_TABLE" | awk -v n="$(printf '%s' "$1" | tr a-z A-Z)" -v ram="$ram" -v cpu="$cpu" -v lim="$([ -n "$LIC_KEY" ] && echo 0 || echo "$COMMUNITY_RPS")" \
      '$1 == n && ram >= $3 * 95 / 100 && cpu >= $4 && (lim == 0 || $2 <= lim) {f = 1} END {exit !f}'; }
    ask a "$(t 'Size (XS, S, M, L or auto)' 'Розмір (XS, S, M, L або auto)')" "${fit:-auto}" ok_size "$(t 'One of the sizes marked ✓, or auto.' 'Один із розмірів із ✓ або auto.')"
    a=$(printf '%s' "$a" | tr a-z A-Z); [ "$a" = AUTO ] || { SIZE_OPT=$a; CH_MEMORY_OPT=$a; }
  fi

  say ""; say "${B}$(t 'Summary' 'Підсумок')${N}"
  WEB_IP=$(bind_ips "$WEB_BIND" | head -1)
  say "  NetFlow/IPFIX   UDP ${B}$NF_PORT${N} $(t 'on' 'на') $(bind_label "$NF_BIND")   $(t 'from' 'від') ${EXP_IP:-$(t 'any device' 'будь-якого пристрою')}"
  [ "$SF_PORT" != 0 ] && say "  sFlow           UDP ${B}$SF_PORT${N} $(t 'on' 'на') $(bind_label "$NF_BIND")"
  say "  $(t 'Web interface' 'Вебінтерфейс')    $PROTO://${WEB_IP:-${LAN_IP:-<server>}}:${B}$WEB_PORT${N} ($(bind_label "$WEB_BIND"))$([ "$USE_TLS" = yes ] && t ' (self-signed certificate)' ' (самопідписаний сертифікат)')"
  [ "$WRITE_DEVICE" = y ] && say "  $(t 'Device' 'Пристрій')         $DEV_NAME ($VENDOR, $EXP_IP${WAN_IFS:+, WAN $WAN_IFS}${CITY:+, $CITY}${COUNTRY:+ $COUNTRY})"
  say "  $(t 'Admin password' 'Пароль admin')    $([ -n "$ADMIN_PW" ] && t 'set now' 'задано зараз' || t 'flowsphera (change it after login)' 'flowsphera (змініть після входу)')"
  say "  $(t 'Data' 'Дані')             $PREFIX, ClickHouse 127.0.0.1:$CH_PORT"
  [ -n "$SIZE_OPT" ] && [ "$SIZE_OPT" != AUTO ] && say "  $(t 'Server size' 'Розмір сервера')   ${B}$SIZE_OPT${N}"
  if [ "$YES" = 0 ]; then ask_yn go "$(t 'Install now?' 'Встановлювати?')" y; [ "$go" = y ] || { say "$(t 'Cancelled.' 'Скасовано.')"; exit 0; }; fi
fi
say ""

# ------------------------------------------------------------------ install
step "$(t 'Creating service user and directories' 'Створення користувача й тек')" bash -c "
  id flowsphera >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin flowsphera
  mkdir -p '$PREFIX/clickhouse' '$PREFIX/geoip' '$ETC' '$STATE'
  chown flowsphera:flowsphera '$STATE'; chmod 750 '$STATE'"

# The compiled core (license checks, limits, NetFlow/IPFIX decoding) is not in the source tree: ftcore.lock names
# its version and the SHA-256 of each build; the file comes from --core, from the installed app when it is the same
# build, or from the GitHub release core-v<version>.
fetch_core() {
  local app=$1 ver arch want file got have
  ver=$(awk '$1 == "version" {print $2}' "$app/ftcore.lock")
  case "$(uname -m)" in x86_64) arch=x86_64 ;; aarch64|arm64) arch=aarch64 ;; esac
  want=$(awk -v a="$arch" '$1 == a {print $2}' "$app/ftcore.lock")
  [ -n "$ver" ] && [ -n "$want" ] || { echo "ftcore.lock has no core for $arch"; return 1; }
  file="ftcore-$ver-linux-$arch.so"
  have=$(sha256sum "$PREFIX/app/ftcore.abi3.so" 2>/dev/null | cut -d' ' -f1 || true)
  if [ -n "$CORE_SRC" ]; then cp "$CORE_SRC" "$app/ftcore.abi3.so"
  elif [ "$have" = "$want" ]; then cp "$PREFIX/app/ftcore.abi3.so" "$app/ftcore.abi3.so"
  else curl -fsSL "${FT_CORE_URL:-https://github.com/$FT_REPO/releases/download/core-v$ver}/$file" -o "$app/ftcore.abi3.so" \
         || { echo "cannot download $file — on a server without internet access use --core with that file"; return 1; }
  fi
  got=$(sha256sum "$app/ftcore.abi3.so" | cut -d' ' -f1)
  [ "$got" = "$want" ] || { echo "the FlowSphera core does not match ftcore.lock ($file expected, sha256 $got)"; return 1; }
  python3 -c "import sys; sys.path.insert(0, '$app'); import ftcore; assert not ftcore.TESTING; print('FlowSphera core', ftcore.__version__)"
}

fetch_code() {
  local src="" tmp d
  # use the checkout next to this script only when it runs from a file, never via curl | bash
  if [ -f "${BASH_SOURCE[0]:-}" ]; then src=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); fi
  tmp=$(mktemp -d); mkdir "$tmp/app"
  if [ -n "$src" ] && [ -f "$src/collector.py" ] && [ -f "$src/api.py" ] && [ -z "${FT_FORCE_DOWNLOAD:-}" ]; then
    tar -C "$src" --exclude=.git --exclude=__pycache__ --exclude='ftcore*.so' -cf - . | tar -C "$tmp/app" -xf -
  else
    mkdir "$tmp/src"; curl -fsSL "$FT_SOURCE" | tar -xz -C "$tmp/src"
    d=$(dirname "$(find "$tmp/src" -maxdepth 2 -name api.py | head -1)")
    [ -f "$d/collector.py" ] && [ -d "$d/web" ] || { echo "FlowSphera sources not found in $FT_SOURCE"; return 1; }
    cp -a "$d/." "$tmp/app/"
  fi
  rm -rf "$tmp/app/.git"; rm -f "$tmp/app"/ftcore*.so
  fetch_core "$tmp/app" || { rm -rf "$tmp"; return 1; }
  rm -rf "$PREFIX/app.new"; mv "$tmp/app" "$PREFIX/app.new"
  rm -rf "$PREFIX/app.old"; [ -d "$PREFIX/app" ] && mv "$PREFIX/app" "$PREFIX/app.old"
  mv "$PREFIX/app.new" "$PREFIX/app"; rm -rf "$PREFIX/app.old" "$tmp"
  find "$PREFIX/app" -name __pycache__ -prune -exec rm -rf {} +
  chown -R root:root "$PREFIX/app"; chmod -R go-w "$PREFIX/app"; chmod +x "$PREFIX/app/deploy/geoip-update.sh"
}
step "$(t 'Downloading FlowSphera' 'Завантаження FlowSphera')" fetch_code

make_venv() {
  # rebuild a missing or broken venv (e.g. one that was moved — venvs hard-code their path)
  if ! "$PREFIX/venv/bin/python" -m pip --version >/dev/null 2>&1; then rm -rf "$PREFIX/venv"; python3 -m venv "$PREFIX/venv"; fi
  "$PREFIX/venv/bin/python" -m pip install -q --upgrade pip
  # backups (1.8): copies to S3 (boto3) and SFTP (paramiko, which brings cryptography: also the encryption of copies)
  "$PREFIX/venv/bin/python" -m pip install -q "maxminddb>=2.2,<3" "boto3>=1.34,<2" "paramiko>=3.4,<4"
  # scheduled reports (1.10): the PDF (reportlab, which brings pillow)
  "$PREFIX/venv/bin/python" -m pip install -q "reportlab>=4.2,<6"
  # sign-in through Active Directory / LDAP (1.12)
  "$PREFIX/venv/bin/python" -m pip install -q "ldap3>=2.9,<3"
  "$PREFIX/venv/bin/python" -c 'import maxminddb, boto3, paramiko, cryptography, reportlab, ldap3'
  # decoding and license checks moved into the compiled core (FlowSphera 1.2)
  "$PREFIX/venv/bin/python" -m pip uninstall -y -q netflow >/dev/null 2>&1 || true
}
step "$(t 'Python environment' 'Python-оточення')" make_venv

# FlowSphera 1.1 and earlier had a separate Pro module; every edition has every feature now
rm -rf "$PREFIX/pro"


if [ ! -s "$PREFIX/geoip/dbip-city.mmdb" ] || [ "$MODE" = upgrade ]; then
  if ! step "$(t 'GeoIP databases (DB-IP Lite)' 'Бази GeoIP (DB-IP Lite)')" env FT_GEOIP_DIR="$PREFIX/geoip" FT_GEOIP_NO_PLACES=1 "$PREFIX/app/deploy/geoip-update.sh"; then
    warn "$(t 'GeoIP download failed — FlowSphera works without countries/cities; the daily timer will retry.' 'Не вдалося завантажити GeoIP — FlowSphera працює без країн/міст; щоденний таймер спробує знову.')"
  fi
fi

if [ "$MODE" != upgrade ]; then
  write_config() {
    umask 027
    local keep; keep=$(grep -E '^FT_LICENSE_SERVER' "$ETC/env" 2>/dev/null || true)   # a license server set by hand stays
    cat > "$ETC/env" <<ENV
FT_CH_URL=http://127.0.0.1:$CH_PORT
FT_CH_USER=flowsphera
FT_CH_PASSWORD=$CH_PASSWORD
FT_CH_DB=flowsphera
FT_BIND=$NF_BIND
FT_PORT=$NF_PORT
FT_SFLOW_PORT=$SF_PORT
FT_EXPORTERS=$EXP_IP
FT_FORWARD=
FT_WORKERS=auto
FT_WEB_BIND=$WEB_BIND
FT_WEB_PORT=$WEB_PORT
ENV
    [ -z "$keep" ] || printf '%s\n' "$keep" >> "$ETC/env"
    chown root:flowsphera "$ETC/env"; chmod 640 "$ETC/env"
    [ -f "$ETC/hosts.json" ] || echo '{}' > "$ETC/hosts.json"
    if [ "$WRITE_DEVICE" = y ]; then
      "$PREFIX/venv/bin/python" - "$ETC/exporters.json" "$EXP_IP" "$DEV_NAME" "$VENDOR" "$WAN_IFS" "$CITY" "$COUNTRY" <<'PY'
import json, sys
path, ip, name, vendor, wan, city, cc = sys.argv[1:]
try:
    data = json.load(open(path))
except Exception:
    data = {}
cfg = data.get(ip, {})
cfg.update({'name': name or ip, 'vendor': vendor, 'wan_ifs': [int(x) for x in wan.replace(' ', '').split(',') if x],
            'city': city, 'country': cc.upper(), 'sampling': cfg.get('sampling', '1:1')})
if vendor == 'Fortinet':
    cfg.setdefault('local_if', 0)
data[ip] = cfg
json.dump(data, open(path, 'w'), indent=2, ensure_ascii=False)
PY
    else
      [ -f "$ETC/exporters.json" ] || echo '{}' > "$ETC/exporters.json"
    fi
    chown root:flowsphera "$ETC"/*.json; chmod 644 "$ETC"/*.json
  }
  step "$(t 'Writing configuration' 'Запис конфігурації')" write_config
fi

ensure_tls() {
  set_env() { if grep -q "^$1=" "$ETC/env"; then sed -i "s|^$1=.*|$1=$2|" "$ETC/env"; else echo "$1=$2" >> "$ETC/env"; fi; }
  if [ "$USE_TLS" != yes ]; then set_env FT_TLS_CERT ""; set_env FT_TLS_KEY ""; return 0; fi
  mkdir -p "$TLS_DIR"; chown root:flowsphera "$TLS_DIR"; chmod 750 "$TLS_DIR"
  local cert="$TLS_DIR/cert.pem" key="$TLS_DIR/key.pem" san ip
  # keep an existing certificate (also a user-supplied one) unless it expires within 30 days
  if [ -s "$cert" ] && [ -s "$key" ] && openssl x509 -checkend 2592000 -noout -in "$cert" >/dev/null 2>&1; then :
  else
    san="DNS:localhost,IP:127.0.0.1"
    for h in "$(hostname 2>/dev/null)" "$(hostname -f 2>/dev/null)"; do [ -n "$h" ] && case ",$san," in *",DNS:$h,"*) ;; *) san="$san,DNS:$h" ;; esac; done
    for ip in $(ip -4 -o addr show scope global 2>/dev/null | awk '$2 !~ /^(docker|br-|virbr|veth|cni|flannel)/ {split($4, a, "/"); print a[1]}'); do san="$san,IP:$ip"; done
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 -sha256 \
      -subj "/CN=$(hostname 2>/dev/null || echo flowsphera)/O=FlowSphera" -addext "subjectAltName=$san" \
      -addext "keyUsage=digitalSignature" -addext "extendedKeyUsage=serverAuth" -keyout "$key.tmp" -out "$cert.tmp"
    mv "$key.tmp" "$key"; mv "$cert.tmp" "$cert"
  fi
  chown root:flowsphera "$cert" "$key"; chmod 644 "$cert"; chmod 640 "$key"
  set_env FT_TLS_CERT "$cert"; set_env FT_TLS_KEY "$key"
}
step "$(t 'HTTPS certificate' 'Сертифікат HTTPS')" ensure_tls

clickhouse_up() {
  local mem cur img conf_changed=0
  # the image that created the data is recorded in the config; a re-run must never switch versions
  img=$(envget FT_CH_IMAGE)
  if [ -z "$img" ] && docker inspect "$CH_NAME" >/dev/null 2>&1; then img=$(docker inspect -f '{{.Config.Image}}' "$CH_NAME"); fi
  [ -n "$img" ] && CH_IMAGE=$img
  grep -q '^FT_CH_IMAGE=' "$ETC/env" || echo "FT_CH_IMAGE=$CH_IMAGE" >> "$ETC/env"
  # memory for ClickHouse: half of the RAM, 1-8 GiB, in MiB (until 1.3.1: a quarter in whole GiB, so 8 GB of RAM gave
  # 1 GiB and a day of a busy network's flows did not fit into the queries of one page)
  # (2.13.1) sized by deploy/ch-memory.sh — the same rule as Settings → General in the web interface: the administrator's
  # own size (--ch-memory MB, kept as FT_CH_MEMORY_SET and used by every later run; before, each upgrade sized it again
  # from the RAM and a size raised by hand was lost), else the size from the RAM; --ch-memory auto forgets the own size
  if [ -n "$CH_MEMORY_OPT" ]; then
    # (2.14.1) exit 3 = the license does not allow that size: the install goes on with the license's largest (an install
    # with --license asks for it again once the license is active); any other refusal stops it as before
    rc=0; bash "$PREFIX/app/deploy/ch-memory.sh" set "$CH_MEMORY_OPT" || rc=$?      # set -e: the code kept, not the install stopped
    if [ "$rc" = 3 ]; then
      # (step() sends this function's output to the log: the notes are shown in the summary, MEM_NOTES)
      if [ -n "$LIC_KEY" ]; then SIZE_AFTER_LICENSE=$CH_MEMORY_OPT
      else MEM_NOTES="$(t "Size $CH_MEMORY_OPT needs FlowSphera Pro for more records/s: the database got the largest size Community allows" "Розмір $CH_MEMORY_OPT потребує FlowSphera Pro з більшою кількістю записів/с: база даних отримала найбільший розмір, який дозволяє Community")"; fi
    elif [ "$rc" != 0 ]; then die "--ch-memory: $CH_MEMORY_OPT"; fi
  fi
  # (2.14.1) the license holds the database below the administrator's own size: said in the summary (the own size is kept)
  n=$(bash "$PREFIX/app/deploy/ch-memory.sh" cap 2>/dev/null || true)
  if [ -n "$n" ]; then set -- $n
    MEM_NOTES="${MEM_NOTES:+$MEM_NOTES
}$(t "The license ($3 records/s) holds the database at $1 MiB; your own $2 MiB is kept and comes back with a license that allows it" "Ліцензія ($3 записів/с) тримає базу даних на $1 MiB; ваш власний розмір $2 MiB збережено, він повернеться з ліцензією, яка його дозволяє")"
  fi
  mem=$(bash "$PREFIX/app/deploy/ch-memory.sh" size)
  sed -i '/^FT_CH_MEMORY_MB=/d' "$ETC/env"; echo "FT_CH_MEMORY_MB=$mem" >> "$ETC/env"   # the web API sizes its queries by it
  # backups: a folder of the host that ClickHouse sees as /backups (BACKUP … TO File(…)); only root and ClickHouse read it
  BACKUP_DIR=${BACKUP_DIR_OPT:-$(envget FT_BACKUP_DIR)}; BACKUP_DIR=${BACKUP_DIR:-/var/backups/flowsphera}
  case "$BACKUP_DIR" in /*) ;; *) echo "--backup-dir: an absolute path is expected: $BACKUP_DIR"; return 1 ;; esac
  mkdir -p "$BACKUP_DIR"; chown 101:101 "$BACKUP_DIR"; chmod 700 "$BACKUP_DIR"
  set_env FT_BACKUP_DIR "$BACKUP_DIR"
  # FlowSphera's ClickHouse settings (quiet diagnostic logs, small caches, the backups folder), mounted into config.d
  mkdir -p "$ETC/clickhouse"
  if ! cmp -s "$PREFIX/app/deploy/clickhouse-flowsphera.xml" "$ETC/clickhouse/flowsphera.xml"; then
    cp "$PREFIX/app/deploy/clickhouse-flowsphera.xml" "$ETC/clickhouse/flowsphera.xml"; chmod 644 "$ETC/clickhouse/flowsphera.xml"; conf_changed=1
  fi
  ch_run() {
    docker run -d --name "$CH_NAME" --restart unless-stopped -p "127.0.0.1:$CH_PORT:8123" --memory "${mem}m" --memory-swap "$((mem * 2))m" \
      --ulimit nofile=262144:262144 -v "$PREFIX/clickhouse:/var/lib/clickhouse" \
      -v "$ETC/clickhouse/flowsphera.xml:/etc/clickhouse-server/config.d/flowsphera.xml:ro" -v "$BACKUP_DIR:/backups" \
      -e CLICKHOUSE_DB=flowsphera -e CLICKHOUSE_USER=flowsphera -e CLICKHOUSE_PASSWORD="$CH_PASSWORD" "$CH_IMAGE"
  }
  if docker inspect "$CH_NAME" >/dev/null 2>&1; then
    if ! docker inspect -f '{{range .Mounts}}{{.Destination}} {{end}}' "$CH_NAME" | grep -q 'config.d/flowsphera.xml' \
       || [ "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/backups"}}{{.Source}}{{end}}{{end}}' "$CH_NAME")" != "$BACKUP_DIR" ]; then
      # an older install (or another backups folder): recreate the container with the settings and the backups folder
      # mounted (the data stays in $PREFIX/clickhouse)
      docker stop -t 30 "$CH_NAME" >/dev/null 2>&1 || true; docker rm "$CH_NAME" >/dev/null; ch_run
    else
      if [ "$(docker inspect -f '{{.HostConfig.Memory}}' "$CH_NAME")" != "$((mem * 1024 * 1024))" ]; then
        # the memory limit changed (RAM added, or an install from before 1.3.2): ClickHouse reads it when it starts
        docker update --memory "${mem}m" --memory-swap "$((mem * 2))m" "$CH_NAME" >/dev/null; conf_changed=1
      fi
      cur=$(docker inspect -f '{{.State.Running}}' "$CH_NAME")
      if [ "$cur" != true ]; then docker start "$CH_NAME"; elif [ "$conf_changed" = 1 ]; then docker restart -t 30 "$CH_NAME"; fi
    fi
  else
    docker pull -q "$CH_IMAGE"
    ch_run
  fi
  for _ in $(seq 1 60); do
    curl -fsS -u "flowsphera:$CH_PASSWORD" "http://127.0.0.1:$CH_PORT/?query=SELECT%201" >/dev/null 2>&1 && break
    sleep 2
  done
  curl -fsS -u "flowsphera:$CH_PASSWORD" "http://127.0.0.1:$CH_PORT/?query=SELECT%201" >/dev/null 2>&1 || { echo "ClickHouse did not answer within 120 s"; docker logs --tail 30 "$CH_NAME"; return 1; }
  bash "$PREFIX/app/deploy/ch-memory.sh" info >/dev/null 2>&1 || true     # (2.13.1) sizes for Settings → General
  # diagnostic log tables left by older versions are no longer written: drop them (FlowSphera data is untouched)
  for t in trace_log text_log metric_log asynchronous_metric_log processors_profile_log query_thread_log query_views_log part_log session_log error_log; do
    curl -fsS -u "flowsphera:$CH_PASSWORD" "http://127.0.0.1:$CH_PORT/" --data-binary "DROP TABLE IF EXISTS system.$t" >/dev/null 2>&1 || true
  done
  # (2.0) the flow database of 1.x was named flowtrack: rename it (an Atomic database: instant, the data stays put).
  # The container made an empty flowsphera database at its start (CLICKHOUSE_DB); that one goes first.
  chq() { curl -fsS -u "flowsphera:$CH_PASSWORD" "http://127.0.0.1:$CH_PORT/" --data-binary "$1"; }
  if [ "$(chq "SELECT count() FROM system.databases WHERE name = 'flowtrack'")" = 1 ]; then
    if [ "$(chq "SELECT count() FROM system.tables WHERE database = 'flowsphera'")" != 0 ]; then
      echo "both databases flowtrack and flowsphera hold tables — left as they are"; return 1
    fi
    chq "DROP DATABASE IF EXISTS flowsphera SYNC" && chq "RENAME DATABASE flowtrack TO flowsphera" || return 1
    echo "database flowtrack renamed to flowsphera"
  fi
  return 0
}
step "$(t 'Database (ClickHouse in Docker)' 'База даних (ClickHouse у Docker)')" clickhouse_up

install_units() {
  cp "$PREFIX/app/deploy/flowsphera-collector.service" "$PREFIX/app/deploy/flowsphera-web.service" \
     "$PREFIX/app/deploy/flowsphera-geoip.service" "$PREFIX/app/deploy/flowsphera-geoip.timer" \
     "$PREFIX/app/deploy/flowsphera-backup.service" "$PREFIX/app/deploy/flowsphera-backup.timer" "$PREFIX/app/deploy/flowsphera-backup.path" \
     "$PREFIX/app/deploy/flowsphera-upgrade.service" "$PREFIX/app/deploy/flowsphera-upgrade.path" \
     "$PREFIX/app/deploy/flowsphera-chmem.service" "$PREFIX/app/deploy/flowsphera-chmem.path" /etc/systemd/system/
  systemctl daemon-reload
  # (2.11.0) flowsphera-upgrade.path: «Upgrade now» in the web interface (Settings → General)
  systemctl enable -q flowsphera-geoip.timer flowsphera-backup.timer flowsphera-backup.path flowsphera-upgrade.path flowsphera-chmem.path $UNITS
  # `flowsphera-license status|request|activate FILE|deactivate` for servers without a browser at hand
  cat > /usr/local/bin/flowsphera-license <<WRAP
#!/bin/sh
# FlowSphera license on this server: status | request | activate FILE|CODE | deactivate
[ "\$(id -u)" = 0 ] || exec sudo "\$0" "\$@"
# the license server setting the services read from $ETC/env (only that, not the database password)
run() { runuser -u flowsphera -- env FT_STATE_DIR="$STATE" FT_BY="\${FT_BY:-root}" \$(grep -sE '^FT_LICENSE_SERVER(_PIN)?=[^ ]*\$' "$ETC/env") "$PREFIX/venv/bin/python" "$PREFIX/app/licensing.py" "\$@"; }
if [ "\$1" = activate ]; then
  src=\${2:-}; acc=""; for a in "\$@"; do [ "\$a" = --accept-eula ] && acc=--accept-eula; done
  # a subshell: /bin/sh (dash) quits the whole script when a redirection of ':' fails (no terminal — cron, ssh, CI)
  if [ -z "\$acc" ] && ( : < /dev/tty ) 2>/dev/null; then
    # entering a license = accepting the License Agreement: ask once on the terminal
    if [ "\$(cat $ETC/install-lang 2>/dev/null)" = uk ]; then
      printf '%s\\n' "Ліцензійна угода FlowSphera: $EULA_URL_UK" "Активуючи ліцензію, ви приймаєте цю угоду."
      printf '%s' "Приймаєте? Введіть yes: "
    else
      printf '%s\\n' "FlowSphera License Agreement: $EULA_URL_EN" "Activating a license means accepting this agreement."
      printf '%s' "Do you accept it? Type yes: "
    fi
    read -r ans < /dev/tty; case "\$ans" in yes|YES|Yes|так|Так|ТАК) acc=--accept-eula ;; *) echo "Not activated."; exit 1 ;; esac
  fi
  export FT_BY="\${SUDO_USER:-root}"
  if [ -f "\$src" ]; then run activate - \$acc < "\$src"; else run activate "\$src" \$acc; fi
else run "\$@"; fi
WRAP
  chmod 755 /usr/local/bin/flowsphera-license
  # `flowsphera upgrade | status | license … | reconfigure | uninstall`; replaced by a rename, because
  # `flowsphera upgrade` is the running script while this installer is here
  sed "s|^REPO=.*|REPO=$FT_REPO|" "$PREFIX/app/deploy/flowsphera" > /usr/local/bin/flowsphera.new
  chmod 755 /usr/local/bin/flowsphera.new && mv -f /usr/local/bin/flowsphera.new /usr/local/bin/flowsphera
  # (2.0) an installation from before 2.0: `flowtrack …` and `flowtrack-license …` keep working until 3.0 and say
  # the new name (replaced by a rename too: `flowtrack upgrade` may be the script running this installer)
  if [ -f "$ETC/migrated-from-flowtrack" ]; then
    for c in flowtrack flowtrack-license; do
      cat > "/usr/local/bin/$c.new" <<WRAP
#!/bin/sh
# FlowSphera 2.0: the command before 2.0, a synonym of ${c/flowtrack/flowsphera} until 3.0
L=\$(cat $ETC/install-lang 2>/dev/null)
if [ "\$L" = uk ]; then echo "$c тепер називається ${c/flowtrack/flowsphera} (стара назва працює до версії 3.0)" >&2
else echo "$c is now ${c/flowtrack/flowsphera} (the old name works until version 3.0)" >&2; fi
exec /usr/local/bin/${c/flowtrack/flowsphera} "\$@"
WRAP
      chmod 755 "/usr/local/bin/$c.new" && mv -f "/usr/local/bin/$c.new" "/usr/local/bin/$c"
    done
  fi
  echo "$L" > "$ETC/install-lang"
  # a larger UDP receive buffer absorbs export bursts (the collector asks for 32 MB; the kernel default cap is ~200 KB)
  if [ "$(sysctl -n net.core.rmem_max 2>/dev/null || echo 0)" -lt 33554432 ]; then
    printf '%s\n' '# FlowSphera collector: room for NetFlow bursts' 'net.core.rmem_max = 33554432' > /etc/sysctl.d/60-flowsphera.conf
    sysctl -q -w net.core.rmem_max=33554432 || true
  fi
}
step "$(t 'System services' 'Системні сервіси')" install_units

if [ -n "${ADMIN_PW:-}" ]; then
  set_admin() {
    printf '%s' "$ADMIN_PW" | runuser -u flowsphera -- env FT_STATE_DIR="$STATE" "$PREFIX/venv/bin/python" -c '
import sys; sys.path.insert(0, "'"$PREFIX"'/app")
from auth import Auth
a = Auth(); a.update_user("admin", "admin", password=sys.stdin.read())'
  }
  step "$(t 'Setting the admin password' 'Встановлення пароля admin')" set_admin
fi

if [ "${OPEN_FW:-n}" = y ]; then
  open_fw() {
    local port dev zone
    for port in "$NF_PORT/udp:$NF_BIND" "$WEB_PORT/tcp:$WEB_BIND" $([ "$SF_PORT" != 0 ] && echo "$SF_PORT/udp:$NF_BIND"); do
      dev=$(iface_of "${port#*:}"); port=${port%%:*}
      if [ "$FW" = ufw ]; then
        if [ -n "$dev" ]; then ufw allow in on "$dev" to any port "${port%/*}" proto "${port#*/}"; else ufw allow "$port"; fi
      else
        zone=""; [ -n "$dev" ] && zone=$(firewall-cmd --get-zone-of-interface="$dev" 2>/dev/null || true)
        firewall-cmd -q --permanent ${zone:+--zone="$zone"} --add-port="$port"
      fi
    done
    [ "$FW" = ufw ] || firewall-cmd -q --reload
  }
  step "$(t 'Opening firewall ports' 'Відкриття портів у фаєрволі')" open_fw
fi

start_all() {
  systemctl restart $UNITS
  systemctl start flowsphera-geoip.timer flowsphera-backup.timer flowsphera-backup.path flowsphera-upgrade.path flowsphera-chmem.path
  # (2.13.0, forum #142) the place index of the GeoIP city database is built in the background (see geoip-update.sh)
  # (a new monthly edition from an upgrade too: the service rebuilds the index only when it is missing or older, else ends)
  systemctl start --no-block flowsphera-geoip.service 2>/dev/null || true
  for _ in $(seq 1 30); do
    # (1.17.2) «running» = the collector holds its UDP port (before that the kernel drops what devices send)
    if systemctl is-active -q flowsphera-collector && udp_busy "$NF_PORT" && curl -fsk -o /dev/null "$PROTO://127.0.0.1:$WEB_PORT/"; then return 0; fi   # localhost is always served; not -S: «not yet» is no error for the log
    sleep 1
  done
  systemctl status --no-pager $UNITS; journalctl -u flowsphera-collector -u flowsphera-web -n 30 --no-pager; return 1
}
step "$(t 'Starting FlowSphera' 'Запуск FlowSphera')" start_all

# (2.0) the rename must not touch the license: the Instance ID after it is the one before
if [ "$MIGRATED_V1" = 1 ] && [ -n "$ID_BEFORE" ]; then
  ID_AFTER=$(runuser -u flowsphera -- env FT_STATE_DIR="$STATE" "$PREFIX/venv/bin/python" -c "import sys; sys.path.insert(0, '$PREFIX/app'); import licensing; print(licensing.instance_id())" 2>/dev/null || true)
  if [ "$ID_AFTER" = "$ID_BEFORE" ]; then ok "$(t 'Instance ID unchanged' 'Instance ID не змінився'): $ID_AFTER"
  else warn "$(t "Instance ID changed ($ID_BEFORE → ${ID_AFTER:-?}): the license may need to be activated again — write to flowsphera@telesphera.net" "Instance ID змінився ($ID_BEFORE → ${ID_AFTER:-?}): ліцензію, можливо, треба активувати знову — напишіть на flowsphera@telesphera.net")"; fi
fi

# the License Agreement accepted above: kept on the installation with its version, time and who ran the installer
record_eula() {
  runuser -u flowsphera -- env FT_STATE_DIR="$STATE" FT_BY="${SUDO_USER:-root}" "$PREFIX/venv/bin/python" -c '
import os, sys; sys.path.insert(0, "'"$PREFIX"'/app")
import common
print(common.accept_eula(os.environ["FT_BY"], "install"))'
}
if [ "$EULA_NOW" = 1 ] && [ -z "$LIC_KEY" ]; then
  step "$(t 'License Agreement accepted' 'Ліцензійну угоду прийнято')" record_eula || warn "$(t 'The acceptance was not recorded' 'Прийняття не записано')"
fi

# the license last: the install or upgrade above is complete either way; a refused key leaves the previous edition
install_license() {
  printf '%s' "$LIC_KEY" | runuser -u flowsphera -- env FT_STATE_DIR="$STATE" FT_BY="${SUDO_USER:-root}" "$PREFIX/venv/bin/python" -c '
import os, sys; sys.path.insert(0, "'"$PREFIX"'/app")
import common
try:
    ed = common.save_license(sys.stdin.read(), accept=(os.environ["FT_BY"], "install"))
except ValueError as ex:
    sys.exit(f"license refused: {ex}")
lic = ed["license"] or {}
print("licensed to", lic.get("customer"))'
}
# (2.14.1) a size the license allows only now (asked with --size / --ch-memory together with --license)
size_after_license() {
  if ! bash "$PREFIX/app/deploy/ch-memory.sh" set "$SIZE_AFTER_LICENSE"; then
    MEM_NOTES="$(t "The license does not allow size $SIZE_AFTER_LICENSE: the database got the largest size it allows (Settings → General → Database memory)" "Ліцензія не дозволяє розмір $SIZE_AFTER_LICENSE: база даних отримала найбільший дозволений розмір (Налаштування → Загальні → Пам'ять бази даних)")"
    memory_after_license; return     # (review) the largest the license allows, not the Community size the database had
  fi
  bash "$PREFIX/app/deploy/ch-memory.sh" apply
}
# (2.14.1, review) a license activated here may allow more than the Community size the database got before it: given now
memory_after_license() {
  [ "$(bash "$PREFIX/app/deploy/ch-memory.sh" size)" = "$(envget FT_CH_MEMORY_MB)" ] || bash "$PREFIX/app/deploy/ch-memory.sh" apply
}
if [ -n "$LIC_KEY" ] && ! step "$(t 'FlowSphera license' 'Ліцензія FlowSphera')" install_license; then
  die "$(t 'The license was not activated' 'Ліцензію не активовано'): $(tail -n 1 "$LOG")
  $(t 'FlowSphera is installed and running with its previous edition. Check the code and run the command again, or enter it in Settings → License.' 'FlowSphera встановлено й запущено з попередньою редакцією. Перевірте код і запустіть команду ще раз або введіть його у «Налаштування → Ліцензія».')"
fi

if [ -n "${SIZE_AFTER_LICENSE:-}" ]; then
  step "$(t "Database size $SIZE_AFTER_LICENSE" "Розмір бази даних $SIZE_AFTER_LICENSE")" size_after_license \
    || MEM_NOTES="$(t "Size $SIZE_AFTER_LICENSE could not be given now (see $LOG); it is kept: give it in Settings → General → Database memory or with the next upgrade" "Розмір $SIZE_AFTER_LICENSE зараз не вдалося дати (див. $LOG); його збережено: дайте його в Налаштування → Загальні → Пам'ять бази даних або наступним оновленням")"
elif [ -n "$LIC_KEY" ]; then
  step "$(t 'Database memory under the license' "Пам'ять бази даних за ліцензією")" memory_after_license || true
fi

# ------------------------------------------------------------------ done
# (2.4.1) the work is done and the services are up: from here on the installer only prints. Nothing below may report a
# failed installation (2.1–2.4: no BUILD file + pipefail stopped it right here, with exit 1 and no summary or password)
trap - ERR; set +eu
say ""
FT_VERSION=$(cat "$PREFIX/app/VERSION" 2>/dev/null || echo dev)
FT_BUILD=$(cat "$PREFIX/app/BUILD" 2>/dev/null | tr -dc 0-9)    # (2.0.0) fixes published as builds of the same version
[ "${FT_BUILD:-1}" -gt 1 ] && FT_VERSION="$FT_VERSION $(t "build $FT_BUILD" "збірка $FT_BUILD")"
say "${G}${B}$(t "FlowSphera $FT_VERSION is running." "FlowSphera $FT_VERSION працює.")${N}"
say ""
for ip in $(bind_ips "$WEB_BIND"); do say "  ${B}$PROTO://$ip:$WEB_PORT${N}"; done
if [ "$USE_TLS" = yes ]; then
  FP=$(openssl x509 -noout -fingerprint -sha256 -in "$TLS_DIR/cert.pem" 2>/dev/null | cut -d= -f2)
  say "  ${D}$(t 'The certificate is self-signed, so the browser warns once — check that its SHA-256 fingerprint matches, then continue:' 'Сертифікат самопідписаний, тож браузер один раз попередить — звірте відбиток SHA-256 і продовжуйте:')${N}"
  say "  ${D}$FP${N}"
fi
if [ "$MODE" = upgrade ]; then say "  $(t 'Login: your existing users and passwords are unchanged.' 'Вхід: ваші користувачі й паролі не змінились.')"
  # sFlow (1.7.0) listens on a port of its own; an upgrade opens nothing in the firewall by itself
  if [ "${SF_PORT:-0}" != 0 ] && { { command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active' && ! ufw status | grep -q "^$SF_PORT/udp"; } \
       || { command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1 && ! firewall-cmd --list-ports 2>/dev/null | grep -qw "$SF_PORT/udp"; }; }; then
    say "  ${D}$(t "sFlow arrives on UDP $SF_PORT: if your devices will send sFlow, open it in the firewall (ufw allow $SF_PORT/udp, or firewall-cmd --permanent --add-port=$SF_PORT/udp)." "sFlow приходить на UDP $SF_PORT: якщо ваші пристрої надсилатимуть sFlow, відкрийте його у фаєрволі (ufw allow $SF_PORT/udp або firewall-cmd --permanent --add-port=$SF_PORT/udp).")${N}"
  fi
elif [ -n "${ADMIN_PW_MADE:-}" ]; then say "  $(t 'Login' 'Вхід'): ${B}admin${N} / ${B}$ADMIN_PW${N}  ${D}$(t '(generated: write it down, or change it in the web interface)' '(згенеровано: запишіть або змініть у вебінтерфейсі)')${N}"
else say "  $(t 'Login' 'Вхід'): ${B}admin${N} / ${B}$([ -n "${ADMIN_PW:-}" ] && t '(the password you set)' '(ваш пароль)' || echo flowsphera)${N}"; fi
EDITION=$(runuser -u flowsphera -- env FT_STATE_DIR="$STATE" "$PREFIX/venv/bin/python" -c '
import sys, time; sys.path.insert(0, "'"$PREFIX"'/app")
import common, licensing
e = common.edition(); lic = e["license"] or {}
if e["status"] == "active":
    print("FlowSphera Pro —", lic.get("customer"), "— until", time.strftime("%Y-%m-%d", time.gmtime(lic["expires"])))
else:
    print("FlowSphera Community — up to %d records/s" % e["rps"] + ("" if e["status"] == "community" else " (" + e["status"] + ": " + e["message"] + ")"))
print(licensing.instance_id()); print(licensing.request_code())' 2>/dev/null || true)
if [ -n "$EDITION" ]; then
  say "  $(t 'Edition' 'Редакція'): ${B}$(printf '%s\n' "$EDITION" | sed -n 1p)${N}"
  say "  $(t 'Instance ID' 'ID інсталяції'): $(printf '%s\n' "$EDITION" | sed -n 2p)"
  case "$EDITION" in "FlowSphera Pro"*) ;; *)
    say "  ${D}$(t 'FlowSphera Pro: send this activation request to your vendor, then run  sudo flowsphera license activate FILE  (or use Settings → License):' 'FlowSphera Pro: надішліть цей запит на активацію постачальнику, потім виконайте  sudo flowsphera license activate ФАЙЛ  (або «Налаштування → Ліцензія»):')${N}"
    say "  $(printf '%s\n' "$EDITION" | sed -n 3p)" ;;
  esac
fi
rm -f "$STATE/installer.pid" 2>/dev/null || true      # (2.14.1) the installer's work is done (web-chmem may apply again)
# (2.14.1) the database memory under the license (the size steps write to the log only)
mem_now=$(envget FT_CH_MEMORY_MB)
[ -n "$mem_now" ] && say "  $(t 'Database memory' "Пам'ять бази даних"): ${B}$mem_now MiB${N}"
[ -n "${MEM_NOTES:-}" ] && printf '%s\n' "$MEM_NOTES" | while IFS= read -r l; do say "  ${Y}$l${N}"; done
say ""
if [ "$MODE" != upgrade ]; then
  CIP=$(bind_ips "$NF_BIND" | head -1); CIP=${CIP:-${LAN_IP:-<collector-ip>}}
  say "${B}$(t 'Now point your device at the collector' 'Тепер налаштуйте пристрій на колектор'): $CIP UDP $NF_PORT${N}"
  case "${VENDOR:-}" in
    Fortinet) cat <<CFG
${D}config system netflow
    set active-flow-timeout 60
    config collectors
        edit 1
            set collector-ip $CIP
            set collector-port $NF_PORT
        next
    end
end
config system interface
    edit "wan1"
        set netflow-sampler both
    next
    edit "internal"
        set netflow-sampler both
    next
end${N}
CFG
    ;;
    Cisco) cat <<CFG
${D}flow record FT-REC
 match ipv4 source address
 match ipv4 destination address
 match ipv4 protocol
 match transport source-port
 match transport destination-port
 match interface input
 match flow direction
 collect interface output
 collect counter bytes long
 collect counter packets long
 collect timestamp sys-uptime first
 collect timestamp sys-uptime last
flow exporter FLOWTRACK
 destination $CIP
 transport udp $NF_PORT
 export-protocol netflow-v9
 template data timeout 60
flow monitor FT-MON
 exporter FLOWTRACK
 record FT-REC
 cache timeout active 60
interface GigabitEthernet0/0/0
 ip flow monitor FT-MON input
 ip flow monitor FT-MON output${N}
CFG
    ;;
    MikroTik) say "${D}/ip traffic-flow set enabled=yes interfaces=all active-flow-timeout=1m"; say "/ip traffic-flow target add dst-address=$CIP port=$NF_PORT version=9${N}" ;;
  esac
  # the web form has the full set: 13 vendors and Other, each export protocol they offer (NetFlow v5 / v9, IPFIX)
  say "  ${D}$(t 'Other vendors and protocols (NetFlow v5 / v9, IPFIX, sFlow): Settings → Devices → Connect a device in the web interface.' 'Інші виробники й протоколи (NetFlow v5 / v9, IPFIX, sFlow): «Налаштування → Пристрої → Підключити пристрій» у вебінтерфейсі.')${N}"
  [ "$SF_PORT" != 0 ] && say "  ${D}sFlow: $CIP UDP $SF_PORT${N}"
  say ""
fi
say "${D}$(t 'Status:' 'Стан:') flowsphera status"
say "$(t 'Logs:' 'Логи:')  journalctl -u flowsphera-collector -f"
say "$(t 'Upgrade:' 'Оновлення:')  sudo flowsphera upgrade      $(t 'Reconfigure or remove:' 'Переналаштувати чи видалити:') sudo flowsphera reconfigure | uninstall${N}"
}

uninstall() {
  say ""; warn "$(t 'This removes the FlowSphera services and the ClickHouse container.' 'Буде видалено сервіси FlowSphera і контейнер ClickHouse.')"
  local sure keep
  if [ "$YES" = 1 ]; then sure=y; keep=${FT_KEEP_DATA:-y}
  else
    ask_yn sure "$(t 'Continue?' 'Продовжити?')" n
    [ "$sure" = y ] || { say "$(t 'Cancelled.' 'Скасовано.')"; return; }
    ask_yn keep "$(t "Keep collected data and settings ($PREFIX, $ETC, $STATE) for a later reinstall?" "Зберегти зібрані дані й налаштування ($PREFIX, $ETC, $STATE) для повторного встановлення?")" y
  fi
  remove_all() {
    systemctl disable --now flowsphera-geoip.timer flowsphera-backup.timer flowsphera-backup.path flowsphera-upgrade.path flowsphera-chmem.path $UNITS 2>/dev/null || true
    rm -f /etc/systemd/system/flowsphera-upgrade.service /etc/systemd/system/flowsphera-upgrade.path /etc/systemd/system/flowsphera-chmem.service /etc/systemd/system/flowsphera-chmem.path /etc/systemd/system/flowsphera-collector.service /etc/systemd/system/flowsphera-web.service \
          /etc/systemd/system/flowsphera-geoip.service /etc/systemd/system/flowsphera-geoip.timer \
          /etc/systemd/system/flowsphera-backup.service /etc/systemd/system/flowsphera-backup.timer /etc/systemd/system/flowsphera-backup.path /etc/sysctl.d/60-flowsphera.conf \
          /usr/local/bin/flowsphera-license /usr/local/bin/flowsphera "$ETC/install-lang"
    # (2.0) the names from before 2.0: the commands and the links to the folders (only links: never a real folder)
    rm -f /usr/local/bin/flowtrack /usr/local/bin/flowtrack-license
    for l in "$V1_PREFIX" "$V1_ETC" "$V1_STATE"; do [ -L "$l" ] && rm -f "$l"; done
    systemctl daemon-reload
    docker rm -f "$CH_NAME" 2>/dev/null || true
    if [ "$keep" != y ]; then rm -rf "$PREFIX" "$ETC" "$STATE"; userdel flowsphera 2>/dev/null || true
    else rm -rf "$PREFIX/app" "$PREFIX/venv"; fi
  }
  local bk; bk=$(envget FT_BACKUP_DIR 2>/dev/null || true); bk=${bk:-/var/backups/flowsphera}
  step "$(t 'Removing FlowSphera' 'Видалення FlowSphera')" remove_all
  ok "$(t 'FlowSphera removed.' 'FlowSphera видалено.')$([ "$keep" = y ] && t " Data kept in $PREFIX/clickhouse and $ETC." " Дані збережено в $PREFIX/clickhouse та $ETC.")"
  if [ -d "$bk" ]; then say "  $(t "Backups are kept in $bk (delete the folder yourself when they are not needed)." "Бекапи лишаються в $bk (видаліть теку самі, коли вони не потрібні).")"; fi
}

main "$@"
