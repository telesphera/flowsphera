"""2.14.0: «Edition limit reached» only while a limit applies — after Pro (or the trial) is switched on, the last hour's
Community drops must not fail the alerts (Pro's rps is None).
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

COL = {'socket_drops': 0, 'queue_drops': 0, 'packets': 100, 'workers': 2, 'license_drops': 1234, 'dropped_rows': 0}
OFF = {k: {'on': False, 'sev': 'warn'} for k in ('sustained_upload', 'new_country', 'burst')}


def run(rps, status='active'):
    ed = {'name': 'pro' if rps is None else 'community', 'status': status, 'rps': rps, 'retention_days': 30,
          'license': {'days_left': 99} if rps is None else None, 'message': ''}
    with mock.patch.object(api, 'ch', return_value=[]), mock.patch.object(api, 'collector_health', return_value=dict(COL)), \
            mock.patch.object(api, 'edition', return_value=ed), mock.patch.object(api.detect, 'kept_until', return_value=0), \
            mock.patch.object(api.reports, 'status', return_value={}), mock.patch.object(api.reports, 'load', return_value=[]):
        return [a['kind'] for a in api._alerts_now(OFF)]


class EditionLimit(unittest.TestCase):
    def test_community_with_drops_warns(self):
        self.assertIn('license_limit', run(5000, status='community'))

    def test_pro_right_after_switch_does_not_fail(self):
        kinds = run(None)
        self.assertNotIn('license_limit', kinds)


if __name__ == '__main__':
    unittest.main()
