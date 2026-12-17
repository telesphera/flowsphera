"""2.14.1 (Yegor 17.12, urgent): the database memory follows the LICENSE — at most the size measured for the records/s it
allows (Community 5,000 → M, 4,096 MiB; Pro 7,500 / 10,000 → L; Pro without a limit or above every measured size → no cap).
The web page, the API, deploy/ch-memory.sh (installer, upgrade, `flowsphera web-chmem`) and «auto» all hold it; an own size
above it is lowered at the upgrade (ch-memory.sh cap). Run: python -m unittest discover -s tests"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
os.environ.setdefault('FT_STATE_DIR', tempfile.mkdtemp())
os.environ.setdefault('FT_CONFIG_DIR', tempfile.mkdtemp())
import chmemory as M  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), '..')
BIG = {'ram_mb': 32768, 'vcpu': 8, 'auto_mb': 8192, 'min_mb': 1024, 'max_mb': 31744, 'mb': 8192, 'own': None,
       'sizes': [{'name': n, 'fits': True} for n in ('XS', 'S', 'M', 'L')]}
for x, m in zip(BIG['sizes'], (2048, 4096, 4096, 6144)):
    x['ch_mb'] = m


class Python(unittest.TestCase):
    def test_cap_by_license(self):
        self.assertEqual(M.cap_size(5000)['name'], 'M')
        self.assertEqual(M.cap_size(7500)['name'], 'L')
        self.assertEqual(M.cap_size(10000)['name'], 'L')
        self.assertIsNone(M.cap_size(None), 'no limit → no cap')
        self.assertIsNone(M.cap_size(20000), 'above every measured size → no cap')

    def test_check(self):
        self.assertEqual(M.check('L', BIG, lic_rps=5000), 'license')
        self.assertEqual(M.check(6000, BIG, lic_rps=5000), 'license')
        self.assertIsNone(M.check('M', BIG, lic_rps=5000))
        self.assertIsNone(M.check(4096, BIG, lic_rps=5000))
        self.assertIsNone(M.check('auto', BIG, lic_rps=5000))
        self.assertIsNone(M.check('L', BIG, lic_rps=10000))
        self.assertIsNone(M.check(8000, BIG, lic_rps=None))

    def test_status_offers_only_licensed(self):
        with mock.patch.object(M, '_read', lambda path, d: BIG if path == M.INFO else d), mock.patch.object(M, 'PATH_UNIT', '/'):
            st = M.status(1000, 5000)
            self.assertEqual((st['cap_size'], st['cap_mb'], st['auto_mb'], st['max_mb']), ('M', 4096, 4096, 4096))
            self.assertEqual([x['name'] for x in st['sizes'] if not x['licensed']], ['L'])
            st = M.status(1000, None)
            self.assertEqual((st['cap_size'], st['auto_mb'], st['max_mb']), (None, 8192, 31744))
            self.assertTrue(all(x['licensed'] for x in st['sizes']))


class Shell(unittest.TestCase):
    def setUp(self):
        self.etc, self.st = tempfile.mkdtemp(), tempfile.mkdtemp()
        with open(os.path.join(self.etc, 'env'), 'w') as f:
            f.write('FT_CH_DB=flowsphera\n')

    def sh(self, *args, lic='5000', ram='32768'):
        e = dict(os.environ, FT_ETC_DIR=self.etc, FT_STATE_DIR=self.st, FT_CH_NAME='no-such-container-ft-test', FT_RAM_MB=ram, FT_VCPU='8', FT_LIC_RPS=lic)
        return subprocess.run(['bash', os.path.join(ROOT, 'deploy', 'ch-memory.sh'), *args], capture_output=True, text=True, env=e)

    def env(self):
        with open(os.path.join(self.etc, 'env')) as f:
            return f.read()

    def test_auto_capped(self):
        self.assertEqual(self.sh('size').stdout.strip(), '4096', 'Community on 32 GB: size M, not half the RAM')
        self.assertEqual(self.sh('size', lic='0').stdout.strip(), '8192', 'no limit: half the RAM up to 8 GiB as before')
        self.assertEqual(self.sh('size', ram='4096').stdout.strip(), '2048', 'a small server stays small')

    def test_set_refused_above_license(self):
        for v in ('L', '6000'):
            r = self.sh('set', v)
            self.assertEqual(r.returncode, 3, v)          # 3 = the license: the installer goes on
            self.assertIn('FlowSphera Pro', r.stderr)
        self.assertNotIn('FT_CH_MEMORY_SET', self.env(), 'nothing changed when refused')
        self.assertEqual(self.sh('set', 'M').returncode, 0)
        self.assertEqual(self.sh('set', 'L', lic='10000').returncode, 0)
        self.assertIn('FT_SIZE=L', self.env())

    def test_upgrade_lowers(self):
        self.sh('set', 'L', lic='10000')
        self.assertEqual(self.sh('size').stdout.strip(), '4096', 'the license back to Community: L is not given')
        r = self.sh('cap')
        self.assertIn('lowered from 6144 to 4096', r.stdout)
        self.assertIn('FT_CH_MEMORY_SET=4096', self.env())
        self.assertIn('FT_SIZE=M', self.env())
        self.assertEqual(self.sh('cap').stdout, '', 'nothing to lower the second time')

    def test_info_tells_the_page(self):
        j = json.loads(self.sh('info').stdout)
        self.assertEqual((j['lic_rps'], j['cap_mb'], j['auto_mb']), (5000, 4096, 4096))
        self.assertIsNone(json.loads(self.sh('info', lic='0').stdout)['cap_mb'])

    def test_unreadable_license_is_community(self):
        e = dict(os.environ, FT_ETC_DIR=self.etc, FT_STATE_DIR=self.st, FT_RAM_MB='32768', FT_VCPU='8', FT_PY='/nonexistent/python')
        e.pop('FT_LIC_RPS', None)
        r = subprocess.run(['bash', os.path.join(ROOT, 'deploy', 'ch-memory.sh'), 'size'], capture_output=True, text=True, env=e)
        self.assertEqual(r.stdout.strip(), '4096')

    def test_installer_goes_on_after_a_license_refusal(self):
        src = open(os.path.join(ROOT, 'install.sh')).read()
        self.assertIn('rc=0; bash "$PREFIX/app/deploy/ch-memory.sh" set "$CH_MEMORY_OPT" || rc=$?', src, 'set -e must not stop on exit 3')
        self.assertIn('if [ "$rc" = 3 ]; then', src)
        self.assertLess(src.index("install_license; then"), src.index('size_after_license; then'), 'the asked size once the license is active')
        self.assertIn('lic_ok "$r"', src, 'the interactive question offers no size above Community without --license')

    def test_installer_runs_cap(self):
        src = open(os.path.join(ROOT, 'install.sh')).read()
        self.assertLess(src.index('ch-memory.sh" cap'), src.index('mem=$(bash "$PREFIX/app/deploy/ch-memory.sh" size)'))


if __name__ == '__main__':
    unittest.main()
