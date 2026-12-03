"""Pre-aggregated flow tables (FlowSphera 1.3.3): 5-minute totals per exporter x direction x a few dimensions, kept
like the records they come from. A day of a busy network (tens of millions of records) becomes a few hundred
thousand rows, so pages over hours and days read 10-100x less.

Answers stay exact: a period is read from the rollups only for the 5-minute buckets that lie wholly inside it and
that the rollups hold completely; its edges (and anything older than the rollups) come from the records themselves.
A query whose dimension or filters are not in a rollup reads the records, as before.

The collector creates the tables and their materialized views (which fill them from the moment they exist) and then
fills the history in the background, newest day first; `ready_from()` tells the API from when on each is complete.
Each table starts at its own next bucket boundary: the 5-minute ones are in use minutes after an upgrade, not only
after the next full hour."""
import concurrent.futures
import os
import threading
import time

from common import CHError, ch, classify_l7_sql, l7_port_sql, port_service_sql, server_is_src_sql, sql_str

BUCKET = 300        # the finest bucket (5 minutes); charts use rollups only with steps that are multiples of a table's own
VERSION = 1          # bump when a definition below changes: the tables are then built again

DIR = "Enum8('up' = 1, 'down' = 2, 'internal' = 3, 'transit' = 4, 'internal_back' = 5)"     # as flows.dir
_COMMON = [('exporter', 'LowCardinality(String)'), ('dir', DIR)]
# name -> bucket (seconds), key columns (name, type, expression over `flows`) and attributes (any(...): the same for
# every record of a key, or any one of them, exactly like any() over the records). Measured on 40 M records a day
# where attributes follow the destination (as in real data): traffic 1/29, ports 1/35, geo 1/25 of the records.
ROLLUPS = {
    'agg_traffic': {'bucket': 300, 'keys': [('service', 'LowCardinality(String)', 'service'), ('l7', 'LowCardinality(String)', 'l7'),
                    ('proto', 'UInt8', 'proto'), ('country', 'LowCardinality(String)', 'country'), ('asn', 'UInt32', 'asn')],
                    'attrs': [('as_org', 'LowCardinality(String)')]},
    # (1.17.0) + asn (its org and country as attributes): the AS of a port's traffic (Services, a port filter) from the
    # totals — on prod +14 % rows
    # (2.13.0, v3) the country a key, not any() per AS: a network of one AS spans countries (a CDN), and Top countries
    # under a port filter put all its traffic in one of them (the Optiplex, 6 h of port 443: PL 432 MB / 817 records
    # against the records' 415 MB / 682) — +13 % rows on real data
    'agg_ports': {'bucket': 300, 'v': 3, 'keys': [('ext_port', 'UInt16', 'ext_port'), ('proto', 'UInt8', 'proto'), ('l7', 'LowCardinality(String)', 'l7'),
                  ('service', 'LowCardinality(String)', 'service'), ('asn', 'UInt32', 'asn'), ('country', 'LowCardinality(String)', 'country')],
                  'attrs': [('as_org', 'LowCardinality(String)')]},
    'agg_geo': {'bucket': 300, 'keys': [('country', 'LowCardinality(String)', 'country'), ('city', 'LowCardinality(String)', 'city'),
                ('has_ll', 'UInt8', 'lat != 0')],
                'attrs': [('lat', 'Float32'), ('lon', 'Float32')]},
    'agg_host': {'bucket': 300, 'keys': [('int_ip', 'String', 'int_ip')], 'attrs': []},
    # a host talks to many services: per hour the combinations repeat, per 5 minutes hardly
    'agg_host_svc': {'bucket': 3600, 'keys': [('int_ip', 'String', 'int_ip'), ('service', 'LowCardinality(String)', 'service'),
                     ('l7', 'LowCardinality(String)', 'l7'), ('proto', 'UInt8', 'proto')],
                     'attrs': []},
    # hundreds of thousands of outside addresses a day: they repeat within an hour, hardly within 5 minutes
    # (1.17.0, v2) what an address is (service, country, city, AS) is part of the key, not any() of it: a filter on it is
    # exact and needs no records; an address is nearly always one of each, so the rows hardly grow
    'agg_ext': {'bucket': 3600, 'v': 2, 'keys': [('ext_ip', 'String', 'ext_ip'), ('service', 'LowCardinality(String)', 'service'),
                ('country', 'LowCardinality(String)', 'country'), ('city', 'LowCardinality(String)', 'city'), ('asn', 'UInt32', 'asn'),
                ('as_org', 'LowCardinality(String)', 'as_org')], 'attrs': []},
    # Through device and Path analysis (1.8.1): the paths through each device (input -> output interface); per hour the
    # inside hosts on them (and, between inside hosts, the other end) and the outside addresses beyond them
    # (1.16.0) QoS: traffic per DSCP class through each device (in -> out interface, the marking in and out), and per
    # hour the services of each class
    'agg_dscp': {'bucket': 300, 'keys': [('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'), ('dscp', 'UInt8', 'dscp'),
                 ('dscp_out', 'UInt8', 'dscp_out')], 'attrs': []},
    'agg_dscp_svc': {'bucket': 3600, 'keys': [('dscp', 'UInt8', 'dscp'), ('service', 'LowCardinality(String)', 'service'),
                     ('l7', 'LowCardinality(String)', 'l7'), ('int_ip', 'String', 'int_ip')], 'attrs': []},
    # (1.16.2) Flows: the conversations (inside host x outside address) per hour, for Top conversations and the river of
    # a whole period — a busy network repeats its pairs within the hour (200F: ~8 M records, ~130 k pairs an hour)
    # (1.17.0, v2) service / country / city in the key, as in agg_ext; (v3) the interfaces and the address after NAT
    # too, for Path analysis over a period — a device carries a pair through one pair of interfaces and a host leaves
    # through one NAT address, so the rows hardly grow (a day of prod: +0.26 %)
    # (1.18.0, v4) the outside address's AS and its owner too, for Conversations by owner (an address is one AS: the
    # rows do not grow)
    'agg_conv': {'bucket': 3600, 'v': 4, 'keys': [('int_ip', 'String', 'int_ip'), ('ext_ip', 'String', 'ext_ip'),
                 ('service', 'LowCardinality(String)', 'service'), ('country', 'LowCardinality(String)', 'country'),
                 ('city', 'LowCardinality(String)', 'city'), ('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'),
                 ('nat_ip', 'String', 'nat_ip'), ('asn', 'UInt32', 'asn'), ('as_org', 'LowCardinality(String)', 'as_org')], 'attrs': []},
    # (1.17.0) Ports: the inside hosts and the outside addresses of each port, exact (an approximate count would need
    # far less room, but Yegor's rule: numbers are exact) — scanners hitting thousands of ports make these the big ones
    'agg_port_host': {'bucket': 3600, 'keys': [('ext_port', 'UInt16', 'ext_port'), ('proto', 'UInt8', 'proto'), ('int_ip', 'String', 'int_ip')],
                      'attrs': []},
    'agg_port_peer': {'bucket': 3600, 'keys': [('ext_port', 'UInt16', 'ext_port'), ('proto', 'UInt8', 'proto'), ('ext_ip', 'String', 'ext_ip')],
                      'attrs': []},
    # (1.17.0) the conversations of a port: agg_conv + the port, read only under a port filter (Top conversations, the
    # river, Path analysis), so agg_conv itself stays small for every other page (Yegor's choice; on prod 8 % of the
    # records' rows against agg_conv's 5 %). Its L7 name too (the collector names it from proto + port: no more rows),
    # for a chosen host's protocols and services, the sessions in which it was the server turned to it (source(turn=));
    # v2 only rebuilds it where a 1.17.0 build in progress made it without the name
    'agg_conv_port': {'bucket': 3600, 'v': 2, 'keys': [('int_ip', 'String', 'int_ip'), ('ext_ip', 'String', 'ext_ip'),
                      ('ext_port', 'UInt16', 'ext_port'), ('proto', 'UInt8', 'proto'), ('l7', 'LowCardinality(String)', 'l7'),
                      ('service', 'LowCardinality(String)', 'service'), ('country', 'LowCardinality(String)', 'country'),
                      ('city', 'LowCardinality(String)', 'city'), ('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'),
                      ('nat_ip', 'String', 'nat_ip')], 'attrs': []},
    # (2.2.0) applications the exporter named (Palo Alto App-ID): the totals per 5 minutes for Services, and per hour
    # each application's inside hosts and users (User-ID) for app: / user: / ip: filters over long periods. Every
    # record goes in (app '' = not named): a table that held only the named ones could answer another page's question
    # with part of the traffic; for exporters that never name one they are a row per 5 minutes / per host and hour
    # its service and L7 name too: Services / Overview under an app: filter over a month are answered from it (for
    # exporters that name nothing it is a row per service and L7 name every 5 minutes: smaller than agg_traffic)
    'agg_app': {'bucket': 300, 'keys': [('app', 'LowCardinality(String)', 'app'), ('service', 'LowCardinality(String)', 'service'),
                ('l7', 'LowCardinality(String)', 'l7')], 'attrs': []},
    'agg_app_host': {'bucket': 3600, 'keys': [('app', 'LowCardinality(String)', 'app'), ('int_ip', 'String', 'int_ip'),
                     ('user_name', 'LowCardinality(String)', 'user_name')], 'attrs': []},
    'agg_iface': {'bucket': 300, 'keys': [('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'), ('service', 'LowCardinality(String)', 'service')],
                  'attrs': []},
    'agg_iface_host': {'bucket': 3600, 'keys': [('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'), ('int_ip', 'String', 'int_ip'),
                       ('peer_ip', 'String', "if(dir IN ('internal', 'internal_back'), ext_ip, '')")],
                       'attrs': []},
    'agg_iface_ext': {'bucket': 3600, 'v': 2, 'keys': [('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'), ('out_ip', 'String', "if(dir IN ('up', 'down'), ext_ip, '')"),
                      ('service', 'LowCardinality(String)', 'service'), ('country', 'LowCardinality(String)', 'country'),
                      ('city', 'LowCardinality(String)', 'city')], 'attrs': []},
}
# (2.13.0, storage v3) the cubes (cubes.py) are kept by the same machinery as the rollups: each tier (hour, day) is one more
# table here — created with its view, its history filled by backfill() newest day first, late records, TTL by the license,
# relinked after a rename. Not in PREFER: today's narrow rollups answer first, the cubes only where a query would read the
# records (rollups.source, FT_CUBES). Every cube row carries its site: the record's own (the collector stamps it since 2.13)
# or, for records from before, the one its device is in now.
import cubes  # noqa: E402
SITE_KEY = '{site}'
CUBE_V = 1
for _c, _r in cubes.CUBES.items():
    for _b in _r['tiers']:
        ROLLUPS[cubes.table(_c, _b)] = {'bucket': _b, 'v': CUBE_V, 'cube': True,
                                        'keys': [('site', 'LowCardinality(String)', SITE_KEY)] + list(_r['keys']), 'attrs': list(_r['attrs'])}
        # (03.12, Lab #301) a day tier's history is summed from its hour tier, not read from the records again: a day of
        # records in one query was the slowest step of an upgrade (every day waited for it); the same keys and the same
        # retention (keep_days per row), sums of sums are the sums. The view still reads the records.
        if _b > min(_r['tiers']):
            ROLLUPS[cubes.table(_c, _b)]['from'] = cubes.table(_c, max(t for t in _r['tiers'] if t < _b))
CUT = max(r['bucket'] for r in ROLLUPS.values())    # the longest bucket (a day is a multiple of every bucket)
FILL_WORKERS = min(3, max(1, (os.cpu_count() or 1) // 3))     # (1.17.0) tables filled at a time (see _fill)
LATE = 2 * 3600     # records may reach the collector this late (a multiple of every bucket): see _late()
# (1.17.0) test VMs only (a systemd drop-in, the installer rewrites /etc/flowsphera/env): the history is filled at
# once instead of after each cutover + settle — right only where no records arrive meanwhile (a load VM with
# generated history); default off
NOWAIT = os.environ.get('FT_ROLLUP_NOWAIT') == '1'
# columns a query may filter or group by in each rollup (besides ts, exporter, dir); attributes may only be shown
COLUMNS = {name: {'exporter', 'dir'} | {k[0] for k in r['keys']} for name, r in ROLLUPS.items()}
ATTRS = {name: {a[0] for a in r['attrs']} for name, r in ROLLUPS.items()}


def _ddl(name, r):
    cols = [('ts', 'DateTime')] + _COMMON + [(k[0], k[1]) for k in r['keys']]
    cols += [(a[0], f'SimpleAggregateFunction(any, {a[1]})') for a in r['attrs']]
    cols += [('keep_days', 'SimpleAggregateFunction(max, UInt16)')] + [(c, 'SimpleAggregateFunction(sum, UInt64)') for c in ('bytes', 'packets', 'flows')]
    order = ', '.join(['ts', 'exporter', 'dir'] + [k[0] for k in r['keys']])
    return (f"CREATE TABLE IF NOT EXISTS {name} ({', '.join(f'{c} {t}' for c, t in cols)}) ENGINE = AggregatingMergeTree "
            f"PARTITION BY toYYYYMMDD(ts) ORDER BY ({order}) TTL ts + toIntervalDay(keep_days)")


def _site_expr():
    """a record's site: its own (stamped since 2.13), else the site its device is in now (records from before)"""
    m = _site_map()
    if not m:
        return "if(site != '', site, 'default')"
    q = lambda xs: '[' + ', '.join("'" + sql_str(x) + "'" for x in xs) + ']'     # noqa: E731  (sql_str escapes, no quotes)
    return f"if(site != '', site, transform(toString(exporter), {q(list(m))}, {q(list(m.values()))}, 'default'))"


def _kexpr(k):
    return _site_expr() if k[2] == SITE_KEY else k[2]


def _select(r, where):
    keys = ', '.join(f'{_kexpr(k)} AS {k[0]}' for k in r['keys'])
    attrs = ''.join(f', any({a[0]}) AS {a[0]}' for a in r['attrs'])
    # (1.17.0) grouped by the bucket itself: ch() sends prefer_column_name_to_alias, so `GROUP BY ts` meant the record's
    # own second — a row per second and key instead of one per bucket (an hour of 8 M records: 7.9 M rows of
    # conversations), summed up only later by the merges, if at all; every number was right, the tables many times
    # bigger and slower to fill and to read
    bucket = f"toStartOfInterval(ts, toIntervalSecond({r['bucket']}))"
    # the site by its expression: with prefer_column_name_to_alias `site` would be the record's own column ('' before 2.13)
    group = ', '.join([bucket, 'exporter', 'dir'] + [_site_expr() if k[2] == SITE_KEY else k[0] for k in r['keys']])
    return (f"SELECT {bucket} AS ts, exporter, dir, {keys}{attrs}, max(keep_days) AS keep_days, "
            f"sum(bytes) AS bytes, sum(packets) AS packets, count() AS flows FROM flows WHERE {where} GROUP BY {group}")


def _select_up(r, src, where):
    """(03.12) a coarser tier from the finer one (r['from']): its rows summed into the longer bucket"""
    bucket = f"toStartOfInterval(ts, toIntervalSecond({r['bucket']}))"
    keys = [k[0] for k in r['keys']]
    attrs = ''.join(f', any({a[0]}) AS {a[0]}' for a in r['attrs'])
    return (f"SELECT {bucket} AS ts, exporter, dir, {', '.join(keys)}{attrs}, max(keep_days) AS keep_days, sum(bytes) AS bytes, "
            f"sum(packets) AS packets, sum(flows) AS flows FROM {src} WHERE {where} GROUP BY {', '.join([bucket, 'exporter', 'dir'] + keys)}")


def _get_state():
    try:
        rows = ch("SELECT k, argMax(v, t) AS v FROM agg_state GROUP BY k", fmt='JSON')
    except CHError:
        return {}
    return {r['k']: int(r['v']) for r in rows}


def _set(k, v):
    ch(f"INSERT INTO agg_state (k, v) VALUES ('{k}', {int(v)})")


def widen_dir():
    """Tables from before 1.7.0: the direction of a server's answer between inside hosts ('internal_back'). Runs
    before anything is received — the materialized views would refuse such a record otherwise. Only metadata."""
    have = {r['name'] for r in ch("SELECT name FROM system.tables WHERE database = currentDatabase()", fmt='JSON')}
    for name in ROLLUPS:
        if name in have:
            ch(f'ALTER TABLE {name} MODIFY COLUMN dir {DIR}')


def ensure(log=print):
    """Create the rollups and start filling them (at the next 5-minute boundary). Returns the state. Rebuilds them
    when VERSION changed."""
    ch("CREATE TABLE IF NOT EXISTS agg_state (k String, v Int64, t DateTime64(3) DEFAULT now64(3)) ENGINE = ReplacingMergeTree(t) ORDER BY k")
    st = _get_state()
    if st.get('version') not in (None, VERSION):
        log(f'rollups: definitions changed ({st.get("version")} -> {VERSION}), building them again')
        for name in ROLLUPS:
            ch(f'DROP VIEW IF EXISTS {name}_mv')
            ch(f'DROP TABLE IF EXISTS {name}')
        ch('TRUNCATE TABLE agg_state')
        st = {}
    # (1.17.0) a table whose own definition changed ('v') is built again alone: the others keep their history
    redo = [name for name, r in ROLLUPS.items() if f'cutover:{name}' in st and st.get(f'def:{name}', 1) != r.get('v', 1)]
    if redo and st.get('version') == VERSION:
        log(f"rollups: {', '.join(redo)}: definition changed, building again")
        keys = [f'{k}:{name}' for name in redo for k in ('cutover', 'ready_from', 'late', 'def', 'since')]
        ch('ALTER TABLE agg_state DELETE WHERE k IN {k:Array(String)}', {'k': keys}, settings={'mutations_sync': 2})
        st = _get_state()
    if st.get('version') == VERSION:
        st = _relink(st, log)
    if st.get('version') == VERSION and all(f'cutover:{name}' in st for name in ROLLUPS):
        for name, r in ROLLUPS.items():          # a table lost by hand: recreated (its history is filled again)
            ch(_ddl(name, r))
        return st
    now, made = int(time.time()), []
    for name, r in ROLLUPS.items():
        if f'cutover:{name}' in st:
            continue
        made.append(name)
        cut = (now // r['bucket'] + 1) * r['bucket']    # the table's own next bucket boundary
        ch(f'DROP VIEW IF EXISTS {name}_mv')
        ch(f'DROP TABLE IF EXISTS {name}')       # left by an interrupted first start: its rows would be counted twice
        ch(_ddl(name, r))
        ch(f'CREATE MATERIALIZED VIEW {name}_mv TO {name} AS ' + _select(r, f'ts >= toDateTime({cut})'))
        _set(f'cutover:{name}', cut)
        _set(f'ready_from:{name}', cut)        # complete from the cutover on; history is filled by backfill()
        _set(f'def:{name}', r.get('v', 1))
    _set('version', VERSION)
    st = _get_state()
    cut = min(st[f'cutover:{name}'] for name in made)
    log(f"rollups: {', '.join(made)} created, filled from {time.strftime('%Y-%m-%d %H:%M', time.gmtime(cut))} UTC on")
    return st


def _relink(st, log):
    """(2.0.0) A view stores the names of its tables with the database: after the database was renamed (the 2.0
    upgrade renames flowtrack to flowsphera) or a backup was restored under another name, a view still reads the old
    flows and writes the old table — new records reach no rollup, the pages show nothing. Such a view (or one lost) is
    made again from the next bucket on, and the buckets since the table's last one are summed again from the records
    by backfill() (`since:`); a table whose history was still being filled is filled again whole. -> the state."""
    db = ch('SELECT currentDatabase() AS d', fmt='JSON')[0]['d']
    deps = ch("SELECT dependencies_table AS d FROM system.tables WHERE database = currentDatabase() AND name = 'flows'", fmt='JSON')
    deps = set(deps[0]['d']) if deps else set()
    to = {r['name']: r['t'] for r in ch(r"SELECT name, extract(create_table_query, '^CREATE MATERIALIZED VIEW \\S+ TO (\\S+)') AS t "
                                        "FROM system.tables WHERE database = currentDatabase() AND engine = 'MaterializedView'", fmt='JSON')}
    bad = [name for name in ROLLUPS if f'cutover:{name}' in st and (f'{name}_mv' not in deps or to.get(f'{name}_mv') != f'{db}.{name}')]
    if not bad:
        return st
    since_of = {}
    for name in bad:
        last = ch(f'SELECT toUnixTimestamp(max(ts)) AS t, count() AS n FROM {name}', fmt='JSON')[0]
        # the newest bucket may hold only part of its records, and records that came late after the view stopped belong
        # to the buckets before it (seen on the Optiplex: 0.003 % of the hour of the rename): LATE back from it
        since_of[name] = int(last['t']) - LATE if int(last['n']) else 0
    return remake(since_of, log, {name: f"its view was not filling it ({to.get(f'{name}_mv') or 'missing'})" for name in bad})


def remake(since_of, log, why):
    """(2.0.0 build 3) Sum tables again from the records: {name: unix time} from that time's bucket on (0 = the whole
    history). The view is made again from the next bucket, the table's rows from `since` on are deleted and backfill()
    sums [since, cutover) again from the records (`since:`), so no record is counted twice or missed while the view is
    off. A table whose history was still being filled is filled again whole. why: {name: reason} for the log.
    Used by _relink (views of another database) and recovery.py (parts lost after an unclean stop). -> the state."""
    st, now = _get_state(), int(time.time())
    for name, since in since_of.items():
        r = ROLLUPS[name]
        cut = (now // r['bucket'] + 1) * r['bucket']
        since = 0 if st.get(f'ready_from:{name}') or since <= 0 else since // r['bucket'] * r['bucket']
        ch(f'DROP VIEW IF EXISTS {name}_mv')
        if since:
            ch(f'ALTER TABLE {name} DELETE WHERE ts >= toDateTime({since})', timeout=3600, settings={'mutations_sync': 2})
        else:
            ch(f'TRUNCATE TABLE {name}')
        ch(f'CREATE MATERIALIZED VIEW {name}_mv TO {name} AS ' + _select(r, f'ts >= toDateTime({cut})'))
        for k, v in (('cutover', cut), ('ready_from', cut), ('since', since), ('late', 0)):
            _set(f'{k}:{name}', v)
        log(f"rollups: {name}: {why[name]}, made again; "
            + (f"records since {time.strftime('%Y-%m-%d %H:%M', time.gmtime(since))} UTC are summed again" if since else 'its history is filled again'))
    return _get_state()


def _wait(until, stop):
    """sleep until the unix time `until`; False when `stop` was set meanwhile"""
    while time.time() < until:
        if stop and stop.wait(10):
            return False
        if not stop:
            time.sleep(10)
    return not (stop and stop.is_set())


def backfill(log=print, settle=600, stop=None, late=LATE):
    """Fill the rollups with the records from before their cutover, newest day first (the API uses each day as soon as
    it is in). Tables with the same cutover are filled together, the earliest first: the 5-minute ones do not wait
    for the hourly ones. Waits `settle` seconds after a cutover first: records of the last minutes before it may
    still arrive (exporters send flows a little late), and they must not be missed. The few that come later still
    are taken in by _late() (late=None: not, for checks in a scratch DB that gets no new records)."""
    st = _get_state()
    todo = {name: st[f'ready_from:{name}'] for name in ROLLUPS if st.get(f'ready_from:{name}', 0) > 0}
    mutations_checked = False
    for cut in sorted({st[f'cutover:{name}'] for name in todo}):
        if not NOWAIT and not _wait(cut + settle, stop):
            return
        # the records' days may still be changing (an upgrade from before 1.3.1 raises them with an asynchronous
        # mutation): the rollups take the days over, so they wait for it (or they could expire before their records)
        for _ in range(0 if mutations_checked else 720):
            if not int(ch("SELECT count() AS n FROM system.mutations WHERE database = currentDatabase() AND table = 'flows' AND NOT is_done", fmt='JSON')[0]['n']):
                break
            if not _wait(time.time() + 10, stop):
                return
        mutations_checked = True
        if not _fill({name: v for name, v in todo.items() if st[f'cutover:{name}'] == cut}, log, stop,
                     {name: st.get(f'since:{name}', 0) for name in todo}):
            return
    if late is not None:
        _late(log, stop, late)


def _late(log, stop, late):
    """A record that ends before a table's cutover but reaches the collector after its history was filled is in
    neither (the view takes only records from the cutover on): seen once on 2026-10-08, a record 20 minutes late.
    `late` seconds after the cutover the buckets of the last `late` seconds before it are summed up again when they
    differ from the records. Once per table — installs that filled their history before 1.7.1 get it at the next
    start."""
    st = _get_state()
    for cut in sorted({st[f'cutover:{name}'] for name in ROLLUPS if not st.get(f'late:{name}')}):
        if not _wait(cut + late, stop):
            return
        for name in ROLLUPS:
            if st[f'cutover:{name}'] != cut or st.get(f'late:{name}'):
                continue
            # (2.13.0) whole buckets of the table's own size: a day tier summed 2 hours again into its day — the rest of
            # that day would have been lost (2 hours are whole buckets of every 5-minute and hourly table)
            B = ROLLUPS[name]['bucket']
            span = -(-late // B) * B
            part = f'ts >= toDateTime({cut - span}) AND ts < toDateTime({cut})'
            n = int(ch(f'SELECT count() AS n FROM flows WHERE {part}', fmt='JSON')[0]['n'])
            have = int(ch(f'SELECT sum(flows) AS n FROM {name} WHERE {part}', fmt='JSON')[0]['n'])
            if n != have:
                ch(f'ALTER TABLE {name} DELETE WHERE {part}', timeout=3600, settings={'mutations_sync': 2})
                ch(f'INSERT INTO {name} ' + _select(ROLLUPS[name], part), timeout=3600,
                   settings={'max_threads': 2, 'max_bytes_before_external_group_by': 200_000_000})
                log(f'rollups: {name}: {n - have:,} records that came after the history was filled added')
            _set(f'late:{name}', 1)


def _fill(ready, log, stop, since=None):
    """backfill() of the tables in `ready` (name -> complete from) down to the oldest record, or (2.0.0) to `since`
    (name -> unix time, _relink: the table holds what is before it); False when stopped"""
    since = {name: t for name, t in (since or {}).items() if name in ready and t}
    oldest = ch("SELECT toUnixTimestamp(min(ts)) AS t, count() AS n FROM flows WHERE ts < toDateTime({c:UInt32})", {'c': max(ready.values())}, fmt='JSON')
    if not oldest or not int(oldest[0]['n']):
        for name in ready:
            _set(f'ready_from:{name}', 0)
        log(f"rollups: {', '.join(ready)}: no older records, complete")
        return True
    # a backfill INSERT of a stopped collector goes on inside ClickHouse: stop it before its day is cleared and redone
    for name in ready:
        ch(f"KILL QUERY WHERE current_database = currentDatabase() AND query LIKE 'INSERT INTO {name} SELECT%' SYNC")
    first, t0, n = int(oldest[0]['t']) // 86400 * 86400, time.time(), 0
    if len(since) == len(ready):
        first = max(first, min(since.values()) // 86400 * 86400)
    hi, fresh = max(ready.values()), set(ready)

    def day(name, lo, hi):
        """one day (lo..hi) of one table; False when stopped"""
        if stop and stop.is_set():       # still waiting for a worker when the collector stopped
            return False
        at, hole = ready[name], lo <= since.get(name, 0)
        lo = max(lo, since.get(name, 0))
        if name in fresh:                # the first day of this run: a stop in the middle of it may have left part of it
            fresh.discard(name)
            part = f'ts >= toDateTime({lo}) AND ts < toDateTime({min(hi, at)})'
            if int(ch(f'SELECT count() AS n FROM {name} WHERE {part}', fmt='JSON')[0]['n']):
                ch(f'ALTER TABLE {name} DELETE WHERE {part}', timeout=3600, settings={'mutations_sync': 2})
        # an hourly table holds many more keys (outside addresses, hosts x services): a day of a busy network in one
        # query needed ~3 GiB (seen with 2,400 records/s on 8 GB of RAM: refused, tried again every minute) —
        # it is filled an hour at a time, newest first, and its progress kept after each
        step = 86400 if ROLLUPS[name]['bucket'] < 3600 else ROLLUPS[name]['bucket']
        end = min(hi, at)
        up = ROLLUPS[name].get('from')
        while end > lo:
            beg = max(lo, (end - 1) // step * step)
            part = f'ts >= toDateTime({beg}) AND ts < toDateTime({end})'
            ch(f'INSERT INTO {name} ' + (_select_up(ROLLUPS[name], up, part) if up else _select(ROLLUPS[name], part)), timeout=3600,
               settings={'max_threads': 2, 'max_bytes_before_external_group_by': 200_000_000})
            _set(f'ready_from:{name}', beg)
            end = beg
            if stop and stop.is_set():
                return False
        if hole:
            # (2.12.9) the hole of a remade table is summed: it is complete now, not when the slowest table of its cutover
            # is (an upgrade from 1.x on 8.9 G records: new tables filled 48 days while every page read the records)
            _set(f'ready_from:{name}', 0)
            _set(f'since:{name}', 0)
        return True

    # (1.17.0) several tables at a time: a table's INSERT keeps ~1.3 cores busy whatever max_threads says, so on a
    # server with cores to spare a release that adds or rebuilds tables fills them in half the time or less (14 tables,
    # an hour of 8 M records on 6 vCPU: 35 s one at a time, 21 s two, 17 s three; ~0.4 GiB each). Reading each hour
    # once for all the tables (a Null table with a view per rollup) was tried: no faster than this, twice the memory —
    # the time goes into summing up, not into reading.
    with concurrent.futures.ThreadPoolExecutor(FILL_WORKERS) as pool:
        while hi > first:
            lo = max(first, (hi - 1) // 86400 * 86400)      # a day boundary is a boundary of every bucket
            names = sorted((name for name, at in ready.items() if at > lo and since.get(name, 0) < hi), key=lambda name: -ROLLUPS[name]['bucket'])
            # (03.12) the tables summed from a finer one after it: that one's day first
            later = [n for n in names if ROLLUPS[n].get('from') in names]
            done = [f.result() for f in [pool.submit(day, name, lo, hi) for name in names if name not in later]]
            if all(done) and later:
                done += [f.result() for f in [pool.submit(day, name, lo, hi) for name in later]]
            hi, n = lo, n + 1
            if not all(done) or (stop and stop.is_set()):
                return False
    for name in ready:
        _set(f'ready_from:{name}', 0)
        if name in since:
            _set(f'since:{name}', 0)
    log(f"rollups: {', '.join(ready)}: history filled ({n} days, {time.time() - t0:.0f} s)")
    return True


_PRIVATE = ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', 'fc00::/7', 'fe80::/10', '::1/128')
REORIENT_TMP = 'flows_reorient'


def reorient_internal(log=print, stop=None, settle=600):
    """Records between inside hosts stored before 1.7.0 run source -> destination; since 1.7.0 int_* is the client
    and ext_* the server (common.server_is_src). The stored server answers are turned round once: int/ext swapped,
    dir 'internal_back', the L7 protocol and service from the server's port. Everything received from the hour after
    the upgrade on is new already; that hour boundary (+ `settle` for late exports) is waited for, so no old record
    arrives after it. Steps are recorded in agg_state: a restart goes on where it stopped. Then the per-hour usage and
    the rollups are summed again for the inside traffic of that period. -> False when stopped."""
    st = _get_state()
    if st.get('reorient:done'):
        return True
    cond = f"dir = 'internal' AND {server_is_src_sql()}"
    t2 = st.get('reorient:t2')
    if not t2:
        if not int(ch(f"SELECT count() AS n FROM flows WHERE {cond}", fmt='JSON')[0]['n']):
            _set('reorient:done', 1)
            return True
        t2 = (int(time.time()) // 3600 + 1) * 3600
        _set('reorient:t2', t2)
    log(f"inside traffic: turning stored server answers round (client -> server) at {time.strftime('%H:%M', time.gmtime(t2 + settle))} UTC")
    if not _wait(t2 + settle, stop):
        return False
    phase, sync = st.get('reorient:phase', 0), {'mutations_sync': 2}
    old = f'ts < toDateTime({t2}) AND {cond}'
    if phase < 1:
        new_ext = 'int_ip'
        private = f"arrayExists(n -> isIPAddressInRange({new_ext}, n), [{', '.join(repr(n) for n in _PRIVATE)}])"
        ps = port_service_sql('proto', 'int_port')
        ch(f'DROP TABLE IF EXISTS {REORIENT_TMP}')
        ch(f'CREATE TABLE {REORIENT_TMP} AS flows')
        ch(f"""INSERT INTO {REORIENT_TMP} SELECT * REPLACE (ext_ip AS int_ip, int_ip AS ext_ip, ext_port AS int_port, int_port AS ext_port,
                CAST('internal_back' AS {DIR}) AS dir, {classify_l7_sql('proto', 'int_port')} AS l7,
                if({ps} != '', {ps}, if({private}, 'Local network', service)) AS service)
            FROM flows WHERE {old}""", timeout=3600)
        _set('reorient:phase', 1)
    if phase < 2:
        ch(f'ALTER TABLE flows DELETE WHERE {old}', timeout=3600, settings=sync)
        _set('reorient:phase', 2)
    if phase < 3:
        key = 'cityHash64(ts, ts_start, exporter, int_ip, ext_ip, int_port, ext_port, proto, bytes, packets)'
        if phase == 2:           # stopped while moving them back: what arrived of it is removed first
            ch(f"ALTER TABLE flows DELETE WHERE ts < toDateTime({t2}) AND dir = 'internal_back' AND {key} IN (SELECT {key} FROM {REORIENT_TMP})",
               timeout=3600, settings=sync)
        ch(f'INSERT INTO flows SELECT * FROM {REORIENT_TMP}', timeout=3600)
        _set('reorient:phase', 3)
    if phase < 4:
        inside = "dir IN ('internal', 'internal_back')"
        first = int(ch("SELECT toUnixTimestamp(min(ts)) AS t FROM flows", fmt='JSON')[0]['t'])
        st = _get_state()
        for name, r in ROLLUPS.items():
            if f'ready_from:{name}' not in st:
                continue
            B = r['bucket']
            a = max(first // B * B, st[f'ready_from:{name}'])     # what the table holds (the rest: backfill)
            if a >= t2:
                continue
            part = f'ts >= toDateTime({a}) AND ts < toDateTime({t2})'
            ch(f'ALTER TABLE {name} DELETE WHERE {part} AND {inside}', timeout=3600, settings=sync)
            ch(f'INSERT INTO {name} ' + _select(r, f'{part} AND {inside}'), timeout=3600)
        _set('reorient:phase', 4)
    ch(f'DROP TABLE IF EXISTS {REORIENT_TMP}')
    n = int(ch(f"SELECT count() AS n FROM flows WHERE ts < toDateTime({t2}) AND dir = 'internal_back'", fmt='JSON')[0]['n'])
    _set('reorient:done', 1)
    log(f'inside traffic: {n:,} stored server answers turned round (client -> server)')
    return True


def raise_keep_days(days, since=None):
    """A new license keeps the stored records longer: the rollups too (never shortened). `since`: only the buckets
    from then on (common.flows_keep_days)."""
    recent = f' AND ts >= toDateTime({int(since) // CUT * CUT})' if since else ''
    for name in ROLLUPS:
        if int(ch(f'SELECT count() AS n FROM {name} WHERE keep_days < {int(days)}{recent}', fmt='JSON')[0]['n']):
            ch(f'ALTER TABLE {name} UPDATE keep_days = {int(days)} WHERE keep_days < {int(days)}{recent}')


_cache = {'t': 0, 'st': {}}
_lock = threading.Lock()


# (1.8.3) the user renamed ports: the L7 protocol is a key of these rollups
L7_TABLES = [n for n, r in ROLLUPS.items() if any(k[0] == 'l7' for k in r['keys'])]


def relabel_records(names):
    """{(proto, port): l7}: the stored records of those ports get these L7 names (the rollups follow later)."""
    if not names:
        return
    # (2.13.0) by the server's port, as the collector names them (an inside server's internet sessions: int_port)
    sp = l7_port_sql()
    arms = ', '.join(f"(proto, {sp}) = ({int(p)}, {int(n)}), '{sql_str(v)}'" for (p, n), v in sorted(names.items()))
    keys = ', '.join(f'({int(p)}, {int(n)})' for p, n in sorted(names))
    ch(f"ALTER TABLE flows UPDATE l7 = multiIf({arms}, l7) WHERE (proto, {sp}) IN ({keys})", timeout=3600,
       settings={'mutations_sync': 2})


def relabel_rollups(protos, labels, until, at=None, log=print, stop=None):
    """Sum the rollup buckets before `until` (a full hour) that hold these L7 names (old and new) again from the
    records, newest day first — a day per DELETE, an hour per INSERT (bounded memory). -> where it stopped (unix s,
    to go on from), 0 when done. Buckets older than the records keep their names."""
    if not protos or not labels:        # nothing to sum again (an empty IN () is an SQL error)
        return 0
    old = ch("SELECT toUnixTimestamp(min(ts)) AS t, count() AS n FROM flows", fmt='JSON')
    if not old or not int(old[0]['n']):
        return 0
    # from the first whole hour that still has records: the totals of older hours are all that is left of them
    first = -(-int(old[0]['t']) // 3600) * 3600
    l7 = f"l7 IN ({', '.join(chr(39) + sql_str(x) + chr(39) for x in sorted(labels))})"
    # (2.12.9) agg_dscp_svc and agg_app key l7 without proto: the protocol only where the table has it (before: «Missing
    # columns: 'proto'» every minute, after the same day of the tables before them was summed again)
    with_proto = f"proto IN ({', '.join(str(int(p)) for p in sorted(protos))}) AND {l7}"
    cond_of = {name: with_proto if 'proto' in COLUMNS[name] else l7 for name in L7_TABLES}
    hi = min(until, at) if at else until
    while hi > first:
        if stop and stop.is_set():
            return hi
        lo = max(first, (hi - 1) // 86400 * 86400)
        for name in L7_TABLES:
            cond = cond_of[name]
            ch(f'ALTER TABLE {name} DELETE WHERE ts >= toDateTime({lo}) AND ts < toDateTime({hi}) AND {cond}', timeout=3600,
               settings={'mutations_sync': 2})
            for h in range(lo, hi, 3600):
                ch(f'INSERT INTO {name} ' + _select(ROLLUPS[name], f'ts >= toDateTime({h}) AND ts < toDateTime({min(h + 3600, hi)}) AND {cond}'),
                   timeout=3600, settings={'max_threads': 2, 'max_bytes_before_external_group_by': 200_000_000})
        hi = lo
    return 0


def ready_from(name=None):
    """From when on (unix time, a bucket boundary) rollup `name` is complete (no name: all of them); None = not in
    use. Re-read every 30 s."""
    with _lock:
        if time.time() - _cache['t'] > 30:
            _cache['st'], _cache['t'] = _get_state(), time.time()
        st = _cache['st']
    if st.get('version') != VERSION:
        return None
    # no name: today's rollups (the cubes fill their own history longer and are asked by name)
    got = [st.get(f'ready_from:{n}') for n in ([name] if name else [n for n in ROLLUPS if not ROLLUPS[n].get('cube')])]
    return None if None in got else max(got)


# smallest first; a table added later goes after those that hold the same columns, so their queries stay where they are
# (1.17.0) the QoS tables (built since 1.16.0 but never read) and the per-port tables go last: they hold columns no
# other table has, and only queries that need those land on them
PREFER = ['agg_geo', 'agg_traffic', 'agg_ports', 'agg_iface', 'agg_host', 'agg_host_svc', 'agg_iface_host', 'agg_ext', 'agg_iface_ext', 'agg_conv',
          'agg_dscp', 'agg_dscp_svc', 'agg_port_host', 'agg_port_peer', 'agg_app', 'agg_app_host', 'agg_conv_port']
RAW_EXPR = {'has_ll': 'lat != 0', 'peer_ip': "if(dir IN ('internal', 'internal_back'), ext_ip, '')",
            'out_ip': "if(dir IN ('up', 'down'), ext_ip, '')"}       # rollup key columns that are expressions over the records
_TYPES = {c: t for r in ROLLUPS.values() for c, t, *_ in r['keys'] + r['attrs']}


# (1.17.0) a chosen host's sessions as the server, turned round to it (api.host_view): each column of the turned row
# from the column of the record (None: '' — the address beyond the internet edge, never in an inside session)
# (2.13.0, Yegor 02.12) the ports are not turned: ext_port stays the session's service port (api.host_view) — a server's Ports
# show what it serves, and they come from agg_conv_port like any other port (before: its clients' source ports, from the records)
TURN = {'int_ip': 'ext_ip', 'ext_ip': 'int_ip', 'peer_ip': 'int_ip', 'out_ip': None}


# (storage v3 prototype) FT_CUBES=1: queries read the cubes (cubes.py) built next to the rollups (Lab v3proto); the
# rollups' own tables stay for what reads them directly. Off by default — nothing changes for a real install.
# FT_CUBES=1: the cubes answer every query; FT_CUBES=2 (hybrid, 02.12): today's narrow rollups first (small, fast for a
# plain page), the cubes only where a query would read the records (a filter no rollup holds, QoS × country, Geo × port…)
CUBES = os.environ.get('FT_CUBES', '2')         # (2.13.0) the hybrid by default; FT_CUBES=0 turns the cubes off
CUBES = '' if CUBES in ('', '0') else CUBES
_cubes_ready = [0.0, {}]


def cubes_ready():
    """{cube table: unix time from which it holds every record} — the rollups' own state (ready_from), cubes not ready yet
    left out (their period goes to today's rollups or the records)"""
    out = {}
    for name, r in ROLLUPS.items():
        if r.get('cube'):
            rf = ready_from(name)
            if rf is not None:
                out[name] = rf
    return out


def _site_map():
    """{device: site id} for records stored without a site of their own (the prototype's base): every named site's devices"""
    import common
    return {d: x['id'] for x in common.named_sites() for d in (x.get('devices') or [])}


def source(cols, t0, t1, flt_cols, use=True, step=None, table='flows', turn=None, rollups_only=False):
    """FROM-expression for a query over [t0, t1) (t1 None = up to now) that groups by or shows `cols` (a rollup's
    attributes only through any()) and filters on `flt_cols`; `step`: a time series' step (a rollup only when its
    bucket divides it). -> (sql, rollup name or None). Rows have ts, exporter, dir, `cols`, the filter columns,
    bytes, packets and flows (records), so a query sums `flows` instead of count(). The period is inside; the
    filters stay with the caller. `table`: what the records are read from (api.host_view for a chosen host);
    `turn`: then its condition for a record to be turned, so the rollups can answer too (see _turned)."""
    if turn and use and table != 'flows':
        got = _turned(cols, t0, t1, flt_cols, step, turn, rollups_only)
        if got:
            return got
    # rollups_only: the question «can today's rollups answer at this step?» (api_series picks hourly points from it — the
    # hybrid's 5-minute cube must not make a day of a host chart 5-minute points from a wide table: Lab #298)
    if CUBES and use and table == 'flows' and not rollups_only:      # (storage v3 prototype) the cubes answer instead of the per-page rollups
        import cubes
        if CUBES != '2':
            return cubes.source(cols, t0, t1, flt_cols, step=step, ready=cubes_ready(), site_map=_site_map(), now=time.time())   # this module's clock (tests freeze it)
        sql, name = _rollup_source(cols, t0, t1, flt_cols, step)
        if name:
            return sql, name
        got = cubes.source(cols, t0, t1, flt_cols, step=step, ready=cubes_ready(), site_map=_site_map(), now=time.time())
        return got if got[1] else (sql, name)
    return _rollup_source(cols, t0, t1, flt_cols, step, use, table)


def _rollup_source(cols, t0, t1, flt_cols, step, use=True, table='flows'):
    """today's rollups (PREFER) with the records at the edges, or the records alone (name None)"""
    cols = list(dict.fromkeys(list(cols) + [c for c in flt_cols]))
    rcols = ', '.join(['ts', 'exporter', 'dir'] + [f'{RAW_EXPR[c]} AS {c}' if c in RAW_EXPR else c for c in cols if c not in ('exporter', 'dir')])
    raw = lambda cond: f"SELECT {rcols}, bytes, packets, toUInt64(1) AS flows FROM {table} WHERE {cond}"   # noqa: E731
    end = f' AND ts < toDateTime({int(t1)})' if t1 else ''
    whole = '(' + raw(f'ts >= toDateTime({int(t0)}){end}') + ')'
    if not use or table != 'flows':      # (1.16.2) a chosen host's turned records (api.host_view) are not in any rollup
        return whole, None
    need = set(flt_cols) | {'exporter', 'dir'}
    name = next((n for n in PREFER if set(cols) <= COLUMNS[n] | ATTRS[n] and need <= COLUMNS[n]
                 and not (step and step % ROLLUPS[n]['bucket'])), None)
    rf = ready_from(name) if name else None
    if rf is None:
        return whole, None
    B = ROLLUPS[name]['bucket']
    a = max(-(-int(t0) // B) * B, rf)                         # first whole bucket the rollup holds
    # end of the last whole bucket; (1.17.0) a period that ends now takes the current bucket too: the view adds every
    # record to it as it is written, so it holds exactly the records of it so far
    b = int(t1) // B * B if t1 else -(-int(time.time()) // B) * B
    if b - a < B:
        return whole, None
    # the rollup's columns as plain types (SimpleAggregateFunction(...) would not unite with the records' columns)
    acols = ', '.join(['ts', 'exporter', 'dir'] + [f"CAST({c}, '{_TYPES[c]}') AS {c}" for c in cols if c not in ('exporter', 'dir')])
    parts = [f"SELECT {acols}, toUInt64(bytes) AS bytes, toUInt64(packets) AS packets, toUInt64(flows) AS flows FROM {name} "
             f"WHERE ts >= toDateTime({a}) AND ts < toDateTime({b})"]
    # (1.17.0) the records only for edges that exist: a period of whole buckets reads no records at all
    if a > int(t0):
        parts.append(raw(f'ts >= toDateTime({int(t0)}) AND ts < toDateTime({a})'))
    if not t1 or b < int(t1):
        parts.append(raw(f'ts >= toDateTime({b}){end}'))
    return '(' + ' UNION ALL '.join(parts) + ')', name


def _turned(cols, t0, t1, flt_cols, step, turn, rollups_only=False):
    """(1.17.0) api.host_view from the rollups: the sessions of the chosen hosts as they are (the caller's filter keeps
    those with a chosen int_ip) + the inside sessions in which one was the server, from a rollup that holds both ends
    (agg_conv), turned round as host_view does — its condition `turn` is over the record's own keys, so the result is
    exact. Rows have a `turned` column. None when either part has no rollup (then the records, as before)."""
    out = [c for c in dict.fromkeys(list(cols) + list(flt_cols)) if c not in ('exporter', 'dir', 'turned')]
    a_sql, a_name = source(out, t0, t1, flt_cols, True, step, rollups_only=rollups_only)
    if not a_name:
        return None
    need = lambda cs: [TURN[c] if c in TURN else c for c in cs if TURN.get(c, c)]      # noqa: E731
    b_sql, b_name = source(need(out), t0, t1, need(flt_cols) + ['int_ip', 'ext_ip'], True, step, rollups_only=rollups_only)
    if not b_name:
        return None
    flipped = f"CAST(if(dir = 'internal', 'internal_back', 'internal') AS {DIR})"
    turned = [(TURN[c] or "''") if c in TURN else c for c in out]
    a = ', '.join(['ts', 'exporter', 'dir'] + out)
    b = ', '.join(['ts', 'exporter', f'{flipped} AS dir'] + [f'{e} AS {c}' for e, c in zip(turned, out)])
    return (f'(SELECT {a}, bytes, packets, flows, toUInt8(0) AS turned FROM {a_sql} UNION ALL '
            f'SELECT {b}, bytes, packets, flows, toUInt8(1) AS turned FROM (SELECT * FROM {b_sql} WHERE {turn}))'), f'{a_name}+{b_name}'
