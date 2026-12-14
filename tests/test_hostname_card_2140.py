"""2.14.0 (GitHub #22): a host is named from its card and from Top hosts — the card says whether the name is the
people's own (Edit name / Remove my name) and the card's save (name + comment) and remove go through the row API.
Run: python -m unittest discover -s tests"""
import os
import re
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp()
os.makedirs(TMP + '/cfg', exist_ok=True), os.makedirs(TMP + '/state', exist_ok=True)
open(TMP + '/cfg/exporters.json', 'w').write('{}')
os.environ.update(FT_CONFIG_DIR=TMP + '/cfg', FT_STATE_DIR=TMP + '/state')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import api  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Card(unittest.TestCase):
    def tearDown(self):
        api.post_host_names({'items': []})

    def test_own_name_is_told_apart(self):
        h = api.host_obj('10.0.0.5')
        self.assertEqual(h['own'], '')
        api.post_names_add('hosts', {'items': [{'ip': '10.0.0.5', 'name': 'Accounting  printer', 'note': 'floor 2'}]})
        h = api.host_obj('10.0.0.5')
        self.assertEqual((h['own'], h['name'], h['note']), ('Accounting printer', 'Accounting printer', 'floor 2'))

    def test_card_save_replaces_the_comment_and_remove_drops_both(self):
        api.post_names_add('hosts', {'items': [{'ip': '10.0.0.5', 'name': 'NAS', 'note': 'old'}]})
        api.post_names_add('hosts', {'items': [{'ip': '10.0.0.5', 'name': 'NAS', 'note': ''}]})      # the card clears it
        self.assertEqual(api.host_obj('10.0.0.5')['note'], '')
        api.post_names_add('hosts', {'items': [{'ip': '10.0.0.5', 'name': 'NAS', 'note': 'x'}]})
        api.post_names_delete('hosts', {'items': ['10.0.0.5']})
        h = api.host_obj('10.0.0.5')
        self.assertEqual((h['own'], h['note']), ('', ''))

    def test_top_hosts_rows_carry_own(self):
        src = open(os.path.join(ROOT, 'api.py')).read()
        self.assertEqual(len(re.findall(r"r\['own'\] = r\['k'\] in NAMES\.manual", src)), 3)


class Ui(unittest.TestCase):
    def test_wired(self):
        js = open(os.path.join(ROOT, 'web', 'app.js')).read()
        self.assertIn('async function openHost(ip, edit = false)', js)
        self.assertIn("apiPost('hosts/names/add', {items:[{ip, name, note:nt}]})", js)
        self.assertIn("apiPost('hosts/names/delete', {items:[ip]})", js)
        self.assertIn('data-hname=', js)
        self.assertIn('openHost(b.dataset.hname, true)', js)
        self.assertRegex(js, r"isAdmin\(\) \? '<div id=\"dNameEd\"></div>'")


if __name__ == '__main__':
    unittest.main()
