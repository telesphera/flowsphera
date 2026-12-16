"""2.14.0 (Lab #437): a page's query KILLed in its first milliseconds can come back as HTTP 200 with no rows and no
exception (ClickHouse 24.8); ch() takes that for the cancel it is, so the API answers 409 «cancelled», not a traceback.
Run: python -m unittest discover -s tests"""
import io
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
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import api  # noqa: E402
import common  # noqa: E402

EMPTY = json.dumps({'meta': [{'name': 'c', 'type': 'UInt64'}], 'data': [], 'rows': 0,
                    'statistics': {'elapsed': 0.000006, 'rows_read': 0, 'bytes_read': 0}}).encode()


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def ask(tag):
    with mock.patch.object(common.urllib.request, 'urlopen', side_effect=lambda *a, **k: Resp(EMPTY)), \
            common.web_query(tag, {}):
        return common.ch('SELECT uniqExact(x) AS c FROM t', fmt='JSON')


class CancelledEmpty(unittest.TestCase):
    def test_empty_answer_of_a_cancelled_page_is_a_cancel(self):
        with mock.patch.object(api, 'ch'):            # the KILL itself is not sent
            api._cancel('ftw-aaaaaaaaaa-tab1-pageold-')
        with self.assertRaises(common.CHError) as cm:
            ask('ftw-aaaaaaaaaa-tab1-pageold')
        self.assertEqual(api.ch_error_answer(cm.exception), (409, 'cancelled'))

    def test_empty_answer_of_a_live_page_stays_empty(self):
        with mock.patch.object(api, 'ch'):
            api._cancel('ftw-bbbbbbbbbb-tab1-pageold-')
        self.assertEqual(ask('ftw-bbbbbbbbbb-tab1-pagenew'), [])
        self.assertEqual(ask(None), [])               # background queries (no page) never take it for a cancel

    def test_old_marks_expire(self):
        common.mark_cancelled('ftw-cccccccccc-tab1-p1-')
        with mock.patch.object(common.time, 'monotonic', return_value=common.time.monotonic() + common.CANCELLED_KEEP + 1):
            self.assertFalse(common.was_cancelled('ftw-cccccccccc-tab1-p1-abc'))


if __name__ == '__main__':
    unittest.main()
