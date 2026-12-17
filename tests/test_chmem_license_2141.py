"""2.14.1 (Yegor 17.12, urgent): the database memory follows the LICENSE — at most the size measured for the records/s it
allows (Community 5,000 → M, 4,096 MiB; Pro 7,500 / 10,000 → L; Pro without a limit or above every measured size → no cap).
The web page, the API, deploy/ch-memory.sh (installer, upgrade, `flowsphera web-chmem`) and «auto» all hold it; an own size
above it is held at the cap but KEPT (it comes back with a license allowing it); the web service follows the license (once per
size, after it held an hour, never while a backup or an upgrade runs). Run: python -m unittest discover -s tests"""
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
        self.assertEqual(M.cap_size(5000)['ch_mb'], 4096)
        self.assertEqual(M.cap_size(7500)['name'], 'L')
        self.assertEqual(M.cap_size(10000)['name'], 'L')
        self.assertEqual(M.cap_size(10000)['ch_mb'], 8192, 'Yegor 17.12: Pro never below the old auto (8 GiB)')
        self.assertEqual(M.cap_size(500)['ch_mb'], 2048, 'below Community: its own measured size, no Pro floor')
        self.assertEqual(M.cap_size(5000, pro=True)['ch_mb'], 8192, 'any Pro (a 5,000 one bought for the days kept): at least 8 GiB')
        self.assertEqual(M.cap_size(5000, pro=False)['ch_mb'], 4096)

    def test_community_constant_is_the_cores(self):
        import ftcore
        self.assertEqual(M.COMMUNITY_RPS, ftcore.COMMUNITY_RPS)
        for f in ('install.sh', 'deploy/ch-memory.sh'):
            self.assertIn(f'COMMUNITY_RPS={ftcore.COMMUNITY_RPS}', open(os.path.join(ROOT, f)).read(), f)

    def test_follow_license(self):
        info = dict(BIG, mb=4096, own=None)          # a Community server, auto 4 GiB; then Pro without a limit
        d = tempfile.mkdtemp()
        real = M._read
        with mock.patch.object(M, '_read', lambda path, dflt: info if path == M.INFO else real(path, dflt)), mock.patch.object(M, 'PATH_UNIT', '/'), \
                mock.patch.object(M, 'REAPPLY', os.path.join(d, 'r.json')), mock.patch.object(M, 'change_state', lambda: {}), \
                mock.patch.object(M, 'ask', lambda w: asked.append(w)):
            asked, seen, t = [], {}, 1_000_000
            self.assertIsNone(M.follow_license(5000, seen, now=t), 'nothing to do while it has what it should')
            self.assertIsNone(M.follow_license(None, seen, now=t), 'first sight of a difference: wait')
            self.assertIsNone(M.follow_license(None, seen, now=t + 600), 'held 10 minutes only: a lease renewed, a clock fixed — wait')
            self.assertEqual(M.follow_license(None, seen, now=t + 3600), ('asked', 8192))
            self.assertEqual(asked, ['reapply'])
            # the apply could not give it (ClickHouse slow, the root side reads the license otherwise): said once, never repeated
            self.assertEqual(M.follow_license(None, seen, now=t + 90000), ('stuck', 8192))
            self.assertIsNone(M.follow_license(None, seen, now=t + 900000), 'no daily restarts')
            self.assertEqual(asked, ['reapply'])
        self.assertEqual(M.wanted_mb(dict(BIG, own=12288), 5000), 4096, 'an own size above the cap: the cap meanwhile')
        self.assertEqual(M.wanted_mb(dict(BIG, own=12288), None), 12288, 'and back with a license allowing it')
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
        self.assertEqual(self.sh('size', lic='10000').stdout.strip(), '8192', 'Pro 10,000: never below the old auto')
        e = dict(FT_LIC_PRO='1')
        r = subprocess.run(['bash', os.path.join(ROOT, 'deploy', 'ch-memory.sh'), 'size'], capture_output=True, text=True,
                           env=dict(os.environ, FT_ETC_DIR=self.etc, FT_STATE_DIR=self.st, FT_RAM_MB='32768', FT_VCPU='8', FT_LIC_RPS='5000', **e))
        self.assertEqual(r.stdout.strip(), '8192', 'a Pro license of 5,000 records/s: 8 GiB too')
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

    def test_upgrade_lowers_but_keeps_the_choice(self):
        """(review) the license back to Community: the database gets M, the administrator's L is KEPT (a license ending for a
        day — renewal, lease, clock — must not lose it) and comes back with Pro"""
        self.sh('set', 'L', lic='10000')
        self.assertEqual(self.sh('size').stdout.strip(), '4096')
        r = self.sh('cap')
        self.assertEqual(r.stdout.split(), ['4096', '6144', '5000'], 'CAP OWN RPS: the installer words it in the user language')
        self.assertIn('FT_CH_MEMORY_SET=6144', self.env())
        self.assertIn('FT_SIZE=L', self.env())
        self.assertEqual(self.sh('size', lic='10000').stdout.strip(), '6144', 'Pro again: L again')
        self.assertEqual(self.sh('cap', lic='10000').stdout, '', 'nothing to say under Pro')

    def test_info_tells_the_page(self):
        j = json.loads(self.sh('info').stdout)
        self.assertEqual((j['lic_rps'], j['cap_mb'], j['auto_mb']), (5000, 4096, 4096))
        self.assertIsNone(json.loads(self.sh('info', lic='0').stdout)['cap_mb'])

    def test_license_command(self):
        self.assertEqual(self.sh('license', lic='10000').stdout.strip(), '10000 pro')

    def test_unreadable_license_is_community(self):
        e = dict(os.environ, FT_ETC_DIR=self.etc, FT_STATE_DIR=self.st, FT_RAM_MB='32768', FT_VCPU='8', FT_PY='/nonexistent/python')
        e.pop('FT_LIC_RPS', None)
        r = subprocess.run(['bash', os.path.join(ROOT, 'deploy', 'ch-memory.sh'), 'size'], capture_output=True, text=True, env=e)
        self.assertEqual(r.stdout.strip(), '4096')
        r = subprocess.run(['bash', os.path.join(ROOT, 'deploy', 'ch-memory.sh'), 'license'], capture_output=True, text=True, env=e)
        self.assertEqual(r.stdout.strip(), '5000 unread', 'told apart from a Community license read by the core')

    def test_installer_goes_on_after_a_license_refusal(self):
        src = open(os.path.join(ROOT, 'install.sh')).read()
        self.assertIn('rc=0; bash "$PREFIX/app/deploy/ch-memory.sh" set "$CH_MEMORY_OPT" || rc=$?', src, 'set -e must not stop on exit 3')
        self.assertIn('if [ "$rc" = 3 ]; then', src)
        self.assertLess(src.index("install_license; then"), src.index('size_after_license \\\n'), 'the asked size once the license is active')
        self.assertIn('lic_ok "$r"', src, 'the interactive question offers no size above Community without --license')
        self.assertIn('needs FlowSphera Pro', src)
        self.assertLess(src.index("install_license; then"), src.index('memory_after_license || true'), 'a license at install: memory under it')
        self.assertIn('$MEM_NOTES', src[src.index('# ------------------------------------------------------------------ done'):], 'notes on screen')
        fs = open(os.path.join(ROOT, 'deploy', 'flowsphera')).read()
        self.assertIn('st postponed "$(date +%s)" 0', fs, 'a reapply waits for a running backup or upgrade')
        self.assertIn('flock -n -E 75 "$S/backup.lock" bash "$M" apply', fs, 'the apply holds the backups lock')
        self.assertIn('kill -0 "$ip"', fs, 'the installer running (web, CLI or a curl pipe) postpones it')
        src = open(os.path.join(ROOT, 'install.sh')).read()
        self.assertIn('if [ -d "$STATE" ] && [ ! -L "$STATE" ]; then { echo $$ > "$STATE/installer.pid"; } 2>/dev/null', src)
        self.assertIn('rm -f "$STATE/installer.pid"', src[src.index('# ------------------------------------------------------------------ done'):], 'removed when done')
        self.assertIn('[ "$ps0" -le $((fm + 300)) ] || ip=""', fs, 'the pid counts only if its process started before the file was written')
        self.assertNotIn('mkdir -p "$STATE" 2>/dev/null && echo $$', src, 'never made before the 1.x migration moves its folder there')
        self.assertIn('if [ "$want" != reapply ] && ! err=$(bash "$M" set "$want"', fs)

    def test_installer_runs_cap(self):
        src = open(os.path.join(ROOT, 'install.sh')).read()
        self.assertLess(src.index('ch-memory.sh" cap'), src.index('mem=$(bash "$PREFIX/app/deploy/ch-memory.sh" size)'))



class LimitedPage(unittest.TestCase):
    def test_current_size_is_the_one_it_has(self):
        """(review) Pro → Community with own size L: the page shows M as current and L as kept"""
        info = dict(BIG, own=6144, size='L', mb=4096)
        with mock.patch.object(M, '_read', lambda path, d: info if path == M.INFO else d):
            st = M.status(100, 5000, False)
        self.assertEqual((st['size'], st['chosen_size'], st['limited']), ('M', 'L', True))


class Postponed(unittest.TestCase):
    def test_asked_again_after_a_backup(self):
        """the root unit postponed the reapply (a backup was running): asked again an hour later, not called «stuck»"""
        info = dict(BIG, mb=4096, own=None)
        d = tempfile.mkdtemp()
        st = {'want': 'reapply', 'state': 'postponed'}
        real = M._read
        rd = lambda path, dflt: info if path == M.INFO else st if path == M.STATUS else real(path, dflt)      # noqa: E731
        with mock.patch.object(M, '_read', rd), mock.patch.object(M, 'PATH_UNIT', '/'), mock.patch.object(M, 'REAPPLY', os.path.join(d, 'r.json')), \
                mock.patch.object(M, 'change_state', lambda: {}), mock.patch.object(M, 'ask', lambda w: asked.append(w)):
            asked, seen, t = [], {}, 1_000_000
            M.follow_license(None, seen, now=t)
            self.assertEqual(M.follow_license(None, seen, now=t + 3600), ('asked', 8192))
            self.assertIsNone(M.follow_license(None, seen, now=t + 4000), 'postponed a moment ago: wait the hour')
            self.assertEqual(M.follow_license(None, seen, now=t + 7300), ('asked', 8192))
            self.assertEqual(asked, ['reapply', 'reapply'])


class StaleRecord(unittest.TestCase):
    def test_a_new_need_for_the_same_size_is_asked(self):
        """(review) a record of an earlier ask (4096 from 8192) does not block the same size needed again after the database
        got another size by other means (an upgrade with --license, the page)"""
        d = tempfile.mkdtemp()
        rec = os.path.join(d, 'r.json')
        with open(rec, 'w') as f:
            json.dump({'want': 4096, 'had': 8192, 't': 1, 'said': 2}, f)
        info = dict(BIG, mb=12288, own=12288)
        real = M._read
        with mock.patch.object(M, '_read', lambda path, dflt: info if path == M.INFO else real(path, dflt)), mock.patch.object(M, 'PATH_UNIT', '/'), \
                mock.patch.object(M, 'REAPPLY', rec), mock.patch.object(M, 'change_state', lambda: {}), mock.patch.object(M, 'ask', lambda w: asked.append(w)):
            asked, seen, t = [], {}, 1_000_000
            M.follow_license(5000, seen, now=t, pro=False)
            self.assertEqual(M.follow_license(5000, seen, now=t + 3600, pro=False), ('asked', 4096))


class Resolved(unittest.TestCase):
    def test_record_cleared_when_resolved_and_one_restart_only(self):
        """(review) the ask record is removed once the database has the size; a later need of the same size is asked again;
        an apply giving another size (root reads the license otherwise) is not repeated"""
        d = tempfile.mkdtemp(); rec = os.path.join(d, 'r.json')
        info = dict(BIG, mb=8192, own=None)
        real, st = M._read, {}
        rd = lambda path, dflt: info if path == M.INFO else st if path == M.STATUS else real(path, dflt)      # noqa: E731
        with mock.patch.object(M, '_read', rd), mock.patch.object(M, 'PATH_UNIT', '/'), \
                mock.patch.object(M, 'REAPPLY', rec), mock.patch.object(M, 'change_state', lambda: {}), mock.patch.object(M, 'ask', lambda w: asked.append(w)):
            asked, seen, t = [], {}, 1_000_000
            M.follow_license(5000, seen, now=t, pro=False)
            self.assertEqual(M.follow_license(5000, seen, now=t + 3600, pro=False), ('asked', 4096))
            info['mb'] = 4096                                   # given
            self.assertIsNone(M.follow_license(5000, seen, now=t + 4000, pro=False))
            self.assertFalse(os.path.exists(rec), 'resolved: the record is gone')
            info['mb'] = 8192                                   # Pro again (the upgrade with --license gave 8192), then it ends again
            M.follow_license(5000, seen, now=t + 9000, pro=False)
            self.assertEqual(M.follow_license(5000, seen, now=t + 12600, pro=False), ('asked', 4096), 'the same need asked again')
            info['mb'] = 2048                                   # OUR apply gave something else (the root side reads otherwise)
            st.update(want='reapply', state='done', ended=t + 12700)
            self.assertEqual(M.follow_license(5000, seen, now=t + 13000, pro=False), ('stuck', 4096), 'not a second restart')
            self.assertIsNone(M.follow_license(5000, seen, now=t + 90000, pro=False), 'said once')
            self.assertEqual(asked, ['reapply', 'reapply'])

    def test_postponed_note_only_while_pending(self):
        info = dict(BIG, mb=4096, own=None)
        with mock.patch.object(M, '_read', lambda path, d: info if path == M.INFO else d):
            self.assertFalse(M.status(100, 5000, False)['follow_pending'])
            self.assertTrue(M.status(100, None, True)['follow_pending'])


if __name__ == '__main__':
    unittest.main()
