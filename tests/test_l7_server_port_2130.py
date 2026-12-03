"""(2.13.0, Yegor 03.12) An internet session's protocol (L7) is named by the SERVER's port, on whichever side it is.
An inside server reached from the internet (a published site, a VIP, the device's own SSL-VPN or SSH) has the outside
client's random source port as ext_port: its sessions were «TCP other» (the Optiplex: 99.9 % of 13 GiB a week). The
ports themselves stay as recorded (int_* = the inside host, ext_* = the outside one).
Run: python -m unittest discover -s tests"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
os.environ.setdefault('FT_STATE_DIR', tempfile.mkdtemp())
os.environ.setdefault('FT_CONFIG_DIR', tempfile.mkdtemp())
os.environ['FT_GEOIP_DIR'] = tempfile.mkdtemp()          # no GeoIP needed here
import collector as C  # noqa: E402
import common  # noqa: E402
import rollups  # noqa: E402

SRV, PEER, LAN2 = '10.20.0.5', '198.51.100.7', '10.20.0.9'
WAN, LAN = 2, 7


def rec(src, dst, sport, dport, in_if, out_if, proto=6):
    # (src, dst, bytes, packets, proto, sport, dport, in_if, out_if, obs, nat_src, nat_sport, nat_dst, nat_dport, start, end, app_tag, rate)
    return (src, dst, 1000, 2, proto, sport, dport, in_if, out_if, 0, '0.0.0.0', 0, '0.0.0.0', 0, 1_700_000_000, 1_700_000_001, 0, 1)


class ServerPortNamesTheProtocol(unittest.TestCase):
    def setUp(self):
        self.c = C.Collector(accounting=False, rate_limit=False)
        self.e = C.Exporter('192.0.2.1', {'wan_ifs': [WAN]})

    def row(self, f):
        self.c.buf = []
        self.c.store(self.e, f)
        r = self.c.buf[0]
        return r['dir'], r['int_port'], r['ext_port'], r['l7'], r['service']

    def test_a_client_from_the_internet_to_an_inside_https_server(self):
        dr, ip, ep, l7, _ = self.row(rec(PEER, SRV, 50123, 443, WAN, LAN))
        self.assertEqual((dr, ip, ep, l7), ('down', 443, 50123, 'HTTPS'))      # the ports as recorded, the protocol HTTPS

    def test_the_inside_servers_answer(self):
        dr, ip, ep, l7, _ = self.row(rec(SRV, PEER, 22, 50123, LAN, WAN))
        self.assertEqual((dr, ip, ep, l7), ('up', 22, 50123, 'SSH'))

    def test_a_named_port_gives_its_service_too(self):
        dr, ip, ep, l7, svc = self.row(rec(PEER, SRV, 40001, 51820, WAN, LAN, proto=17))
        self.assertEqual((l7, svc), ('WireGuard', 'VPN WireGuard'))

    def test_an_inside_client_unchanged(self):
        self.assertEqual(self.row(rec(SRV, PEER, 50123, 443, LAN, WAN))[:4], ('up', 50123, 443, 'HTTPS'))
        self.assertEqual(self.row(rec(PEER, SRV, 443, 50123, WAN, LAN))[:4], ('down', 50123, 443, 'HTTPS'))

    def test_two_unknown_high_ports_unchanged(self):
        self.assertEqual(self.row(rec(SRV, PEER, 40000, 45000, LAN, WAN))[3], 'TCP other')

    def test_inside_traffic_unchanged(self):
        # between inside hosts ext_* is the server already (the client's packets: 'internal')
        dr, ip, ep, l7, _ = self.row(rec(LAN2, SRV, 50123, 445, LAN, LAN))
        self.assertEqual((dr, ip, ep, l7), ('internal', 50123, 445, 'SMB'))


class RenamedPortsFollowTheServerPort(unittest.TestCase):
    def test_relabel_matches_the_server_port(self):
        seen = []
        old = rollups.ch
        rollups.ch = lambda q, **kw: seen.append(q)
        try:
            rollups.relabel_records({(6, 4443): 'SSL-VPN'})
        finally:
            rollups.ch = old
        self.assertEqual(len(seen), 1)
        self.assertIn(f"(proto, {common.l7_port_sql()}) IN ((6, 4443))", seen[0])
        self.assertNotIn('(proto, ext_port) IN', seen[0])


if __name__ == '__main__':
    unittest.main()
