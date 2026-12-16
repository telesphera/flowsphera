"""2.14.1 (Yegor 16.12): the Events page filtered by a site lists only the events of that site's devices — the same count as
the site's Sites widget (before: `site` was not in EVENT_FILTERS and the filter was left out: 403 against 310).
Run: python -m unittest discover -s tests"""
import os
import sys
import tempfile
import unittest
from unittest import mock

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg', exist_ok=True), os.makedirs(TMP + '/state', exist_ok=True)
open(TMP + '/cfg/exporters.json', 'w').write('{}')
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import api  # noqa: E402
import detect  # noqa: E402

T1 = 1797000000
EVS = [{'kind': 'probes', 'sev': 'info', 'exporter': '192.168.1.1', 'ip': '203.0.113.5', 'eid': 'a', 'first': '2026-12-10 10:00:00', 'last': '2026-12-10 10:00:00', 'when': '2026-12-10 10:00:00'},
       {'kind': 'probes', 'sev': 'info', 'exporter': '10.1.253.1', 'ip': '203.0.113.6', 'eid': 'b', 'first': '2026-12-10 11:00:00', 'last': '2026-12-10 11:00:00', 'when': '2026-12-10 11:00:00'},
       {'kind': 'db_recovered', 'sev': 'warn', 'exporter': '', 'ip': '', 'eid': 'c', 'first': '2026-12-10 12:00:00', 'last': '2026-12-10 12:00:00', 'when': '2026-12-10 12:00:00'}]
SITES = {'варшавський': {'name': 'Варшавський', 'devices': ['192.168.1.1']}, 'данченка': {'name': 'Данченка', 'devices': ['10.1.253.1']}}


class SiteFilter(unittest.TestCase):
    def setUp(self):
        self.patches = [mock.patch.object(api, '_alerts_now_cached', return_value=[{'kind': 'export_loss', 'sev': 'warn', 'device': '10.1.253.1', 'eid': 'live', 'when': 'last hour'}]),
                        mock.patch.object(detect, 'recent', side_effect=lambda cfg, t0, t1, meta=None: [dict(a) for a in EVS]),
                        mock.patch.object(api, 'period', return_value=(T1 - 30 * 86400, T1, False)), mock.patch.object(api.time, 'time', return_value=T1),
                        mock.patch.object(api.common, 'site_named', side_effect=lambda v, known=None: SITES.get(v.lower())),
                        mock.patch.object(api, 'known_devices', return_value={}),
                        mock.patch.object(api, 'device_ips', side_effect=lambda d: [d]),
                        mock.patch.object(api, '_acks', return_value={})]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def alerts(self, flt):
        import json
        return api.api_alerts({'range': ['30d'], 'f': [json.dumps(flt)]})

    def test_site_filter_keeps_only_its_devices_events(self):
        r = self.alerts([{'k': 'site', 'v': 'Варшавський'}])
        self.assertEqual([a['eid'] for a in r['alerts']], ['a'])
        self.assertNotIn('site', r['unfiltered'])

    def test_not_this_site(self):
        r = self.alerts([{'k': 'site', 'v': 'Варшавський', 'neg': True}])
        self.assertEqual(sorted(a['eid'] for a in r['alerts']), ['b', 'c', 'live'])

    def test_without_filter_everything(self):
        self.assertEqual(len(self.alerts([])['alerts']), 4)

    def test_a_live_alert_counts_for_its_site(self):
        # an «Export loss» of the last hour: on the Events page of its site, as in the Sites widget (both read _alerts_live)
        r = self.alerts([{'k': 'site', 'v': 'Данченка'}])
        self.assertEqual(sorted(a['eid'] for a in r['alerts']), ['b', 'live'])


if __name__ == '__main__':
    unittest.main()
