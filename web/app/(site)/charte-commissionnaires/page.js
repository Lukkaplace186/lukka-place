import Link from 'next/link';
import { getLocale } from '@/lib/i18n/server';
import {
  CHARTER_ARTICLES_FR,
  CHARTER_EFFECTIVE,
  CHARTER_SUMMARY_FR,
  CHARTER_VERSION,
} from '@/lib/legal/charterFr';

/**
 * /charte-commissionnaires — the commitments an agent or agency accepts at
 * sign-up (lib/legal/charterFr.js, owner request 2026-12-09). Laid out like
 * /conditions; the articles are always in French, like the terms.
 */

const CHROME = {
  fr: {
    title: 'Charte des commissionnaires et agences',
    meta: `Version ${CHARTER_VERSION} — en vigueur à compter du ${CHARTER_EFFECTIVE}.`,
    briefTitle: "L'essentiel en bref",
    languageNote: null,
    contents: 'Sommaire',
    terms: 'Voir aussi : Conditions générales d’utilisation',
  },
  en: {
    title: 'Charter for Agents and Agencies',
    meta: `Version ${CHARTER_VERSION}, in force from 9 December 2026.`,
    briefTitle: 'In Brief',
    languageNote: 'The charter below is in French, the language in which it is accepted.',
    contents: 'Contents',
    terms: 'See also: Terms of Use',
  },
};

export async function generateMetadata() {
  const locale = await getLocale();
  return {
    title: `${CHROME[locale === 'en' ? 'en' : 'fr'].title} — Lukka Place`,
    alternates: { canonical: '/charte-commissionnaires' },
  };
}

function articleId(index) {
  return `article-${index + 1}`;
}

export default async function CharterPage() {
  const locale = await getLocale();
  const copy = CHROME[locale === 'en' ? 'en' : 'fr'];
  return (
    <article className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6">
      <h1 className="u-title-hero text-ink">{copy.title}</h1>
      <p className="u-micro mt-2 text-ink-45">{copy.meta}</p>

      <section className="mt-8 rounded-lg border border-line bg-surface p-5">
        <h2 className="u-title-card text-ink">{copy.briefTitle}</h2>
        <ul lang="fr" className="mt-3 list-disc space-y-2 pl-5">
          {CHARTER_SUMMARY_FR.map((line) => (
            <li key={line.slice(0, 40)} className="u-body text-ink-70">{line}</li>
          ))}
        </ul>
      </section>

      {copy.languageNote ? <p className="u-micro mt-6 text-ink-45">{copy.languageNote}</p> : null}

      <nav aria-label={copy.contents} className="mt-8">
        <h2 className="u-eyebrow">{copy.contents}</h2>
        <ol lang="fr" className="mt-3 space-y-1.5">
          {CHARTER_ARTICLES_FR.map((article, index) => (
            <li key={article.title}>
              <a href={`#${articleId(index)}`} className="u-micro text-ink-70 transition-colors hover:text-blue-deep">
                {article.title}
              </a>
            </li>
          ))}
        </ol>
      </nav>

      <div lang="fr">
        {CHARTER_ARTICLES_FR.map((article, index) => (
          <section key={article.title} id={articleId(index)} className="mt-10 scroll-mt-24">
            <h2 className="u-title-section text-ink">{article.title}</h2>
            {article.blocks.map((block, blockIndex) =>
              typeof block === 'string' ? (
                <p key={blockIndex} className="u-body mt-3 text-ink-70">{block}</p>
              ) : (
                <ul key={blockIndex} className="mt-3 list-disc space-y-1.5 pl-5">
                  {block.list.map((item) => (
                    <li key={item.slice(0, 40)} className="u-body text-ink-70">{item}</li>
                  ))}
                </ul>
              ),
            )}
          </section>
        ))}
      </div>

      <p className="u-micro mt-12 border-t border-line pt-6 text-ink-45">
        <Link href="/conditions" className="transition-colors hover:text-blue-deep">{copy.terms}</Link>
      </p>
    </article>
  );
}
