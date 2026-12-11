"""(2.13.2) Grouping BY network names each distinct address in Python (api.net_names) and hands the answers to
transform(): it must give for every address what net_expr's full multiIf gives (named networks narrowest first,
interface networks from SNMP — nested and overlapping —, /24 guesses, '' for IPv6 outside them and for junk), and the
grouping queries must no longer carry an arm per network.
Run: python -m unittest discover -s tests"""
import ipaddress
import json
import os
import random
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault('FT_STATE_DIR', tempfile.mkdtemp())
os.environ.setdefault('FT_CONFIG_DIR', tempfile.mkdtemp())
import api  # noqa: E402
from test_netfilter_2131 import ARM, auto_of  # noqa: E402


def full_sql(expr, p):
    """net_expr's multiIf as Python, IPv6 and junk included (isIPAddressInRange is false across versions)."""
    arms = [(ipaddress.ip_network(p[n]), p[v]) for n, v in ARM.findall(expr)]

    def f(ip):
        try:
            a = ipaddress.ip_address(ip)
        except ValueError:
            return ''
        for net, val in arms:
            if a.version == net.version and a in net:
                return val
        return str(ipaddress.ip_network(f'{ip}/24', strict=False)) if a.version == 4 else ''
    return f


def named_of(items):
    out = [{'net': str(ipaddress.ip_network(n, strict=False)), 'name': name, '_n': ipaddress.ip_network(n, strict=False)} for n, name in items]
    return sorted(out, key=lambda x: (x['_n'].version, -x['_n'].prefixlen, int(x['_n'].network_address)))


class Same(unittest.TestCase):
    def setUp(self):
        rnd = random.Random(2132)
        self.named = named_of([('10.182.184.0/24', 'eNB-S1'), ('10.182.187.0/24', 'eNB-S1'), ('10.182.182.0/23', 'eNB-MikroTik'),
                               ('10.182.0.0/16', 'Core'), ('172.16.5.0/24', '10.9.9.0/24'), ('10.182.184.0/24', 'Second name'),
                               ('2001:db8:1::/48', 'v6 office'), ('0.0.0.0/0', 'Everything')])
        nets = set()
        for _ in range(1000):
            base = rnd.choice(['10.182', '10.9', '172.16', '192.168'])
            nets.add(ipaddress.ip_network(f'{base}.{rnd.randrange(256)}.{rnd.randrange(256)}/{rnd.choice([8, 16, 20, 22, 24, 25, 27, 29, 30, 31])}', strict=False))
        nets |= {ipaddress.ip_network('2001:db8:1:5::/64'), ipaddress.ip_network('2001:db8:2::/56')}
        self.auto = auto_of(nets)
        self.addrs = [f'{b}.{rnd.randrange(256)}.{rnd.randrange(256)}' for b in ('10.182', '10.9', '172.16', '192.168', '8.8') for _ in range(800)]
        self.addrs += ['2001:db8:1:5::7', '2001:db8:2:10::1', '2001:db8:9::1', 'fe80::1', '', 'not an address', '0.0.0.0', '255.255.255.255']

    def check(self, named, auto):
        with mock.patch.object(api.common, 'load_networks', return_value=named), mock.patch.object(api, 'auto_networks', return_value=auto):
            p = {}
            full = full_sql(api.net_expr('int_ip', p), p)
            got = api.net_names(self.addrs)
        for a, g in zip(self.addrs, got):
            self.assertEqual(g, full(a), a)

    def test_same_as_multiif(self):
        self.check(self.named, self.auto)

    def test_without_the_catch_all_and_without_interfaces(self):
        self.check([x for x in self.named if x['name'] != 'Everything'], self.auto)
        self.check([x for x in self.named if x['name'] != 'Everything'], [])
        self.check([], [])

    def test_first_of_two_names_wins(self):
        with mock.patch.object(api.common, 'load_networks', return_value=self.named), mock.patch.object(api, 'auto_networks', return_value=[]):
            self.assertEqual(api.net_names(['10.182.184.9']), ['eNB-S1'])


class Queries(unittest.TestCase):
    """The grouping queries: the addresses named once; net_expr's arms only in the branch for an address that arrived
    after the names were worked out (if() evaluates it for those records alone)."""

    def arms_only_as_fallback(self, s):
        self.assertIn('transform(', s)
        self.assertNotIn('has({nmk', s)              # a scan of the list for every record (Lab #396)
        self.assertEqual(s.count('multiIf(isIPAddressInRange'), s.count("multiIf(transform(toString("), s)

    def run_api(self, fn, q, distinct):
        seen = []

        def fake(query, params=None, **kw):
            seen.append(query)
            if 'SELECT DISTINCT a FROM' in query:
                return [{'a': a} for a in distinct]
            if kw.get('raw'):
                return json.dumps({'data': [], 'totals': {}})
            if query.startswith('SELECT sum(bytes) AS b FROM'):
                return [{'b': 0}]
            return []
        auto = auto_of({ipaddress.ip_network(f'10.{i // 256}.{i % 256}.0/24') for i in range(981)})
        with mock.patch.object(api, 'ch', side_effect=fake), mock.patch.object(api.common, 'load_networks', return_value=[]), \
                mock.patch.object(api, 'auto_networks', return_value=auto):
            fn(q)
        return seen

    def test_top_networks(self):
        for t in ('internet', 'internal'):
            seen = self.run_api(api.api_top, {'range': ['24h'], 'dim': ['net'], 't': [t]}, ['10.0.1.5', '10.0.2.6'])
            main = [s for s in seen if 'transform(' in s]
            self.assertTrue(main, t)
            for s in main:
                self.arms_only_as_fallback(s)

    def test_series_by_network(self):
        seen = self.run_api(api.api_series, {'range': ['24h'], 'by': ['net']}, ['10.0.1.5'])
        main = [s for s in seen if 'transform(' in s]
        self.assertTrue(main)
        for s in main:
            self.arms_only_as_fallback(s)

    def test_too_many_addresses_fall_back(self):
        with mock.patch.object(api, 'NET_MAP_MAX', 1):
            seen = self.run_api(api.api_top, {'range': ['24h'], 'dim': ['net']}, ['10.0.1.5', '10.0.2.6'])
        self.assertTrue(any('multiIf(isIPAddressInRange' in s for s in seen))


class UnusedParams(unittest.TestCase):
    """(2.13.2) common.ch sends only the parameters its query names: a long list another query of the same request left
    in the shared dict went into the URL and ClickHouse refused it («Field value too long»)."""

    def test_unused_list_not_sent(self):
        sent = []

        class R:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b'{"data": [{"x": 1}]}'
        with mock.patch.object(api.common.urllib.request, 'urlopen', side_effect=lambda req, timeout=0: sent.append(req) or R()):
            api.common.ch('SELECT {x:UInt8} AS x', {'x': 1, 'nmk': ['10.0.%d.%d' % (i // 256, i % 256) for i in range(60000)]}, fmt='JSON')
        self.assertIn('param_x=1', sent[0].full_url)
        self.assertNotIn('param_nmk', sent[0].full_url)
        self.assertLess(len(sent[0].full_url), 4096)


if __name__ == '__main__':
    unittest.main()
