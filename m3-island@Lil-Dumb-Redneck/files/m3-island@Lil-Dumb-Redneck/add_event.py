#!/usr/bin/env python3
"""Add one event to the default calendar of Evolution Data Server (what Cinnamon's calendar reads).

usage: add_event.py TITLE YYYY-MM-DD START END [NOTES]
  START / END are HH:MM (24h), or the word "allday" for START.
Prints "ok <uid>" on success, otherwise "error <reason>" and exits non-zero.
"""
import sys, uuid, datetime

def fail(msg):
    print('error ' + msg)
    sys.exit(1)

def esc(s):
    bs = chr(92)
    return s.replace(bs, bs + bs).replace(";", bs + ";").replace(",", bs + ",").replace("\n", bs + "n")

try:
    import gi
    gi.require_version('EDataServer', '1.2')
    gi.require_version('ECal', '2.0')
    gi.require_version('ICalGLib', '3.0')
    from gi.repository import EDataServer, ECal, ICalGLib
except Exception as e:
    fail('calendar libraries missing (%s)' % e)

if len(sys.argv) < 5:
    fail('bad arguments')
title, day, start, end = sys.argv[1:5]
notes = sys.argv[5] if len(sys.argv) > 5 else ''
try:
    d = datetime.date.fromisoformat(day)
    uid = 'm3island-%s@local' % uuid.uuid4()
    now = datetime.datetime.utcnow().strftime('%Y%m%dT%H%M%SZ')
    lines = ['BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:' + now, 'SUMMARY:' + esc(title)]
    if start == 'allday':
        nxt = d + datetime.timedelta(days=1)
        lines += ['DTSTART;VALUE=DATE:' + d.strftime('%Y%m%d'), 'DTEND;VALUE=DATE:' + nxt.strftime('%Y%m%d')]
    else:
        sh, sm = [int(x) for x in start.split(':')]
        eh, em = [int(x) for x in end.split(':')]
        s = datetime.datetime(d.year, d.month, d.day, sh, sm)
        e = datetime.datetime(d.year, d.month, d.day, eh, em)
        if e <= s:
            e = s + datetime.timedelta(hours=1)
        lines += ['DTSTART:' + s.strftime('%Y%m%dT%H%M%S'), 'DTEND:' + e.strftime('%Y%m%dT%H%M%S')]
    if notes:
        lines.append('DESCRIPTION:' + esc(notes))
    lines.append('END:VEVENT')
    comp = ICalGLib.Component.new_from_string('\r\n'.join(lines) + '\r\n')
    if comp is None:
        fail('could not build the event')
except Exception as e:
    fail('bad event (%s)' % e)

try:
    registry = EDataServer.SourceRegistry.new_sync(None)
    source = registry.ref_default_calendar()
    client = ECal.Client.connect_sync(source, ECal.ClientSourceType.EVENTS, 30, None)
    client.create_object_sync(comp, ECal.OperationFlags.NONE, None)
except Exception as e:
    fail('could not save to the calendar (%s)' % e)
print('ok ' + uid)
