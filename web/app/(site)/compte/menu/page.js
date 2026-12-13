import Link from '@/components/LocaleLink';
import {
  Bell, Building2, CalendarCheck, ChevronRight, LogOut, MessageCircle, Sparkles, BarChart3, Users,
} from 'lucide-react';
import LanguageToggle from '@/components/LanguageToggle';
import CurrencyToggle from '@/components/CurrencyToggle';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { getT } from '@/lib/i18n/server';
import { getPortalCustomer } from '@/lib/customerPortal';
import { getCustomerInquiries } from '@/lib/customerInquiries';
import { groupCustomerVisits } from '@/lib/customerAgenda';
import { isAwaitingCustomer } from '@/lib/clientPortalView';
import { countUnread } from '@/lib/chat';
import { countUnreadNotifications } from '@/lib/pushNotifications';
import { profileGap, visitToName, waitingItems } from '@/lib/accountMenuRules';
import { formatPhoneDisplay } from '@/lib/phone';
import { logoutAction } from '../actions';
import AppAvatar from '@/components/app/AppAvatar';
import AppLegalLinks from '@/components/app/AppLegalLinks';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';

const FAQ = ['visit', 'whatsapp', 'costs', 'alerts'];

export const dynamic = 'force-dynamic';

export async function generateMetadata() {
  const t = await getT();
  return { title: t('appShell.account.title'), robots: { index: false } };
}


// A count shows only above 0, as a blue badge (2026-12-04): a row of grey
// zeros read as a screen with nothing in it.
function Row({ href, icon: Icon, label, badge = null }) {
  return (
    <li>
      <Link href={href} className="flex min-h-14 items-center gap-3 px-4 py-3 active:bg-canvas-alt">
        <Icon strokeWidth={ICON_STROKE_WIDTH} className="h-5 w-5 flex-none text-blue" aria-hidden="true" />
        <span className="flex-1 text-[0.9375rem] font-medium text-ink">{label}</span>
        {Number(badge) > 0 ? (
          <span className="u-tabular inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-blue px-2 text-[0.75rem] font-bold text-white">{badge}</span>
        ) : null}
        <ChevronRight strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 flex-none text-ink-45" aria-hidden="true" />
      </Link>
    </li>
  );
}

function Group({ title = null, children }) {
  return (
    <section>
      {title ? <h2 className="mb-2 px-1 text-[0.8125rem] font-semibold text-ink-45">{title}</h2> : null}
      <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-[var(--shadow-card)]">{children}</ul>
    </section>
  );
}

/**
 * The app's Account tab (the app design's "Account", 2026-11-11), also the
 * place the website's hamburger menu used to hold: the customer's spaces,
 * services, language and currency, the way in for agents, sign out.
 *
 * Public on purpose (middleware PUBLIC_COMPTE_PATHS): signed out it offers
 * sign-in and account creation.
 *
 * Regrouped 2026-12-04 (owner): one place for each thing. The name card opens
 * the profile and says what is missing; "Ce qui vous attend" appears only
 * when something waits on the customer (a visit to answer or coming up,
 * unread messages, unread notifications); visits and requests live in
 * Activité, search alerts in Enregistrés, so Compte keeps messages,
 * services, preferences and "Publier un bien". Every count is real; one the
 * database could not give is left out, never shown as 0.
 */
export default async function AccountMenuPage() {
  const t = await getT();
  const portal = await getPortalCustomer().catch(() => null);
  const name = portal?.customer?.full_name?.trim() || null;
  const phone = portal?.customer?.phone ? formatPhoneDisplay(portal.customer.phone) : null;
  const gap = portal ? profileGap(name) : null;

  let waiting = [];
  let unreadMessages = null;
  if (portal) {
    const now = new Date();
    const [inquiries, messages, notifications] = await Promise.all([
      getCustomerInquiries(portal.customerId).catch(() => null),
      countUnread({ role: 'customer', id: portal.customerId }).then((c) => c.messages).catch(() => null),
      countUnreadNotifications('customer', portal.customerId).catch(() => null),
    ]);
    const groups = inquiries ? groupCustomerVisits(inquiries, now) : null;
    const answer = groups ? groups.unscheduled.filter((v) => isAwaitingCustomer(v, now)) : [];
    const { visit, awaiting } = visitToName(groups, answer);
    unreadMessages = messages;
    waiting = waitingItems({ visit, awaiting, unreadMessages: messages, unreadNotifications: notifications });
  }
  const waitingLabel = (item) => {
    if (item.key === 'visitAnswer') return t('appShell.account.waitingVisitAnswer');
    if (item.key === 'visit') return item.phrase ? t('appShell.account.waitingVisit', { when: item.phrase }) : t('appShell.account.waitingVisitNoTime');
    if (item.key === 'messages') return t('appShell.account.waitingMessages', { count: item.count });
    return t('appShell.account.waitingNotifications', { count: item.count });
  };
  const WAITING_ICONS = { visitAnswer: CalendarCheck, visit: CalendarCheck, messages: MessageCircle, notifications: Bell };

  return (
    <div className="min-h-full bg-canvas-alt">
    <div className="app-stagger mx-auto max-w-lg space-y-6 px-4 pb-8 pt-6">
      {portal ? (
        <h1 className="text-[1.75rem] font-extrabold tracking-tight text-ink">{t('appShell.account.title')}</h1>
      ) : null}

      {portal ? (
        // The card IS the way to the profile (the "Mon profil" row repeated it).
        <Link
          href="/compte/client/parametres"
          aria-label={t('appShell.account.profileOpen')}
          className="u-press flex items-center gap-4 rounded-card bg-surface p-4 shadow-[var(--shadow-card)] active:bg-canvas-alt"
        >
          <AppAvatar name={name} size="lg" />
          <span className="min-w-0 flex-1">
            {name ? <span className="block truncate text-[1.0625rem] font-bold text-ink">{name}</span> : null}
            {phone ? <span className="u-tabular block text-[0.875rem] text-ink-45">{phone}</span> : null}
            {gap === 'name' ? (
              <span className="mt-1 inline-flex items-center rounded-full bg-blue-tint px-2.5 py-0.5 text-[0.8125rem] font-semibold text-blue-deep">
                {t('appShell.account.profileHint')}
              </span>
            ) : null}
          </span>
          <ChevronRight strokeWidth={ICON_STROKE_WIDTH} className="h-5 w-5 flex-none text-ink-45" aria-hidden="true" />
        </Link>
      ) : (
        <section className="rounded-card bg-surface shadow-[var(--shadow-card)] p-5">
          <h1 className="u-title-hero text-ink">{t('appShell.account.guestTitle')}</h1>
          <p className="mt-2 text-[0.9375rem] text-ink-70">{t('appShell.account.guestText')}</p>
          <div className="mt-5 space-y-2.5">
            <Link
              href="/compte/connexion"
              className="u-press flex h-12 items-center justify-center rounded-xl bg-blue text-[0.9375rem] font-semibold text-white"
            >
              {t('appShell.account.signIn')}
            </Link>
            <Link
              href="/compte/inscription"
              className="u-press flex h-12 items-center justify-center rounded-xl border border-ink text-[0.9375rem] font-semibold text-ink"
            >
              {t('appShell.account.signUp')}
            </Link>
          </div>
          <p className="mt-4 text-center text-[0.8125rem] text-ink-45">
            {t('appShell.account.agentPrompt')}{' '}
            <Link href="/compte/agent/connexion" className="font-semibold text-blue">
              {t('appShell.account.agentLogin')}
            </Link>
          </p>
        </section>
      )}

      {/* Only when something waits on the customer; nothing waiting, no card. */}
      {waiting.length ? (
        <section className="rounded-card bg-blue-deep p-4 text-white shadow-[var(--shadow-card)]">
          <h2 className="text-[0.8125rem] font-semibold text-white/75">{t('appShell.account.waitingTitle')}</h2>
          <ul className="mt-2 divide-y divide-white/15">
            {waiting.map((item) => {
              const Icon = WAITING_ICONS[item.key];
              return (
                <li key={item.key}>
                  <Link href={item.href} className="flex min-h-12 items-center gap-3 py-2.5 active:opacity-80">
                    <Icon strokeWidth={ICON_STROKE_WIDTH} className="h-5 w-5 flex-none" aria-hidden="true" />
                    <span className="flex-1 text-[0.9375rem] font-semibold">{waitingLabel(item)}</span>
                    <ChevronRight strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 flex-none text-white/70" aria-hidden="true" />
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {/* Visits and requests live in Activité, search alerts in Enregistrés:
          one place for each. Messages stay here. */}
      {portal ? (
        <Group>
          <Row href="/compte/client/messages" icon={MessageCircle} label={t('appShell.account.messages')} badge={unreadMessages} />
        </Group>
      ) : null}

      <Group title={t('appShell.account.services')}>
        <Row href="/trouver-pour-moi" icon={Sparkles} label={t('appShell.account.find')} />
        <Row href="/combien-coute" icon={BarChart3} label={t('appShell.account.prices')} />
        <Row href="/agents" icon={Users} label={t('appShell.account.agencies')} />
      </Group>

      {/* The questions the app is asked most, answered with what it really does. */}
      <section>
        <h2 className="mb-2 px-1 text-[0.8125rem] font-semibold text-ink-45">{t('appShell.faq.title')}</h2>
        <Accordion type="single" collapsible className="rounded-card bg-surface shadow-[var(--shadow-card)] px-4">
          {FAQ.map((key) => (
            <AccordionItem key={key} value={key}>
              <AccordionTrigger>{t(`appShell.faq.items.${key}.q`)}</AccordionTrigger>
              <AccordionContent>{t(`appShell.faq.items.${key}.a`)}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </section>

      <section>
        <h2 className="mb-2 px-1 text-[0.8125rem] font-semibold text-ink-45">{t('appShell.account.preferences')}</h2>
        <div className="divide-y divide-line rounded-card bg-surface shadow-[var(--shadow-card)]">
          <div className="flex min-h-14 items-center justify-between gap-3 px-4 py-3">
            <span className="text-[0.9375rem] font-medium text-ink">{t('appShell.account.language')}</span>
            <LanguageToggle />
          </div>
          <div className="flex min-h-14 items-center justify-between gap-3 px-4 py-3">
            <span className="text-[0.9375rem] font-medium text-ink">{t('appShell.account.currency')}</span>
            <CurrencyToggle />
          </div>
        </div>
      </section>

      <Link href="/compte/agent" className="u-press flex items-center gap-3 rounded-card bg-blue-deep p-4 text-white">
        <Building2 strokeWidth={ICON_STROKE_WIDTH} className="h-6 w-6 flex-none" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block text-[0.9375rem] font-bold">{t('appShell.account.publishTitle')}</span>
          <span className="block text-[0.8125rem] text-white/80">{t('appShell.account.publishText')}</span>
        </span>
        <ChevronRight strokeWidth={ICON_STROKE_WIDTH} className="h-5 w-5 flex-none" aria-hidden="true" />
      </Link>

      {portal ? (
        <form action={logoutAction}>
          <button
            type="submit"
            className="u-press flex h-12 w-full items-center justify-center gap-2 rounded-card bg-surface shadow-[var(--shadow-card)] text-[0.9375rem] font-semibold text-danger"
          >
            <LogOut strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" aria-hidden="true" />
            {t('appShell.account.signOut')}
          </button>
        </form>
      ) : null}

      {/* Help, privacy policy, terms: the stores check they can be reached in the app. */}
      <AppLegalLinks />
    </div>
    </div>
  );
}
