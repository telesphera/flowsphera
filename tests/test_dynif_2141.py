"""2.14.1 (Yegor 16.12): a MikroTik VPN client's sessions — a new ifIndex each («<sstp-yegor>» 32 times in 30 days) — are
ONE interface in Through device: the paths, the inside/outside cards and Interface load are folded by name, a filter on
the folded interface takes every session, the sessions nobody named are one line «earlier sessions».
Run: python -m unittest discover -s tests"""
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

MT, FG = '10.1.253.1', '192.168.1.1'
S1, S2, S3, LOST = 15728942, 15731994, 15751559, 15734927      # three named sessions of sstp-yegor, one never named
CFG = {MT: {'vendor': 'MikroTik'}, FG: {'vendor': 'Fortinet'}}
SNMP_SET = {MT: {'enabled': True}, FG: {'enabled': True}}
SNMP_DATA = {MT: {'ifs': {'2': {'name': 'ether1'}, '11': {'name': 'gre'}, str(S3): {'name': '<sstp-yegor>'}},
                  'past': {str(S1): '<sstp-yegor>', str(S2): '<sstp-yegor>', '15760000': '<l2tp-anna>'}},
             FG: {'ifs': {'5': {'name': 'port1'}}}}


def patched():
    api._DYN.update(key=None, v={})
    return [mock.patch.object(api, 'exporters_cfg', lambda raw=False: CFG),
            mock.patch.object(api.snmp, 'load_settings', lambda: SNMP_SET),
            mock.patch.object(api.snmp, 'load_data', lambda: SNMP_DATA),
            mock.patch.object(api, 'exporters_mtime', lambda: 0)]


def q(flt, **kw):
    return {'f': [json.dumps(flt)], 'range': ['30d'], 't': ['all'], **{k: [str(v)] for k, v in kw.items()}}


class Folds(unittest.TestCase):
    def setUp(self):
        self.ps = patched()
        for p in self.ps:
            p.start()

    def tearDown(self):
        for p in self.ps:
            p.stop()
        api._DYN.update(key=None, v={})

    def test_groups_by_name(self):
        d = api.dyn_folds()
        self.assertEqual(set(d), {MT}, 'a Fortinet without dynamic interfaces has nothing to fold')
        self.assertEqual(d[MT]['fold'], {S1: S1, S2: S1, S3: S1})
        self.assertEqual(d[MT]['groups'][S1], {'name': '<sstp-yegor>', 'members': [S1, S2, S3]})
        self.assertNotIn(15760000, d[MT]['fold'], 'one session of a name is itself')
        self.assertEqual(api.dyn_fold_one(d[MT], LOST), api.DYN_INDEX, 'an unnamed session index = earlier sessions')
        self.assertEqual(api.dyn_fold_one(d[MT], 11), 11)
        self.assertEqual(api.dyn_fold_one(d[MT], 15760000), 15760000, 'a named one is never «earlier»')

    def test_named_by_hand_stays_itself(self):
        """(review) a gone session index named in Settings (SNMP never saw it) is not «earlier sessions»"""
        cfg = {MT: {'vendor': 'MikroTik', 'if_names': {str(LOST): 'Anna at home'}}, FG: CFG[FG]}
        with mock.patch.object(api, 'exporters_cfg', lambda raw=False: cfg):
            api._DYN.update(key=None, v={})
            d = api.dyn_folds()[MT]
        self.assertEqual(api.dyn_fold_one(d, LOST), LOST)
        self.assertIn(LOST, d['named_list'])
        self.assertIsInstance(d['named'], set, 'one lookup per row of Interface load: a set, not a list')

    def test_filter_takes_every_session(self):
        for k in ('in_if', 'out_if', 'iface'):
            where, p, *_ = api.scope(q([{'k': 'device', 'v': MT}, {'k': k, 'v': str(S2)}]))
            arr = [v for v in p.values() if v == [S1, S2, S3]]
            self.assertTrue(arr, f'{k}: the members go to ClickHouse')
            self.assertIn('IN {f1m0:Array(UInt32)}', where)
            self.assertNotIn('has(', where, 'a set, never has() per record')
        where, p, *_ = api.scope(q([{'k': 'in_if', 'v': '11'}]))
        self.assertIn('in_if = {f0:UInt32}', where, 'an ordinary interface is filtered as before')

    def test_filter_earlier_sessions(self):
        where, p, *_ = api.scope(q([{'k': 'device', 'v': MT}, {'k': 'out_if', 'v': str(api.DYN_INDEX)}]))
        self.assertIn('out_if >= {f1x0:UInt32} AND out_if NOT IN {f1m0:Array(UInt32)}', where)
        self.assertIn(S1, p['f1m0'])

    def _sql(self, fn, query):
        seen = []

        def ch(sql, params=None, fmt=None, **kw):
            seen.append((sql, dict(params or {})))
            return []
        with mock.patch.object(api, 'ch', ch):
            r = fn(query)
        return r, seen

    def test_paths_folded_in_sql(self):
        r, seen = self._sql(api.api_paths, q([{'k': 'device', 'v': MT}]))
        sql, p = seen[0]
        self.assertIn('transform(in_if, {dynk:Array(UInt32)}, {dynv:Array(UInt32)}, in_if)', sql)
        self.assertIn('GROUP BY a, z', sql, 'grouped by the folded aliases (prefer_column_name_to_alias: never GROUP BY in_if)')
        self.assertEqual(dict(zip(p['dynk'], p['dynv'])), {S1: S1, S2: S1, S3: S1})
        self.assertEqual(r['folded'][str(S1)], {'name': '<sstp-yegor>', 'sessions': 3})
        self.assertEqual(r['folded'][str(api.DYN_INDEX)]['name'], '')

    def test_devmap_folded(self):
        r, seen = self._sql(api.api_devmap, q([{'k': 'device', 'v': MT}]))
        self.assertTrue(all('transform(' in s for s, _ in seen), 'paths, inside and outside cards fold alike')
        self.assertIn(str(S1), r['folded'])

    def test_other_device_untouched(self):
        r, seen = self._sql(api.api_paths, q([{'k': 'device', 'v': FG}]))
        self.assertNotIn('transform(', seen[0][0])
        self.assertEqual(r['folded'], {})

    def test_ifload_sums_sessions(self):
        rows = [{'t': 0, 'i': i, 'd': 1, 'b': b} for i, b in ((S1, 100), (S2, 200), (S3, 300), (LOST, 7), (2, 50))]
        with mock.patch.object(api, 'ch', lambda *a, **k: rows), mock.patch.object(api, 'sflow_counters', lambda: {}), \
                mock.patch.object(api.time, 'time', lambda: 600):
            r = api.api_ifload({'device': [MT], 'from': ['0'], 'to': ['600']})
        by = {i['index']: i for i in r['interfaces']}
        self.assertEqual(by[S1]['out']['bytes'], 600)
        self.assertEqual(by[S1]['sessions'], 3)
        self.assertEqual((by[api.DYN_INDEX]['name'], by[api.DYN_INDEX]['sessions'], by[api.DYN_INDEX]['out']['bytes']), ('', 1, 7))
        self.assertNotIn(S2, by)
        self.assertEqual(by[2]['out']['bytes'], 50)


if __name__ == '__main__':
    unittest.main()
