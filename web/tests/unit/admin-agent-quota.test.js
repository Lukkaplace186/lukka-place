import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { QUOTA_COUNTED_SQL, quotaTone } from '@/lib/listingQuotaRules';
import { LISTING_QUOTA_SQL, QUOTA_PLAN_LATERAL, QUOTA_USED_SQL } from '@/lib/listingQuota';
import { ADMIN_AGENT_SORTS, listAgentsForAdmin } from '@/lib/agents';
import { calls, enqueue, normalizeSql, reset } from '../support/fakePool.js';

// 2026-12-09: the four agents who sent the most listings reached the Pilot
// plan's 150 between 1 and 7 Dec, and their WhatsApp listings waited
// unpublished. /admin/agents now ranks by the limit, and the dashboard's
// Supply tab lists the agencies near it so the team can call them.

test.beforeEach(() => reset());

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const dict = (lang) => JSON.parse(read(`../../lib/i18n/${lang}.json`));

test('quotaTone (shared with the Abonnement bar): full at the limit, warn from 80 %', () => {
  assert.equal(quotaTone(150, 150), 'full');
  assert.equal(quotaTone(151, 150), 'full', 'over the limit is full too');
  assert.equal(quotaTone(120, 150), 'warn');
  assert.equal(quotaTone(136, 150), 'warn');
  assert.equal(quotaTone(119, 150), 'ok');
  assert.equal(quotaTone(40, null), 'ok', 'no plan, no cap');
});

test('the agents list counts the slots the limit is enforced on', async () => {
  enqueue([{ total: 0 }]);
  enqueue([]);
  enqueue([{ total: 0, verified: 0, active: 0 }]);
  await listAgentsForAdmin({ sort: 'quota', limit: 25 });
  const page = normalizeSql(calls[1].text);
  assert.ok(page.includes(normalizeSql(QUOTA_USED_SQL)), 'same slot count as lib/listingQuota.js');
  assert.ok(page.includes(normalizeSql(QUOTA_PLAN_LATERAL)), 'same plan as lib/listingQuota.js');
  assert.ok(page.includes('q.listing_limit AS quota_limit, qu.used AS quota_used'));
  assert.ok(page.includes(QUOTA_COUNTED_SQL), 'live + pending, not rejected, archived or closed');
  assert.match(
    page,
    /ORDER BY \(q\.listing_limit IS NULL\), qu\.used::numeric \/ NULLIF\(q\.listing_limit, 0\) DESC NULLS LAST, qu\.used DESC, a\.id DESC/,
    'closest to the limit first, no-cap agencies last',
  );
});

test('the single-agent check is built from the same fragments', () => {
  const sql = normalizeSql(LISTING_QUOTA_SQL);
  assert.ok(sql.includes(normalizeSql(QUOTA_USED_SQL)));
  assert.ok(sql.includes(normalizeSql(QUOTA_PLAN_LATERAL)));
});

test('the sort is offered, labelled in both languages, and the dashboard links to it', () => {
  assert.ok(ADMIN_AGENT_SORTS.includes('quota'));
  assert.match(read('../../app/admin/agents/page.js'), /quota: 'admin\.agents\.sortQuota'/);
  for (const lang of ['fr', 'en']) {
    const d = dict(lang);
    for (const key of ['sortQuota', 'quotaUsed', 'quotaFull', 'quotaUsedHint']) assert.ok(d.admin.agents[key], `${lang} admin.agents.${key}`);
    for (const key of ['quotaTitle', 'quotaNote', 'quotaTable', 'seeQuota', 'colContact', 'colUsage']) {
      assert.ok(d.admin.dashboard.supply[key], `${lang} admin.dashboard.supply.${key}`);
    }
  }
  const tab = read('../../app/admin/dashboard/tabs/SupplyVerificationTab.js');
  assert.match(tab, /href="\/admin\/agents\?sort=quota"/);
  assert.match(tab, /sort: 'quota'/);
  assert.match(tab, /if \(tone === 'ok'\) continue;/, 'only agencies at 80 % or more are listed');
  assert.match(tab, /<WhatsAppLink phone=\{row\.phone\}/, 'each agency near its limit can be contacted from the panel');
});
