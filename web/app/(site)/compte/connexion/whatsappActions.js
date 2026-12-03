'use server';

import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { phoneFromForm } from '@/lib/phone';
import { clientKey, rateLimited } from '@/lib/eventIngest';
import {
  clearFailedLoginsAndTouchLogin,
  consumeCustomerOtp,
  createCustomer,
  getCustomerAuthById,
  getCustomerByPhone,
  mergeAnonymousData,
  setCustomerOtp,
} from '@/lib/customers';
import { verifyOtp } from '@/lib/authCrypto';
import { sendSignInCode } from '@/lib/signInCode';
import { clearCodeTries, noteWrongCode } from '@/lib/signInCodeLimits';
import { establishCustomerSession, rememberCustomerPhone } from '@/lib/customerSession';
import { clearVerifyAttemptCookie, getVerifyAttempt, setVerifyAttemptCookie } from '@/lib/verifyAttempt';
import { consumeVerifiedChallenge } from '@/lib/whatsappVerify';
import { recordWebSignupAttribution } from '@/lib/accountAcquisition';
import { recordSignupOutcome } from '@/lib/signupFunnel';
import { recordAdEventFromAction } from '@/lib/adServerContext';
import { safeSignInNext, cleanFullName, isNewAccount } from '@/lib/whatsappSignInRules';
import { claimRecentContactTaps } from '@/lib/contactTapClaim';
import { localSavesFromForm, signInNewCustomer } from '@/lib/newCustomerSession';

/**
 * "Continuer avec WhatsApp" (UX pass 2026-11-12): sign in — or open an
 * account — with a number and no password.
 *
 * - A number we do not know + a name: the account is created and signed in
 *   at once (owner decision 2026-11-24, lib/newCustomerSession.js). The number
 *   is not marked confirmed.
 * - A number that already has an account: we send a 6-digit code to that
 *   WhatsApp and they type it on the code screen (2026-11-24, lib/signInCode.js).
 *   The older reverse proof stays under it as "Code pas reçu ?": they send
 *   us a code FROM that WhatsApp (lib/whatsappVerify.js; the engine matches it
 *   on the SENDER's number, services/phoneChallenges.js). Either way typing
 *   someone else's number gets nowhere.
 *
 * An account opened here has no password: createCustomer stores the engine's
 * '!whatsapp' marker, as for an account opened on WhatsApp — never NULL,
 * password_hash is NOT NULL (the NULL failed every new account with 23502,
 * 2026-11-16 → 21). A password reset gives them one later.
 */

const STARTS_PER_10_MIN = 10;

function refuse(error, formData, extra = {}) {
  return {
    error,
    values: {
      phone: String(formData.get('phone') || '').slice(0, 30),
      phoneCountry: String(formData.get('phoneCountry') || '').slice(0, 2),
      name: String(formData.get('name') || '').slice(0, 80),
      partnerCode: String(formData.get('partner_code') || '').slice(0, 20),
      terms: formData.get('terms') === '1',
    },
    attempt: Date.now(),
    ...extra,
  };
}

export async function startWhatsAppSignInAction(_prevState, formData) {
  const next = safeSignInNext(formData.get('next'));
  const entry = String(formData.get('entry') || 'whatsapp');
  const phone = phoneFromForm(formData);
  if (!phone) return refuse('phone', formData);

  const key = clientKey({ headers: await headers() });
  if (rateLimited(`wa-signin:${key}`, STARTS_PER_10_MIN)) return refuse('busy', formData);

  let customer = await getCustomerByPhone(phone);
  let created = false;
  if (!customer) {
    // A number we do not know: the same screen asks for the name, once.
    const fullName = cleanFullName(formData.get('name'));
    if (!fullName) return refuse(formData.get('name') ? 'name' : null, formData, { needName: true });
    // The terms tick (2026-12-03): required before a NEW account exists. A
    // known number signing in is not asked again on the server.
    if (formData.get('terms') !== '1') return refuse('terms', formData, { needName: true });
    try {
      customer = await createCustomer({ phone, passwordHash: null, fullName, termsAccepted: true });
      created = true;
    } catch (err) {
      // A double tap racing itself: the account now exists, use it.
      if (err?.code !== '23505') throw err;
      customer = await getCustomerByPhone(phone);
      if (!customer) throw err;
    }
    if (created) {
      // A partner's code typed on the sign-up page (lib/accountAcquisition.js
      // checks it; unknown = ignored), else the one a /i/CODE link left.
      const typedCode = String(formData.get('partner_code') || '').trim().slice(0, 20) || null;
      await recordWebSignupAttribution({ accountType: 'customer', accountId: Number(customer.id), phone, typedCode });
      await recordSignupOutcome({ step: 'created', entry, customerId: Number(customer.id) });
      // A number that had no account: signed in now, no WhatsApp step (owner
      // decision 2026-11-24 — sending a code from WhatsApp lost one person in
      // three). Back to where they were, the alert or the ♥ saved there.
      await signInNewCustomer(customer, { phone, localData: localSavesFromForm(formData), source: `wa-signin:${entry}` });
      redirect(next);
    }
  }

  // A number that already has an account is someone's: a code sent to that
  // WhatsApp and typed here (2026-11-24) — or the password — opens it.
  await setVerifyAttemptCookie({ role: 'customer', id: Number(customer.id), phone });
  redirect(codeScreenHref(next, await sendSignInCode(customer)));
}

/** The code screen, saying how the send went. */
function codeScreenHref(next, sendResult) {
  const query = new URLSearchParams({ next });
  if (sendResult === 'sent') query.set('sent', '1');
  else if (sendResult === 'busy') query.set('error', 'send_busy');
  else if (sendResult === 'failed') query.set('error', 'send_failed');
  return `/compte/connexion/whatsapp?${query.toString()}`;
}

/**
 * "Recevoir mon code" / "Renvoyer le code" on the code screen. Which account
 * comes from the signed attempt cookie, never from the form.
 */
export async function sendSignInCodeAction(formData) {
  const next = safeSignInNext(formData.get('next'));
  const attempt = await getVerifyAttempt();
  if (!attempt || attempt.role !== 'customer') redirect(`/compte/connexion?next=${encodeURIComponent(next)}`);
  const customer = await getCustomerAuthById(attempt.id);
  if (!customer) redirect(`/compte/connexion?next=${encodeURIComponent(next)}`);
  const result = await sendSignInCode(customer);
  // A fresh window, so a slow code does not send them back to the start.
  await setVerifyAttemptCookie(attempt);
  redirect(codeScreenHref(next, result));
}

/**
 * The code typed on the screen. Five wrong tries wipe it
 * (lib/signInCodeLimits.js); the right one proves the number
 * (`phone_verified_at`) and signs them in, this phone's saved homes merged.
 *
 * @returns {Promise<{error: string, attempt: number}>} only on a refusal; success redirects
 */
export async function verifySignInCodeAction(_prevState, formData) {
  const next = safeSignInNext(formData.get('next'));
  const attempt = await getVerifyAttempt();
  if (!attempt || attempt.role !== 'customer') return { error: 'expired_attempt', attempt: Date.now() };
  const customer = await getCustomerAuthById(attempt.id);
  if (!customer || !customer.otp_code_hash) return { error: 'no_code', attempt: Date.now() };
  if (!customer.otp_expires_at || new Date(customer.otp_expires_at) <= new Date()) {
    return { error: 'expired', attempt: Date.now() };
  }
  const code = String(formData.get('code') || '').replace(/\D/g, '');
  if (!verifyOtp(code, customer.otp_code_hash)) {
    if (noteWrongCode(customer.id)) {
      await setCustomerOtp(customer.id, { codeHash: null, expiresAt: null });
      console.warn(`[signin-code] customer #${customer.id}: too many wrong codes, code wiped`);
      return { error: 'too_many', attempt: Date.now() };
    }
    return { error: 'invalid', attempt: Date.now() };
  }
  clearCodeTries(customer.id);
  await consumeCustomerOtp(customer.id);
  await finishSignIn(customer, attempt.phone, localSavesFromForm(formData), 'code');
  redirect(next);
}

/** What every proven sign-in does: session, number remembered, taps claimed, saves merged. */
async function finishSignIn(customer, phone, localData, how) {
  const id = Number(customer.id);
  await clearFailedLoginsAndTouchLogin(id);
  await clearVerifyAttemptCookie();
  await establishCustomerSession({ id, tokenVersion: customer.token_version });
  await rememberCustomerPhone(phone);
  // This browser's WhatsApp taps of the last day are theirs (lib/contactTapClaim.js). Never throws.
  await claimRecentContactTaps(id);
  const favoriteIds = Array.isArray(localData?.favoriteIds) ? localData.favoriteIds.map(String).filter(Boolean).slice(0, 200) : [];
  const savedSearches = Array.isArray(localData?.savedSearches) ? localData.savedSearches.slice(0, 20) : [];
  if (favoriteIds.length || savedSearches.length) {
    try {
      await mergeAnonymousData(id, { favoriteIds, savedSearches });
    } catch (err) {
      console.error(`[wa-signin] merging this device's saved homes into #${id} failed: ${err.message}`);
    }
  }
  if (isNewAccount(customer.created_at)) {
    // A new account proven by its own number is the ad platforms' CompleteRegistration.
    await recordAdEventFromAction({ name: 'CompleteRegistration', eventId: `reg-c-${id}`, phone: customer.phone || null });
  }
  console.log(`[wa-signin] customer #${id} signed in (${how})`);
}

/**
 * Polled by the code screen. Which account comes from the signed attempt
 * cookie; whether it is proven, from the engine having matched the code on
 * that account's number. The browser's saved homes and searches ride along
 * and are merged into the account, as the password login does.
 *
 * @returns {Promise<{status: 'pending'|'expired'|'verified', href?: string}>}
 */
export async function checkWhatsAppSignInAction(nextParam, localData = {}) {
  const attempt = await getVerifyAttempt();
  if (!attempt || attempt.role !== 'customer') return { status: 'expired' };
  if (!(await consumeVerifiedChallenge(attempt))) return { status: 'pending' };

  const customer = await getCustomerAuthById(attempt.id);
  if (!customer) {
    await clearVerifyAttemptCookie();
    return { status: 'expired' };
  }
  if (!customer.phone_verified_at) await consumeCustomerOtp(attempt.id);
  await finishSignIn(customer, attempt.phone, localData, 'message from WhatsApp');
  return { status: 'verified', href: safeSignInNext(nextParam) };
}
