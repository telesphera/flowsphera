"""2.14.0 (GitHub #21): dashboards — the shape of a board (12×6 grid, no overlap, own forms, ≤12 widgets), boards kept in
the user's prefs, the company's ready-made boards (admin), the API's catalogue and costs, and the browser's copy of them.
Run: python -m unittest discover -s tests"""
import json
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
import auth  # noqa: E402
import boards  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NOC = [['traffic', 'tile', 0, 0], ['flowsn', 'tile', 0, 2], ['maplive', 'wide', 1, 0], ['events', 'tall', 1, 8], ['svc', 'medium', 4, 0]]


class Shape(unittest.TestCase):
    def test_good(self):
        self.assertTrue(boards.items_ok(NOC))
        self.assertTrue(boards.items_ok([]))

    def test_bad(self):
        for bad in ([['nope', 'tile', 0, 0]], [['traffic', 'wide', 0, 0]],                     # unknown / not its form
                    [['map', 'wide', 0, 5]], [['map', 'wide', 4, 0]], [['traffic', 'tile', -1, 0]],   # outside the grid
                    [['traffic', 'tile', 0, 0], ['flowsn', 'tile', 0, 1]],                       # one over another
                    [['traffic', 'tile', 0, 0], ['traffic', 'tile', 0, 2]],                      # the same widget twice
                    [['traffic', 'tile', True, 0]], [['traffic', 'tile', 0]], 'x',
                    [[[1], 'tile', 0, 0]], [['traffic', {'x': 1}, 0, 0]],                        # (review 15.12) not names: refused, no TypeError
                    [[w, 'tile', r, c] for w, (r, c) in zip(['traffic', 'flowsn', 'uniq', 'topsvc1', 'topsrc', 'topdst', 'evtile', 'ingest'] * 2,
                                                       [(r, c) for r in range(6) for c in range(0, 12, 2)])]):   # 16 > 12
            self.assertFalse(boards.items_ok(bad), bad)

    def test_prefs(self):
        good = [{'id': 'a1', 'name': 'My NOC', 'items': NOC}]
        self.assertTrue(boards.boards_ok(good))
        self.assertFalse(boards.boards_ok(good * 2), 'ids unique')
        self.assertFalse(boards.boards_ok([{'id': 'a1', 'name': '', 'items': []}]))
        self.assertFalse(boards.boards_ok([{'id': 'a1', 'name': 'x', 'items': [], 'extra': 1}]))
        self.assertFalse(boards.boards_ok([{'id': str(i), 'name': 'b', 'items': []} for i in range(21)]))
        a = auth.Auth()
        a.set_prefs('admin', {'boards': good})
        self.assertEqual(a.users['admin']['prefs']['boards'], good)
        with self.assertRaises(auth.AuthError):
            a.set_prefs('admin', {'boards': [{'id': 'a1', 'name': 'x', 'items': [['map', 'wide', 0, 5]]}]})

    def test_every_widget_has_costs(self):
        for w, (forms, reqs) in boards.WIDGETS.items():
            self.assertTrue(forms and all(f in boards.SIZES for f in forms), w)
            self.assertTrue(reqs and all(r in boards.COSTS for r in reqs), w)


class Templates(unittest.TestCase):
    def setUp(self):
        if os.path.exists(boards.TEMPLATES_FILE):
            os.remove(boards.TEMPLATES_FILE)

    def test_save_replace_delete(self):
        out = api.post_board_template({'name': ' Office  NOC ', 'for': 'the wall', 'items': NOC}, 'admin')
        t = out['template']
        self.assertEqual((t['name'], t['for'], t['by']), ('Office NOC', 'the wall', 'admin'))
        with self.assertRaises(api.BadRequest):
            api.post_board_template({'name': 'office noc', 'items': NOC}, 'admin')          # the same name: asked first
        api.post_board_template({'name': 'office noc', 'items': NOC[:2], 'replace': True}, 'admin')
        cur = boards.load_templates()
        self.assertEqual([(x['name'], len(x['items'])) for x in cur], [('office noc', 2)])
        api.post_board_template_delete({'id': cur[0]['id']})
        self.assertEqual(boards.load_templates(), [])
        with self.assertRaises(api.BadRequest):
            api.post_board_template_delete({'id': 'nope'})

    def test_refusals(self):
        for body in ({'name': '', 'items': NOC}, {'name': 'Security', 'items': NOC}, {'name': 'x' * 41, 'items': NOC},
                     {'name': 'A', 'items': []}, {'name': 'A', 'items': [['map', 'wide', 0, 5]]}, {'name': 'A', 'for': 'y' * 91, 'items': NOC}):
            with self.assertRaises(api.BadRequest):
                api.post_board_template(body, 'admin')
        self.assertEqual(boards.load_templates(), [])

    def test_api(self):
        d = api.api_boards({})
        self.assertEqual(set(d['widgets']), set(boards.WIDGETS))
        self.assertEqual(d['server']['per_core'], boards.POINTS_PER_CORE)
        self.assertGreaterEqual(d['server']['cores'], 1)


class Browser(unittest.TestCase):
    """the standard boards of app.js fit the grid and use only known widgets in their forms; names are the server's"""
    def test_standard_boards(self):
        js = open(os.path.join(ROOT, 'web', 'app.js')).read()
        m = re.search(r'const BOARD_TEMPLATES = \(\) => (\[.*?\n\]);', js, re.S)
        self.assertTrue(m, 'BOARD_TEMPLATES in app.js')
        names = re.findall(r"name:T\('([^']+)'\)", m.group(1))
        self.assertEqual(tuple(names), api.STANDARD_BOARDS)
        for raw in re.findall(r'items:(\[\[.*?\]\])', m.group(1)):
            items = json.loads(raw.replace("'", '"'))
            self.assertTrue(boards.items_ok(items), raw)
            self.assertEqual(sum(boards.SIZES[f][0] * boards.SIZES[f][1] for _, f, _, _ in items), 72, 'fills the screen: ' + raw)


if __name__ == '__main__':
    unittest.main()


class OverviewAsBoard(unittest.TestCase):
    """(Yegor 14.12) the Overview changed by a user becomes their board of the same widgets: four 3×1 KPI cards, Network
    traffic 8×3, the first chosen panel tall beside it, four 3×2 under — fills the 12×6 screen exactly"""
    def test_the_overview_board_fits(self):
        js = open(os.path.join(ROOT, 'web', 'app.js')).read()
        body = js[js.index('function ovBoardItems(){'):]
        body = body[:body.index('}; }') + 4]
        places = re.findall(r"\[(?:'(\w+)'|sl\[(\d)\]), '(\w+)', (\d), (\d+)\]", body)
        self.assertEqual(len(places), 10)
        mapping = dict(re.findall(r"(\w+):'(\w+)'", js[js.index('const OV_WIDGET = {'):js.index('};', js.index('const OV_WIDGET = {'))]))
        for slots in (['services', 'hosts', 'trend', 'conv', 'recent'], ['countries', 'asn', 'sites', 'hosts', 'trend']):
            items = [[w or mapping[slots[int(n)]], f, int(r), int(c)] for w, n, f, r, c in places]
            self.assertTrue(boards.items_ok(items), items)
            self.assertEqual(sum(boards.SIZES[f][0] * boards.SIZES[f][1] for _, f, _, _ in items), 72)
        self.assertTrue(boards.boards_ok([{'id': 'o', 'name': 'Overview', 'ov': True, 'items': []}, {'id': 'b', 'name': 'B', 'items': []}]))
        self.assertFalse(boards.boards_ok([{'id': 'o', 'name': 'O', 'ov': True, 'items': []}, {'id': 'p', 'name': 'P', 'ov': True, 'items': []}]), 'one Overview')
