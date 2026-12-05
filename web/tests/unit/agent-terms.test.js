import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { calls, enqueue, normalizeSql, reset } from '../support/fakePool.js';
import {
  AGENT_TERMS_ARTICLES_FR,
  AGENT_TERMS_CHECKBOX_FR,
  AGENT_TERMS_VERSION,
} from '@/lib/legal/agentTermsFr';
import { recordAgentTermsAcceptance } from '@/lib/agentTermsAcceptance';

/**
 * Conditions Générales d'Adhésion des Commissionnaires (2026-12-05, owner):
 * the text on /conditions-commissionnaires, the checkbox on the agent sign-up
 * form, and the version + time recorded on the agent.
 */

test.beforeEach(() => reset());

const read = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8');

function allText() {
  const out = [];
  for (const article of AGENT_TERMS_ARTICLES_FR) {
    out.push(article.title);
    for (const block of article.blocks) {
      if (typeof block === 'string') out.push(block);
      else if (block.list) out.push(...block.list);
      else if (block.heading) out.push(block.heading);
      else out.push(`${block.lead}${block.text}`);
    }
  }
  return out;
}

test('the text has the preamble, articles 1 to 16 in order, and the acceptance', () => {
  const titles = AGENT_TERMS_ARTICLES_FR.map((a) => a.title);
  assert.equal(titles[0], 'Préambule');
  assert.equal(titles.at(-1), 'Acceptation');
  const numbers = titles.slice(1, -1).map((t) => Number(t.match(/^Article (\d+) — /)?.[1]));
  assert.deepEqual(numbers, Array.from({ length: 16 }, (_, i) => i + 1));
  assert.equal(AGENT_TERMS_VERSION, '1.4');
});

test('no draft marks are published (owner: brackets removed, the « [Ex. …] » line left out)', () => {
  for (const line of allText()) {
    assert.doesNotMatch(line, /[[\]]/, line);
    assert.doesNotMatch(line, /Ex\. accès complet/, line);
  }
  const text = allText().join('\n');
  for (const kept of ['1er janvier 2027', 'pendant 30 jours', 'plus de 7 jours consécutifs', 'délai de 72 heures', 'dispose de 72 heures', 'délai de 15 jours', 'au moins 15 jours', 'préavis de 30 jours']) {
    assert.ok(text.includes(kept), kept);
  }
});

test('« référence » rule: the text never says « repère »', () => {
  assert.doesNotMatch(allText().join('\n'), /repère/i);
});

test('the acceptance paragraph names the checkbox the form shows', () => {
  const acceptance = AGENT_TERMS_ARTICLES_FR.at(-1).blocks.join('\n');
  assert.ok(acceptance.includes(`« ${AGENT_TERMS_CHECKBOX_FR} »`));
  const fr = JSON.parse(read('lib/i18n/fr.json')).auth.agentSignup;
  assert.equal(`${fr.termsBefore} ${fr.termsLink}`.replaceAll('’', "'"), AGENT_TERMS_CHECKBOX_FR);
});

test('the sign-up form shows the box and the action refuses a sign-up without it, before any account exists', () => {
  const form = read('app/(site)/compte/agent/inscription/AgentSignupForm.js');
  assert.match(form, /name="accept_agent_terms"/);
  assert.match(form, /href="\/conditions-commissionnaires"/);
  assert.match(form, /terms: 'auth\.agentSignup\.termsRequired'/);
  const action = read('app/(site)/compte/agent/inscription/actions.js');
  const refusal = action.indexOf("return refuse('terms', formData)");
  assert.ok(refusal > 0);
  assert.ok(refusal < action.indexOf('getAgentByPhone(phone)'), 'checked before looking up or creating the account');
  assert.ok(action.indexOf('recordAgentTermsAcceptance(agent.id)') > action.indexOf('createAgent('));
});

test('acceptance writes the version and the database time on the agent', async () => {
  enqueue([{}]);
  assert.equal(await recordAgentTermsAcceptance(42), true);
  assert.equal(calls.length, 1);
  assert.equal(
    normalizeSql(calls[0].text),
    'UPDATE agents SET agent_terms_version = $2, agent_terms_accepted_at = now() WHERE id = $1',
  );
  assert.deepEqual(calls[0].values, [42, AGENT_TERMS_VERSION]);
});

test('a bad id writes nothing; a missing column never throws', async () => {
  assert.equal(await recordAgentTermsAcceptance('abc'), false);
  assert.equal(await recordAgentTermsAcceptance(0), false);
  assert.equal(calls.length, 0);
  const helper = read('lib/agentTermsAcceptance.js');
  assert.match(helper, /catch \(err\)/);
  assert.match(helper, /42703/);
});

test('the checkout and the site link the agent terms', () => {
  assert.match(read('components/AgentCheckout.js'), /href="\/conditions-commissionnaires"/);
  assert.match(read('components/Footer.js'), /href="\/conditions-commissionnaires"/);
  assert.match(read('components/app/AppLegalLinks.js'), /'\/conditions-commissionnaires'/);
  assert.match(read('app/sitemap.js'), /'\/conditions-commissionnaires'/);
});
