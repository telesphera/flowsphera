"""(2.13.1) The memory of the database (ClickHouse) from the web interface: Settings → General → Database memory.

The web service cannot change the container (it is not root): it writes STATE_DIR/chmem.request (a size in MiB or «auto»)
and the root unit flowsphera-chmem.path starts `flowsphera web-chmem`, which checks and gives the size with
deploy/ch-memory.sh — the same rule the installer uses (`--ch-memory MB|auto`), so the administrator's own size survives
every upgrade. The sizes the root side knows (RAM, the size from the RAM, the limits) come in STATE_DIR/chmem_info.json,
written by the installer and after each change. ClickHouse restarts while the collector keeps its records in memory;
then the collector and the web service restart (the page waits for it)."""
import json
import os
import time

from common import STATE_DIR

REQUEST = os.path.join(STATE_DIR, 'chmem.request')
STATUS = os.path.join(STATE_DIR, 'chmem_status.json')
INFO = os.path.join(STATE_DIR, 'chmem_info.json')
PATH_UNIT = os.environ.get('FT_CHMEM_UNIT', '/etc/systemd/system/flowsphera-chmem.path')
STALE = 15 * 60                 # «running» for longer = cut off (a reboot, a killed unit)
# (2.13.1) the server sizes measured in the FlowSphera Lab (deploy/sizes.json, the one table the installer and
# deploy/ch-memory.sh read too): for each, the records/s it holds, the server it was measured on, the database memory
SIZES_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'deploy', 'sizes.json')


def sizes():
    try:
        with open(SIZES_FILE) as f:
            return json.load(f)['sizes']
    except (OSError, ValueError, KeyError):
        return []


def _read(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def size_for(rate):
    """The smallest measured size that holds `rate` records/s (None above the largest: nothing measured there)."""
    if rate is None:
        return None
    return next((x for x in sizes() if rate <= x['rate']), None)


def need_mb(rate):
    """The database memory the size for `rate` was measured with (None when no measured size holds it)."""
    x = size_for(rate)
    return x['ch_mb'] if x else None


def cap_size(lic_rps):
    """(2.14.1, Yegor 17.12) The biggest size the LICENSE allows: the one measured for its records/s (Community 5,000 → M;
    Pro 10,000 → L). None = no cap: a license without a limit (rps None / 0), or more records/s than any measured size."""
    return size_for(lic_rps) if lic_rps else None


def change_state(now=None):
    st = _read(STATUS, {})
    now = now or time.time()
    if st.get('state') == 'running' and now - (st.get('started') or 0) > STALE:
        st['state'] = 'interrupted'
    if os.path.exists(REQUEST) and st.get('state') != 'running':
        st = {'state': 'asked', 'asked': int(os.path.getmtime(REQUEST))}
    return st


def status(rate=None, lic_rps=None):
    """(2.14.1) lic_rps = the license's records/s (None = no limit): sizes above it are not offered, own sizes and the size
    from the RAM stop at it (deploy/ch-memory.sh holds the same rule for the installer and the upgrade)."""
    info = _read(INFO, {})
    cap = cap_size(lic_rps)
    cap_mb = cap['ch_mb'] if cap else None
    mb = int(os.environ.get('FT_CH_MEMORY_MB') or info.get('mb') or 0) or None
    fit = {x.get('name'): x.get('fits') for x in info.get('sizes') or ()}
    for_rate = size_for(rate)
    return {'mb': mb, 'own': info.get('own'), 'size': info.get('size'), 'ram_mb': info.get('ram_mb'), 'vcpu': info.get('vcpu'),
            'auto_mb': min(info.get('auto_mb') or 0, cap_mb) if cap_mb and info.get('auto_mb') else info.get('auto_mb'),
            'min_mb': info.get('min_mb', 1024), 'rate': rate,
            'max_mb': min(info.get('max_mb') or cap_mb, cap_mb) if cap_mb else info.get('max_mb'), 'server_max_mb': info.get('max_mb'),
            'lic_rps': lic_rps, 'cap_mb': cap_mb, 'cap_size': cap['name'] if cap else None,
            'need_mb': need_mb(rate), 'for_rate': for_rate['name'] if for_rate else None,
            'above': bool(sizes()) and rate is not None and for_rate is None,
            'sizes': [dict(x, fits=fit.get(x['name']), licensed=not cap_mb or x['ch_mb'] <= cap_mb) for x in sizes()],
            'can_change': os.path.exists(PATH_UNIT) and bool(info), 'change': change_state()}


def check(want, info=None, lic_rps=None):
    """'auto', a size this server fits (XS, S, M, L) or a whole number of MiB within its limits; the reason when not.
    (2.14.1) 'license' when the license's records/s do not allow it (lic_rps None = no limit)."""
    info = _read(INFO, {}) if info is None else info
    cap = cap_size(lic_rps)
    if want == 'auto':
        return None
    if isinstance(want, str):                      # a server size: one this server has the RAM and processors for
        x = next((z for z in info.get('sizes') or () if z.get('name') == want.upper()), None)
        if not x:
            return 'A size in MiB or auto is expected'
        if cap and x.get('ch_mb', 0) > cap['ch_mb']:
            return 'license'
        return None if x.get('fits') else 'too small'
    if not isinstance(want, int) or isinstance(want, bool):
        return 'A size in MiB or auto is expected'
    lo, hi = info.get('min_mb', 1024), info.get('max_mb')
    if want < lo or (hi and want > hi):
        return 'out of range'
    if cap and want > cap['ch_mb']:
        return 'license'
    return None


def ask(want):
    """Hand the change to the root unit (a second ask while one waits or runs changes nothing)."""
    if not os.path.exists(PATH_UNIT):
        raise RuntimeError('no-unit')
    st = change_state()
    if st.get('state') in ('asked', 'running'):
        return st
    with open(REQUEST + '.tmp', 'w') as f:
        f.write(f'{str(want).lower()}\n')       # `flowsphera web-chmem` reads a-z0-9 only (a size: its name)
    os.replace(REQUEST + '.tmp', REQUEST)
    return change_state()
