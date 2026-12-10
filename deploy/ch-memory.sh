#!/usr/bin/env bash
# (2.13.1) The memory of FlowSphera's database (ClickHouse in Docker): ONE place that sizes it, used by the installer and by
# Settings → General in the web interface (through flowsphera-chmem.path → `flowsphera web-chmem`). Root only.
#   ch-memory.sh size            the size in MiB to give: the administrator's own (FT_CH_MEMORY_SET) or the one from the RAM
#   ch-memory.sh info            writes STATE/chmem_info.json for the web page (RAM, sizes, limits) and prints it
#   ch-memory.sh set MB|auto     keeps the administrator's choice (FT_CH_MEMORY_SET) — checked first, nothing changed if wrong
#   ch-memory.sh apply           gives ClickHouse the size now: env, the container's limit, ClickHouse restarted while the
#                                collector keeps its records in memory, then the collector and the web restarted
set -uo pipefail
ETC=${FT_ETC_DIR:-/etc/flowsphera}; STATE=${FT_STATE_DIR:-/var/lib/flowsphera}; CH_NAME=${FT_CH_NAME:-flowsphera-ch}
MIN=1024            # below it ClickHouse does not hold one page's queries
SYSTEM=1024         # what the system keeps at least (an own size above RAM − SYSTEM is refused)
ram_mb() { awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo; }
envget() { [ -f "$ETC/env" ] && sed -n "s/^$1=//p" "$ETC/env" | tail -1; }
setenv() { sed -i "/^$1=/d" "$ETC/env"; [ -n "$2" ] && echo "$1=$2" >> "$ETC/env"; return 0; }
# the size from the RAM: half of it, 1-8 GiB (until 1.3.1: a quarter in whole GiB)
auto_mb() { local r; r=$(ram_mb); r=$((r / 2)); [ "$r" -lt $MIN ] && r=$MIN; [ "$r" -gt 8192 ] && r=8192; echo $r; }
max_mb() { local m; m=$(( $(ram_mb) - SYSTEM )); [ "$m" -lt $MIN ] && m=$MIN; echo $m; }
size() {
  local s; s=$(envget FT_CH_MEMORY_SET)
  if [ -n "$s" ] && [ "$s" -ge $MIN ] 2>/dev/null && [ "$s" -le "$(max_mb)" ]; then echo "$s"; else auto_mb; fi
}
case "${1:-}" in
  size) size ;;
  info)
    s=$(envget FT_CH_MEMORY_SET)
    lim=$(docker inspect -f '{{.HostConfig.Memory}}' "$CH_NAME" 2>/dev/null || echo 0)
    j=$(printf '{"ram_mb":%s,"auto_mb":%s,"min_mb":%s,"max_mb":%s,"mb":%s,"own":%s,"container_mb":%s}' \
        "$(ram_mb)" "$(auto_mb)" $MIN "$(max_mb)" "$(size)" "${s:-null}" $(( ${lim:-0} / 1048576 )))
    if [ -d "$STATE" ]; then printf '%s\n' "$j" > "$STATE/chmem_info.json.tmp" && chmod 644 "$STATE/chmem_info.json.tmp" && mv -f "$STATE/chmem_info.json.tmp" "$STATE/chmem_info.json"; fi
    printf '%s\n' "$j" ;;
  set)
    v=${2:-}
    case "$v" in
      auto) setenv FT_CH_MEMORY_SET "" ;;
      ''|*[!0-9]*) echo "a number of MiB or auto is expected: $v" >&2; exit 2 ;;
      *) if [ "$v" -lt $MIN ] || [ "$v" -gt "$(max_mb)" ]; then echo "from $MIN to $(max_mb) MiB on this server: $v" >&2; exit 2; fi
         setenv FT_CH_MEMORY_SET "$v" ;;
    esac ;;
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
    sleep 15                              # the collector's next batch reaches ClickHouse before it is restarted
    systemctl restart flowsphera-collector flowsphera-web
    "$0" info >/dev/null
    echo "ClickHouse has $mb MiB" ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
