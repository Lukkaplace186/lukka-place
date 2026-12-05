import Link from 'next/link';
import { getLocale } from '@/lib/i18n/server';
import {
  AGENT_TERMS_ARTICLES_FR,
  AGENT_TERMS_EFFECTIVE,
  AGENT_TERMS_VERSION,
  AGENT_TERMS_WRITTEN,
} from '@/lib/legal/agentTermsFr';

/**
 * /conditions-commissionnaires — Conditions Générales d'Adhésion des
 * Commissionnaires, the owner's own text (lib/legal/agentTermsFr.js, word for
 * word). Accepted by the checkbox on the agent sign-up form, which records
 * the version and the time (agents.agent_terms_version / _accepted_at).
 *
 * Same shape as /conditions: the articles are always French (article 16:
 * the French version counts); an English reader gets the page chrome in
 * English and a line saying so.
 */

const CHROME = {
  fr: {
    title: "Conditions générales d'adhésion des commissionnaires",
    meta: `Version ${AGENT_TERMS_VERSION} — rédigée le ${AGENT_TERMS_WRITTEN} — en vigueur à compter du ${AGENT_TERMS_EFFECTIVE}.`,
    languageNote: null,
    contents: 'Sommaire',
    seeAlso: "Voir aussi : Conditions générales d'utilisation et avertissement",
    privacy: 'Confidentialité et données personnelles',
  },
  en: {
    title: 'Agent Membership Terms',
    meta: `Version ${AGENT_TERMS_VERSION}, written 5 November 2026, in force from 6 November 2026.`,
    languageNote: 'The terms below are in French. The French version is the only one that is legally binding (article 16).',
    contents: 'Contents',
    seeAlso: 'See also: Terms of Use and Disclaimer',
    privacy: 'Privacy and Personal Data',
  },
};

function articleId(article, index) {
  return article.id || `article-${index}`;
}

function Block({ block }) {
  if (typeof block === 'string') return <p className="u-body mt-3 text-ink-70">{block}</p>;
  if (block.heading) return <h3 className="u-title-sub mt-5 text-ink">{block.heading}</h3>;
  if (block.list) {
    return (
      <ul className="mt-3 list-disc space-y-1.5 pl-5">
        {block.list.map((item) => (
          <li key={item.slice(0, 40)} className="u-body text-ink-70">{item}</li>
        ))}
      </ul>
    );
  }
  return (
    <p className="u-body mt-3 text-ink-70">
      <strong className="font-semibold text-ink">{block.lead}</strong>
      {block.text}
    </p>
  );
}

export async function generateMetadata() {
  const locale = await getLocale();
  return {
    title: `${CHROME[locale === 'en' ? 'en' : 'fr'].title} — Lukka Place`,
    alternates: { canonical: '/conditions-commissionnaires' },
  };
}

export default async function AgentTermsPage() {
  const locale = await getLocale();
  const copy = CHROME[locale === 'en' ? 'en' : 'fr'];
  return (
    <article className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6">
      <h1 className="u-title-hero text-ink">{copy.title}</h1>
      <p className="u-micro mt-2 text-ink-45">{copy.meta}</p>

      {copy.languageNote ? <p className="u-micro mt-6 text-ink-45">{copy.languageNote}</p> : null}

      <nav aria-label={copy.contents} className="mt-8">
        <h2 className="u-eyebrow">{copy.contents}</h2>
        <ol lang="fr" className="mt-3 space-y-1.5">
          {AGENT_TERMS_ARTICLES_FR.map((article, index) => (
            <li key={article.title}>
              <a href={`#${articleId(article, index)}`} className="u-micro text-ink-70 transition-colors hover:text-blue-deep">
                {article.title}
              </a>
            </li>
          ))}
        </ol>
      </nav>

      <div lang="fr">
        {AGENT_TERMS_ARTICLES_FR.map((article, index) => (
          <section key={article.title} id={articleId(article, index)} className="mt-10 scroll-mt-24">
            <h2 className="u-title-section text-ink">{article.title}</h2>
            {article.blocks.map((block, blockIndex) => (
              <Block key={blockIndex} block={block} />
            ))}
          </section>
        ))}
      </div>

      <p className="u-micro mt-12 border-t border-line pt-6 text-ink-45">
        <Link href="/conditions" className="transition-colors hover:text-blue-deep">{copy.seeAlso}</Link>
        <span aria-hidden="true" className="mx-2">·</span>
        <Link href="/confidentialite" className="transition-colors hover:text-blue-deep">{copy.privacy}</Link>
      </p>
    </article>
  );
}
