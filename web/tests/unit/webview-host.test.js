import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStepDeduper, webviewHost } from '@/lib/waSheetRules';

/** Which app a plain Android web view belongs to, and one tap = one line (2026-12-01). */

const WV = 'Mozilla/5.0 (Linux; Android 13; SM-A145F Build/TP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.81 Mobile Safari/537.36';

test('only web views get a host; browsers and Facebook in-app do not', () => {
  assert.equal(webviewHost('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36'), null);
  assert.equal(webviewHost(`${WV} [FB_IAB/FB4A;FBAV/490.0.0.0;]`), null, 'Facebook in-app is fb_inapp, not webview');
  assert.equal(webviewHost(''), null);
});

test('a known app mark names the host', () => {
  assert.equal(webviewHost(`${WV} Snapchat/13.20`), 'snapchat');
  assert.equal(webviewHost(`${WV} GSA/15.4`), 'google_app');
  assert.equal(webviewHost(`${WV} OPR/80.1`), 'opera');
  assert.equal(webviewHost(`${WV} LukkaPlaceApp`), 'lukka_app');
});

test('otherwise the X-Requested-With package name, when it looks like one', () => {
  assert.equal(webviewHost(WV, 'com.facebook.lite'), 'com.facebook.lite');
  assert.equal(webviewHost(WV, 'XMLHttpRequest'), 'unknown', 'not a package');
  assert.equal(webviewHost(WV, 'a'.repeat(90) + '.app'), 'unknown', 'too long');
});

test('otherwise extra product tokens after "wv)", never the standard ones or the device', () => {
  assert.equal(webviewHost(`${WV} SomeGame/2.1 AdSdk/7`), 'SomeGame+AdSdk');
  const plain = webviewHost(WV);
  assert.equal(plain, 'unknown');
  assert.doesNotMatch(webviewHost(`${WV} SomeGame/2.1`), /SM-A145F|Android/);
});

test('both telemetry routes log the host, only when there is one', () => {
  for (const f of ['app/api/telemetry/wa-sheet/route.js', 'app/api/telemetry/lead-click/route.js']) {
    const src = readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
    assert.match(src, /webviewHost\(userAgent, request\.headers\.get\('x-requested-with'\)\)/, f);
    assert.match(src, /\.\.\.\(host \? \{ host \} : \{\}\)/, f);
  }
});

test('the same step on the same listing within 1.5 s is sent once', () => {
  const once = createStepDeduper(1500);
  assert.equal(once('open', 1753, 0), true);
  assert.equal(once('open', 1753, 900), false, 'the second line of one tap');
  assert.equal(once('choose', 1753, 950), true, 'another step is its own line');
  assert.equal(once('open', 1672, 1000), true, 'another listing too');
  assert.equal(once('open', 1753, 3000), true, 'a real second tap later');
  const client = readFileSync(new URL('../../lib/analyticsClient.js', import.meta.url), 'utf8');
  assert.match(client, /if \(!waSheetStepOnce\(step, listing\?\.id\)\) return;/);
});
