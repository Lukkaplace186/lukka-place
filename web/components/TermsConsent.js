'use client';

import { useT } from '@/lib/i18n/client';

/**
 * "J’accepte les conditions d’utilisation et la politique de confidentialité"
 * (owner request 2026-12-03): the tick a new customer gives before an account
 * is opened. Required in the browser; the server checks it again for a new
 * number (whatsappActions.js, inscription/actions.js) and stamps
 * customers.terms_accepted_at with the version (lib/legal/termsFr.js).
 *
 * The links open in a new tab so the typed number and name are not lost.
 * Keys live under auth.whatsappSignIn.terms: every layout that ships the
 * sign-in form ships them with it.
 */
export default function TermsConsent({ id = 'terms-consent', defaultChecked = false, charter = false }) {
  const t = useT();
  const link = 'font-semibold text-blue-deep underline underline-offset-2';
  return (
    <label htmlFor={id} className="flex cursor-pointer items-start gap-2.5 text-[0.8125rem] leading-snug text-ink-70">
      <input
        id={id}
        type="checkbox"
        name="terms"
        value="1"
        required
        defaultChecked={defaultChecked}
        className="mt-0.5 h-[1.125rem] w-[1.125rem] flex-none cursor-pointer accent-[var(--blue)]"
      />
      <span>
        {t('auth.whatsappSignIn.terms.before')}{' '}
        <a href="/conditions" target="_blank" rel="noopener" className={link}>{t('auth.whatsappSignIn.terms.termsLink')}</a>
        {/* Agents also accept the charter (2026-12-09): "…, la politique… et la charte…". */}
        {charter ? `${t('auth.whatsappSignIn.terms.listSeparator')} ` : ` ${t('auth.whatsappSignIn.terms.between')} `}
        <a href="/confidentialite" target="_blank" rel="noopener" className={link}>{t('auth.whatsappSignIn.terms.privacyLink')}</a>
        {charter ? (
          <>
            {` ${t('auth.whatsappSignIn.terms.between')} `}
            <a href="/charte-commissionnaires" target="_blank" rel="noopener" className={link}>{t('auth.whatsappSignIn.terms.charterLink')}</a>
          </>
        ) : null}
        {t('auth.whatsappSignIn.terms.after')}
      </span>
    </label>
  );
}
