"""(2.14.0, GitHub #21) Dashboards: each user's own boards of widgets, and the boards an administrator saved for everyone.

A board is {id, name, items: [[widget, form, row, col], ...]} on a grid of 12 columns × 6 rows that always fits the screen:
at most 12 widgets, every one inside the grid, none over another. The widget catalogue (wave 1) says which forms each
widget has and which requests it sends; the cost of each request in points (1 point = 0.1 s of server time at a day /
7 days / 30 days, the larger of ClickHouse and the answer's own time) was measured in the Lab (runs #405–#407, base 385
records/s, 6 vCPU). A board's points count each request once (widgets asking the same share it) × the server's data
factor max(1, records/s ÷ RPS_BASE); the server carries about POINTS_PER_CORE per CPU core for three people watching at
once. The browser shows the points so that the user knows what to add to the server — nothing is refused for them.

Own boards live in the user's prefs (`boards`, checked by boards_ok); the company's ready-made boards in
STATE_DIR/board_templates.json."""
import json
import os
import secrets
import threading
import time

from common import STATE_DIR, tr

SIZES = {'tile': (2, 1), 'tile3': (3, 1), 'small': (3, 2), 'medium': (4, 2), 'tall': (4, 3), 'large': (6, 3), 'wide': (8, 3)}
COLS, ROWS, MAX_ITEMS, MAX_BOARDS, MAX_TEMPLATES = 12, 6, 12, 20, 60
NAME_MAX, FOR_MAX = 40, 90
POINTS_PER_CORE, RPS_BASE = 3.3, 400
# request -> points at 1 day, 7 days, 30 days (Lab #405–#407)
COSTS = {
    'summary': (2, 2, 3), 'series': (1, 1, 1), 'geo': (1, 1, 1), 'geo_live': (1, 1, 1), 'live': (1, 1, 1),
    'river': (6, 6, 6), 'river_live': (1, 1, 1), 'top_int': (1, 1, 1), 'top_ext': (5, 7, 7), 'top_svc': (1, 1, 1),
    'top_cc': (1, 1, 1), 'top_asn': (3, 4, 4), 'top_conv': (3, 4, 3), 'flows': (1, 1, 1), 'top_l7': (1, 2, 2),
    'alerts': (1, 1, 5), 'ingest': (1, 1, 1), 'sites': (2, 5, 7),
}
M, L = ('small', 'medium', 'tall', 'large'), ('large', 'wide')
TL = ('tile', 'tile3')          # (2.14.0) 3×1: the Overview's own KPI cards, four in a row
# widget -> (forms, requests) — wave 1 (the Overview's elements and the most asked cheap ones)
WIDGETS = {
    'traffic': (TL, ('summary', 'series')), 'flowsn': (TL, ('summary', 'series')),
    'uniq': (TL, ('summary', 'series')), 'topsvc1': (TL, ('top_svc', 'series')),
    'topsrc': (TL, ('top_int',)), 'topdst': (TL, ('top_ext',)),
    'trend': (M, ('series',)), 'map': (('medium', 'large', 'wide'), ('geo',)), 'river': (L, ('river',)),
    'svc': (M, ('top_svc',)), 'hosts': (M, ('top_int',)), 'cc': (M, ('top_cc',)), 'asn': (M, ('top_asn',)),
    'conv': (M, ('top_conv',)), 'recent': (M, ('flows',)), 'l7': (M, ('top_l7',)),
    'evtile': (TL, ('alerts',)), 'events': (M, ('alerts',)), 'sites': (M, ('sites',)),
    'ingest': (('tile', 'tile3', 'medium'), ('ingest',)),
    'maplive': (('medium', 'large', 'wide'), ('geo_live', 'live')), 'riverlive': (L, ('river_live',)),
    # (2.14.0) the Overview's «Network traffic» whole: Live / Period, Map / Graph / 3D and its three cards (as it opens: live map)
    'net': (L, ('geo_live', 'live', 'top_int', 'top_ext', 'top_svc')),
}
TEMPLATES_FILE = os.path.join(STATE_DIR, 'board_templates.json')
_LOCK = threading.Lock()


def _name(v, most):
    return isinstance(v, str) and 0 < len(' '.join(v.split())) <= most


def items_ok(items):
    """[[widget, form, row, col], ...]: known widgets in their own forms, each inside the 12×6 grid, none over another,
    each widget once, at most 12."""
    if not isinstance(items, list) or len(items) > MAX_ITEMS:
        return False
    taken, seen = set(), set()
    for it in items:
        if not isinstance(it, list) or len(it) != 4:
            return False
        w, f, r, c = it
        if not isinstance(w, str) or not isinstance(f, str):      # (review 15.12) a list as an id raised TypeError (no 400)
            return False
        if w not in WIDGETS or w in seen or f not in WIDGETS[w][0] or any(isinstance(x, bool) or not isinstance(x, int) for x in (r, c)):
            return False
        seen.add(w)
        cw, ch = SIZES[f]
        if r < 0 or c < 0 or r + ch > ROWS or c + cw > COLS:
            return False
        cells = {(y, x) for y in range(r, r + ch) for x in range(c, c + cw)}
        if cells & taken:
            return False
        taken |= cells
    return True


def boards_ok(v):
    """The user's prefs `boards`: [{id, name, items, ov?}], at most 20, ids unique; (2.14.0) ov: true = the user's own
    Overview (at most one; the page Overview draws it instead of the standard one until it is restored)."""
    if not isinstance(v, list) or len(v) > MAX_BOARDS or sum(1 for b in v if isinstance(b, dict) and b.get('ov')) > 1:
        return False
    ids = set()
    for b in v:
        if (not isinstance(b, dict) or set(b) - {'id', 'name', 'items', 'ov'} or b.get('ov', True) is not True or not isinstance(b.get('id'), str)
                or not 0 < len(b['id']) <= 16 or b['id'] in ids or not _name(b.get('name'), NAME_MAX) or not items_ok(b.get('items'))):
            return False
        ids.add(b['id'])
    return True


def load_templates():
    try:
        with open(TEMPLATES_FILE) as f:
            v = json.load(f)
        return [t for t in v if isinstance(t, dict) and items_ok(t.get('items'))] if isinstance(v, list) else []
    except (FileNotFoundError, ValueError):
        return []


def _save_templates(v):
    tmp = TEMPLATES_FILE + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(v, f, ensure_ascii=False, indent=1)
    os.replace(tmp, TEMPLATES_FILE)


class BoardError(ValueError):
    pass


def save_template(actor, body, standard_names=()):
    """An administrator's board as a ready-made one for everyone: {name, for, items, replace?}. A name already taken by
    a company board is refused unless replace is true; the names of the standard boards are refused."""
    name, purpose = ' '.join(str(body.get('name') or '').split()), ' '.join(str(body.get('for') or '').split())
    if not _name(name, NAME_MAX):
        raise BoardError(tr('board name: 1–{n} characters', n=NAME_MAX))
    if len(purpose) > FOR_MAX:
        raise BoardError(tr('what it is for: at most {n} characters', n=FOR_MAX))
    if name.lower() in {s.lower() for s in standard_names}:
        raise BoardError(tr('a standard board has this name: choose another one'))
    items = body.get('items')
    if not items_ok(items) or not items:
        raise BoardError(tr('the board does not fit the screen or has no widgets'))
    with _LOCK:
        cur = load_templates()
        same = [i for i, t in enumerate(cur) if t['name'].lower() == name.lower()]
        if same and body.get('replace') is not True:
            raise BoardError(tr('a ready-made board «{name}» already exists', name=cur[same[0]]['name']))
        t = {'id': secrets.token_hex(4), 'name': name, 'for': purpose, 'by': actor, 'at': int(time.time()), 'items': items}
        if same:
            cur[same[0]] = t
        else:
            if len(cur) >= MAX_TEMPLATES:
                raise BoardError(tr('at most {n} ready-made boards', n=MAX_TEMPLATES))
            cur.append(t)
        _save_templates(cur)
    return t


def delete_template(tid):
    """A ready-made board leaves the list; the boards people already took from it stay theirs."""
    with _LOCK:
        cur = load_templates()
        left = [t for t in cur if t.get('id') != tid]
        if len(left) == len(cur):
            raise BoardError(tr('no such ready-made board'))
        _save_templates(left)


def server():
    """What this server carries: its CPU cores and the points per core; the records/s are added by the API."""
    return {'cores': os.cpu_count() or 1, 'per_core': POINTS_PER_CORE, 'rps_base': RPS_BASE}
