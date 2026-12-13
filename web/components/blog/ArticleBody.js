import { Info, Lightbulb, TriangleAlert } from 'lucide-react';
import Link from '@/components/LocaleLink';
import BlogChart from '@/components/blog/BlogChart';
import CountUp from '@/components/blog/CountUp';
import Reveal from '@/components/blog/Reveal';
import { LiveDepositCalculator, LivePrices } from '@/components/blog/LiveBlocks';
import { parseFigure, postListingsHref } from '@/lib/blogRules';
import { getLocale, getT } from '@/lib/i18n/server';

/**
 * The body of a guide or a post (lib/blogRules.js blocks). Server-rendered.
 * Text is rendered as text — there is no HTML path — and a link is either a
 * site path or an https URL opened in a new tab with rel="noopener nofollow".
 *
 * Rich blocks (tables, charts, key figures, callouts, quotes, live prices
 * and listings) enter with <Reveal> as they scroll into view; the only
 * client JavaScript is that observer and the key figures' count-up.
 * `preview` (the console's /apercu) shows an unreadable block as a warning;
 * in public it is simply not drawn. `listingsBlock` draws `:::annonces`
 * (the public page passes components/blog/LiveListings.js); without it the
 * block is named with the search it links to.
 */
/** "… loi [8]." → text with "[8]" drawn as a superscript source reference. */
function WithRefs({ text }) {
  const s = String(text ?? '');
  if (!/\[\d{1,2}\]/.test(s)) return s;
  return s.split(/(\s?\[\d{1,2}\])/).map((part, i) => {
    const ref = part.match(/^\s?\[(\d{1,2})\]$/);
    return ref ? (
      <sup key={i} className="ml-0.5 text-[0.7em] font-semibold text-blue-deep">
        [{ref[1]}]
      </sup>
    ) : (
      part
    );
  });
}

function Inline({ value }) {
  if (!Array.isArray(value)) return <WithRefs text={value} />;
  return value.map((segment, i) => {
    if (!segment.href) return <span key={i}><WithRefs text={segment.text} /></span>;
    if (segment.href.startsWith('/')) {
      return (
        <Link key={i} href={segment.href} className="font-semibold text-blue-deep underline underline-offset-2">
          {segment.text}
        </Link>
      );
    }
    return (
      <a key={i} href={segment.href} target="_blank" rel="noopener nofollow" className="font-semibold text-blue-deep underline underline-offset-2">
        {segment.text}
      </a>
    );
  });
}

function Source({ source, t }) {
  if (!source) return null;
  return <p className="u-micro text-ink-45">{t('guides.blocks.source', { source })}</p>;
}

const isFigureCell = (cell) => typeof cell === 'string' && cell.length <= 24 && parseFigure(cell) !== null && /^[\d\s  .,+\-–$%€FCfc]+[a-zA-Z²$%]*$/.test(cell.replace(/\s?(USD|CDF|m²|mois|ans?)$/, ''));

/** A column is numeric when most of its filled cells are figures; it is right-aligned, header included. */
function figureColumns(table) {
  const width = (table.head || table.rows[0] || []).length;
  return Array.from({ length: width }, (_, i) => {
    const cells = table.rows.map((r) => r[i]).filter((c) => c !== '' && c != null);
    return i > 0 && cells.length > 0 && cells.filter(isFigureCell).length / cells.length >= 0.6;
  });
}

function Table({ table, t }) {
  const numeric = figureColumns(table);
  return (
    <figure className="flex flex-col gap-2">
      {table.title ? <figcaption className="u-title-card text-ink">{table.title}</figcaption> : null}
      <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
        <table className="u-micro w-full min-w-[28rem] border-separate border-spacing-0 overflow-hidden rounded-card bg-surface shadow-[var(--hairline)]">
          {table.head ? (
            <thead>
              <tr>
                {table.head.map((cell, i) => (
                  <th key={i} scope="col" className={`bg-blue-tint px-3 py-2.5 font-semibold text-blue-deep ${numeric[i] ? 'text-right' : 'text-left'}`}>
                    <Inline value={cell} />
                  </th>
                ))}
              </tr>
            </thead>
          ) : null}
          <tbody>
            {table.rows.map((row, r) => (
              <tr key={r} className="even:bg-canvas">
                {row.map((cell, i) =>
                  i === 0 ? (
                    <th key={i} scope="row" className="border-t border-line px-3 py-2.5 text-left font-semibold text-ink">
                      <Inline value={cell} />
                    </th>
                  ) : (
                    <td key={i} className={`border-t border-line px-3 py-2.5 text-ink-70 ${numeric[i] ? 'u-tabular text-right' : ''}`}>
                      <Inline value={cell} />
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Source source={table.source} t={t} />
    </figure>
  );
}

function Stats({ stats, t }) {
  const cols = { 1: 'sm:grid-cols-1', 2: 'sm:grid-cols-2', 3: 'sm:grid-cols-3', 4: 'sm:grid-cols-4' }[stats.items.length];
  return (
    <div className="flex flex-col gap-2">
      <div className={`u-stagger grid grid-cols-2 gap-3 ${cols}`}>
        {stats.items.map((item, i) => (
          <div key={i} className="flex flex-col gap-1 rounded-card bg-surface p-4 shadow-[var(--hairline),var(--shadow-card)]">
            <span className="u-stat text-blue-deep">
              <CountUp value={item.value} />
            </span>
            <span className="u-micro text-ink-70">{item.label}</span>
          </div>
        ))}
      </div>
      <Source source={stats.source} t={t} />
    </div>
  );
}

const TONES = {
  tip: { icon: Lightbulb, box: 'bg-green-tint text-green-ink', key: 'tip' },
  warning: { icon: TriangleAlert, box: 'bg-warning-tint text-warning-ink', key: 'warning' },
  info: { icon: Info, box: 'bg-blue-tint text-blue-deep', key: 'info' },
};

function Callout({ callout, t }) {
  const tone = TONES[callout.tone] || TONES.info;
  const Icon = tone.icon;
  return (
    <aside className={`flex gap-3 rounded-card p-4 sm:p-5 ${tone.box}`}>
      <Icon aria-hidden="true" className="mt-0.5 size-5 shrink-0" strokeWidth={2} />
      <div className="flex min-w-0 flex-col gap-2">
        <p className="font-semibold">{callout.title || t(`guides.blocks.${tone.key}`)}</p>
        <div className="flex flex-col gap-2 text-ink-70">
          {callout.blocks.map((b, i) => (
            <TextBlock key={i} block={b} />
          ))}
        </div>
      </div>
    </aside>
  );
}

function Quote({ quote }) {
  return (
    <blockquote className="flex flex-col gap-2 border-l-4 border-blue pl-8 sm:pl-9">
      {/* The opening mark hangs in the margin, so every line starts on one edge. */}
      <p className="relative text-xl font-semibold leading-snug text-ink">
        <span className="absolute right-full whitespace-pre">« </span>
        <Inline value={quote.text} /> »
      </p>
      {quote.author ? (
        <footer className="u-micro text-ink-45">
          — {quote.author}
          {quote.role ? `, ${quote.role}` : ''}
        </footer>
      ) : null}
    </blockquote>
  );
}

const TIMELINE_STYLE = {
  done: { dot: 'border-green bg-green', chip: 'bg-green-tint text-green-ink' },
  current: { dot: 'border-green bg-green u-tl-pulse', chip: 'bg-blue-tint text-blue-deep' },
  failed: { dot: 'border-danger bg-surface', chip: 'bg-danger-tint text-danger' },
  next: { dot: 'border-dashed border-ink-45 bg-surface', chip: 'bg-blue-tint text-blue-deep' },
};

/**
 * What goes between a step's bold title and its text: nothing before "," "."
 * or ")", a space before ":" ";" "!" "?" in French only (French typography),
 * a space otherwise. "Congo Check" + ": first…" / " : premier…" / ", le…".
 */
function titleJoiner(text, locale) {
  const first = (Array.isArray(text) ? text[0]?.text : text)?.[0] || '';
  if (/[,.)]/.test(first)) return '';
  if (/[:;!?]/.test(first)) return locale === 'fr' ? ' ' : '';
  return ' ';
}

/** `:::chronologie` — dated steps on a vertical line; the line draws and the steps arrive one by one. */
function Timeline({ timeline, t, locale }) {
  return (
    <figure className="flex flex-col gap-3">
      {timeline.title ? <figcaption className="u-title-card text-ink">{timeline.title}</figcaption> : null}
      <ol className="u-tl relative flex flex-col gap-2.5">
        <span aria-hidden="true" className="u-tl-line absolute bottom-3 top-3 w-0.5 rounded-full bg-line" />
        {timeline.items.map((item, i) => {
          const style = TIMELINE_STYLE[item.tone] || TIMELINE_STYLE.done;
          return (
            <li key={i} className="u-tl-item relative grid" style={{ '--i': i }}>
              <span className="u-tl-date u-tabular text-[0.8125rem] font-bold text-ink">{item.date}</span>
              <span aria-hidden="true" className={`u-tl-dot absolute size-3 rounded-full border-2 ${style.dot}`} />
              <div className="u-lift min-w-0 rounded-card bg-surface px-3.5 py-2.5 text-[0.9375rem] leading-relaxed shadow-[var(--hairline)] transition-shadow">
                {item.title ? <strong className="font-bold text-ink">{item.title}</strong> : null}
                {item.title && item.text ? titleJoiner(item.text, locale) : null}
                {item.text ? (
                  <span className="text-ink-70">
                    <Inline value={item.text} />
                  </span>
                ) : null}
                {item.label ? (
                  <span className={`ml-2 inline-block whitespace-nowrap rounded-full px-2 py-0.5 align-[1px] text-[0.6875rem] font-semibold uppercase tracking-[0.06em] ${style.chip}`}>
                    {item.label}
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      <Source source={timeline.source} t={t} />
    </figure>
  );
}

/** `:::engagement` — the dark closing panel: text, side-by-side cards, buttons. */
function Panel({ panel }) {
  return (
    <section className="u-panel flex flex-col gap-4 rounded-[1.25rem] bg-ink p-5 text-white sm:p-7">
      {panel.eyebrow || panel.title ? (
        <header className="flex flex-col gap-1.5">
          {panel.eyebrow ? <span className="u-eyebrow text-white/60">{panel.eyebrow}</span> : null}
          {panel.title ? <h2 className="text-[1.5rem] font-extrabold leading-tight tracking-[-0.015em] text-white sm:text-[1.625rem]">{panel.title}</h2> : null}
        </header>
      ) : null}
      {panel.parts.map((part, i) => {
        if (part.p) {
          return (
            <p key={i} className="text-white/90 [&_a]:text-white">
              <Inline value={part.p} />
            </p>
          );
        }
        if (part.cards) {
          return (
            <div key={i} className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {part.cards.map((card, j) => (
                <div key={j} style={{ '--i': j }} className="u-panel-card flex min-w-0 flex-col gap-1 rounded-xl border border-white/25 px-3.5 py-3 text-[0.9375rem] leading-snug hover:border-white/50">
                  <span className="text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-white/70">{card.label}</span>
                  <span className="text-white/90">
                    <Inline value={card.text} />
                  </span>
                </div>
              ))}
            </div>
          );
        }
        return (
          <div key={i} className="flex flex-wrap gap-2.5 pt-1">
            {part.buttons.map((button, j) => {
              const cls = `u-press inline-flex min-h-11 items-center rounded-full border-[1.5px] border-white px-5 text-[0.9375rem] font-bold transition-colors ${
                j === 0 ? 'bg-white text-ink hover:bg-white/90' : 'text-white hover:bg-white/10'
              }`;
              return button.href.startsWith('/') ? (
                <Link key={j} href={button.href} className={cls}>
                  {button.text}
                </Link>
              ) : (
                <a key={j} href={button.href} target="_blank" rel="noopener nofollow" className={cls}>
                  {button.text}
                </a>
              );
            })}
          </div>
        );
      })}
    </section>
  );
}

function TextBlock({ block }) {
  if (block.h2) return <h2 className="u-h2 mt-4 text-ink">{block.h2}</h2>;
  if (block.p) return <p><Inline value={block.p} /></p>;
  if (block.ul) {
    return (
      <ul className="flex list-disc flex-col gap-2 pl-5">
        {block.ul.map((item, i) => <li key={i}><Inline value={item} /></li>)}
      </ul>
    );
  }
  if (block.ol) {
    return (
      <ol className="flex list-decimal flex-col gap-2 pl-5">
        {block.ol.map((item, i) => <li key={i}><Inline value={item} /></li>)}
      </ol>
    );
  }
  return null;
}

/**
 * `:::video` — one of our YouTube videos (2026-12-04: each « RDC expliquée »
 * Short on top of its guide). youtube-nocookie.com (no tracking cookie until
 * play), loaded lazily; a Short stays 9:16 and phone-width, centred.
 */
function Video({ video }) {
  const src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(video.id)}?rel=0&modestbranding=1&playsinline=1`;
  return (
    <figure className={video.vertical ? 'mx-auto w-full max-w-[340px]' : 'w-full'}>
      <div className={`overflow-hidden rounded-2xl bg-ink shadow-card ${video.vertical ? 'aspect-[9/16]' : 'aspect-video'}`}>
        <iframe
          src={src}
          title={video.title || 'YouTube'}
          loading="lazy"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
          className="h-full w-full border-0"
        />
      </div>
      {video.title ? <figcaption className="u-micro mt-2 text-center text-ink-70">{video.title}</figcaption> : null}
    </figure>
  );
}

function RichBlock({ block, t, locale, ListingsBlock }) {
  if (block.video) return <Video video={block.video} />;
  if (block.table) return <Table table={block.table} t={t} />;
  if (block.stats) return <Stats stats={block.stats} t={t} />;
  if (block.chart) return <BlogChart chart={block.chart} caption={t('guides.blocks.source', { source: block.chart.source })} />;
  if (block.callout) return <Callout callout={block.callout} t={t} />;
  if (block.quote) return <Quote quote={block.quote} />;
  if (block.timeline) return <Timeline timeline={block.timeline} t={t} locale={locale} />;
  if (block.panel) return <Panel panel={block.panel} />;
  if (block.prices) return <LivePrices block={block.prices} t={t} locale={locale} />;
  if (block.calculator) return <LiveDepositCalculator t={t} locale={locale} />;
  if (block.listings) {
    if (ListingsBlock) return <ListingsBlock block={block.listings} t={t} />;
    const href = postListingsHref({ purpose: block.listings.transaction, commune: block.listings.commune, property_type: block.listings.propertyType });
    return (
      <p className="u-micro rounded-lg bg-canvas-alt px-3.5 py-2.5 text-ink-70">
        {t('guides.blocks.listingsPreview')} <span className="font-mono">{href}</span>
      </p>
    );
  }
  return null;
}

export default async function ArticleBody({ blocks, preview = false, listingsBlock = null }) {
  const list = blocks || [];
  if (!list.some((b) => !(b.h2 || b.p || b.ul || b.ol))) {
    // A plain article (every code guide): no translator, no client code.
    return list.map((block, i) => <TextBlock key={i} block={block} />);
  }
  const t = await getT();
  const locale = await getLocale();
  return list.map((block, i) => {
    if (block.h2 || block.p || block.ul || block.ol) return <TextBlock key={i} block={block} />;
    if (block.invalid) {
      return preview ? (
        <p key={i} className="u-micro rounded-lg bg-danger-tint px-3.5 py-2.5 text-danger">
          {t('guides.blocks.invalid', { name: block.invalid.name, reason: block.invalid.reason })}
        </p>
      ) : null;
    }
    return (
      <Reveal key={i} className="my-2">
        <RichBlock block={block} t={t} locale={locale} ListingsBlock={listingsBlock} />
      </Reveal>
    );
  });
}
