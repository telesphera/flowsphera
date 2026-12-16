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
    def test_empty_answer_of_a_query_in_flight_during_the_kill_is_a_cancel(self):
        common.mark_cancelled('ftw-aaaaaaaaaa-tab1-pageold-')     # the KILL is under way
        with self.assertRaises(common.CHError) as cm:
            ask('ftw-aaaaaaaaaa-tab1-pageold')
        self.assertEqual(api.ch_error_answer(cm.exception), (409, 'cancelled'))
        t = common.time.monotonic()
        common.cancel_done('ftw-aaaaaaaaaa-tab1-pageold-')
        self.assertTrue(common.was_cancelled('ftw-aaaaaaaaaa-tab1-pageold-q1', t))     # started before the KILL was done

    def test_cancel_button_keeps_later_empty_answers_of_the_same_page(self):
        # review 16.12: the Cancel button keeps its page (same id); what it asks afterwards may honestly have no rows
        with mock.patch.object(api, 'ch'):            # the KILL itself is not sent
            api.cancel_page('tok', 'tab1', 'pagekept')
        tag = api._page_prefix('tok', 'tab1', 'pagekept')[:-1]
        self.assertEqual(ask(tag), [])

    def test_empty_answer_of_another_page_stays_empty(self):
        with mock.patch.object(api, 'ch'):
            api._cancel('ftw-bbbbbbbbbb-tab1-pageold-')
        self.assertEqual(ask('ftw-bbbbbbbbbb-tab1-pagenew'), [])
        self.assertEqual(ask(None), [])               # background queries (no page) never take it for a cancel

    def test_overlapping_cancels_done_only_when_the_last_is(self):
        p = 'ftw-dddddddddd-tab1-p1-'
        common.mark_cancelled(p)              # the browser leaves the page…
        common.mark_cancelled(p)              # …as Cancel is pressed
        common.cancel_done(p)                 # the first KILL returns, the second still runs
        self.assertTrue(common.was_cancelled(p + 'q', common.time.monotonic() + 1))
        common.cancel_done(p)
        self.assertFalse(common.was_cancelled(p + 'q', common.time.monotonic() + 1))

    def test_old_marks_expire(self):
        common.mark_cancelled('ftw-cccccccccc-tab1-p1-')
        t = common.time.monotonic()
        with mock.patch.object(common.time, 'monotonic', return_value=t + common.CANCELLED_KEEP + 1):
            self.assertFalse(common.was_cancelled('ftw-cccccccccc-tab1-p1-abc', t))


if __name__ == '__main__':
    unittest.main()
