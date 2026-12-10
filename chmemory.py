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
# what ClickHouse needs for the busy pages of a day opened by a few users at once while records arrive, by records/s —
# measured in the FlowSphera Lab (suite mem10k: a day of history at that rate, live records, 3 users × 7 pages); between
# two points the larger size is asked, above the last one it grows in proportion
NEED = ()


def _read(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def need_mb(rate):
    """The size the measurements ask for at `rate` records/s (None when nothing was measured)."""
    if not NEED or rate is None:
        return None
    for r, mb in NEED:
        if rate <= r:
            return mb
    r, mb = NEED[-1]
    return int(mb * rate / r + 255) // 256 * 256


def change_state(now=None):
    st = _read(STATUS, {})
    now = now or time.time()
    if st.get('state') == 'running' and now - (st.get('started') or 0) > STALE:
        st['state'] = 'interrupted'
    if os.path.exists(REQUEST) and st.get('state') != 'running':
        st = {'state': 'asked', 'asked': int(os.path.getmtime(REQUEST))}
    return st


def status(rate=None):
    info = _read(INFO, {})
    mb = int(os.environ.get('FT_CH_MEMORY_MB') or info.get('mb') or 0) or None
    return {'mb': mb, 'own': info.get('own'), 'ram_mb': info.get('ram_mb'), 'auto_mb': info.get('auto_mb'),
            'min_mb': info.get('min_mb', 1024), 'max_mb': info.get('max_mb'), 'rate': rate, 'need_mb': need_mb(rate),
            'can_change': os.path.exists(PATH_UNIT) and bool(info), 'change': change_state()}


def check(want, info=None):
    """'auto' or a whole number of MiB within this server's limits; the reason (English, for tr()) when not."""
    info = _read(INFO, {}) if info is None else info
    if want == 'auto':
        return None
    if not isinstance(want, int) or isinstance(want, bool):
        return 'A size in MiB or auto is expected'
    lo, hi = info.get('min_mb', 1024), info.get('max_mb')
    if want < lo or (hi and want > hi):
        return 'out of range'
    return None


def ask(want):
    """Hand the change to the root unit (a second ask while one waits or runs changes nothing)."""
    if not os.path.exists(PATH_UNIT):
        raise RuntimeError('no-unit')
    st = change_state()
    if st.get('state') in ('asked', 'running'):
        return st
    with open(REQUEST + '.tmp', 'w') as f:
        f.write(f'{want}\n')
    os.replace(REQUEST + '.tmp', REQUEST)
    return change_state()
