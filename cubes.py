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
CUBES = {
    # Overview, Services, QoS, Geo, Through device paths, interface load, Applications — with any of these filters
    'c_traffic': {'keys': [('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'), ('service', LC, 'service'), ('l7', LC, 'l7'),
                           ('proto', 'UInt8', 'proto'), ('country', LC, 'country'), ('city', LC, 'city'), ('asn', 'UInt32', 'asn'),
                           ('app', LC, 'app'), ('dscp', 'UInt8', 'dscp'), ('dscp_out', 'UInt8', 'dscp_out')],
                  'attrs': [('as_org', LC), ('lat', 'Float32'), ('lon', 'Float32')],
                  'tiers': [300, 3600, 86400]},
    # Top hosts, a host's drawer, usage, Through device hosts, application users; a host filter on any page above
    'c_host': {'keys': [('int_ip', 'String', 'int_ip'), ('user_name', LC, 'user_name'), ('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'),
                        ('service', LC, 'service'), ('l7', LC, 'l7'), ('proto', 'UInt8', 'proto'), ('country', LC, 'country'),
                        ('city', LC, 'city'), ('asn', 'UInt32', 'asn'), ('app', LC, 'app'), ('dscp', 'UInt8', 'dscp'),
                        ('dscp_out', 'UInt8', 'dscp_out')],
               'attrs': [('as_org', LC)],
               'tiers': [300, 3600, 86400]},
    # Ports and port filters
    'c_port': {'keys': [('ext_port', 'UInt16', 'ext_port'), ('proto', 'UInt8', 'proto'), ('l7', LC, 'l7'), ('in_if', 'UInt32', 'in_if'),
                        ('out_if', 'UInt32', 'out_if'), ('service', LC, 'service'), ('country', LC, 'country'), ('asn', 'UInt32', 'asn')],
               'attrs': [('as_org', LC)],
               'tiers': [300, 3600, 86400]},
    # Conversations, top outside addresses, rivers, Path analysis, a host's inside traffic turned round, port x host x peer
    'c_conv': {'keys': [('int_ip', 'String', 'int_ip'), ('ext_ip', 'String', 'ext_ip'), ('ext_port', 'UInt16', 'ext_port'),
                        ('proto', 'UInt8', 'proto'), ('l7', LC, 'l7'), ('service', LC, 'service'), ('country', LC, 'country'),
                        ('city', LC, 'city'), ('asn', 'UInt32', 'asn'), ('in_if', 'UInt32', 'in_if'), ('out_if', 'UInt32', 'out_if'),
                        ('nat_ip', 'String', 'nat_ip')],
               'attrs': [('as_org', LC)],
               'tiers': [3600, 86400]},
}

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


def site_sql(site_map=None):
    """the site of a record: its own `site` column (records written by v3), or — for records from before — worked out
    from the device by `site_map` {exporter: site id} (a device in none is in «default»)"""
    if site_map is None:
        return 'site'
    if not site_map:
        return "'default'"
    ks, vs = list(site_map), [site_map[k] for k in site_map]
    q = lambda xs: '[' + ', '.join("'" + x.replace("'", "") + "'" for x in xs) + ']'    # noqa: E731
    return f"transform(toString(exporter), {q(ks)}, {q(vs)}, 'default')"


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


def build(ch, db, src_db, days, log=print, settings=None, site_map=None):
    """the cubes of src_db.flows in db, day by day (days: 'YYYY-MM-DD' strings, any order) -> {table: seconds}.
    site_map: {exporter: site id} for records without a site of their own (see site_sql)"""
    st = dict(settings or {}, max_bytes_before_external_group_by=2_000_000_000, prefer_column_name_to_alias=1)
    took = {}
    import time
    for cube, r in CUBES.items():
        prev = None
        for bucket in r['tiers']:
            t = table(cube, bucket)
            ch(ddl(db, cube, bucket))
            t0 = time.time()
            for d in sorted(days):
                where = f"ts >= toDateTime('{d} 00:00:00') AND ts < toDateTime('{d} 00:00:00') + INTERVAL 1 DAY"
                src = f'{src_db}.flows' if prev is None else f'{db}.{prev}'
                ch(f'INSERT INTO {db}.{t} ' + select(cube, bucket, src, where, finer=prev, site_map=site_map), timeout=3600, settings=st)
            took[t] = round(time.time() - t0, 1)
            log(f'{t}: built in {took[t]} s')
            prev = t
    return took
