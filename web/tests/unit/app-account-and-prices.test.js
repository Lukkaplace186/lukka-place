// The app's Compte screen regrouped and its price dashboard (2026-12-04, owner).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { profileGap, visitToName, waitingItems } from '@/lib/accountMenuRules';
import { communeAlertQuery, communeListingsHref, priceTable } from '@/lib/appPriceDashboardRules';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');
const fr = JSON.parse(read('lib/i18n/fr.json'));
const en = JSON.parse(read('lib/i18n/en.json'));

test('the profile card asks for a full name only when one is missing', () => {
  assert.equal(profileGap('Marie Nsumbu'), null);
  assert.equal(profileGap('Jean-Pierre Mukendi Kabasele'), null);
  assert.equal(profileGap("N'Djoli Mbuyi"), null);
  assert.equal(profileGap('Hen 2'), 'name', 'a word with digits');
  assert.equal(profileGap('Hen'), 'name', 'one word');
  assert.equal(profileGap(''), 'name');
  assert.equal(profileGap(null), 'name');
});

test('"Ce qui vous attend" lists only what is real, in order', () => {
  assert.deepEqual(waitingItems({}), [], 'nothing waiting: no card');
  assert.deepEqual(waitingItems({ unreadMessages: 0, unreadNotifications: null }), []);
  const items = waitingItems({ visit: { id: 7, phrase: 'demain à 14 h' }, awaiting: true, unreadMessages: 2, unreadNotifications: 3 });
  assert.deepEqual(items.map((i) => i.key), ['visitAnswer', 'messages', 'notifications']);
  assert.equal(items[0].href, '/compte/client/visites?visite=7');
  assert.equal(items[1].count, 2);
  assert.equal(waitingItems({ visit: { id: 8 } })[0].key, 'visit');
  // A visit the customer must answer comes first; then the next one with a time.
  const answer = [{ id: 1 }];
  assert.equal(visitToName({ today: [{ id: 2 }] }, answer).visit.id, 1);
  assert.equal(visitToName({ today: [], tomorrow: [{ id: 3 }] }, []).visit.id, 3);
  // A request no agent answered yet waits on the agent: not named on Compte.
  assert.equal(visitToName({ today: [], tomorrow: [], upcoming: [], unscheduled: [{ id: 4 }] }, []).visit, null);
  assert.equal(visitToName(null, []).visit, null);
});

test('Compte: the card opens the profile, one place for each thing, counts only above 0', () => {
  const menu = read('app/(site)/compte/menu/page.js');
  assert.match(menu, /href="\/compte\/client\/parametres"\s*aria-label=\{t\('appShell\.account\.profileOpen'\)\}/);
  assert.doesNotMatch(menu, /label=\{t\('appShell\.account\.profile'\)\}/, 'no "Mon profil" row');
  for (const gone of ['/compte/client/visites" icon', '/compte/client/demandes" icon', '/compte/client/alertes" icon', '/compte/client/notifications" icon']) {
    assert.ok(!menu.includes(gone), gone);
  }
  assert.match(menu, /\{waiting\.length \? \(/, 'the waiting card only when something waits');
  assert.match(menu, /Number\(badge\) > 0 \?/);
  assert.match(menu, /\/trouver-pour-moi/);
  assert.match(menu, /\/compte\/agent"/, 'Publier un bien stays');
  // Visits and requests now live in Activité.
  const activity = read('app/(site)/activite/page.js');
  assert.match(activity, /href: '\/compte\/client\/visites'/);
  assert.match(activity, /href: '\/compte\/client\/demandes'/);
  assert.match(activity, /Number\(count\) > 0 \?/);
  for (const dict of [fr, en]) {
    for (const key of ['profileHint', 'profileOpen', 'waitingTitle', 'waitingVisitAnswer', 'waitingVisit', 'waitingVisitNoTime']) assert.ok(dict.appShell.account[key], key);
    assert.ok(dict.appShell.account.waitingMessages.one && dict.appShell.account.waitingMessages.other);
    assert.ok(dict.appShell.account.waitingNotifications.one && dict.appShell.account.waitingNotifications.other);
  }
});

test('price dashboard: a row per commune from the guides, a dash where no 2-bedroom guide exists', () => {
  const communes = [
    { commune: 'Limete', label: 'Limete', rows: [{ beds: 1, median: 300, listings: 147 }, { beds: 2, median: 500, listings: 231 }] },
    { commune: 'Gombe', label: 'Gombe', rows: [{ beds: 3, median: 3000, listings: 68 }] },
  ];
  assert.deepEqual(priceTable(communes), [
    { commune: 'Limete', label: 'Limete', median2: 500, listings: 378 },
    { commune: 'Gombe', label: 'Gombe', median2: null, listings: 68 },
  ]);
  assert.deepEqual(priceTable(null), []);
  assert.equal(communeListingsHref('Limete'), '/listings?commune=Limete&transaction_type=location');
  assert.equal(communeAlertQuery('Limete'), 'transaction_type=location&commune=Limete');
});

test('the app gets the dashboard, the website keeps its list for search engines', () => {
  const page = read('app/(site)/combien-coute/page.js');
  assert.match(page, /if \(app\) return <AppPriceGuides t=\{t\} guides=\{guides\} \/>;/);
  assert.match(page, /<JsonLd data=\{jsonLd\} \/>/, 'the website keeps its structured data');
  const layout = read('app/(site)/combien-coute/layout.js');
  assert.match(layout, /if \(!\(await isAppRequest\(\)\)\) return children;/, 'the website ships no extra copy');
  assert.match(layout, /\['home\.market', 'home\.prices'\]/);
  const dashboard = read('components/app/AppPriceDashboard.js');
  assert.match(dashboard, /<MarketDashboard communes=\{communes\} note=\{note\} index=\{index\} onIndexChange=\{setIndex\} entry="price_dashboard" \/>/);
  // One card in three places: the price screen, the app home, the website's landing page.
  const card = read('components/MarketDashboard.js');
  assert.match(card, /<HomeMarketExplorer communes=\{communes\} note=\{note\} index=\{index \?\? ownIndex\} onIndexChange=\{onIndexChange \|\| setOwnIndex\} \/>/);
  assert.match(card, /href=\{communeListingsHref\(current\.commune\)\}/);
  assert.match(card, /<QueryAlertButton query=\{communeAlertQuery\(current\.commune\)\}/);
  assert.match(read('components/AppHomeTop.js'), /<MarketDashboard /);
  assert.match(read('components/HomeMarketBand.js'), /<MarketDashboard communes=\{communes\} note=\{t\('home\.market\.note'\)\} entry="home_market" \/>/);
  assert.match(dashboard, /\{row\.median2 != null \? `\$\{frNumber\(row\.median2\)\} \$` : '—'\}/, 'never an estimate');
  assert.match(read('components/HomeMarketExplorer.js'), /const communeIndex = index \?\? ownIndex;/, 'the website block keeps its own choice');
  for (const dict of [fr, en]) for (const key of ['tableTitle', 'commune', 'twoBeds', 'listings', 'tableNote']) assert.ok(dict.appShell.prices[key], key);
});
