import { expect, test } from 'bun:test';
import { attendeeDisplayName, isEmailAddress } from '../src/attendee-names.ts';

test('a real name on an invite is kept as it is', () => {
  expect(attendeeDisplayName({ name: 'Dana Whitfield', email: 'dana@acme.example' })).toBe('Dana Whitfield');
  expect(attendeeDisplayName({ name: '  Priya ', email: 'priya@acme.example' })).toBe('Priya');
  // A room has a name and a calendar address; the name is what it goes by.
  expect(attendeeDisplayName({ name: 'Conference Room 3', email: 'c_1188@resource.calendar.google.com' })).toBe('Conference Room 3');
});

test('an invite with only an address reads as the address\'s own words', () => {
  // macOS hands over the address as the name when the invite has none.
  expect(attendeeDisplayName({ name: 'josh@example.com', email: 'josh@example.com' })).toBe('Josh');
  expect(attendeeDisplayName({ email: 'aj.abarca@example.com' })).toBe('AJ Abarca');
  expect(attendeeDisplayName({ name: 'Sam.Okafor@Example.com' })).toBe('Sam Okafor');
  expect(attendeeDisplayName({ email: 'mary-jane.oneill@example.com' })).toBe('Mary-Jane Oneill');
  expect(attendeeDisplayName({ email: 'first_m_last@example.com' })).toBe('First M Last');
  // A two-letter given name is a name, not initials.
  expect(attendeeDisplayName({ email: 'jo.smith@example.com' })).toBe('Jo Smith');
});

test('an address\'s role words, tags and numbers are left out, and nothing is made up', () => {
  expect(attendeeDisplayName({ name: 'tmorgan.design@example.com', email: 'tmorgan.design@example.com' })).toBe('Tmorgan');
  expect(attendeeDisplayName({ email: 'sam+calendar@example.com' })).toBe('Sam');
  expect(attendeeDisplayName({ email: 'lee2@example.com' })).toBe('Lee');
  expect(attendeeDisplayName({ email: 'mailto:robin@example.com' })).toBe('Robin');
  // One word stays one word: no surname is guessed from "joshsmith".
  expect(attendeeDisplayName({ email: 'joshsmith@example.com' })).toBe('Joshsmith');
  // Capitals the address already has are kept.
  expect(attendeeDisplayName({ email: 'DeShawn.Ellis@example.com' })).toBe('DeShawn Ellis');
});

test('an address that names no one stays the address', () => {
  expect(attendeeDisplayName({ name: 'team@example.com', email: 'team@example.com' })).toBe('team@example.com');
  expect(attendeeDisplayName({ email: 'no-reply@example.com' })).toBe('no-reply@example.com');
  expect(attendeeDisplayName({ email: 'support.team@example.com' })).toBe('support.team@example.com');
  expect(attendeeDisplayName({})).toBe('');
});

test('an address is told apart from a name', () => {
  expect(isEmailAddress('dana@acme.example')).toBe(true);
  expect(isEmailAddress('mailto:dana@acme.example')).toBe(true);
  expect(isEmailAddress('Dana Whitfield')).toBe(false);
  expect(isEmailAddress('Dana @ Acme')).toBe(false);
});
