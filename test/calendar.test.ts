import { expect, test } from 'bun:test';
import { parseCalendarEvents, suggestCalendarMeeting } from '../src/calendar.ts';

const now = new Date('2026-08-10T14:00:00Z');
const events = [
  {
    provider: 'fixture',
    eventId: 'later',
    calendar: 'Work',
    title: 'Later meeting',
    startAt: '2026-08-10T14:04:00Z',
    endAt: '2026-08-10T14:30:00Z',
    attendees: [],
  },
  {
    provider: 'fixture',
    eventId: 'now',
    calendar: 'Personal',
    title: 'Current meeting',
    startAt: '2026-08-10T13:59:00Z',
    endAt: '2026-08-10T14:20:00Z',
    attendees: [],
  },
];

test('calendar suggestions respect off, ask, and selected-calendar policies', () => {
  expect(suggestCalendarMeeting(events, { policy: 'off', now })).toBeUndefined();
  expect(suggestCalendarMeeting(events, { policy: 'ask', now })?.eventId).toBe('now');
  expect(suggestCalendarMeeting(events, {
    policy: 'selected-calendars',
    selectedCalendars: ['Work'],
    now,
  })?.eventId).toBe('later');
});

test('an invite with only an address stores the person by its words, and keeps the address', () => {
  const [event] = parseCalendarEvents([{
    provider: 'macos-eventkit', eventId: 'kickoff', title: 'Kickoff', startAt: '2026-08-10T14:00:00Z', endAt: '2026-08-10T14:30:00Z',
    attendees: [
      { name: 'Dana Whitfield', email: 'dana@acme.example', response: 'accepted' },
      // EventKit gives the address as the name when the invite has none.
      { name: 'aj.abarca@acme.example', email: 'aj.abarca@acme.example', response: 'tentative' },
      { name: '', email: 'tmorgan.design@acme.example' },
      { name: '', email: '' },
    ],
  }]);
  expect(event!.attendees).toEqual([
    { name: 'Dana Whitfield', email: 'dana@acme.example', response: 'accepted' },
    { name: 'AJ Abarca', email: 'aj.abarca@acme.example', response: 'tentative' },
    { name: 'Tmorgan', email: 'tmorgan.design@acme.example' },
  ]);
});
