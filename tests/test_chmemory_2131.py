"""(2.13.1) The database's memory: chmemory.py (sizes, checks, the request to the root unit), deploy/ch-memory.sh (the one
sizing rule the installer and the web interface share, run in a scratch folder with a fake /proc/meminfo-free mode), the
installer keeping the administrator's own size, the files kept out of settings backups.
Run: python -m unittest discover -s tests"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
os.environ.setdefault('FT_STATE_DIR', tempfile.mkdtemp())
os.environ.setdefault('FT_CONFIG_DIR', tempfile.mkdtemp())
import chmemory as M  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), '..')
INFO = {'ram_mb': 7936, 'auto_mb': 3968, 'min_mb': 1024, 'max_mb': 6912, 'mb': 3968, 'own': None, 'container_mb': 3968}


class Files(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        names = {'REQUEST': 'chmem.request', 'STATUS': 'chmem_status.json', 'INFO': 'chmem_info.json', 'PATH_UNIT': 'flowsphera-chmem.path'}
        self.p = [mock.patch.object(M, k, os.path.join(self.d, v)) for k, v in names.items()]
        for p in self.p:
            p.start()

    def tearDown(self):
        for p in self.p:
            p.stop()

    def put(self, name, obj):
        with open(os.path.join(self.d, name), 'w') as f:
            f.write(obj if isinstance(obj, str) else json.dumps(obj))


class Check(Files):
    def test_auto_and_sizes_within_the_server(self):
        self.put('chmem_info.json', INFO)
        self.assertIsNone(M.check('auto'))
        self.assertIsNone(M.check(5120))
        self.assertIsNone(M.check(1024))
        self.assertIsNone(M.check(6912))
        self.assertEqual(M.check(6913), 'out of range')
        self.assertEqual(M.check(1000), 'out of range')

    def test_not_a_number(self):
        self.put('chmem_info.json', INFO)
        for bad in ('5120', 5120.5, True, None, [5120], '5120; rm -rf /'):
            self.assertEqual(M.check(bad), 'A size in MiB or auto is expected', bad)


class Ask(Files):
    def test_request_is_the_size_alone(self):
        self.put('flowsphera-chmem.path', '')
        st = M.ask(5120)
        self.assertEqual(open(os.path.join(self.d, 'chmem.request')).read(), '5120\n')
        self.assertEqual(st['state'], 'asked')
        M.ask('auto')       # a second ask while one waits changes nothing
        self.assertEqual(open(os.path.join(self.d, 'chmem.request')).read(), '5120\n')

    def test_no_unit_no_request(self):
        with self.assertRaises(RuntimeError):
            M.ask(5120)
        self.assertFalse(os.path.exists(os.path.join(self.d, 'chmem.request')))

    def test_running_too_long_is_interrupted(self):
        self.put('chmem_status.json', {'state': 'running', 'started': int(time.time()) - M.STALE - 5})
        self.assertEqual(M.change_state()['state'], 'interrupted')


class Status(Files):
    def test_status_from_info_and_env(self):
        self.put('chmem_info.json', dict(INFO, own=5120, mb=5120))
        self.put('flowsphera-chmem.path', '')
        with mock.patch.dict(os.environ, {'FT_CH_MEMORY_MB': '5120'}):
            st = M.status(2200)
        self.assertEqual((st['mb'], st['own'], st['ram_mb'], st['max_mb'], st['rate']), (5120, 5120, 7936, 6912, 2200))
        self.assertTrue(st['can_change'])

    def test_cannot_change_without_the_root_side(self):
        self.assertFalse(M.status()['can_change'])        # no unit, no info (an install before 2.13.1)


class Need(unittest.TestCase):
    def test_sizes_measured_and_rising(self):
        z = M.sizes()
        self.assertEqual([x['name'] for x in z], ['XS', 'S', 'M', 'L'])
        for k in ('rate', 'ram_mb', 'vcpu', 'ch_mb'):
            v = [x[k] for x in z]
            self.assertEqual(v, sorted(v), k)
        self.assertTrue(all(x.get('lab') for x in z), 'every size names its Lab run')
        self.assertEqual(z[-1]['rate'], 10000)

    def test_size_for_rate(self):
        self.assertEqual(M.size_for(10)['name'], 'XS')
        self.assertEqual(M.size_for(500)['name'], 'XS')
        self.assertEqual(M.size_for(501)['name'], 'S')
        self.assertEqual(M.size_for(2384)['name'], 'S')           # AR
        self.assertEqual(M.size_for(5000)['name'], 'M')
        self.assertEqual(M.size_for(10000)['name'], 'L')
        self.assertIsNone(M.size_for(10001))                       # not measured: no number
        self.assertEqual(M.need_mb(2384), 4096)
        self.assertIsNone(M.need_mb(None))

    def test_check_sizes(self):
        info = dict(INFO, sizes=[{'name': 'XS', 'fits': True}, {'name': 'S', 'fits': True}, {'name': 'M', 'fits': True}, {'name': 'L', 'fits': False}])
        self.assertIsNone(M.check('m', info))
        self.assertEqual(M.check('L', info), 'too small')
        self.assertEqual(M.check('XXL', info), 'A size in MiB or auto is expected')


class Script(unittest.TestCase):
    """deploy/ch-memory.sh in a scratch etc/state folder (size / set / info need no Docker; info tolerates its absence)."""
    def run_sh(self, *args, env=None):
        e = dict(os.environ, FT_ETC_DIR=self.etc, FT_STATE_DIR=self.st, FT_CH_NAME='no-such-container-ft-test', **(env or {}))
        return subprocess.run(['bash', os.path.join(ROOT, 'deploy', 'ch-memory.sh'), *args], capture_output=True, text=True, env=e)

    def setUp(self):
        self.etc, self.st = tempfile.mkdtemp(), tempfile.mkdtemp()
        with open(os.path.join(self.etc, 'env'), 'w') as f:
            f.write('FT_CH_DB=flowsphera\nFT_CH_MEMORY_MB=1024\n')
        self.ram = int(open('/proc/meminfo').read().split('MemTotal:')[1].split()[0]) // 1024

    def env(self):
        return open(os.path.join(self.etc, 'env')).read()

    def test_own_size_kept_and_forgotten(self):
        auto = int(self.run_sh('size').stdout)
        self.assertEqual(self.run_sh('set', '2048').returncode, 0)
        self.assertIn('FT_CH_MEMORY_SET=2048', self.env())
        self.assertEqual(int(self.run_sh('size').stdout), 2048)
        self.assertEqual(self.run_sh('set', 'auto').returncode, 0)
        self.assertNotIn('FT_CH_MEMORY_SET', self.env())
        self.assertEqual(int(self.run_sh('size').stdout), auto)
        self.assertIn('FT_CH_DB=flowsphera', self.env())          # nothing else touched

    def test_refused_sizes_change_nothing(self):
        for bad in ('512', str(self.ram), 'abc', '5120;id', ''):
            r = self.run_sh('set', bad)
            self.assertEqual(r.returncode, 2, bad)
        self.assertNotIn('FT_CH_MEMORY_SET', self.env())

    def test_info_for_the_page(self):
        self.run_sh('set', '2048')
        out = json.loads(self.run_sh('info').stdout)
        self.assertEqual((out['own'], out['mb'], out['min_mb'], out['ram_mb']), (2048, 2048, 1024, self.ram))
        self.assertEqual(out['max_mb'], max(1024, self.ram - 1024))
        self.assertEqual(json.load(open(os.path.join(self.st, 'chmem_info.json'))), out)


class ScriptSizes(Script):
    def test_size_kept_with_its_memory(self):
        r = self.run_sh('set', 'm', env={'FT_RAM_MB': '7936', 'FT_VCPU': '4'})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('FT_CH_MEMORY_SET=4096', self.env()); self.assertIn('FT_SIZE=M', self.env())
        info = json.loads(self.run_sh('info', env={'FT_RAM_MB': '7936', 'FT_VCPU': '4'}).stdout)
        self.assertEqual((info['size'], info['mb']), ('M', 4096))
        self.assertEqual([x['fits'] for x in info['sizes']], [True, True, True, False])
        self.assertEqual(self.run_sh('set', '3000', env={'FT_RAM_MB': '7936'}).returncode, 0)
        self.assertNotIn('FT_SIZE', self.env())                     # an own number is no size

    def test_size_too_big_for_the_server_refused(self):
        r = self.run_sh('set', 'L', env={'FT_RAM_MB': '7936', 'FT_VCPU': '4'})
        self.assertEqual(r.returncode, 2); self.assertIn('16384', r.stderr)
        self.assertNotIn('FT_CH_MEMORY_SET', self.env())
        self.assertEqual(self.run_sh('set', 's', env={'FT_RAM_MB': '7936', 'FT_VCPU': '2'}).returncode, 2)   # too few processors


class InstallerSizes(unittest.TestCase):
    """install.sh carries a copy of deploy/sizes.json (its questions come before the code is downloaded)."""
    def test_table_equals_sizes_json(self):
        s = open(os.path.join(ROOT, 'install.sh'), encoding='utf-8').read()
        table = s.split('SIZES_TABLE="', 1)[1].split('"', 1)[0].strip().splitlines()
        mine = [[x['name'], str(x['rate']), str(x['ram_mb']), str(x['vcpu']), str(x['ch_mb'])] for x in M.sizes()]
        self.assertEqual([ln.split() for ln in table], mine)

    def test_bad_size_refused_before_anything(self):
        for args in (['--size', 'XL'], ['--size', 'M', '--ch-memory', '5120'], ['--ch-memory', '512']):
            r = subprocess.run(['bash', os.path.join(ROOT, 'install.sh'), *args], capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
            self.assertEqual(r.returncode, 2, (args, r.stdout[-200:], r.stderr[-200:]))


class Wiring(unittest.TestCase):
    def read(self, *p):
        return open(os.path.join(ROOT, *p), encoding='utf-8').read()

    def test_installer_uses_the_script_and_the_units(self):
        s = self.read('install.sh')
        self.assertIn('ch-memory.sh" size', s)
        self.assertIn('ch-memory.sh" set "$CH_MEMORY_OPT"', s)
        self.assertIn('--ch-memory)', s)
        for u in ('flowsphera-chmem.path', 'flowsphera-chmem.service'):
            self.assertTrue(os.path.exists(os.path.join(ROOT, 'deploy', u)))
            self.assertGreaterEqual(s.count(u), 2, u)                    # installed and removed
        self.assertNotIn("m=int($2/1024/2)", s)                          # the old inline rule is gone: one rule only

    def test_web_chmem_reads_only_a_word(self):
        s = self.read('deploy', 'flowsphera')
        self.assertIn("tr -dc 'a-z0-9'", s)

    def test_collector_never_stopped_or_restarted(self):
        s = self.read('deploy', 'ch-memory.sh')
        a = s.index('  apply)')
        body = s[a:s.index(';;', a)]
        self.assertIn('docker restart', body); self.assertIn('systemctl restart flowsphera-web', body)
        self.assertNotRegex(body, r'systemctl (stop|restart)[^\n]*flowsphera-collector')    # its UDP port stays open

    def test_backup_leaves_the_files_out(self):
        import backup
        for n in ('chmem.request', 'chmem_status.json', 'chmem_info.json'):
            self.assertTrue(any(x.endswith(n) for x in backup.SKIP_RESTORE), n)


if __name__ == '__main__':
    unittest.main()
