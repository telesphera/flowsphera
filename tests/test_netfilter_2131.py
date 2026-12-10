"""(2.13.1) `net:` filters build a network expression with only the arms that can give the filter's value; the answer
must equal the full expression's for every address (named networks, interface networks from SNMP — nested and
overlapping —, /24 guesses). The SQL multiIf is evaluated here in Python arm by arm, as ClickHouse does.
Run: python -m unittest discover -s tests"""
import ipaddress
import os
import random
import re
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
os.environ.setdefault('FT_STATE_DIR', tempfile.mkdtemp())
os.environ.setdefault('FT_CONFIG_DIR', tempfile.mkdtemp())
import api  # noqa: E402

ARM = re.compile(r"isIPAddressInRange\(int_ip, \{(n[ca]\d+):String\}\), \{(n[na]\d+):String\}")


def compiled(expr, p):
    """net_expr's multiIf as a Python function of an IPv4 address (arms in order, then the guess or '')."""
    arms = [(ipaddress.ip_network(p[n]), p[v]) for n, v in ARM.findall(expr)]
    empty = expr.endswith(", '')") or expr == "''"

    def f(ip):
        a = ipaddress.ip_address(ip)
        for net, val in arms:
            if a in net:
                return val
        return '' if empty else str(ipaddress.ip_network(f'{ip}/24', strict=False))
    return f


def auto_of(nets):
    v = [{'net': str(n), 'iface': 'x', 'device': 'd', '_n': n} for n in nets]
    return sorted(v, key=lambda x: (x['_n'].version, -x['_n'].prefixlen, int(x['_n'].network_address)))


class Same(unittest.TestCase):
    def setUp(self):
        rnd = random.Random(2131)
        self.named = [{'net': '10.182.184.0/24', 'name': 'eNB-S1'}, {'net': '10.182.187.0/24', 'name': 'eNB-S1'},
                      {'net': '10.182.182.0/23', 'name': 'eNB-MikroTik'}, {'net': '10.182.0.0/16', 'name': 'Core'},
                      {'net': '172.16.5.0/24', 'name': '10.9.9.0/24'}]          # a name that looks like a network
        nets = set()
        for _ in range(400):            # interface networks: nested, overlapping, some inside named ones
            base = rnd.choice(['10.182', '10.9', '172.16', '192.168'])
            n = ipaddress.ip_network(f'{base}.{rnd.randrange(256)}.{rnd.randrange(256)}/{rnd.choice([20, 22, 24, 25, 27, 29, 30])}', strict=False)
            nets.add(n)
        self.auto = auto_of(nets)
        self.addrs = [f'{b}.{rnd.randrange(256)}.{rnd.randrange(256)}' for b in ('10.182', '10.9', '172.16', '192.168') for _ in range(700)]
        self.values = ['eNB-S1', 'eNB-MikroTik', 'Core', '10.9.9.0/24', 'nobody'] + [x['net'] for x in rnd.sample(self.auto, 60)] \
            + [str(ipaddress.ip_network(f'{a}/24', strict=False)) for a in rnd.sample(self.addrs, 40)]

    def test_restricted_equals_full_for_every_address(self):
        with mock.patch.object(api.common, 'load_networks', return_value=self.named), mock.patch.object(api, 'auto_networks', return_value=self.auto):
            pf = {}; full = compiled(api.net_expr('int_ip', pf), pf)
            want = {a: full(a) for a in self.addrs}
            for v in self.values:
                pr = {}; part = compiled(api.net_expr('int_ip', pr, v), pr)
                for a in self.addrs:
                    self.assertEqual(want[a] == v, part(a) == v, (v, a))

    def test_named_needs_no_interface_arms(self):
        with mock.patch.object(api.common, 'load_networks', return_value=self.named), mock.patch.object(api, 'auto_networks', return_value=self.auto):
            p = {}; e = api.net_expr('int_ip', p, 'eNB-S1')
        self.assertEqual(len(ARM.findall(e)), len(self.named))
        self.assertFalse(any(k.startswith('na') for k in p))

    def test_scope_net_filter_uses_it(self):
        with mock.patch.object(api.common, 'load_networks', return_value=self.named), mock.patch.object(api, 'auto_networks', return_value=self.auto):
            where, p, *_ = api.scope({'range': ['24h'], 'f': ['[{"k":"net","v":"eNB-S1"}]']})
        self.assertNotIn('{na', p['_filt']); self.assertEqual(p['_filt'].count('isIPAddressInRange'), len(self.named))


if __name__ == '__main__':
    unittest.main()
