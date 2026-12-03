'use server';

import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { normalizePhone, phoneFromForm } from '@/lib/phone';
import { clientKey, rateLimited } from '@/lib/eventIngest';
import {
  getCustomerByPhone,
  createCustomer,
  mergeAnonymousData,
} from '@/lib/customers';
import { hashPasswordAsync } from '@/lib/customerAuth';
import { establishCustomerSession, rememberCustomerPhone } from '@/lib/customerSession';
import { recordWebSignupAttribution } from '@/lib/accountAcquisition';
import { normalisePartnerCode } from '@/lib/partnerRules';
import { findActivePartnerByCode } from '@/lib/partners';
import { recordAdEventFromAction } from '@/lib/adServerContext';
import { registrationParams } from '@/lib/adTrackingRules';
import { queuePlausibleGoal } from '@/lib/plausibleGoalServer';
import { PLAUSIBLE_GOALS } from '@/lib/plausibleGoals';
import { parseMoveProject } from '@/lib/moveProjectRules';
import { saveProjectAndAlert } from '@/lib/moveProjects';
import { autoSendMoveProject } from '@/lib/moveProjectRequest';
import { getT } from '@/lib/i18n/server';
import { recordSignupOutcome } from '@/lib/signupFunnel';
import { passwordLongEnough } from '@/lib/passwordRules';
import { claimRecentContactTaps } from '@/lib/contactTapClaim';
import { setVerifyAttemptCookie } from '@/lib/verifyAttempt';
import { proveAccountHref } from '@/lib/guestAccountRules';
import { sendSignInCode } from '@/lib/signInCode';

// Shared connections (a carrier's NAT) carry many people: generous, still far
// from enough to walk a list of numbers.
const SIGNUP_CHECKS_PER_MINUTE = 60;

function safeNext(nextParam) {
  const next = String(nextParam || '/compte/client');
  return next.startsWith('/') && !next.startsWith('//') ? next : '/compte/client';
}

/** The hidden `moveProject` field (components/MoveOnboarding.js), validated. */
function parseMoveProjectField(value) {
  let raw = {};
  try {
    raw = JSON.parse(String(value || '{}'));
  } catch {
    raw = {};
  }
  return parseMoveProject(raw);
}

function parseAnonymousData(formData) {
  const favoriteIdsRaw = String(formData.get('favoriteIds') || '');
  const favoriteIds = favoriteIdsRaw ? favoriteIdsRaw.split(',').filter(Boolean) : [];
  let savedSearches = [];
  try {
    savedSearches = JSON.parse(String(formData.get('savedSearches') || '[]'));
  } catch {
    savedSearches = [];
  }
  return { favoriteIds, savedSearches };
}

/**
 * What the customer typed, sent back with a refusal so the form keeps it
 * (2026-11-08: a refused sign-up used to reload the card with name and number
 * blank). The password is never sent back; the form keeps it in its own state.
 */
function typedValues(formData) {
  return {
    fullName: String(formData.get('fullName') || '').slice(0, 120),
    phone: String(formData.get('phone') || '').slice(0, 30),
    phoneCountry: String(formData.get('phoneCountry') || '').slice(0, 2),
    partnerCode: String(formData.get('partner_code') || '').slice(0, 20),
    terms: formData.get('terms') === '1',
  };
}

/**
 * A refusal, recorded in the sign-up funnel with its reason (2026-11-11):
 * which field sends people back is the friction the dashboard has to show.
 */
async function refuse(error, formData) {
  await recordSignupOutcome({ step: 'refused', entry: formData.get('entry'), refusal: error });
  return { error, values: typedValues(formData), attempt: Date.now() };
}

/**
 * Creates the account and signs the customer in. Number, name and password,
 * nothing else (2026-11-06, owner decision: every extra step lost customers).
 * Nothing proves the number belongs to whoever typed it; the owner accepted
 * that. A mistyped number is fixed by deleting the account and signing up
 * again; someone else's number is reclaimed by its owner through
 * "Mot de passe oublié", whose code goes to that WhatsApp.
 *
 * A useActionState action: a refusal RETURNS `{ error, values }` (the form
 * stays filled); success redirects.
 */
export async function signupAction(_prevState, formData) {
  const next = safeNext(formData.get('next'));
  const password = String(formData.get('password') || '');
  const fullName = String(formData.get('fullName') || '').trim();
  const phone = phoneFromForm(formData);

  // A name is required (owner decision, 2026-11-04): agents call the
  // customer back, and "Bonjour," with no name is how a lead goes cold.
  if (fullName.length < 2) return refuse('name', formData);
  if (!phone) return refuse('phone', formData);

  // Minimal length check, no policy engine: 6 for customers since 2026-11-11
  // (lib/passwordRules.js — eight on a phone keyboard lost people).
  if (!passwordLongEnough(password, 'customer')) return refuse('password', formData);
  // The terms tick (owner request 2026-12-03), before the account exists.
  if (formData.get('terms') !== '1') return refuse('terms', formData);

  const existing = await getCustomerByPhone(phone);
  if (existing) {
    // "Ce numéro a déjà un compte" used to stop here (10 people in 14 days,
    // 2026-11-24). Now it signs them in: the code screen of "Continuer avec
    // WhatsApp" opens on that account, and a code sent FROM that number is
    // the proof — the typed password is never checked, so this guesses
    // nothing. Move answers keep the old path (the notice's sign-in button
    // saves them as a project after a password login).
    const withAnswers = parseMoveProjectField(formData.get('moveProject')).hasAnswers;
    await recordSignupOutcome({ step: 'refused', entry: formData.get('entry'), refusal: 'exists' });
    if (withAnswers) return { error: 'exists', values: typedValues(formData), attempt: Date.now() };
    await existingAccountToWhatsApp({ customer: existing, phone, next });
  }

  // The optional "Code de parrainage" (an agent's, a creator's). An unknown
  // code no longer stops the account (owner decision 2026-11-11: an optional
  // field must never cost a customer): it is left out, logged, and the
  // partner link this browser followed (lp_ref cookie) still counts. A
  // lookup that fails keeps the code, as before.
  let typedCode = String(formData.get('partner_code') || '').trim().slice(0, 20);
  if (typedCode) {
    let known = null;
    try {
      known = normalisePartnerCode(typedCode) ? await findActivePartnerByCode(typedCode) : null;
    } catch (err) {
      console.error(`[customer-auth] partner code check failed, signing up without it: ${err.message}`);
      known = true;
    }
    if (!known) {
      console.log(`[customer-auth] unknown partner code "${normalisePartnerCode(typedCode) || 'malformed'}" ignored at sign-up`);
      typedCode = '';
    }
  }

  // Two taps, or two tabs, can both pass the "exists" check above; the
  // UNIQUE phone column refuses the second, which reads as "account exists"
  // rather than an error page (2026-11-07, before the campaign).
  let customer;
  try {
    customer = await createCustomer({ phone, passwordHash: await hashPasswordAsync(password), fullName, termsAccepted: true });
  } catch (err) {
    if (err.code === '23505') return refuse('exists', formData);
    throw err;
  }

  // Where the account came from and which partner's link brought it
  // (lib/accountAcquisition.js). Never throws.
  await recordWebSignupAttribution({ accountType: 'customer', accountId: Number(customer.id), phone, typedCode: typedCode || null });
  // The sign-up funnel's last step, with the entry it started from. Never throws.
  await recordSignupOutcome({ step: 'created', entry: formData.get('entry'), customerId: Number(customer.id) });

  // The visitor's own device state (favourites, saved searches) joins the
  // new account.
  const { favoriteIds, savedSearches } = parseAnonymousData(formData);
  if (favoriteIds.length > 0 || savedSearches.length > 0) {
    await mergeAnonymousData(customer.id, { favoriteIds, savedSearches });
  }

  // "Mon déménagement" (2026-11-07): what the customer said on the cards
  // before this one becomes their project and an alert. Never blocks the
  // account (saveProjectAndAlert never throws).
  const { project, hasAnswers } = parseMoveProjectField(formData.get('moveProject'));
  let projectHref = null;
  if (hasAnswers) {
    const { saved, id, alert } = await saveProjectAndAlert(Number(customer.id), project, await getT());
    console.log(`[move-project] signup customer #${customer.id} saved=${saved} project=${id ?? 'none'} alert=${alert || 'none'} steps=${project.answeredSteps.length}`);
    if (alert === 'added') await queuePlausibleGoal(PLAUSIBLE_GOALS.ALERT_CREATED, { phone, props: { from: 'move_project' } });
    if (saved && id != null) {
      projectHref = `/compte/client/projet/${id}?nouveau=1`;
      // The project goes to agencies straight away (owner, 2026-11-16: it used
      // to wait for a tap nobody made). The cards said so. Never throws.
      const sent = await autoSendMoveProject(Number(customer.id), id);
      if (sent.status === 'sent' && sent.leadId) {
        await recordAdEventFromAction({ name: 'Lead', eventId: `lead-m-${sent.leadId}`, phone });
      }
    }
  }

  // Signed in, done: number + password is the whole signup (2026-11-06,
  // owner decision). No code is sent and no verification page follows.
  await establishCustomerSession({ id: customer.id, tokenVersion: customer.token_version });
  await rememberCustomerPhone(phone);
  // This browser's WhatsApp taps of the last day become this customer's
  // (/admin/contacts stops showing them as anonymous). Never throws.
  await claimRecentContactTaps(customer.id);
  // The ad platforms' CompleteRegistration used to fire at the code step,
  // which no longer exists: an account created is a registration completed.
  await recordAdEventFromAction({ name: 'CompleteRegistration', eventId: `reg-c-${customer.id}`, phone, params: registrationParams('customer') });
  // Plausible goal, fired on the page this redirects to (lib/plausibleGoals.js). Never throws.
  await queuePlausibleGoal(PLAUSIBLE_GOALS.ACCOUNT_CREATED, { phone, props: { method: 'password' } });

  // Someone who told us about their move lands on it, with the homes that
  // match — unless a gate sent them here from somewhere they want to return to.
  redirect(projectHref && next === '/compte/client' ? projectHref : next);
}

/**
 * "Ce numéro a déjà un compte" as soon as the number is typed (2026-11-08):
 * someone who already has an account used to answer every card and learn it
 * on the last one. Says no more than the sign-up refusal itself already
 * says, and is rate-limited per connection so it cannot list accounts.
 *
 * @returns {Promise<{exists: boolean}>}
 */
export async function checkSignupPhoneAction(rawPhone, country) {
  const phone = normalizePhone(String(rawPhone || ''), String(country || ''));
  if (!phone) return { exists: false };
  const key = clientKey({ headers: await headers() });
  if (rateLimited(`signup-phone-check:${key}`, SIGNUP_CHECKS_PER_MINUTE)) return { exists: false };
  try {
    return { exists: Boolean(await getCustomerByPhone(phone)) };
  } catch {
    return { exists: false };
  }
}

/**
 * "Se connecter avec ce numéro": the sign-in page opens with that number
 * already in place (the remembered-number cookie, never the URL), and, when
 * the customer answered the move cards, it saves those answers once they are
 * signed in (`?apres=projet`, read by the login form from this device's draft).
 */
export async function signInWithNumberAction(formData) {
  const next = safeNext(formData.get('next'));
  const phone = phoneFromForm(formData);
  if (phone) await rememberCustomerPhone(phone);
  // Without move answers to keep: the WhatsApp code, no password (2026-11-24).
  if (phone && formData.get('withProject') !== '1') {
    const customer = await getCustomerByPhone(phone);
    if (customer) await existingAccountToWhatsApp({ customer, phone, next });
  }
  const params = new URLSearchParams({ next });
  if (formData.get('withProject') === '1') params.set('apres', 'projet');
  redirect(`/compte/connexion?${params.toString()}`);
}

/**
 * An existing account, reached from the sign-up form: open the code screen
 * on it (the signed attempt cookie, as "Continuer avec WhatsApp" does for a
 * known number), with a code already sent to that WhatsApp (2026-11-24,
 * lib/signInCode.js). Redirects; never returns.
 */
async function existingAccountToWhatsApp({ customer, phone, next }) {
  await setVerifyAttemptCookie({ role: 'customer', id: Number(customer.id), phone });
  await rememberCustomerPhone(phone);
  const sent = await sendSignInCode(customer);
  const href = proveAccountHref('existing', next);
  if (sent === 'sent') redirect(`${href}&sent=1`);
  if (sent === 'busy' || sent === 'failed') redirect(`${href}&error=send_${sent}`);
  redirect(href);
}
