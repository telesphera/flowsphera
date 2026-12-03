"""(2.13.0) Path analysis / Sites: two devices that record the same conversation through a hub are no neighbours — a
branch whose tunnel is known (shared subnet) to face the hub, and the hub's core switch; nor two branches talking
through the hub. Found on the Sites demo (03.12): the branch LAN was drawn facing the core's server VLAN, and the
branches «linked» to each other directly. Run: python -m unittest discover -s tests"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import topology as T  # noqa: E402

HUB, CORE, B1, B2 = '10.10.0.1', '10.10.0.2', '10.11.0.1', '10.14.0.1'
CFG = {
    HUB: {'wan_ifs': [1], 'if_addrs': {'5': ['10.20.0.1/24'], '9': ['10.255.0.1/30'], '21': ['10.255.1.1/30'], '24': ['10.255.4.1/30']}},
    CORE: {'wan_ifs': [1], 'if_addrs': {'1': ['10.255.0.2/30'], '10': ['10.20.10.1/24']}},
    B1: {'wan_ifs': [1], 'if_addrs': {'2': ['10.21.0.1/24'], '5': ['10.255.1.2/30']}},
    B2: {'wan_ifs': [1], 'if_addrs': {'2': ['10.24.0.1/24'], '5': ['10.255.4.2/30']}},
}
IFS = [{'exporter': d, 'iface': i, 'out_bytes': 1000, 'in_bytes': 1000, 'up': 0, 'down': 0, 'internal': 0}
       for d, i in ((HUB, 5), (HUB, 9), (HUB, 21), (HUB, 24), (CORE, 1), (CORE, 10), (B1, 2), (B1, 5), (B2, 2), (B2, 5))]
NEAR = [{'exporter': B1, 'iface': 2, 'addr': '10.21.0.21', 'records': 90}, {'exporter': CORE, 'iface': 10, 'addr': '10.20.10.10', 'records': 90},
        {'exporter': B2, 'iface': 2, 'addr': '10.24.0.50', 'records': 90}, {'exporter': HUB, 'iface': 5, 'addr': '10.20.0.21', 'records': 90}]
# branch 1 host → the core's server and back (both ways); branch 1 host → branch 2's backup server through the hub
PAIRS = [{'a': B1, 'ai': 2, 'ao': 5, 'b': CORE, 'bi': 1, 'bo': 10, 'n': 400}, {'a': B1, 'ai': 5, 'ao': 2, 'b': CORE, 'bi': 10, 'bo': 1, 'n': 400},
         {'a': B1, 'ai': 2, 'ao': 5, 'b': B2, 'bi': 5, 'bo': 2, 'n': 300}, {'a': B1, 'ai': 5, 'ao': 2, 'b': B2, 'bi': 2, 'bo': 5, 'n': 300},
         {'a': HUB, 'ai': 21, 'ao': 9, 'b': CORE, 'bi': 1, 'bo': 10, 'n': 400}, {'a': HUB, 'ai': 21, 'ao': 24, 'b': B2, 'bi': 5, 'bo': 2, 'n': 300}]


def pairs_of(topo):
    return {frozenset((lk['a'], lk['b'])): {lk['a']: lk['a_if'], lk['b']: lk['b_if']} for lk in topo['links'] if T.INTERNET not in (lk['a'], lk['b'])}


class HubAndSpokes(unittest.TestCase):
    def test_only_the_real_links(self):
        got = pairs_of(T.build(CFG, NEAR, IFS, set(CFG), PAIRS))
        self.assertEqual(set(got), {frozenset((HUB, CORE)), frozenset((HUB, B1)), frozenset((HUB, B2))})
        self.assertEqual(got[frozenset((HUB, B1))], {HUB: 21, B1: 5})
        self.assertEqual(got[frozenset((HUB, CORE))], {HUB: 9, CORE: 1})

    def test_a_link_known_only_from_the_records_still_found(self):
        # the tunnel's addresses not configured: hub and branch 2 face each other only by the conversations they share
        cfg = {k: {**v, 'if_addrs': dict(v['if_addrs'])} for k, v in CFG.items()}
        del cfg[HUB]['if_addrs']['24'], cfg[B2]['if_addrs']['5']
        got = pairs_of(T.build(cfg, NEAR, IFS, set(cfg), PAIRS))
        self.assertEqual(got.get(frozenset((HUB, B2))), {HUB: 24, B2: 5})
        self.assertNotIn(frozenset((B1, B2)), got)


if __name__ == '__main__':
    unittest.main()
