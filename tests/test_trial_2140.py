"""(2.14.0) «Try Pro for 30 days» in Settings → License: only an installation without a license, only when the
administrator asks (nothing is sent by itself); what goes to the license server (e-mail, organisation, the activation
request, the unsalted hardware hash, the UI language) — and the hash is the same for a rewritten machine-id; the code
needs the License Agreement accepted and six digits; the license server's refusals said in the UI language; the trial
license and its lease stored like an activated key's. Run: python -m unittest discover -s tests"""
import hashlib
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
os.environ.setdefault('FT_STATE_DIR', tempfile.mkdtemp())
os.environ.setdefault('FT_CONFIG_DIR', tempfile.mkdtemp())
import common  # noqa: E402
import licensing  # noqa: E402
import api  # noqa: E402

HW = {'machine': 'c' * 32, 'board': '4c4c4544-0042-3510-8051-b4c04f4e3732', 'macs': ['52:54:00:aa:bb:cc', '2c:f0:5d:96:61:98']}


class HardwareHash(unittest.TestCase):
    def test_unsalted_and_order_free(self):
        h = licensing.hardware_hash(HW)
        self.assertEqual(h, hashlib.sha256(('4c4c4544-0042-3510-8051-b4c04f4e3732|2c:f0:5d:96:61:98,52:54:00:aa:bb:cc').encode()).hexdigest())
        self.assertEqual(licensing.hardware_hash({**HW, 'machine': 'f' * 32, 'macs': HW['macs'][::-1]}), h)   # machine-id rewritten
        self.assertEqual(licensing.hardware_hash({'machine': 'x', 'board': '', 'macs': []}), '')


class Trial(unittest.TestCase):
    def setUp(self):
        self.sent = []
        self.answer = {'sent': True, 'to': 'ad…@example.org'}
        patches = [mock.patch.object(licensing, '_post', side_effect=self.post),
                   mock.patch.object(licensing, 'request_code', return_value='FTR-TEST'),
                   mock.patch.object(licensing, 'hardware_hash', return_value='a' * 64),
                   mock.patch.object(api, 'edition', return_value={'status': 'community'}),
                   mock.patch.object(api, 'edition_info', return_value={'name': 'pro'}),
                   mock.patch.object(common, 'EULA_FILE', os.path.join(tempfile.mkdtemp(), 'eula.json'))]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def post(self, path, body, timeout=20):
        self.sent.append((path, body))
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer

    def test_request_sends_what_the_box_says(self):
        with mock.patch.object(api, 'get_lang', return_value='uk'):
            r = api.post_license_trial({'email': ' admin@example.org ', 'org': 'ТОВ  «Проба»'}, 'admin')
        self.assertEqual(r['to'], 'ad…@example.org')
        path, body = self.sent[0]
        self.assertEqual(path, '/v1/trial/request')
        self.assertEqual(body, {'email': 'admin@example.org', 'org': 'ТОВ «Проба»', 'lang': 'uk', 'request': 'FTR-TEST', 'hw': 'a' * 64})

    def test_only_without_a_license(self):
        api.edition.return_value = {'status': 'active'}
        with self.assertRaises(api.BadRequest):
            api.post_license_trial({'email': 'admin@example.org'}, 'admin')
        self.assertEqual(self.sent, [])

    def test_bad_input_sends_nothing(self):
        for b in ({'email': 'nope'}, {'code': '12345', 'accept_eula': True}, {'code': '123456'}):
            with self.assertRaises(api.BadRequest, msg=b):
                api.post_license_trial(b, 'admin')
        self.assertEqual(self.sent, [])

    def test_code_activates_and_records_the_eula(self):
        self.answer = {'license': 'FTL-TRIAL', 'lease': 'FTS-LEASE', 'chain': 'tok'}
        with mock.patch.object(licensing.ftcore, 'save_lease') as lease, mock.patch.object(common, '_check_new_license', side_effect=lambda t: t), \
             mock.patch.object(common, '_release_replaced'), mock.patch.object(common, '_write_license') as wrote, mock.patch.object(licensing, '_keep_chain'), \
             mock.patch.object(licensing, '_record'):
            api.post_license_trial({'code': '123 456', 'accept_eula': True}, 'yegor')
        path, body = self.sent[0]
        self.assertEqual((path, body['code'], body['request'], body['eula']['by'], body['eula']['how']), ('/v1/trial/confirm', '123456', 'FTR-TEST', 'yegor', 'web'))
        lease.assert_called_once_with('FTS-LEASE', licensing.STATE_DIR)
        wrote.assert_called_once_with('FTL-TRIAL')

    def test_refusals_in_the_ui_language(self):
        for code in ('had_trial', 'wrong_code', 'code_expired', 'no_mail', 'wait', 'network_limit', 'too_many_tries', 'codes_today'):
            self.answer = licensing.ServerError('english text from the server', code)
            with mock.patch.object(api, 'get_lang', return_value='uk'):
                with self.assertRaises(api.BadRequest) as cm:
                    api.post_license_trial({'email': 'admin@example.org'}, 'admin')
            self.assertNotIn('english', str(cm.exception), code)
            self.assertIn(str(cm.exception), [api.tr(m) for m in api._SERVER_MSGS.values()], code)


if __name__ == '__main__':
    unittest.main()
