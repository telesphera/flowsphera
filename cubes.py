"""(storage v3 prototype) Cubes instead of per-page rollups.

A cube holds every filter dimension of its level, so a page with any filter of that level is answered from it; a query
takes the smallest cube that holds its columns and filters. Each cube is kept in time tiers (5 minutes, an hour, a day):
the finest tier is fed from the records, each coarser one from the tier below it (in the product by cascading
materialized views, here by INSERT … SELECT), and a period is read from whole days, then whole hours, then 5-minute
buckets — so a 30-day page reads ~30 rows per key instead of 8,640.

The site (its stable id from sites.json, «default» for a device in no other site) is part of every cube's key, right
after the bucket: a site filter is one range of the key, and a host is (site, address) — the same private address at two
customers' sites stays two hosts. A site follows its device, so the rows do not grow. In the product the collector
stamps the site on each record when it writes it (a device moved to another site leaves its history where it was); a
rename changes no row (the name comes from sites.json).

Prototype only: `build()` makes the cubes of a database's records in another database, for measuring sizes and
queries (Lab, storage v3). Nothing here is used by the product yet.
"""

DIR = "Enum8('up' = 1, 'down' = 2, 'internal' = 3, 'transit' = 4, 'internal_back' = 5)"
LC = 'LowCardinality(String)'

# name -> keys (name, type, expression over the records), attributes (any(): the same for every record of a key),
# tiers (bucket seconds, finest first)
CUBES_TRAFFIC_KEYS = [('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'), ('service', LC, 'service'), ('l7', LC, 'l7'),
                      ('proto', 'UInt8', 'proto'), ('country', LC, 'country'), ('city', LC, 'city'), ('asn', 'UInt32', 'asn'),
                      ('as_org', LC, 'as_org'), ('app', LC, 'app'), ('dscp', 'UInt8', 'dscp'), ('dscp_out', 'UInt8', 'dscp_out')]

CUBES = {
    # Overview, Services, QoS, Geo, Through device paths, interface load, Applications — with any of these filters
    'c_traffic': {'keys': [('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'), ('service', LC, 'service'), ('l7', LC, 'l7'),
                           ('proto', 'UInt8', 'proto'), ('country', LC, 'country'), ('city', LC, 'city'), ('asn', 'UInt32', 'asn'),
                           ('as_org', LC, 'as_org'), ('app', LC, 'app'), ('dscp', 'UInt8', 'dscp'), ('dscp_out', 'UInt8', 'dscp_out')],
                  'attrs': [('lat', 'Float32'), ('lon', 'Float32')],
                  'tiers': [3600, 86400]},
    # Top hosts, a host's drawer, usage, Through device hosts, application users; a host filter on any page above
    'c_host': {'keys': [('int_ip', 'String', 'int_ip'), ('user_name', LC, 'user_name'), ('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'),
                        ('service', LC, 'service'), ('l7', LC, 'l7'), ('proto', 'UInt8', 'proto'), ('country', LC, 'country'),
                        ('city', LC, 'city'), ('asn', 'UInt32', 'asn'), ('as_org', LC, 'as_org'), ('app', LC, 'app'),
                        ('dscp', 'UInt8', 'dscp'), ('dscp_out', 'UInt8', 'dscp_out')],
               'attrs': [],
               'tiers': [3600, 86400]},
    # Ports and port filters — every dimension of c_traffic + the port: QoS / Geo / Through device under a port filter
    # (they fell to the records with the per-page rollups); the Optiplex's real data: 1/14 of the records an hour
    'c_port': {'keys': [('ext_port', 'UInt16', 'ext_port')] + [k for k in CUBES_TRAFFIC_KEYS],
               'attrs': [('lat', 'Float32'), ('lon', 'Float32')],
               'tiers': [3600, 86400]},
    # (02.12) the conversations without the port: rivers, Through device, Path analysis, top outside addresses — c_conv
    # with the port is ~2x the rows (Optiplex: agg_conv 1.1 M vs agg_conv_port 2.1 M), and those pages never ask the port
    'c_pair': {'keys': [('int_ip', 'String', 'int_ip'), ('ext_ip', 'String', 'ext_ip'), ('service', LC, 'service'),
                        ('country', LC, 'country'), ('city', LC, 'city'), ('asn', 'UInt32', 'asn'), ('as_org', LC, 'as_org'),
                        ('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'), ('nat_ip', 'String', 'nat_ip'),
                        ('dscp', 'UInt8', 'dscp'), ('dscp_out', 'UInt8', 'dscp_out')],
               'attrs': [],
               'tiers': [3600, 86400]},
    # Conversations with the port, port x host x peer, a host's inside traffic turned round under a port filter
    'c_conv': {'keys': [('int_ip', 'String', 'int_ip'), ('ext_ip', 'String', 'ext_ip'), ('ext_port', 'UInt16', 'ext_port'),
                        ('proto', 'UInt8', 'proto'), ('l7', LC, 'l7'), ('service', LC, 'service'), ('country', LC, 'country'),
                        ('city', LC, 'city'), ('asn', 'UInt32', 'asn'), ('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'),
                        ('nat_ip', 'String', 'nat_ip'), ('as_org', LC, 'as_org'), ('dscp', 'UInt8', 'dscp'), ('dscp_out', 'UInt8', 'dscp_out')],
               'attrs': [],
               'tiers': [3600, 86400]},
}

# (02.12, Lab #298/#299) no 5-minute tier in the wide cubes: it held 1/3 of the records (5.5 of 7.7 GB) and pressed on the
# page cache; short periods are answered by today's narrow 5-minute rollups (hybrid), a filtered short period by the
# hours of a cube and the records of < 1 h at each edge
TIER_NAME = {300: '5m', 3600: '1h', 86400: '1d'}


def table(cube, bucket):
    return f'{cube}_{TIER_NAME[bucket]}'


def ddl(db, cube, bucket):
    r = CUBES[cube]
    cols = [('ts', 'DateTime'), ('site', LC), ('exporter', LC), ('dir', DIR)] + [(k[0], k[1]) for k in r['keys']]
    cols += [(a[0], f'SimpleAggregateFunction(any, {a[1]})') for a in r['attrs']]
    cols += [('keep_days', 'SimpleAggregateFunction(max, UInt16)')] + [(c, 'SimpleAggregateFunction(sum, UInt64)') for c in ('bytes', 'packets', 'flows')]
    order = ', '.join(['ts', 'site', 'exporter', 'dir'] + [k[0] for k in r['keys']])
    part = 'toYYYYMMDD(ts)' if bucket < 86400 else 'toYYYYMM(ts)'
    return (f"CREATE TABLE IF NOT EXISTS {db}.{table(cube, bucket)} ({', '.join(f'{c} {t}' for c, t in cols)}) "
            f"ENGINE = AggregatingMergeTree PARTITION BY {part} ORDER BY ({order}) TTL ts + toIntervalDay(keep_days)")


def site_sql(site_map=None, own=True):
    """the site of a record: its own `site` column (stamped by the collector since 2.13), else — records from before, or
    own=False for a scratch copy without the column — the site its device is in now by `site_map` {exporter: site id}
    (a device in none is in «default»)"""
    if site_map is None:
        return 'site'
    ks, vs = list(site_map), [site_map[k] for k in site_map]
    q = lambda xs: '[' + ', '.join("'" + x.replace("'", "") + "'" for x in xs) + ']'    # noqa: E731
    by_dev = f"transform(toString(exporter), {q(ks)}, {q(vs)}, 'default')" if ks else "'default'"
    return f"if(site != '', site, {by_dev})" if own else by_dev


def select(cube, bucket, src, where, finer=None, site_map=None):
    """the rows of one tier: from the records (`finer` None) or from the tier below it (summing its sums)"""
    r = CUBES[cube]
    b = f'toStartOfInterval(ts, toIntervalSecond({bucket}))'
    names = [k[0] for k in r['keys']]
    if finer is None:
        keys = ', '.join(f'{k[2]} AS {k[0]}' for k in r['keys'])
        sums = 'max(keep_days) AS keep_days, sum(bytes) AS bytes, sum(packets) AS packets, count() AS flows'
    else:
        keys = ', '.join(names)
        sums = 'max(keep_days) AS keep_days, sum(bytes) AS bytes, sum(packets) AS packets, sum(flows) AS flows'
    attrs = ''.join(f', any({a[0]}) AS {a[0]}' for a in r['attrs'])
    sx = 'site' if finer else site_sql(site_map)
    site = 'site' if sx == 'site' else f'{sx} AS site'
    group = ', '.join([b, sx, 'exporter', 'dir'] + names)     # the expression, not the alias (prefer_column_name_to_alias)
    return f"SELECT {b} AS ts, {site}, exporter, dir, {keys}{attrs}, {sums} FROM {src} WHERE {where} GROUP BY {group}"


FINE_DAYS = 2      # (02.12, Lab #295) the 5-minute tier only for the newest days: at 5,000 rec/s five minutes hardly
# repeat a combination (c_traffic_5m: 1/2.6 of the records, the hour 1/16, the day 1/60) — it serves 6 h and 1-day
# charts; longer periods read hours and days


def build(ch, db, src_db, days, log=print, settings=None, site_map=None, fine_days=FINE_DAYS):
    """the cubes of src_db.flows in db, day by day (days: 'YYYY-MM-DD' strings) -> {table: seconds}. The finest tier
    only for the newest `fine_days` days (None = all); a coarser tier is summed from the tier below for the days that
    tier holds, from the records for the others. site_map: {exporter: site id} for records without a site (site_sql)"""
    st = dict(settings or {}, max_bytes_before_external_group_by=2_000_000_000, prefer_column_name_to_alias=1)
    took = {}
    import time
    days = sorted(days)
    for cube, r in CUBES.items():
        prev, prev_days = None, set()
        for i, bucket in enumerate(r['tiers']):
            t = table(cube, bucket)
            ch(ddl(db, cube, bucket), timeout=600)     # (#295) a CREATE waits while the big insert before it merges
            mine = days[-fine_days:] if (i == 0 and bucket < 3600 and fine_days) else days
            t0 = time.time()
            for d in mine:
                where = f"ts >= toDateTime('{d} 00:00:00') AND ts < toDateTime('{d} 00:00:00') + INTERVAL 1 DAY"
                finer = prev if d in prev_days else None
                src = f'{db}.{prev}' if finer else f'{src_db}.flows'
                ch(f'INSERT INTO {db}.{t} ' + select(cube, bucket, src, where, finer=finer, site_map=site_map), timeout=3600, settings=st)
            took[t] = round(time.time() - t0, 1)
            # (02.12, Lab #299) the router reads when a tier is whole from agg_state, not by scanning 13 tables a minute
            ch(f"INSERT INTO {db}.agg_state (k, v) SELECT 'cube:{t}', toUnixTimestamp(min(ts)) FROM {db}.{t}")
            log(f'{t}: built in {took[t]} s ({len(mine)} days)')
            prev, prev_days = t, set(mine)
    return took


# ---- the router: what a query reads (the storage v3 counterpart of rollups.source) ----

ORDER = ['c_traffic', 'c_host', 'c_port', 'c_pair', 'c_conv']     # smallest first: a query takes the first that holds it
# columns the queries use that are expressions (as in rollups): (expression over a cube's columns, the columns it needs)
EXPR = {'has_ll': ('lat != 0', ['lat']),
        'peer_ip': ("if(dir IN ('internal', 'internal_back'), ext_ip, '')", ['ext_ip']),
        'out_ip': ("if(dir IN ('up', 'down'), ext_ip, '')", ['ext_ip'])}
RAW_EXPR = {k: v[0] for k, v in EXPR.items()}
BASE = ('site', 'exporter', 'dir')
TYPES = {k[0]: k[1] for r in CUBES.values() for k in r['keys']} | {a[0]: a[1] for r in CUBES.values() for a in r['attrs']}


def _base_cols(cols):
    out = []
    for c in cols:
        out += EXPR[c][1] if c in EXPR else [c]
    return set(out) - set(BASE)


def pick(cols, flt_cols):
    """the smallest cube that shows `cols` (keys or attributes) and filters on `flt_cols` (keys only), else None"""
    show, flt = _base_cols(cols), _base_cols(flt_cols)
    for name in ORDER:
        r = CUBES[name]
        keys, attrs = {k[0] for k in r['keys']}, {a[0] for a in r['attrs']}
        if show <= keys | attrs and flt <= keys:
            return name
    return None


def plan(t0, t1, tiers, ready):
    """[(bucket or None for the records, a, b)] covering [t0, t1): whole buckets of the coarsest tier first, the edges
    from finer tiers, what is left (< the finest bucket) from the records. tiers: buckets, coarsest first; ready:
    {bucket: unix time from which that tier holds every record (None = not usable)}"""
    out = []

    def fill(a0, b0, i):
        if b0 <= a0:
            return
        if i == len(tiers):
            out.append((None, a0, b0))
            return
        B, rf = tiers[i], ready.get(tiers[i])
        if rf is None:
            return fill(a0, b0, i + 1)
        a, b = max(-(-a0 // B) * B, -(-rf // B) * B), b0 // B * B
        if b - a < B:
            return fill(a0, b0, i + 1)
        fill(a0, a, i + 1)
        out.append((B, a, b))
        fill(b, b0, i + 1)
    fill(int(t0), int(t1), 0)
    return out


def source(cols, t0, t1, flt_cols, step=None, ready=None, table='flows', site_map=None, now=None):
    """FROM-expression over [t0, t1) (t1 None = up to now) with rows: ts, site, exporter, dir, `cols`, the filter
    columns, bytes, packets, flows (records: sum it) — like rollups.source. A time series' `step` may only use tiers
    whose bucket divides it. ready: {table name: unix time from which it is complete} (missing = not built).
    -> (sql, cube name or None)"""
    import time as _t
    cols = list(dict.fromkeys(list(cols) + list(flt_cols)))
    now = int(now or _t.time())
    rest = [c for c in cols if c not in BASE]
    rcols = ', '.join(['ts', f'{site_sql(site_map)} AS site', 'exporter', 'dir'] + [f'{RAW_EXPR[c]} AS {c}' if c in RAW_EXPR else c for c in rest])
    raw = lambda a, b: (f"SELECT {rcols}, bytes, packets, toUInt64(1) AS flows FROM {table} WHERE ts >= toDateTime({a})"  # noqa: E731
                        + (f" AND ts < toDateTime({b})" if b is not None else ''))
    name = pick(cols, flt_cols) if table == 'flows' else None
    ready = ready or {}
    tiers = sorted([B for B in (CUBES[name]['tiers'] if name else []) if not step or step % B == 0], reverse=True)
    end = int(t1) if t1 else now
    if t1 is None and tiers and min(tiers) == 300 and ready.get(table_of(name, 300)) is not None:
        end = -(-now // 300) * 300          # a period ending now: the current 5 minutes are in the finest tier already
    parts = plan(int(t0), end, tiers, {B: ready.get(table_of(name, B)) for B in tiers}) if name else [(None, int(t0), end)]
    if t1 is None:                          # records stamped after the plan's end (a device clock ahead) still count
        parts.append((None, end, None))
    if all(B is None for B, _, _ in parts):
        name = None
        parts = [(None, int(t0), int(t1) if t1 else None)]
    # the cube's columns — only when a cube answers (a column no cube holds, int_port, sends the whole period to the
    # records; Lab #298: KeyError while building this list for a host's inside traffic by port)
    ccols = ', '.join(['ts', 'site', 'exporter', 'dir'] + [f"{EXPR[c][0]} AS {c}" if c in EXPR else f"CAST({c}, '{TYPES[c]}') AS {c}" for c in rest]) if name else ''
    sql = []
    for B, a, b in parts:
        if B is None:
            sql.append(raw(a, b))
        else:
            sql.append(f"SELECT {ccols}, toUInt64(bytes) AS bytes, toUInt64(packets) AS packets, toUInt64(flows) AS flows "
                       f"FROM {table_of(name, B)} WHERE ts >= toDateTime({a}) AND ts < toDateTime({b})")
    return '(' + ' UNION ALL '.join(sql) + ')', name


def table_of(cube, bucket):
    return table(cube, bucket) if cube else None
