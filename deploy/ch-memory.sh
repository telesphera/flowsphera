#!/usr/bin/env bash
# (2.13.1) The memory of FlowSphera's database (ClickHouse in Docker): ONE place that sizes it, used by the installer and by
# Settings → General in the web interface (through flowsphera-chmem.path → `flowsphera web-chmem`). Root only.
#   ch-memory.sh size            the size in MiB to give: the administrator's own (FT_CH_MEMORY_SET) or the one from the RAM
#   ch-memory.sh info            writes STATE/chmem_info.json for the web page (RAM, sizes, limits) and prints it
#   ch-memory.sh set MB|auto|XS|S|M|L   keeps the administrator's choice (FT_CH_MEMORY_SET; a server size also FT_SIZE) —
#                                checked first, nothing changed if wrong; a size gives its measured memory (deploy/sizes.json)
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
# the size from the RAM: half of it, 1-8 GiB (until 1.3.1: a quarter in whole GiB)
auto_mb() { local r; r=$(ram_mb); r=$((r / 2)); [ "$r" -lt $MIN ] && r=$MIN; [ "$r" -gt 8192 ] && r=8192; echo $r; }
max_mb() { local m; m=$(( $(ram_mb) - SYSTEM )); [ "$m" -lt $MIN ] && m=$MIN; echo $m; }
SIZES=${FT_SIZES:-$(dirname "$(readlink -f "$0")")/sizes.json}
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
  local s; s=$(envget FT_CH_MEMORY_SET)
  if [ -n "$s" ] && [ "$s" -ge $MIN ] 2>/dev/null && [ "$s" -le "$(max_mb)" ]; then echo "$s"; else auto_mb; fi
}
case "${1:-}" in
  size) size ;;
  info)
    s=$(envget FT_CH_MEMORY_SET)
    lim=$(docker inspect -f '{{.HostConfig.Memory}}' "$CH_NAME" 2>/dev/null || echo 0)
    z=$(envget FT_SIZE); sz=$(sizes | awk 'BEGIN {printf "["} {printf "%s{\"name\":\"%s\",\"rate\":%s,\"ram_mb\":%s,\"vcpu\":%s,\"ch_mb\":%s,\"fits\":%s}", (NR > 1 ? "," : ""), $1, $2, $3, $4, $5, ($6 == 1 ? "true" : "false")} END {printf "]"}')
    j=$(printf '{"ram_mb":%s,"vcpu":%s,"auto_mb":%s,"min_mb":%s,"max_mb":%s,"mb":%s,"own":%s,"size":%s,"container_mb":%s,"sizes":%s}' \
        "$(ram_mb)" "$(vcpu)" "$(auto_mb)" $MIN "$(max_mb)" "$(size)" "${s:-null}" "$([ -n "$z" ] && echo "\"$z\"" || echo null)" $(( ${lim:-0} / 1048576 )) "${sz:-[]}")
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
        setenv FT_CH_MEMORY_SET "$5"; setenv FT_SIZE "$v" ;;
      ''|*[!0-9]*) echo "a number of MiB, a size (XS, S, M, L) or auto is expected: $v" >&2; exit 2 ;;
      *) if [ "$v" -lt $MIN ] || [ "$v" -gt "$(max_mb)" ]; then echo "from $MIN to $(max_mb) MiB on this server: $v" >&2; exit 2; fi
         setenv FT_CH_MEMORY_SET "$v"; setenv FT_SIZE "" ;;
    esac ;;
  sizes) sizes ;;
  apply)
    mb=$(size)
    setenv FT_CH_MEMORY_MB "$mb"          # the web API and the detector size their queries by it
    docker update --memory "${mb}m" --memory-swap "$((mb * 2))m" "$CH_NAME" >/dev/null || exit 1
    # the collector is NOT stopped first: while ClickHouse restarts it keeps the records in memory and writes them when
    # ClickHouse answers again (stopped while ClickHouse is away, it would lose them — the customer case of 10.12.2026)
    docker restart -t 30 "$CH_NAME" >/dev/null || exit 1
    pw=$(envget FT_CH_PASSWORD); usr=$(envget FT_CH_USER); url=$(envget FT_CH_URL)
    up=0; for _ in $(seq 1 90); do curl -fsS -u "${usr:-flowsphera}:$pw" "${url:-http://127.0.0.1:8123}/?query=SELECT%201" >/dev/null 2>&1 && { up=1; break; }; sleep 2; done
    [ "$up" = 1 ] || { echo "ClickHouse did not answer after the restart" >&2; exit 1; }
    # (11.12) the collector is NOT restarted: its UDP port would close for seconds and the devices' packets of that moment
    # be lost unseen; ClickHouse's own limit holds the memory, the collector reads the new FT_CH_MEMORY_MB at its next start.
    # The web service is: it sizes the pages' queries by it
    systemctl restart flowsphera-web
    "$0" info >/dev/null
    echo "ClickHouse has $mb MiB" ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
