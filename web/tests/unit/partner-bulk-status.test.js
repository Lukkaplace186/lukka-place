import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { bulkPartnerKind, partnerCodeState } from '@/lib/partnerRules';
import {
  BULK_PARTNER_STATUS_SQL, PARTNER_FUNNEL_SQL, PARTNER_STATUS_COUNTS_SQL, bulkSetPartnerStatus, countPartnerStatuses, listPartnerFunnels,
} from '@/lib/partnersAdmin';
import { AGENT_CODES_LIVE_SQL, FIND_PARTNER_BY_CODE_SQL, PARTNER_STATUS_BY_CODE_SQL, ensureAgentShareCode } from '@/lib/partners';
import { CREDIT_CANDIDATES_SQL } from '@/lib/referralCredits';
import { can } from '@/lib/adminRoles';
import { calls, enqueue, reset } from '../support/fakePool.js';

/**
 * Switching partner codes on and off in bulk on /admin/partenaires
 * (2026-11-28, owner: "deactivate/activate all codes"). A switched-off code
 * credits no new customer and leaves agents' new links; nothing is deleted,
 * and switching it back on restores exactly that. web/CLAUDE.md, "Partner
 * codes: bulk on / off".
 */

const read = (file) => readFileSync(path.join(process.cwd(), file), 'utf8');
const squash = (sql) => String(sql).replace(/\s+/g, ' ').trim();

beforeEach(() => reset());

test('the status chip: the code\'s own switch first, then why an active code still does not count', () => {
  assert.equal(partnerCodeState({ kind: 'agency', status: 'inactive', kindLive: true }), 'inactive');
  assert.equal(partnerCodeState({ kind: 'agency', status: 'active', kindLive: true, accountLive: true }), 'active');
  assert.equal(partnerCodeState({ kind: 'agency', status: 'active', kindLive: false }), 'agency_unmarked');
  assert.equal(partnerCodeState({ kind: 'agent', status: 'active', kindLive: false }), 'campaign_off');
  assert.equal(partnerCodeState({ kind: 'agent', status: 'active', kindLive: true, accountLive: false }), 'account_off');
  assert.equal(partnerCodeState({ kind: 'creator', status: 'active', kindLive: null, accountLive: null }), 'active', 'unknown is not a verdict');
});

test('the list reads the same liveness the storefront applies, for the chip', async () => {
  const sql = squash(PARTNER_FUNNEL_SQL);
  assert.ok(sql.includes(`${squash(AGENT_CODES_LIVE_SQL)} AS kind_live`));
  assert.match(sql, /\(p\.agent_id IS NULL OR \(a\.deleted_at IS NULL AND a\.status = 1\)\) AS account_live/);
  assert.match(squash(FIND_PARTNER_BY_CODE_SQL), /p\.agent_id IS NULL OR \(a\.deleted_at IS NULL AND a\.status = 1\)/, 'same account rule as resolving a code');
  enqueue([{ id: 7, kind: 'agency', code: 'PHARAON01', name: 'Pharaon immobilier', status: 'active', kind_live: false, account_live: true, clicks: 2, visitors: 2, viewers: 0, listing_views: 0, whatsapp_taps: 0, accounts: 0, verified: 0, verified_all: 0, total: 1 }]);
  const { rows } = await listPartnerFunnels({ kind: 'agency' });
  assert.equal(rows[0].state, 'agency_unmarked');
});

test('bulk: one tab at a time, only codes whose status changes, never a delete', async () => {
  const sql = squash(BULK_PARTNER_STATUS_SQL);
  assert.match(sql, /^UPDATE partners p SET status = \$1, updated_at = NOW\(\) WHERE p\.status <> \$1 AND p\.kind = \$2/);
  assert.match(sql, /RETURNING p\.id, p\.code$/);
  assert.doesNotMatch(sql, /DELETE|partner_agencies|partner_credits|partner_conversions|partner_clicks/);

  enqueue([{ id: 1, code: 'LIGNE01' }, { id: 2, code: 'ELI01' }]);
  const changed = await bulkSetPartnerStatus({ kind: 'agency', ids: null, q: 'immo' }, 'inactive');
  assert.deepEqual(changed, [{ id: 1, code: 'LIGNE01' }, { id: 2, code: 'ELI01' }]);
  assert.deepEqual(calls[0].values, ['inactive', 'agency', null, '%immo%']);

  enqueue([{ id: 3, code: 'GRACE01' }]);
  await bulkSetPartnerStatus({ kind: 'agency', ids: ['3', 3, 'x', -1], q: 'ignored' }, 'anything');
  assert.deepEqual(calls[1].values, ['active', 'agency', [3], null], 'a selection ignores the search; unknown status = active');

  assert.deepEqual(await bulkSetPartnerStatus({ kind: 'agency', ids: [] }, 'inactive'), []);
  assert.equal(calls.length, 2, 'an empty selection writes nothing');
});

test('the "Tout…" counts cover the whole tab and search, not one page', async () => {
  assert.match(squash(PARTNER_STATUS_COUNTS_SQL), /WHERE p\.kind = \$1 AND \(\$2::text IS NULL OR p\.code ILIKE \$2/);
  assert.doesNotMatch(PARTNER_STATUS_COUNTS_SQL, /LIMIT/);
  enqueue([{ active: 66, inactive: 2 }]);
  assert.deepEqual(await countPartnerStatuses({ kind: 'agency' }), { active: 66, inactive: 2 });
  const missing = Object.assign(new Error('no table'), { code: '42P01' });
  const { getPool } = await import('@/lib/db');
  const pool = getPool();
  const original = pool.query;
  pool.query = async () => { throw missing; };
  try {
    assert.equal(await countPartnerStatuses({ kind: 'agency' }), null);
  } finally {
    pool.query = original;
  }
});

test('bulk kinds are the partner kinds only', () => {
  assert.equal(bulkPartnerKind('agency'), 'agency');
  assert.equal(bulkPartnerKind('creator'), 'creator');
  assert.equal(bulkPartnerKind(''), null);
  assert.equal(bulkPartnerKind("agency' OR 1=1"), null);
});

test('the action is the owner\'s, audited per code, and leaves the agency partner mark alone', () => {
  const action = read('app/admin/partenaires/bulkActions.js');
  assert.match(action, /requireAdmin\('partners\.manage'\)/);
  assert.match(action, /for \(const row of changed\)[\s\S]*recordAudit\(session, \{[\s\S]*entityId: row\.id[\s\S]*code: row\.code/);
  assert.match(action, /partner\.\$\{target === 'active' \? 'activate' : 'deactivate'\}/, 'same audit actions as the single switch');
  assert.doesNotMatch(action, /lib\/partnerAgencies|INSERT INTO partner_agencies|DELETE FROM partner_agencies/, 'never imports or writes the agency mark');
  assert.equal(can('owner', 'partners.manage'), true);
  for (const role of ['moderator', 'support', 'finance', 'analyst']) assert.equal(can(role, 'partners.manage'), false, role);
  const page = read('app/admin/partenaires/page.js');
  assert.match(page, /canManage \? countPartnerStatuses/, 'counts only for the owner');
  assert.match(page, /if \(!canManage\) return/, 'no checkboxes or bulk bar for other roles');
});

test('a switched-off code earns nothing new: its pending sign-ups wait in the credit run', () => {
  const sql = squash(CREDIT_CANDIDATES_SQL);
  assert.ok(sql.includes(squash(AGENT_CODES_LIVE_SQL)));
  assert.match(sql, /AND p\.status = 'active' AND NOT EXISTS \(SELECT 1 FROM partner_credits pc WHERE pc\.conversion_id = c\.id\)/);
  const engine = read('../services/customerOnboarding.js');
  assert.match(engine, /WHERE p\.code = \$1 AND p\.status = 'active'/, 'the engine refuses a switched-off code at WhatsApp sign-up');
});

test('agents\' new links leave a switched-off code out; the code itself stays theirs', async () => {
  enqueue([]); // agency lookup: not an agency agent
  enqueue([{ code: 'MARIE01' }]); // their code
  enqueue([{ status: 'inactive' }]);
  assert.equal(await ensureAgentShareCode(70), null);
  assert.equal(calls[2].text, PARTNER_STATUS_BY_CODE_SQL);
  assert.deepEqual(calls[2].values, ['MARIE01']);

  reset();
  enqueue([]);
  enqueue([{ code: 'MARIE01' }]);
  enqueue([{ status: 'active' }]);
  assert.equal(await ensureAgentShareCode(70), 'MARIE01');

  for (const file of [
    'app/compte/agent/shareActions.js', 'lib/agentCommands.js', 'lib/marketing/printSheetLoader.js',
    'components/AgentPortfolioBanner.js', 'lib/referralAnnouncement.js', 'app/compte/agent/parrainage/qr/route.js',
  ]) {
    const source = read(file);
    assert.match(source, /ensureAgentShareCode/, file);
    assert.doesNotMatch(source, /ensureAgentPartnerCode/, `${file} builds links: it must not print a switched-off code`);
  }
});

test('FR/EN carry every bulk key with the same placeholders', async () => {
  const fr = JSON.parse(read('lib/i18n/fr.json')).admin.partners;
  const en = JSON.parse(read('lib/i18n/en.json')).admin.partners;
  assert.deepEqual(Object.keys(fr.bulk).sort(), Object.keys(en.bulk).sort());
  assert.deepEqual(Object.keys(fr.state).sort(), ['accountOff', 'active', 'agencyUnmarked', 'campaignOff', 'inactive']);
  assert.match(fr.bulk.deactivateAll, /^Tout désactiver/);
  assert.match(fr.bulk.activateAll, /^Tout activer/);
  assert.match(fr.bulk.nothingDeleted, /crédits déjà gagnés/);
});
