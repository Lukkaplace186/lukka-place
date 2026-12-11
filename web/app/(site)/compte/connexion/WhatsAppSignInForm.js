'use client';

import { useActionState, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { Loader2 } from 'lucide-react';
import PhoneField from '@/components/PhoneField';
import TermsConsent from '@/components/TermsConsent';
import LocalSavesFields from '@/components/LocalSavesFields';
import { phoneFieldLabels } from '@/lib/phoneFieldLabels';
import { splitPhone } from '@/lib/phone';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { useLocale, useT } from '@/lib/i18n/client';
import { startWhatsAppSignInAction } from './whatsappActions';

const ERROR_KEYS = {
  phone: 'auth.errors.phoneInvalid',
  name: 'auth.whatsappSignIn.errors.name',
  busy: 'auth.whatsappSignIn.errors.busy',
  terms: 'auth.whatsappSignIn.errors.terms',
};

function ContinueButton({ label }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="u-press u-btn-primary u-focus-ring flex min-h-12 items-center justify-center gap-2 rounded-full bg-blue-deep px-4 text-[0.9375rem] font-semibold text-white disabled:opacity-60"
    >
      {/* "Continuer", in the site's own blue (2026-11-24): a green WhatsApp
          button read as "this opens WhatsApp", and it no longer does. */}
      {pending ? <Loader2 strokeWidth={ICON_STROKE_WIDTH} className="h-5 w-5 animate-spin" aria-hidden="true" /> : null}
      {label}
    </button>
  );
}

/**
 * "Continuer avec WhatsApp": the WhatsApp number and the name on one screen
 * (2026-11-24; the name was a second screen) — the name matters only for a
 * number we do not know. No password. A new number is signed in at once; a
 * known one gets a code on WhatsApp (the code screen).
 */
export default function WhatsAppSignInForm({ next, entry = 'whatsapp', defaultCountry, defaultPhone = '', defaultE164 = null, defaultName = '', autoFocus = false, onSubmit, partnerCode = null }) {
  const t = useT();
  // A number already typed on this device as E.164 digits (the visit sheet): split back into the picker.
  const known = defaultE164 ? splitPhone(defaultE164) : null;
  const startCountry = known?.country || defaultCountry;
  const startPhone = known?.country ? known.national : defaultPhone;
  const locale = useLocale();
  const [state, formAction] = useActionState(startWhatsAppSignInAction, null);
  const values = state?.values || null;
  const phoneValue = values ? values.phone : startPhone;
  const needName = Boolean(state?.needName);
  const errorKey = state?.error ? ERROR_KEYS[state.error] : null;
  // The terms tick shows only when this screen opens an account (owner,
  // 2026-12-11): a name typed, or the server saying the number is new. A
  // known number signing in with the name left empty is never asked.
  const [nameTyped, setNameTyped] = useState(Boolean(String(values?.name || defaultName || '').trim()));
  const [shownFor, setShownFor] = useState(state);
  if (shownFor !== state) {
    setShownFor(state);
    setNameTyped(Boolean(String(values?.name || defaultName || '').trim()));
  }
  const opensAccount = needName || nameTyped;

  return (
    <form action={formAction} onSubmit={onSubmit} className="mt-6 flex flex-col gap-3">
      <input type="hidden" name="next" value={next} />
      <input type="hidden" name="entry" value={entry} />
      {/* A new number is signed in at once: this phone's saved homes come along. */}
      <LocalSavesFields />
      <PhoneField
        key={state?.attempt || 'first'}
        name="phone"
        id="wa-phone"
        defaultCountry={(values && values.phoneCountry) || startCountry}
        defaultValue={phoneValue}
        detectCountry={!phoneValue}
        locale={locale}
        labels={phoneFieldLabels(t)}
        autoFocus={autoFocus && !phoneValue}
        required
      />
      {/* The name on the same screen as the number (2026-11-24): a new
          number opens the account in one tap instead of a second screen. A
          known number ignores it. Prefilled with a name typed on this device
          (the visit sheet's). Required only after a new number came without one. */}
      <div>
        <label htmlFor="wa-name" className="mb-1 block text-xs font-semibold uppercase tracking-wide text-ink-45">
          {t(needName ? 'auth.whatsappSignIn.nameLabel' : 'auth.whatsappSignIn.nameOptionalLabel')}
        </label>
        <input
          key={state?.attempt || 'first'}
          id="wa-name"
          name="name"
          autoComplete="name"
          autoFocus={needName}
          required={needName}
          maxLength={80}
          defaultValue={values?.name || defaultName}
          onChange={(e) => setNameTyped(Boolean(e.target.value.trim()))}
          className="w-full rounded-md border border-line bg-surface px-3 py-2.5 text-[0.9375rem] text-ink outline-none focus:border-blue"
        />
        <p className="mt-1 text-[0.8125rem] text-ink-70">
          {t(needName ? 'auth.whatsappSignIn.nameHint' : 'auth.whatsappSignIn.nameOptionalHint')}
        </p>
      </div>
      {/* A partner's code, on the sign-up page only (lib/accountAcquisition.js
          checks it; an unknown one is ignored, never a refusal). */}
      {partnerCode !== null ? (
        <div>
          <label htmlFor="wa-partner-code" className="mb-1 block text-xs font-semibold uppercase tracking-wide text-ink-45">
            {t('auth.whatsappSignIn.partnerCode')}
          </label>
          <input
            id="wa-partner-code"
            name="partner_code"
            autoCapitalize="characters"
            maxLength={20}
            defaultValue={values?.partnerCode || partnerCode}
            className="w-full rounded-md border border-line bg-surface px-3 py-2.5 text-[0.9375rem] uppercase text-ink outline-none focus:border-blue"
          />
        </div>
      ) : null}
      {/* The terms tick (owner request 2026-12-03), only when this screen
          opens an account (2026-12-11): a known number signing in is not
          asked, here or on the server. Kept ticked across a refusal so a
          typo in the number costs nothing. */}
      {opensAccount ? (
        <TermsConsent id="wa-terms" key={`terms-${state?.attempt || 'first'}`} defaultChecked={values?.terms === true} />
      ) : null}
      {errorKey ? (
        <p className="text-sm text-red-600" role="alert">{t(errorKey)}</p>
      ) : null}
      <ContinueButton label={t('auth.whatsappSignIn.button')} />
      <p className="text-center text-[0.8125rem] text-ink-70">{t('auth.whatsappSignIn.lead')}</p>
    </form>
  );
}
