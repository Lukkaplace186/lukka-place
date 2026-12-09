// Owner's app check, 2026-12-09: the agent sign-up tick (terms, privacy and
// the commissionnaires' charter), adding a listing inside the store app, and
// the agent tab bar's spacing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CHARTER_ARTICLES_FR, CHARTER_SUMMARY_FR, CHARTER_VERSION } from '@/lib/legal/charterFr';

const read = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8');

test('agent sign-up asks for the tick, with the charter, and the server refuses without it', () => {
  const form = read('app/(site)/compte/agent/inscription/AgentSignupForm.js');
  assert.match(form, /<TermsConsent id="agent-terms" charter \/>/);
  assert.match(form, /terms: 'auth\.whatsappSignIn\.errors\.terms'/);
  const action = read('app/(site)/compte/agent/inscription/actions.js');
  const check = action.indexOf("if (formData.get('terms') !== '1') return refuse('terms', formData);");
  assert.ok(check > 0 && check < action.indexOf('await createAgent('), 'refused before the account exists');
  assert.match(action, /await recordAgentTermsAcceptance\(agent\.id\);/);
  const consent = read('components/TermsConsent.js');
  assert.match(consent, /href="\/charte-commissionnaires"/);
  assert.match(consent, /charter = false/, 'customers keep the two-link tick');
});

test('the acceptance stamp carries both versions and survives a missing column', () => {
  const agents = read('lib/agents.js');
  const fn = agents.slice(agents.indexOf('export async function recordAgentTermsAcceptance'));
  assert.match(fn, /SET terms_accepted_at = NOW\(\), terms_version = \$2, charter_version = \$3/);
  assert.match(fn, /\[agentId, TERMS_VERSION, CHARTER_VERSION\]/);
  assert.match(fn.slice(0, fn.indexOf('\n}\n')), /catch \(err\)/);
  const sql = readFileSync(path.join(process.cwd(), '..', 'migrations', '20261209_agent_terms_acceptance.sql'), 'utf8');
  for (const col of ['terms_accepted_at timestamptz', 'terms_version text', 'charter_version text']) {
    assert.match(sql, new RegExp(`ALTER TABLE agents ADD COLUMN IF NOT EXISTS ${col}`));
  }
});

test('the charter page exists and its text is complete', () => {
  assert.equal(CHARTER_VERSION, '1.0');
  assert.ok(CHARTER_SUMMARY_FR.length >= 4);
  assert.ok(CHARTER_ARTICLES_FR.length >= 8);
  for (const article of CHARTER_ARTICLES_FR) assert.ok(article.title && article.blocks.length, article.title);
  assert.match(read('app/(site)/charte-commissionnaires/page.js'), /canonical: '\/charte-commissionnaires'/);
});

test('in the store app the listing form comes first and WhatsApp second; "+" opens the form', () => {
  const biens = read('app/compte/agent/biens/page.js');
  assert.match(biens, /<AppAddListingWhatsApp\s+form=\{\s*<CreateListingDialog\s+block/);
  const overview = read('app/compte/agent/page.js');
  assert.doesNotMatch(overview, /AppAddListingWhatsApp/);
  const card = read('components/app/AppAddListingWhatsApp.js');
  assert.match(card, /\{form\}\s*\{href \? \(/);
  assert.match(card, /form \? t\('agent\.appAdd\.ctaAlt'\) : t\('agent\.appAdd\.cta'\)/);
});

test('the agent tab bar keeps its tabs off the phone corners, and the pages clear it', () => {
  const bar = read('components/AgentSidebar.js');
  assert.match(bar, /className="mx-auto grid h-\[4\.5rem\] max-w-md px-4"/);
  assert.match(bar, /h-full flex-col items-center justify-center gap-1\.5 text-\[0\.6875rem\]/);
  assert.match(read('app/compte/agent/layout.js'), /pb-\[calc\(4\.5rem\+env\(safe-area-inset-bottom\)\)\] lg:pb-0/);
  assert.match(read('components/AgentListingEditor.js'), /sticky bottom-\[calc\(4\.5rem\+env\(safe-area-inset-bottom\)\)\][^"]*lg:bottom-0/);
});
