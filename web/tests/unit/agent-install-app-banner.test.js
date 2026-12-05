// "Installez l'application" on the agent overview (2026-12-05): agents carry
// most of the paid WhatsApp alerts, which are the fallback once they have the
// app. Shown only where it can help, never as a dead link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const read = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8');

test('the overview shows the banner only with a store link, in a browser, to an agent with no phone registered', () => {
  const page = read('app/compte/agent/page.js');
  assert.match(page, /<OverviewInstallApp agentId=\{agentId\} \/>/);
  const fn = page.slice(page.indexOf('async function OverviewInstallApp'));
  assert.match(fn, /if \(!playStoreUrl && !appStoreUrl\) return null;/);
  assert.match(fn, /if \(await isAppRequest\(\)\) return null;/);
  // A failed count is not "no phone": the banner stays away.
  assert.match(fn, /countDevices\('agent', agentId\)\.catch\(\(\) => null\);\s*if \(devices !== 0\) return null;/);
});

test('the banner hides inside the app and after "Masquer", and survives blocked storage', () => {
  const banner = read('components/AgentInstallAppBanner.js');
  assert.match(banner, /useSyncExternalStore\(noSubscribe, \(\) => !inNativeApp\(\) && !dismissedRecently\(\), \(\) => false\)/);
  assert.equal(banner.match(/try \{/g)?.length, 2, 'both storage reads and writes are guarded');
  assert.match(banner, /target="_blank" rel="noopener noreferrer"/);
});

test('its copy exists in both languages', () => {
  for (const locale of ['fr', 'en']) {
    const dict = JSON.parse(read(`lib/i18n/${locale}.json`));
    assert.ok(dict.agent.app.bannerTitle, `${locale} bannerTitle`);
    assert.ok(dict.agent.app.bannerDismiss, `${locale} bannerDismiss`);
  }
});
