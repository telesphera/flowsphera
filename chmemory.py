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


COMMUNITY_RPS = 5000        # = ftcore.COMMUNITY_RPS (a test ties them); deploy/ch-memory.sh and install.sh hold the same
PRO_FLOOR_MB = 8192         # (Yegor 17.12) a Pro license never gets less than «auto» gave every server before 2.14.1


def cap_size(lic_rps, pro=None):
    """(2.14.1, Yegor 17.12) The biggest database memory the LICENSE allows: the size measured for its records/s (Community
    5,000 → M, 4,096 MiB), for a Pro license never below PRO_FLOOR_MB (Pro 10,000 → L, 8,192 MiB). -> dict(size, ch_mb=the cap)
    or None = no cap: a license without a limit (rps None / 0), or more records/s than any measured size. pro: the edition is
    Pro (None = guessed from the rate: more than Community's)."""
    x = size_for(lic_rps) if lic_rps else None
    if pro is None:
        pro = bool(lic_rps) and lic_rps > COMMUNITY_RPS
    if x and pro:
        x = dict(x, ch_mb=max(x['ch_mb'], PRO_FLOOR_MB))
    return x


def auto_ram(info):
    """Half the RAM, 1–8 GiB: «auto» before the license's cap (as deploy/ch-memory.sh auto_mb)."""
    return max(info.get('min_mb', 1024), min(8192, (info.get('ram_mb') or 0) // 2))


def wanted_mb(info, lic_rps, pro=None):
    """(2.14.1) What ClickHouse should have now: the administrator's own size (kept even while the license caps it) or
    «auto», at most the license's cap — the same rule as deploy/ch-memory.sh size."""
    own, cap = info.get('own'), cap_size(lic_rps, pro)
    mb = own if own and info.get('min_mb', 1024) <= own <= (info.get('max_mb') or own) else auto_ram(info)
    return min(mb, cap['ch_mb']) if cap else mb


def change_state(now=None):
    st = _read(STATUS, {})
    now = now or time.time()
    if st.get('state') == 'running' and now - (st.get('started') or 0) > STALE:
        st['state'] = 'interrupted'
    if os.path.exists(REQUEST) and st.get('state') != 'running':
        st = {'state': 'asked', 'asked': int(os.path.getmtime(REQUEST))}
    return st


def status(rate=None, lic_rps=None, pro=None):
    """(2.14.1) lic_rps = the license's records/s (None = no limit): sizes above it are not offered, own sizes and the size
    from the RAM stop at it (deploy/ch-memory.sh holds the same rule for the installer and the upgrade)."""
    info = _read(INFO, {})
    cap = cap_size(lic_rps, pro)
    cap_mb = cap['ch_mb'] if cap else None
    limited = bool(cap_mb and info.get('own') and info['own'] > cap_mb)
    mb = int(os.environ.get('FT_CH_MEMORY_MB') or info.get('mb') or 0) or None
    fit = {x.get('name'): x.get('fits') for x in info.get('sizes') or ()}
    for_rate = size_for(rate)
    # (review) while the license holds the database below the own size, the size it HAS is shown as current (the cap's),
    # the chosen one as kept for later
    return {'mb': mb, 'own': info.get('own'), 'size': (cap['name'] if limited else info.get('size')), 'chosen_size': info.get('size'), 'ram_mb': info.get('ram_mb'), 'vcpu': info.get('vcpu'),
            'auto_mb': min(info.get('auto_mb') or 0, cap_mb) if cap_mb and info.get('auto_mb') else info.get('auto_mb'),
            'min_mb': info.get('min_mb', 1024), 'rate': rate,
            'max_mb': min(info.get('max_mb') or cap_mb, cap_mb) if cap_mb else info.get('max_mb'), 'server_max_mb': info.get('max_mb'),
            'lic_rps': lic_rps, 'cap_mb': cap_mb, 'cap_size': cap['name'] if cap else None,
            'limited': limited,       # the own size waits for a license allowing it
            'follow_pending': bool(info.get('mb')) and wanted_mb(info, lic_rps, pro) != info.get('mb'),
            'need_mb': need_mb(rate), 'for_rate': for_rate['name'] if for_rate else None,
            'above': bool(sizes()) and rate is not None and for_rate is None,
            'sizes': [dict(x, fits=fit.get(x['name']), licensed=not cap_mb or x['ch_mb'] <= cap_mb) for x in sizes()],
            'can_change': os.path.exists(PATH_UNIT) and bool(info), 'change': change_state()}


def check(want, info=None, lic_rps=None, pro=None):
    """'auto', a size this server fits (XS, S, M, L) or a whole number of MiB within its limits; the reason when not.
    (2.14.1) 'license' when the license's records/s do not allow it (lic_rps None = no limit)."""
    info = _read(INFO, {}) if info is None else info
    cap = cap_size(lic_rps, pro)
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


REAPPLY = os.path.join(STATE_DIR, 'chmem_reapply.json')
SETTLE = 3600               # (review) a difference is followed only when it held this long (a lease renewed, a clock fixed: not)
POSTPONED_AGAIN = 3600      # the root unit postponed it (a backup or an upgrade running): asked again after this


def follow_license(lic_rps, seen, now=None, pro=None):
    """(2.14.1, review) The license changed (a trial or a license ended, Pro activated, also right after an install with
    --license): ClickHouse gets what it should have now. Called every few minutes by the web service with `seen` (its own
    dict). Asks the root unit to apply the same choice again only when the difference held SETTLE seconds, and ONCE per
    size: an apply that could not give it (ClickHouse slow to start, the root side reading the license otherwise) is not
    repeated — no daily restarts —, it is said once (-> ('stuck', size)). A postponed one (backup / upgrade running) is asked
    again after POSTPONED_AGAIN. -> ('asked', size), ('stuck', size) or None."""
    info = _read(INFO, {})
    if not info or not info.get('mb') or not os.path.exists(PATH_UNIT):
        return None
    now = now or time.time()
    want = wanted_mb(info, lic_rps, pro)
    if want == info['mb']:
        seen.clear()
        if os.path.exists(REAPPLY):       # (review) resolved: the record of an ask is about that one situation only
            os.remove(REAPPLY)
        return None
    if seen.get('want') != want:
        seen.update(want=want, since=now)
        return None
    if now - seen['since'] < SETTLE or change_state().get('state') in ('asked', 'running'):
        return None
    last = _read(REAPPLY, {})
    st = _read(STATUS, {})
    # (review) the record lives while the database does not have the size it should (removed above once it has). It holds
    # while the database still has what it had when asked, or OUR reapply was the root unit's last job (ended after the ask),
    # or the ask was postponed: asked once; an apply that could not give the size is said once, no second restart. A size
    # set on the page since (a newer job) makes it stale: asked anew. An upgrade gives the root side's own size() — the
    # same a new reapply would give —, so a record our job left stays (re-review: accepted as the intended outcome)
    ours = st.get('want') == 'reapply' and st.get('state') in ('done', 'failed') and (st.get('ended') or 0) >= (last.get('t') or 0)
    if last.get('want') == want and (last.get('had') == info['mb'] or ours or st.get('state') == 'postponed'):
        if st.get('want') == 'reapply' and st.get('state') == 'postponed':      # a backup or an upgrade was running
            if now - (last.get('t') or 0) < POSTPONED_AGAIN:
                return None                           # try again after the hour
        elif not last.get('said'):
            last['said'] = int(now)
            _write(REAPPLY, last)
            return ('stuck', want)
        else:
            return None
    ask('reapply')
    _write(REAPPLY, {'want': want, 'had': info['mb'], 't': int(now)})
    return ('asked', want)


def _write(path, obj):
    with open(path + '.tmp', 'w') as f:
        json.dump(obj, f)
    os.replace(path + '.tmp', path)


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
