import { beforeEach, expect, mock, test } from 'bun:test';

const calls = [];
let next = { data: [] };
mock.module('expo-location', () => ({}));
mock.module('../src/lib/apiClient', () => ({
  apiRequest: async (method, path) => {
    calls.push({ method, path });
    if (next instanceof Error || next?.status) throw next;
    return next;
  },
}));
globalThis.__DEV__ = false;

const { searchPlaces, searchPlacesFull, getPlaceDetails, newPlacesSession } = await import('../src/services/locationServiceV2');
const { formatMeters } = await import('../src/utils/distanceUtils');

beforeEach(() => {
  calls.length = 0;
  next = { data: [] };
});

test('session tokens match the server format and are unique', () => {
  const a = newPlacesSession();
  const b = newPlacesSession();
  expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  expect(a).not.toBe(b);
});

test('autocomplete sends location and session, not the old radius', async () => {
  next = { data: [{ placeId: 'lm:1', mainText: 'Kuriftu', source: 'landmark', lat: 11.6, lng: 37.38 }] };
  const out = await searchPlaces(' kuriftu ', 11.59, 37.39, { session: 'abc12345' });
  expect(out[0].source).toBe('landmark');
  const url = new URL(`https://x${calls[0].path}`);
  expect(url.pathname).toBe('/geo/places/autocomplete');
  expect(Object.fromEntries(url.searchParams)).toEqual({ query: 'kuriftu', lat: '11.59', lng: '37.39', session: 'abc12345' });
});

test('short queries never hit the API', async () => {
  expect(await searchPlaces('k', 1, 2)).toEqual([]);
  expect(await searchPlacesFull(' ', 1, 2)).toEqual([]);
  expect(calls).toHaveLength(0);
});

test('full search uses /geo/places/search', async () => {
  await searchPlacesFull('hotel', 11.59, 37.39);
  expect(calls[0].path).toStartWith('/geo/places/search?query=hotel');
});

test('details reports a place outside the locked city instead of failing silently', async () => {
  next = { status: 422, code: 'OUTSIDE_SERVICE_AREA', message: 'That place is outside the Bahir Dar service area' };
  const out = await getPlaceDetails('ChIJ-addis', { lat: 11.59, lng: 37.39, session: 'abc12345' });
  expect(out).toEqual({ outside: true, message: 'That place is outside the Bahir Dar service area' });
  expect(calls[0].path).toContain('lat=11.59');
});

test('details: other errors → null', async () => {
  next = { status: 500, code: 'INTERNAL' };
  expect(await getPlaceDetails('x')).toBeNull();
});

test('formatMeters', () => {
  expect(formatMeters(null)).toBe('');
  expect(formatMeters(234)).toBe('230 m');
  expect(formatMeters(1520)).toBe('1.5 km');
  expect(formatMeters(23400)).toBe('23 km');
});
