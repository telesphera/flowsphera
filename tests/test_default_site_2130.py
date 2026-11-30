"""(2.13.0, Yegor 30.11) the site «Default»: always there, every device in no other site belongs to it (a new device at
once), it is never deleted; the device dialog puts a device into a site, into «Default», or into a site made there."""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg', exist_ok=True), os.makedirs(TMP + '/state', exist_ok=True)
open(TMP + '/cfg/exporters.json', 'w').write('{}')
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import api  # noqa: E402
import common  # noqa: E402

KNOWN = ['10.0.0.1', '10.0.0.2', '10.0.0.3']


class DefaultSite(unittest.TestCase):
    def setUp(self):
        self.p = mock.patch.object(api, 'known_devices', lambda: list(KNOWN))
        self.p.start()
        if os.path.exists(common.SITES_FILE):
            os.remove(common.SITES_FILE)
        common._sites[0] = None

    def tearDown(self):
        self.p.stop()

    def names(self):
        return [(x['name'], x['devices'], x['default']) for x in api.api_sites({})['sites']]

    def test_there_with_no_site_made(self):
        self.assertEqual(self.names(), [('Default', KNOWN, True)])

    def test_new_device_lands_in_default(self):
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['10.0.0.1']}]})
        KNOWN.append('10.0.0.9')            # a device that just began to send
        try:
            self.assertEqual(self.names()[0], ('Default', ['10.0.0.2', '10.0.0.3', '10.0.0.9'], True))
            where, p, _, _ = api.scope({'f': [json.dumps([{'k': 'site', 'v': 'default'}])], 'range': ['24h'], 't': ['all']})
            self.assertIn(['10.0.0.2', '10.0.0.3', '10.0.0.9'], [v for v in p.values() if isinstance(v, list)])
        finally:
            KNOWN.remove('10.0.0.9')

    def test_never_deleted_renamed_kept_devices_never_stored(self):
        api.post_sites({'sites': [{'id': 'default', 'name': 'Head office', 'city': 'Kyiv', 'country': 'UA', 'devices': ['10.0.0.1'],
                                   'edge': ['10.0.0.2', '10.0.0.7']}, {'name': 'Lviv', 'devices': ['10.0.0.3']}]})
        stored = json.load(open(common.SITES_FILE))['sites']
        self.assertNotIn('devices', stored[0])
        self.assertEqual(stored[0]['edge'], ['10.0.0.2', '10.0.0.7'])     # stored; shown only while they are its own
        got = api.api_sites({})['sites'][0]
        self.assertEqual((got['name'], got['city'], got['devices'], got['edge']), ('Head office', 'Kyiv', ['10.0.0.1', '10.0.0.2'], ['10.0.0.2']))
        api.post_sites({'sites': []})                                      # «delete everything»: «Default» stays, as it was
        self.assertEqual(self.names(), [('Head office', KNOWN, True)])

    def test_device_dialog_moves_and_makes_sites(self):
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': ['10.0.0.1', '10.0.0.2'], 'edge': ['10.0.0.2']}, {'name': 'Lviv', 'devices': []}]})
        lviv = next(x['id'] for x in api.api_sites({})['sites'] if x['name'] == 'Lviv')
        api.put_device_site('10.0.0.2', {'id': lviv}, {})
        self.assertEqual(self.names()[1:], [('Kyiv', ['10.0.0.1'], False), ('Lviv', ['10.0.0.2'], False)])
        self.assertEqual(api.api_sites({})['sites'][1]['edge'], [])       # its edge mark went with it
        api.put_device_site('10.0.0.2', {'id': 'default'}, {})
        self.assertEqual(self.names()[0], ('Default', ['10.0.0.2', '10.0.0.3'], True))
        api.put_device_site('10.0.0.3', {'new': ' Odesa  port '}, {'city': 'Odesa', 'country': 'UA'})
        new = api.api_sites({})['sites'][-1]
        self.assertEqual((new['name'], new['city'], new['country'], new['devices']), ('Odesa port', 'Odesa', 'UA', ['10.0.0.3']))
        for bad in ({'new': 'kyiv'}, {'new': 'Default'}, {'new': ''}, {'id': 'ffffffff'}):
            with self.assertRaises(api.BadRequest, msg=bad):
                api.put_device_site('10.0.0.1', bad, {})

    def test_refused_site_saves_nothing(self):
        api.post_sites({'sites': [{'name': 'Kyiv', 'devices': []}]})
        saved = []
        with mock.patch.object(api, 'device_from_body', lambda b: ('10.0.0.5', {'name': 'new'})), \
                mock.patch.object(api, 'load_ui_exporter', lambda ip: {}), \
                mock.patch.object(api, 'save_ui_exporter', lambda ip, c: saved.append(ip)):
            with self.assertRaises(api.BadRequest):
                api.post_device_save({'ip': '10.0.0.5', 'site': {'new': 'KYIV'}}, 'admin')
            self.assertEqual(saved, [])
            api.post_device_save({'ip': '10.0.0.5', 'site': {'new': 'Kharkiv'}}, 'admin')
            self.assertEqual(saved, ['10.0.0.5'])


if __name__ == '__main__':
    unittest.main()
