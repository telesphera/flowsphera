#!/usr/bin/env bash
# (2.13.1) The memory of FlowSphera's database (ClickHouse in Docker): ONE place that sizes it, used by the installer and by
# Settings → General in the web interface (through flowsphera-chmem.path → `flowsphera web-chmem`). Root only.
#   ch-memory.sh size            the size in MiB to give: the administrator's own (FT_CH_MEMORY_SET) or the one from the RAM
#   ch-memory.sh info            writes STATE/chmem_info.json for the web page (RAM, sizes, limits) and prints it
#   ch-memory.sh set MB|auto|XS|S|M|L   keeps the administrator's choice (FT_CH_MEMORY_SET; a server size also FT_SIZE) —
#                                checked first, nothing changed if wrong; a size gives its measured memory (deploy/sizes.json)
#   ch-memory.sh cap             (2.14.1) says when the license holds the database below the administrator's own size (the
#                                installer and the upgrade show it); the own size itself is kept for a license allowing it
#   ch-memory.sh sizes           the sizes, one a line: NAME RATE RAM_MB VCPU CH_MB FITS(1/0) — FITS = this server has the RAM
#                                (95 %) and the processors the size was measured with
#   ch-memory.sh apply           gives ClickHouse the size now: env, the container's limit, ClickHouse restarted while the
#                                collector keeps its records in memory (it is not restarted), then the web restarted
set -uo pipefail
ETC=${FT_ETC_DIR:-/etc/flowsphera}; STATE=${FT_STATE_DIR:-/var/lib/flowsphera}; CH_NAME=${FT_CH_NAME:-flowsphera-ch}
MIN=1024            # below it ClickHouse does not hold one page's queries
SYSTEM=1024         # what the system keeps at least (an own size above RAM − SYSTEM is refused)
ram_mb() { [ -n "${FT_RAM_MB:-}" ] && echo "$FT_RAM_MB" || awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo; }   # FT_RAM_MB / FT_VCPU: tests
envget() { [ -f "$ETC/env" ] && sed -n "s/^$1=//p" "$ETC/env" | tail -1; }
setenv() { sed -i "/^$1=/d" "$ETC/env"; [ -n "$2" ] && echo "$1=$2" >> "$ETC/env"; return 0; }
SIZES=${FT_SIZES:-$(dirname "$(readlink -f "$0")")/sizes.json}
APP=$(dirname "$(dirname "$(readlink -f "$0")")")
# (2.14.1, Yegor 17.12) the database memory follows the LICENSE: at most the size measured for the records/s it allows
# (Community 5,000 → M); more only with FlowSphera Pro for more records/s. The compiled core reads the license (as the
# collector does); when it cannot be read the server counts as Community. FT_LIC_RPS: tests (0 = no limit)
# lic: «RPS EDITION» (0 = no limit; community / pro). FT_LIC_RPS (+ FT_LIC_PRO=1): tests
lic() {
  [ -n "${FT_LIC_RPS:-}" ] && { echo "$FT_LIC_RPS $([ "${FT_LIC_PRO:-}" = 1 ] || [ "$FT_LIC_RPS" -gt 5000 ] || [ "$FT_LIC_RPS" = 0 ] && echo pro || echo community)"; return; }
  local py=${FT_PY:-$(dirname "$APP")/venv/bin/python} r
  r=$(cd "$APP" 2>/dev/null && "$py" -c 'import sys, ftcore; e = ftcore.edition(sys.argv[1]); print(int(e.get("rps") or 0), "community" if e.get("name") == "community" else "pro")' "$STATE" 2>/dev/null)
  case "$r" in [0-9]*\ community|[0-9]*\ pro) echo "$r" ;; *) echo "5000 unread" ;; esac     # unread = counted as Community
}
LIC=""                                   # (review) read once per run: one answer for every field of `info`
lic_once() { [ -n "$LIC" ] || LIC=$(lic); }
lic_rps() { lic_once; echo "${LIC% *}"; }
COMMUNITY_RPS=5000; PRO_FLOOR=8192      # = ftcore.COMMUNITY_RPS / chmemory.PRO_FLOOR_MB (Yegor: Pro never below the old auto)
# the cap: «NAME MB» of the smallest size holding the licensed rate (a Pro license: at least PRO_FLOOR); nothing = no cap
cap() {
  local l r; lic_once; l=$LIC; r=${l% *}; [ "$r" -gt 0 ] 2>/dev/null || return 0
  python3 -c 'import json, sys
r, pro, floor = int(sys.argv[2]), sys.argv[3] == "pro", int(sys.argv[4])
x = next((z for z in json.load(open(sys.argv[1]))["sizes"] if r <= z["rate"]), None)
print(x["name"], max(x["ch_mb"], floor) if pro else x["ch_mb"]) if x else None' "$SIZES" "$r" "${l#* }" "$PRO_FLOOR"
}
cap_mb() { local c; c=$(cap); [ -n "$c" ] && echo "${c#* }"; return 0; }      # '' = no cap
# the size from the RAM: half of it, 1-8 GiB (until 1.3.1: a quarter in whole GiB) — (2.14.1) and at most the license's
auto_mb() { local r c; r=$(ram_mb); r=$((r / 2)); [ "$r" -lt $MIN ] && r=$MIN; [ "$r" -gt 8192 ] && r=8192
  c=$(cap_mb); [ -n "$c" ] && [ "$r" -gt "$c" ] && r=$c; echo $r; }
max_mb() { local m; m=$(( $(ram_mb) - SYSTEM )); [ "$m" -lt $MIN ] && m=$MIN; echo $m; }
vcpu() { [ -n "${FT_VCPU:-}" ] && echo "$FT_VCPU" || nproc 2>/dev/null || echo 1; }
# the sizes with whether this server fits each (system python3: the installer has it before FlowSphera's own Python)
sizes() {
  python3 - "$SIZES" "$(ram_mb)" "$(vcpu)" <<'EOF'
import json, sys
f, ram, cpu = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
for x in json.load(open(f))['sizes']:
    print(x['name'], x['rate'], x['ram_mb'], x['vcpu'], x['ch_mb'], int(ram >= x['ram_mb'] * 0.95 and cpu >= x['vcpu']))
EOF
}
size() {
  local s c; s=$(envget FT_CH_MEMORY_SET); c=$(cap_mb)
  if [ -n "$s" ] && [ "$s" -ge $MIN ] 2>/dev/null && [ "$s" -le "$(max_mb)" ]; then
    [ -n "$c" ] && [ "$s" -gt "$c" ] && s=$c        # (2.14.1) never more than the license allows
    echo "$s"
  else auto_mb; fi
}
too_big() {      # (2.14.1) MB above the license's cap → the reason (exit 0), else nothing (exit 1)
  local c n; c=$(cap); [ -n "$c" ] || return 1; n=${c% *}; c=${c#* }
  [ "$1" -gt "$c" ] || return 1
  echo "the license allows the database at most size $n ($c MiB) for $(lic_rps) records/s: a bigger size needs FlowSphera Pro for more records/s"
}
lic_once                                # every command below answers under one reading of the license
case "${1:-}" in
  size) size ;;
  info)
    s=$(envget FT_CH_MEMORY_SET)
    lim=$(docker inspect -f '{{.HostConfig.Memory}}' "$CH_NAME" 2>/dev/null || echo 0)
    z=$(envget FT_SIZE); sz=$(sizes | awk 'BEGIN {printf "["} {printf "%s{\"name\":\"%s\",\"rate\":%s,\"ram_mb\":%s,\"vcpu\":%s,\"ch_mb\":%s,\"fits\":%s}", (NR > 1 ? "," : ""), $1, $2, $3, $4, $5, ($6 == 1 ? "true" : "false")} END {printf "]"}')
    c=$(cap_mb)
    j=$(printf '{"ram_mb":%s,"vcpu":%s,"auto_mb":%s,"min_mb":%s,"max_mb":%s,"mb":%s,"own":%s,"size":%s,"container_mb":%s,"lic_rps":%s,"cap_mb":%s,"sizes":%s}' \
        "$(ram_mb)" "$(vcpu)" "$(auto_mb)" $MIN "$(max_mb)" "$(size)" "${s:-null}" "$([ -n "$z" ] && echo "\"$z\"" || echo null)" $(( ${lim:-0} / 1048576 )) "$(lic_rps)" "${c:-null}" "${sz:-[]}")
    if [ -d "$STATE" ]; then printf '%s\n' "$j" > "$STATE/chmem_info.json.tmp" && chmod 644 "$STATE/chmem_info.json.tmp" && mv -f "$STATE/chmem_info.json.tmp" "$STATE/chmem_info.json"; fi
    printf '%s\n' "$j" ;;
  set)
    v=${2:-}
    case "$v" in
      auto|AUTO) setenv FT_CH_MEMORY_SET ""; setenv FT_SIZE "" ;;
      [A-Za-z]*)                      # a server size: its measured memory, refused when this server has not the RAM for it
        v=$(printf '%s' "$v" | tr a-z A-Z); row=$(sizes | awk -v n="$v" '$1 == n')
        [ -n "$row" ] || { echo "no size $v (sizes: $(sizes | awk '{printf "%s ", $1}'))" >&2; exit 2; }
        set -- $row
        if [ "$6" != 1 ] || [ "$5" -gt "$(max_mb)" ]; then
          echo "size $v needs a server with $3 MiB of RAM and $4 processors: this one has $(ram_mb) MiB and $(vcpu)" >&2; exit 2
        fi
        if why=$(too_big "$5"); then echo "size $v: $why" >&2; exit 3; fi      # 3 = the license (the installer goes on)
        setenv FT_CH_MEMORY_SET "$5"; setenv FT_SIZE "$v" ;;
      ''|*[!0-9]*) echo "a number of MiB, a size (XS, S, M, L) or auto is expected: $v" >&2; exit 2 ;;
      *) if [ "$v" -lt $MIN ] || [ "$v" -gt "$(max_mb)" ]; then echo "from $MIN to $(max_mb) MiB on this server: $v" >&2; exit 2; fi
         if why=$(too_big "$v"); then echo "$v MiB: $why" >&2; exit 3; fi
         setenv FT_CH_MEMORY_SET "$v"; setenv FT_SIZE "" ;;
    esac ;;
  sizes) sizes ;;
  license) echo "$LIC" ;;     # (2.14.1) «RPS EDITION» as this script reads it (community / pro / unread = the core could not be read)
  cap)      # (2.14.1) the license holds the database below the own size: said (the own size is kept: a license ending for a
            # day — renewal, a lease, the clock — must not lose the administrator's choice; size gives the cap meanwhile)
    s=$(envget FT_CH_MEMORY_SET); c=$(cap)
    # prints «CAP_MB OWN_MB RPS» (the installer words it in the user's language)
    if [ -n "$s" ] && [ -n "$c" ] && [ "$s" -gt "${c#* }" ] 2>/dev/null; then echo "${c#* } $s $(lic_rps)"; fi ;;
  apply)
    mb=$(size)
    setenv FT_CH_MEMORY_MB "$mb"          # the web API and the detector size their queries by it
    docker update --memory "${mb}m" --memory-swap "$((mb * 2))m" "$CH_NAME" >/dev/null || exit 1
    # the collector is NOT stopped first: while ClickHouse restarts it keeps the records in memory and writes them when
    # ClickHouse answers again (stopped while ClickHouse is away, it would lose them — the customer case of 10.12.2026)
    docker restart -t 30 "$CH_NAME" >/dev/null || exit 1
    pw=$(envget FT_CH_PASSWORD); usr=$(envget FT_CH_USER); url=$(envget FT_CH_URL)
    up=0; for _ in $(seq 1 90); do curl -fsS -u "${usr:-flowsphera}:$pw" "${url:-http://127.0.0.1:8123}/?query=SELECT%201" >/dev/null 2>&1 && { up=1; break; }; sleep 2; done
    # (review) the size is given (env, the container's limit) even when ClickHouse is slow to answer: the page is told
    # the web service sizes its queries by FT_CH_MEMORY_MB: restarted in both cases
    [ "$up" = 1 ] || { systemctl restart flowsphera-web; "$0" info >/dev/null 2>&1; echo "ClickHouse did not answer after the restart (it has $mb MiB)" >&2; exit 1; }
    # (11.12) the collector is NOT restarted: its UDP port would close for seconds and the devices' packets of that moment
    # be lost unseen; ClickHouse's own limit holds the memory, the collector reads the new FT_CH_MEMORY_MB at its next start.
    # The web service is: it sizes the pages' queries by it
    systemctl restart flowsphera-web
    "$0" info >/dev/null
    echo "ClickHouse has $mb MiB" ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
