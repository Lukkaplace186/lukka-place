import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { approximateZone, QUARTIER_ZONE_M } from '@/lib/listingZone';
import { COMMUNE_CENTROIDS } from '@/lib/geocoding';
import { scatterRadiusMeters } from '@/lib/communeScatter';

/**
 * A listing with no stored coordinate is shown in a zone from our own data
 * (2026-12-02): the visitor's browser used to geocode it on every view —
 * ~1,100 billable Google Geocoding requests a day under ad traffic.
 */

test('a known quartier gives its checked point and an 800 m zone', () => {
  const zone = approximateZone({ id: 1, commune: 'Bandalungwa', quartier: 'Adoula' });
  assert.deepEqual(zone, { lat: -4.345798, lng: 15.282864, radius: QUARTIER_ZONE_M, level: 'quartier' });
});

test('an unknown quartier falls back to the commune centre and its spread radius', () => {
  const zone = approximateZone({ id: 2, commune: 'Gombe', quartier: 'Nulle part connu' });
  assert.equal(zone.level, 'commune');
  assert.equal(zone.lat, COMMUNE_CENTROIDS.Gombe.lat);
  assert.equal(zone.lng, COMMUNE_CENTROIDS.Gombe.lng);
  assert.equal(zone.radius, scatterRadiusMeters('Gombe'));
});

test('a commune named only in the address text is still used', () => {
  assert.equal(approximateZone({ id: 3, commune: null, address: 'Av. X, Ngiri-Ngiri, Kinshasa' })?.level, 'commune');
});

test('nothing known → no zone, never a guess', () => {
  assert.equal(approximateZone({ id: 4, commune: null, quartier: null, address: '' }), null);
  assert.equal(approximateZone({ id: 5, commune: 'Kinshasa' }) === null, false, 'Kinshasa commune itself has a centroid');
});

test('the listing page builds the zone on the server and nothing geocodes in the browser', () => {
  const page = readFileSync('app/(site)/listings/[id]/page.js', 'utf8');
  assert.match(page, /approximateZone=\{mapZone\}/);
  const frame = readFileSync('components/ListingLocationMap.js', 'utf8');
  assert.doesNotMatch(frame, /<PropertyMap|<ResponsiveMapPane|from '@\/lib\/(listingZone|geocoding)'/);
  const map = readFileSync('components/ListingPinMap.js', 'utf8');
  assert.doesNotMatch(map, /Geocoder|importLibrary\('geocoding'\)/);
  // The zone prop must reach the map: a local `let zone` (the circle) once
  // shadowed it and every zone-only listing showed the load error.
  const effect = map.slice(map.indexOf('useEffect('));
  assert.doesNotMatch(effect, /(let|const|var)\s+zone/);
});
