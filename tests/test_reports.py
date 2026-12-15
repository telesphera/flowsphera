"""Scheduled reports (1.10.0): periods in the report's time zone, the schedule (due, sent once, retried, given up),
the settings checks and the PDF itself (both languages, an empty period)."""
import datetime
import os
import re
import sys
import tempfile
import unittest
from unittest import mock
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault('FT_STATE_DIR', tempfile.mkdtemp())

import common  # noqa: E402
import notify  # noqa: E402
import reports  # noqa: E402

KYIV = ZoneInfo('Europe/Kyiv')


def ts(*a):
    return int(datetime.datetime(*a, tzinfo=KYIV).timestamp())


def fake_call(log=None):
    """The API as reports.collect sees it, with made-up numbers (documentation addresses only)."""
    def call(path, q):
        if log is not None:
            log.append((path, q))
        t0, t1 = (int(q['from'][0]), int(q['to'][0])) if q.get('from') else (0, 0)
        if path == '/api/summary':
            return {'bytes': 9_000_000_000, 'up': 1_000_000_000, 'down': 8_000_000_000, 'flows': 123456, 'packets': 1, 'p_bytes': 8_000_000_000,
                    'p_flows': 100000, 'hosts': 12, 'p_hosts': 10, 'ips': 512, 'p_ips': 400, 'has_prev': True, 'oldest': t0}
        if path == '/api/series':
            return {'step': 3600, 'rows': [[t, 2_000_000, 300_000, 0, 10] for t in range(t0, t1, 3600)]}
        if path == '/api/top':
            dim = q['dim'][0]
            row = {'int_ip': {'k': '192.0.2.10', 'name': 'printer', 'net': 'Office'}, 'asn': {'k': '64500', 'as_org': 'Example Net', 'country': 'UA'},
                   'service': {'k': 'Example', 'l7': 'HTTPS'}, 'country': {'k': 'UA'}, 'net': {'k': 'Office', 'hosts': 3},
                   'app': {'k': 'Microsoft.Teams', 'hosts': 4, 'users': 2}, 'user_name': {'k': 'corp\\anna'},       # (2.4.0)
                   'ext_port': {'k': '443', 'l7': 'HTTPS', 'proto_n': 6, 'service': 'Example'}}[dim]
            rows = [dict(row, up=100_000_000, dn=900_000_000)] * 3
            if dim == 'app':          # a FortiGate application whose name has not arrived yet
                rows.append({'k': '#40568', 'hosts': 1, 'users': 0, 'up': 1_000, 'dn': 2_000})
            return {'total': 9_000_000_000, 'rows': rows}
        if path == '/api/apps':              # (2.4.0) the Applications page
            return {'apps': 42, 'named_bytes': 6_000_000_000, 'naming_bytes': 8_000_000_000, 'categories': [['Collaboration', 5_000_000_000], ['', 1_000_000_000]],
                    'new': [['Hotspot.Shield', 300_000_000]], 'new_looks': True, 'new_days': 7, 'cats': {'Microsoft.Teams': 'Collaboration', 'Hotspot.Shield': 'Proxy'}}
        if path == '/api/qos':               # (2.4.0) the QoS page
            return {'names': {'0': 'CS0', '46': 'EF'}, 'classes': [{'k': 0, 'bytes': 8_000_000_000, 'packets': 1, 'flows': 900}, {'k': 46, 'bytes': 500_000_000, 'packets': 1, 'flows': 40},
                                                                  {'k': 255, 'bytes': 1_000, 'packets': 1, 'flows': 1}, {'k': 7, 'bytes': 1_000, 'packets': 1, 'flows': 1}],
                    'remarked': [{'device': '192.0.2.1', 'device_name': 'fw', 'from': 46, 'to': 0, 'bytes': 100_000_000}], 'both_known': 8_500_000_000}
        if path == '/api/ingest':            # (2.4.0) records/s per device and step, the busiest minutes, the limit
            return {'from': t0, 'to': t1, 'step': 3600, 'limit': 5000, 'rows': [[t, a, 12.5] for t in range(t0, t1, 3600) for a in ('192.0.2.1', '192.0.2.9')],
                    'peak': [[t0, 40.0], [t0 + 3600, 55.5]], 'drops': [[t0, 10]]}
        if path == '/api/ifload':            # (2.4.0) Through device: two interfaces, one with a capacity
            v = lambda b, pct: {'avg': 1e6, 'p95': 5e6, 'peak': 9e6, 'bytes': b, 'avg_pct': pct, 'p95_pct': pct, 'peak_pct': pct}      # noqa: E731
            return {'interfaces': [{'index': 1, 'name': 'wan1', 'role': 'wan', 'in': v(9_000_000, 5.0), 'out': v(1_000_000, 0.5)},
                                   {'index': 7, 'name': '', 'role': '', 'in': v(1_000, None), 'out': v(0, None)},
                                   {'index': 9, 'name': 'idle', 'role': '', 'in': v(0, None), 'out': v(0, None)}]}
        if path == '/api/alerts':
            return {'alerts': [{'sev': 'warn', 'kind': 'port_scan', 'title': 'Port scan', 'text': '203.0.113.5 tried 9 ports of ours.',
                                'when': '2026-10-12 10:00:00', 'last': '2026-10-12 10:00:00', 'stored': True}] * 20}
        if path == '/api/conversations':     # (1.18.0) the biggest pairs and the new ones
            pair = {'int_ip': '192.0.2.10', 'ext_ip': '198.51.100.7', 'name': 'printer', 'ext_name': '', 'service': 'Example',
                    'country': 'UA', 'asn': 64500, 'owner': 'Example Net', 'up': 100_000_000, 'dn': 900_000_000, 'fl': 10,
                    'first': t0, 'last': t1, 'prev': 0, 'new': True}
            return {'total': {'pairs': 1234, 'bytes': 9_000_000_000, 'prev_pairs': 1100, 'new_owners': 5, 'new_pairs': 17,
                              'new_bytes': 300_000_000, 'countries': 12, 'top_countries': ['UA']}, 'new_from': t0 - 7 * 86400,
                    'pairs': [pair] * int(q.get('limit', ['12'])[0]), 'new': [pair] * 3}
        if path == '/api/sites/summary':     # (2.13.0) the Sites page
            return {'sites': [{'name': 'Kyiv office', 'city': 'Kyiv', 'country': 'UA', 'devices': ['192.0.2.1', '192.0.2.2'], 'edge': ['192.0.2.1'],
                               'up': 100_000_000, 'down': 900_000_000, 'online': 2, 'top_service': 'Example', 'events': 3},
                              # (2.14.0, #23) a site by networks: no devices of its own (online None)
                              {'name': 'Azure', 'kind': 'nets', 'nets': ['10.50.0.0/16'], 'ifaces': [['192.0.2.2', 12]], 'devices': [], 'edge': [],
                               'up': 1_000_000, 'down': 2_000_000, 'online': None, 'top_service': 'Example', 'events': 0}],
                    'names': {'192.0.2.1': 'fw', '192.0.2.2': 'core'}, 'unassigned': None, 'step': 3600}
        if path == '/api/devices':
            return {'devices': [{'ip': '192.0.2.1', 'name': 'fw', 'proto': 'IPFIX', 'rps': 12.5, 'loss_pct': 0, 'last': ts(2026, 10, 20), 'configured': True,
                                 'aliases': ['192.0.2.9']}], 'ignored': ['198.51.100.200']}
        if path == '/api/capacity':          # (1.13.0) a WAN that fills in 40 days, a quiet LAN port, one without a capacity
            fc = lambda full: {'growth_pct_month': 12.5, 'direction': 'up', 'clear': True, 'horizon': 60, 'full_in': full, 'over_in': None, 'busy_pct': 60}  # noqa: E731
            d = lambda pct, full: {'p95': pct * 1e6, 'peak': 2 * pct * 1e6, 'avg': pct * 5e5, 'bytes': 1, 'p95_pct': pct, 'peak_pct': 2 * pct,      # noqa: E731
                                    'trend': {'slope': 1, 'level': 1, 'busy': 1, 'days': 30, 'last_day': ts(2026, 10, 18)}, 'forecast': fc(full), 'status': 'ok'}
            return {'days': int(q['days'][0]), 'full_pct': 85, 'watch_pct': 70, 'interfaces': [
                {'device_name': 'fw', 'name': 'wan1', 'cap_in': 100, 'cap_out': 100, 'worst': 'in', 'status': 'soon', 'in': d(60, 40), 'out': d(20, None)},
                {'device_name': 'fw', 'name': 'lan', 'cap_in': 1000, 'cap_out': 1000, 'worst': 'out', 'status': 'ok', 'in': d(2, None), 'out': d(3, None),
                 'source': 'snmp', 'seen_pct': {'in': 58.0, 'out': 97.0}},
                {'device_name': 'fw', 'name': 'dmz', 'cap_in': 0, 'cap_out': 0, 'worst': 'in', 'status': 'unknown', 'in': d(0, None), 'out': d(0, None)}]}
        raise AssertionError(path)
    return call


class Periods(unittest.TestCase):
    def rep(self, every, at='07:00'):
        return reports.validate({'name': 'x', 'every': every, 'at': at, 'tz': 'Europe/Kyiv', 'sections': ['summary']})

    def test_day(self):
        r = self.rep('day')
        self.assertEqual(reports.period(r, ts(2026, 10, 18, 0, 30)), (ts(2026, 10, 17), ts(2026, 10, 18)))
        self.assertEqual(reports.period(r, ts(2026, 10, 18, 0, 30), back=1), (ts(2026, 10, 16), ts(2026, 10, 17)))
        self.assertEqual(reports.send_time(r, ts(2026, 10, 18)), ts(2026, 10, 18, 7, 0))

    def test_week_is_monday_to_sunday(self):
        r = self.rep('week')
        for now in (ts(2026, 10, 19, 0, 1), ts(2026, 10, 21, 12), ts(2026, 10, 25, 23, 59)):
            self.assertEqual(reports.period(r, now), (ts(2026, 10, 12), ts(2026, 10, 19)))
        self.assertEqual(datetime.datetime.fromtimestamp(reports.period(r, ts(2026, 10, 21))[0], KYIV).weekday(), 0)

    def test_week_over_the_clock_change(self):
        r = self.rep('week')      # summer time ends on 25 October 2026: that week is 7 days and an hour long
        t0, t1 = reports.period(r, ts(2026, 10, 27))
        self.assertEqual((t0, t1), (ts(2026, 10, 19), ts(2026, 10, 26)))
        self.assertEqual(t1 - t0, 7 * 86400 + 3600)

    def test_month(self):
        r = self.rep('month')
        self.assertEqual(reports.period(r, ts(2026, 11, 1, 6)), (ts(2026, 10, 1), ts(2026, 11, 1)))
        self.assertEqual(reports.period(r, ts(2026, 3, 15)), (ts(2026, 2, 1), ts(2026, 3, 1)))
        self.assertEqual(reports.period(r, ts(2026, 1, 15), back=1), (ts(2025, 11, 1), ts(2025, 12, 1)))
        common.set_lang('en')
        self.assertEqual(reports.period_label(r, ts(2026, 10, 1), ts(2026, 11, 1)), 'October 2026')

    def test_chosen_weekday(self):
        r = reports.validate({'name': 'x', 'every': 'week', 'wday': 4, 'tz': 'Europe/Kyiv', 'sections': ['summary']})   # Fridays
        self.assertEqual(reports.period(r, ts(2026, 10, 18, 12)), (ts(2026, 10, 9), ts(2026, 10, 16)))      # Fri 9 — Thu 15
        self.assertEqual(reports.period(r, ts(2026, 10, 16, 0, 1)), (ts(2026, 10, 9), ts(2026, 10, 16)))
        self.assertEqual(reports.period(r, ts(2026, 10, 15, 23)), (ts(2026, 10, 2), ts(2026, 10, 9)))
        self.assertEqual(reports.next_send(r, ts(2026, 10, 16), ts(2026, 10, 18)), ts(2026, 10, 23, 7, 0))

    def test_chosen_day_of_the_month(self):
        r = reports.validate({'name': 'x', 'every': 'month', 'mday': 15, 'tz': 'Europe/Kyiv', 'sections': ['summary']})
        self.assertEqual(reports.period(r, ts(2026, 10, 18)), (ts(2026, 9, 15), ts(2026, 10, 15)))
        self.assertEqual(reports.period(r, ts(2026, 10, 14)), (ts(2026, 8, 15), ts(2026, 9, 15)))
        self.assertEqual(reports.period(r, ts(2026, 1, 20)), (ts(2025, 12, 15), ts(2026, 1, 15)))
        self.assertEqual(reports.period_label(r, ts(2026, 9, 15), ts(2026, 10, 15)), '2026-09-15 — 2026-10-14')
        for bad in ({'mday': 29}, {'mday': 0}, {'wday': 7}):
            with self.subTest(bad), self.assertRaises(ValueError):
                reports.validate({'name': 'x', 'every': 'month', 'tz': 'Europe/Kyiv', 'sections': ['summary'], **bad})

    def test_next_send(self):
        r = self.rep('day', '06:30')
        now = ts(2026, 10, 18, 5)
        self.assertEqual(reports.next_send(r, 0, now), ts(2026, 10, 18, 6, 30))                # yesterday not sent yet
        self.assertEqual(reports.next_send(r, ts(2026, 10, 18), now), ts(2026, 10, 19, 6, 30))  # sent: tomorrow's


class Cover(unittest.TestCase):
    """A period without (all) its records: never bare zeros."""
    r = reports.validate({'name': 'x', 'every': 'week', 'tz': 'Europe/Kyiv', 'sections': list(reports.SECTIONS)})
    t0, t1 = ts(2026, 10, 5), ts(2026, 10, 12)

    def sm(self, b, oldest):
        return {'summary': {'bytes': b, 'oldest': oldest}}

    def test_kinds(self):
        c = lambda b, o, now=ts(2026, 10, 18, 16, 2): reports.cover(self.r, self.sm(b, o), self.t0, self.t1, now)     # noqa: E731
        self.assertEqual(c(5, self.t0)['kind'], 'full')
        self.assertEqual(c(5, ts(2026, 10, 8, 10)), {'kind': 'part', 't0': ts(2026, 10, 8, 10), 't1': self.t1})
        self.assertEqual(c(0, ts(2026, 10, 16, 10, 20)), {'kind': 'later', 't0': ts(2026, 10, 16, 10, 20), 't1': ts(2026, 10, 18, 16, 0)})
        self.assertEqual(c(0, ts(2026, 10, 1))['kind'], 'silent')
        self.assertEqual(c(0, 0)['kind'], 'none')
        self.assertEqual(c(0, ts(2026, 10, 18, 16), now=ts(2026, 10, 18, 16, 2))['kind'], 'none')       # began a moment ago
        later = c(0, ts(2026, 9, 1) + 86400 * 30, now=ts(2026, 12, 1))                                   # at most one period
        self.assertEqual(later['t1'] - later['t0'] <= self.t1 - self.t0, True)

    def test_the_report_shows_what_there_is(self):
        log = []
        base = fake_call(log)
        first = ts(2026, 10, 16, 10, 20)
        def call(path, q):
            out = base(path, q)
            if path == '/api/summary':
                inside = int(q['to'][0]) > first
                out.update(bytes=out['bytes'] if inside else 0, oldest=first)
            return out
        with mock.patch('time.time', return_value=ts(2026, 10, 18, 16, 3)):
            pdf, data = reports.make(self.r, self.t0, self.t1, call)
        self.assertEqual(data['cover']['kind'], 'later')
        self.assertEqual(data['summary']['bytes'], 9_000_000_000)          # the second collect, over what there is
        self.assertIn(str(first), {q['from'][0] for p, q in log if 'from' in q})
        common.set_lang('uk')
        title, text = reports.cover_note(self.r, data['cover'], self.t0, self.t1)
        self.assertIn('2026-10-05 — 2026-10-11', title)
        self.assertIn('2026-10-16 10:20', text)
        common.set_lang('en')


class Once(unittest.TestCase):
    """A report of any period (an incident): checked, never replaced by another period."""
    def test_checks_and_cover(self):
        now = ts(2026, 10, 18, 17)
        r = reports.once({'tz': 'Europe/Kyiv', 'sections': ['summary'], 'f': [{'k': 'device', 'v': '192.0.2.1'}]}, ts(2026, 10, 17, 2, 10), ts(2026, 10, 17, 3, 40), now)
        self.assertEqual((r['every'], r['on'], r['id']), ('custom', False, ''))
        common.set_lang('en')
        self.assertEqual(r['name'], 'Report for a period')
        self.assertEqual(reports.period_label(r, ts(2026, 10, 17, 2, 10), ts(2026, 10, 17, 3, 40)), '2026-10-17 02:10 — 2026-10-17 03:40')
        self.assertEqual(reports.file_name(r, ts(2026, 10, 17, 2, 10)), 'flowsphera-report-for-a-period-2026-10-17_0210.pdf')
        for t0, t1 in ((now - 100, now), (now + 10, now + 900), (ts(2026, 10, 17), ts(2026, 10, 17, 0, 4))):
            with self.subTest((t0, t1)), self.assertRaises(ValueError):
                reports.once({'sections': ['summary']}, t0, t1, now)
        c = reports.cover(r, {'summary': {'bytes': 0, 'oldest': ts(2026, 10, 18)}}, ts(2026, 10, 17, 2, 10), ts(2026, 10, 17, 3, 40), now)
        self.assertEqual(c['kind'], 'before')                    # no other period shown instead of the incident
        self.assertIn('2026-10-18 00:00', reports.cover_note(r, c, ts(2026, 10, 17, 2, 10), ts(2026, 10, 17, 3, 40))[1])
        pdf, data = reports.make(r, ts(2026, 10, 17, 2, 10), ts(2026, 10, 17, 3, 40), fake_call())
        self.assertTrue(pdf.startswith(b'%PDF'))
        self.assertEqual(data['cover']['kind'], 'full')


class Settings(unittest.TestCase):
    def test_checks(self):
        ok = {'name': 'Weekly', 'every': 'week', 'tz': 'Europe/Kyiv', 'sections': ['summary', 'nonsense']}
        r = reports.validate(dict(ok, to='a@example.com; b@example.com', f=[{'k': 'net', 'v': 'Office'}, {'k': 'evil', 'v': 'x'}]))
        self.assertEqual(r['to'], ['a@example.com', 'b@example.com'])
        self.assertEqual(r['f'], [{'k': 'net', 'v': 'Office', 'neg': False}])
        self.assertEqual(r['sections'], ['summary'])
        self.assertTrue(r['id'])
        for bad in ({'name': ''}, {'every': 'hour'}, {'at': '25:00'}, {'tz': 'Mars/Base'}, {'to': ['not mail']}, {'sections': []}):
            with self.subTest(bad), self.assertRaises(ValueError):
                reports.validate(dict(ok, **bad))


class Schedule(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.p = [mock.patch.object(reports, 'CONFIG', os.path.join(self.dir, 'r.json')),
                  mock.patch.object(reports, 'STATE', os.path.join(self.dir, 's.json')),
                  mock.patch.object(notify, 'load', lambda: dict(notify.defaults(), email=dict(notify.defaults()['email'], host='mail.example.com',
                                                                                               sender='ft@example.com', to=['noc@example.com'])))]
        for p in self.p:
            p.start()
        self.sent = []
        self.smtp = mock.patch.object(notify, 'smtp_send', lambda m, msg, timeout=20: self.sent.append((m, msg)))
        self.smtp.start()

    def tearDown(self):
        self.smtp.stop()
        for p in self.p:
            p.stop()

    def test_a_new_report_waits_for_the_next_period_then_sends_once(self):
        with mock.patch('time.time', return_value=ts(2026, 10, 18, 9)):
            r = reports.upsert({'name': 'Daily', 'every': 'day', 'at': '07:00', 'tz': 'Europe/Kyiv', 'lang': 'uk',
                                'sections': list(reports.SECTIONS)})
        quiet = lambda *a, **k: None      # noqa: E731
        self.assertEqual(reports.tick(fake_call(), now=ts(2026, 10, 18, 9), log=quiet), [])          # yesterday: created after its hour
        self.assertEqual(reports.tick(fake_call(), now=ts(2026, 10, 19, 6, 59), log=quiet), [])      # not its hour yet
        log = []
        self.assertEqual(reports.tick(fake_call(log), now=ts(2026, 10, 19, 7, 0), log=quiet), [r['id']])
        self.assertEqual(reports.tick(fake_call(), now=ts(2026, 10, 19, 7, 5), log=quiet), [])       # once
        m, msg = self.sent[0]
        self.assertEqual(m['to'], ['noc@example.com'])                 # no own recipients: those of the notifications
        pdf = [p for p in msg.iter_attachments()][0]
        self.assertEqual(pdf.get_content_type(), 'application/pdf')
        self.assertTrue(pdf.get_payload(decode=True).startswith(b'%PDF'))
        self.assertIn('2026-10-18', msg['Subject'])
        self.assertEqual({q['from'][0] for p, q in log if 'from' in q}, {str(ts(2026, 10, 18))})
        st = reports.status(now=ts(2026, 10, 19, 7, 5))[r['id']]
        self.assertEqual(st['sent_period'], '2026-10-18')
        self.assertEqual(st['next'], ts(2026, 10, 20, 7, 0))

    def test_failures_are_retried_then_given_up(self):
        with mock.patch('time.time', return_value=ts(2026, 10, 17, 9)):
            r = reports.upsert({'name': 'D', 'every': 'day', 'tz': 'Europe/Kyiv', 'sections': ['summary'], 'to': ['x@example.com']})
        self.smtp.stop()
        quiet = lambda *a, **k: None      # noqa: E731
        with mock.patch.object(notify, 'smtp_send', side_effect=notify.MailError('No answer from mail.example.com:587.')):
            t = ts(2026, 10, 18, 7)
            self.assertEqual(reports.tick(fake_call(), now=t, log=quiet), [])
            self.assertIn('No answer', reports.status()[r['id']]['error'])
            self.assertEqual(reports.tick(fake_call(), now=t + 60, log=quiet), [])            # waits 15 minutes
            self.assertEqual(reports.load_state()[r['id']]['tries'], 1)
            for i in range(1, reports.TRIES):
                reports.tick(fake_call(), now=t + i * reports.RETRY, log=quiet)
            self.assertEqual(reports.load_state()[r['id']]['done'], ts(2026, 10, 18))        # given up for that day
        self.smtp.start()
        self.assertEqual(reports.tick(fake_call(), now=ts(2026, 10, 18, 23), log=quiet), [])
        self.assertEqual(reports.tick(fake_call(), now=ts(2026, 10, 19, 7, 1), log=quiet), [r['id']])   # the next day goes

    def test_off_and_deleted(self):
        with mock.patch('time.time', return_value=ts(2026, 10, 17, 9)):
            r = reports.upsert({'name': 'D', 'every': 'day', 'tz': 'Europe/Kyiv', 'sections': ['summary']})
            reports.upsert(dict(r, on=False))
        self.assertEqual(reports.tick(fake_call(), now=ts(2026, 10, 18, 8), log=lambda *a: None), [])
        reports.remove(r['id'])
        self.assertEqual(reports.load(), [])
        with self.assertRaises(ValueError):
            reports.remove(r['id'])

    def test_send_now_is_shown_but_keeps_the_schedule(self):
        with mock.patch('time.time', return_value=ts(2026, 10, 18, 9)):
            r = reports.upsert({'name': 'D', 'every': 'day', 'tz': 'Europe/Kyiv', 'sections': ['summary']})
        done = reports.load_state()[r['id']]['done']
        reports.note_sent(r, '2026-10-17', 2, now=ts(2026, 10, 18, 10))
        s = reports.load_state()[r['id']]
        self.assertEqual((s['done'], s['sent_period'], s['to']), (done, '2026-10-17', 2))

    def test_without_a_mail_server_nothing_is_tried(self):
        with mock.patch('time.time', return_value=ts(2026, 10, 17, 9)):
            r = reports.upsert({'name': 'D', 'every': 'day', 'tz': 'Europe/Kyiv', 'sections': ['summary'], 'to': ['x@example.com']})
        with mock.patch.object(notify, 'load', notify.defaults):
            self.assertEqual(reports.tick(fake_call(), now=ts(2026, 10, 18, 7, 1), log=lambda *a: None), [])
            st = reports.load_state()[r['id']]
            self.assertIn('blocked', st)
            self.assertNotIn('tries', st)
            self.assertTrue(reports.status()[r['id']]['blocked'])
        self.assertEqual(reports.tick(fake_call(), now=ts(2026, 10, 18, 7, 2), log=lambda *a: None), [r['id']])   # set up: it goes
        self.assertEqual(reports.status()[r['id']]['blocked'], '')

    def test_mail_server_alone_keeps_the_notifications(self):
        cfg = notify.defaults()
        cfg['email'].update(on=False, to=['noc@example.com'], min_sev='crit', lang='en')
        new = notify.validate_server({'host': 'smtp.example.com', 'port': 465, 'security': 'ssl', 'sender': 'ft@example.com',
                                      'user': 'ft', 'password': 'secret', 'to': ['evil@example.com'], 'on': True}, cfg)
        m = new['email']
        self.assertEqual((m['host'], m['port'], m['security'], m['sender'], m['password']), ('smtp.example.com', 465, 'ssl', 'ft@example.com', 'secret'))
        self.assertEqual((m['on'], m['to'], m['min_sev'], m['lang']), (False, ['noc@example.com'], 'crit', 'en'))
        self.assertNotIn('password', notify.server_public(new))
        self.assertTrue(notify.server_public(new)['ready'])
        kept = notify.validate_server({'host': 'smtp.example.com', 'user': 'ft', 'password': ''}, new)
        self.assertEqual(kept['email']['password'], 'secret')          # an empty password keeps the saved one
        with self.assertRaises(ValueError):
            notify.validate_server({'host': 'bad host!'}, cfg)
        with self.assertRaises(ValueError):
            notify.test_server(new, 'not mail', 'en')

    def test_saving_the_notifications_keeps_the_mail_server(self):
        cfg = notify.validate_server({'host': 'smtp.example.com', 'port': 465, 'security': 'ssl', 'sender': 'ft@example.com',
                                      'user': 'ft', 'password': 'secret'}, notify.defaults())
        new = notify.validate({'telegram': {}, 'email': {'on': True, 'to': 'noc@example.com', 'min_sev': 'crit'}}, cfg)
        m = new['email']
        self.assertEqual((m['host'], m['port'], m['security'], m['sender'], m['user'], m['password']),
                         ('smtp.example.com', 465, 'ssl', 'ft@example.com', 'ft', 'secret'))
        self.assertEqual((m['on'], m['to'], m['min_sev']), (True, ['noc@example.com'], 'crit'))
        with self.assertRaises(ValueError):                 # e-mail on without a mail server: says where to set it up
            notify.validate({'telegram': {}, 'email': {'on': True, 'to': 'noc@example.com'}}, notify.defaults())

    def test_deleting_the_mail_server(self):
        cfg = notify.validate_server({'host': 'smtp.example.com', 'sender': 'ft@example.com', 'user': 'ft', 'password': 'secret'}, notify.defaults())
        cfg['email'].update(on=True, to=['noc@example.com'], min_sev='crit')
        m = notify.clear_server(cfg)['email']
        self.assertEqual((m['host'], m['user'], m['password'], m['sender'], m['on']), ('', '', '', '', False))
        self.assertEqual((m['to'], m['min_sev']), (['noc@example.com'], 'crit'))          # kept for a server set up later
        self.assertFalse(notify.server_public(notify.clear_server(cfg))['ready'])

    def test_no_mail_server(self):
        r = reports.validate({'name': 'D', 'every': 'day', 'sections': ['summary']})
        with mock.patch.object(notify, 'load', notify.defaults):
            with self.assertRaises(ValueError):
                reports.send(r, ts(2026, 10, 17), ts(2026, 10, 18), fake_call())


class Pdf(unittest.TestCase):
    def test_both_languages_and_every_part(self):
        for lang in ('en', 'uk'):
            r = reports.validate({'name': 'Звіт / Report', 'every': 'week', 'tz': 'Europe/Kyiv', 'lang': lang,
                                  'sections': list(reports.SECTIONS)})
            t0, t1 = reports.period(r, ts(2026, 10, 20))
            pdf, data = reports.make(r, t0, t1, fake_call(), '1.10.0')
            self.assertTrue(pdf.startswith(b'%PDF') and len(pdf) > 10000, lang)
            self.assertEqual(len(data['events']), 20)
            self.assertEqual(data['capacity']['days'], 30)           # a week's report: the trend over 30 days
            self.assertEqual(len(data['conversations']['pairs']), reports.CONV_ROWS)
            self.assertIn(b'Manrope-ExtraBold', pdf)
            # (2.4.0) every page with something for a report is in it
            self.assertEqual(data['applications']['summary']['apps'], 42)
            self.assertTrue(data['applications']['users']['rows'] and data['ports']['rows'] and data['usage']['rows'])
            self.assertEqual(data['qos']['remarked'][0]['to'], 0)
            self.assertEqual(data['ingest']['limit'], 5000)
            self.assertEqual([x['name'] for x in data['interfaces']], ['fw'])
            self.assertEqual(data['ignored'], ['198.51.100.200'])

    def test_a_site_by_networks_in_the_sites_part(self):
        """(review 15.12) its row said «None/0» on air: now «—» and its networks / interfaces where devices stand"""
        import subprocess, tempfile as tf
        r = reports.validate({'name': 'R', 'every': 'week', 'tz': 'Europe/Kyiv', 'lang': 'en', 'sections': ['sites']})
        t0, t1 = reports.period(r, ts(2026, 10, 20))
        pdf, _ = reports.make(r, t0, t1, fake_call(), '2.14.0')
        with tf.NamedTemporaryFile(suffix='.pdf') as f:
            f.write(pdf)
            f.flush()
            text = subprocess.run(['pdftotext', '-layout', f.name, '-'], capture_output=True, text=True).stdout
        self.assertIn('Azure', text)
        self.assertNotIn('None', text)
        self.assertIn('10.50.0.0/16', text)
        self.assertIn('core #12', text)
        self.assertIn('2/2', text)                               # the real site keeps its on-air count

    def test_an_empty_period(self):
        def empty(path, q):
            if path == '/api/summary':
                return {'bytes': 0, 'up': 0, 'down': 0, 'flows': 0, 'hosts': 0, 'ips': 0, 'p_bytes': 0, 'p_flows': 0, 'p_hosts': 0,
                        'p_ips': 0, 'has_prev': False, 'oldest': 0}
            return {'series': {'step': 300, 'rows': []}, 'alerts': [], 'devices': [], 'rows': [], 'total': 0, 'step': 300, 'interfaces': [], 'days': 30,
                    'full_pct': 85, 'watch_pct': 70}
        r = reports.validate({'name': 'Empty', 'every': 'day', 'sections': list(reports.SECTIONS)})
        pdf, _ = reports.make(r, ts(2026, 10, 17), ts(2026, 10, 18), empty)
        self.assertTrue(pdf.startswith(b'%PDF'))

    def test_one_bucket_is_drawn(self):
        def one(path, q):
            out = fake_call()(path, q)
            if path == '/api/series':
                out = {'step': 300, 'rows': [[ts(2026, 10, 17, 17, 50), 40_000_000, 3_000_000, 0, 9]]}
            if path == '/api/summary':
                out['oldest'] = ts(2026, 10, 17, 17, 54)
            return out
        r = reports.validate({'name': 'x', 'every': 'day', 'tz': 'Europe/Kyiv', 'sections': ['summary', 'chart']})
        pdf, data = reports.make(r, ts(2026, 10, 17), ts(2026, 10, 18), one)
        self.assertEqual(data['cover']['kind'], 'part')
        self.assertTrue(pdf.startswith(b'%PDF'))

    def test_numbers(self):
        self.assertEqual(reports.fmt_b(9_340_000_000), '9.34 GB')
        self.assertEqual(reports.fmt_b(512), '512 B')
        self.assertEqual(reports.delta(110, 100), '↑ 10%')
        self.assertEqual(reports.delta(90, 100), '↓ 10%')
        self.assertEqual(reports.delta(5, 0), '')
        self.assertEqual(reports.fmt_n(1196826), '1 196 826')


if __name__ == '__main__':
    unittest.main()


class NewSections(unittest.TestCase):
    """(1.13.0) A report made before Link capacity existed gets it once; switched off later, it stays off."""
    def test_once(self):
        import tempfile, json as js
        with tempfile.TemporaryDirectory() as d, mock.patch.object(reports, 'CONFIG', os.path.join(d, 'r.json')):
            old = ['summary', 'hosts', 'events', 'devices']
            with open(reports.CONFIG, 'w') as f:
                js.dump({'reports': [{'id': 'a1', 'name': 'Old', 'sections': old}]}, f)
            r = reports.load()[0]
            # (1.18.0) Conversations came later still: an old report gets both, once
            # (2.4.0) and the parts of the pages that had none: Applications, Ports, Usage, QoS, Interfaces; (2.13.0) Sites
            self.assertEqual(r['sections'], ['summary', 'sites', 'hosts', 'conversations', 'applications', 'ports', 'usage', 'qos', 'interfaces',
                                             'capacity', 'events', 'devices'])
            r['sections'] = old                                  # the user switches it off again and saves
            with open(reports.CONFIG, 'w') as f:
                js.dump({'reports': [reports.validate(r)]}, f)
            self.assertNotIn('capacity', reports.load()[0]['sections'])


class Parts240(unittest.TestCase):
    """(2.4.0) the parts added for the pages that had none in reports"""
    def test_every_new_part_is_in_the_form_and_offered_to_old_reports_once(self):
        for k in ('applications', 'ports', 'usage', 'qos', 'interfaces'):
            self.assertIn(k, reports.SECTIONS)
            self.assertEqual(reports.NEW_SECTIONS[k], '2.4.0')
        app = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'web', 'app.js')).read()
        m = re.search(r'const REP_SECTIONS = \(\) => \(\{(.*?)\}\);', app, re.S)
        self.assertEqual(re.findall(r'(\w+):T\(', m.group(1)), list(reports.SECTIONS))      # the form lists them in the PDF's order

    def test_texts_of_the_new_parts(self):
        r = reports.validate({'name': 'R', 'every': 'week', 'tz': 'Europe/Kyiv', 'lang': 'en', 'sections': list(reports.SECTIONS)})
        t0, t1 = reports.period(r, ts(2026, 10, 20))
        seen = []
        real = reports.tr
        def spy(s, **kw):
            seen.append(s)
            return real(s, **kw)
        with mock.patch.object(reports, 'tr', spy):
            reports.make(r, t0, t1, fake_call(), '2.4.0')
        for s in ('Applications', 'Categories', 'Users', 'New applications', 'Ports', 'Usage by host', 'Traffic classes (DSCP)',
                  'Interfaces', 'earlier: {addrs}', 'Busiest minute: {n} records/s ({when}).', 'The license allows {n} records/s.',
                  'Ignored sources (what they send is dropped): {addrs}', 'Re-marked: {pct}% of the traffic leaves a device in another class.',
                  'Application {id}', 'Over the limit in {n} intervals: those records were counted, not stored.'):
            self.assertIn(s, seen)

    def test_no_applications_says_which_devices_can(self):
        def call(path, q):
            if path == '/api/apps':
                return {'apps': 0, 'named_bytes': 0, 'naming_bytes': 0, 'categories': [], 'new': [], 'new_looks': False, 'cats': {}}
            return fake_call()(path, q)
        r = reports.validate({'name': 'R', 'every': 'day', 'tz': 'Europe/Kyiv', 'lang': 'uk', 'sections': ['applications']})
        t0, t1 = reports.period(r, ts(2026, 10, 20))
        pdf, data = reports.make(r, t0, t1, call, '2.4.0')
        self.assertTrue(pdf.startswith(b'%PDF'))
        self.assertEqual(data['applications']['top'], {'rows': []})      # no rows asked for when nothing is named

    def test_a_period_before_the_first_application_says_when_they_began(self):
        # a monthly report of October while the FortiGate began naming applications on 6 November (Yegor, 2026-11-07)
        r = reports.validate({'name': 'R', 'every': 'month', 'tz': 'Europe/Kyiv', 'lang': 'en', 'sections': ['applications']})
        t0, t1 = reports.period(r, ts(2026, 11, 7))
        for first, want in ((ts(2026, 11, 6, 20, 55), 'The devices began sending application data on {when}, after this period: the next reports will have it.'),
                            (ts(2026, 10, 2), 'No application was named in this period.'),
                            (0, 'No device named applications in this period. A FortiGate (Application Control) or a Palo Alto (PAN-OS Field Types) can.')):
            def call(path, q, first=first):
                if path == '/api/apps':
                    return {'apps': 0, 'named_bytes': 0, 'naming_bytes': 0, 'categories': [], 'new': [], 'new_looks': False, 'cats': {}, 'first': first}
                return fake_call()(path, q)
            seen, real = [], reports.tr
            def spy(s, **kw):
                seen.append(s)
                return real(s, **kw)
            with mock.patch.object(reports, 'tr', spy):
                reports.make(r, t0, t1, call, '2.4.0')
            self.assertIn(want, seen)
