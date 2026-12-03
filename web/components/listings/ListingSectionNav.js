'use client';

import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { activeSectionId } from '@/lib/sectionSpy';

/**
 * Phone-only section strip on /listings/[id] (2026-10-06 storefront
 * upgrade): Aperçu · Coûts · Caractéristiques · Emplacement, sticky under the
 * fixed header. The page is long on a phone (facts, entry costs, agent,
 * description, map, similar listings) and had no way to jump; desktop keeps
 * the docked rail and needs none.
 *
 * `sections` is [{ id, label }] for the sections that actually render on
 * this listing — the page drops "Coûts" when the listing states no itemised
 * entry costs, so a tab never jumps to nothing. The active tab is the last
 * section whose top has passed the reading line (activeSectionId), measured
 * on scroll once per frame: an IntersectionObserver band missed a section a
 * quick fling crossed between two frames, and kept "Caractéristiques" lit
 * while the costs were on screen (2026-12-03, owner review). A tap scrolls to
 * the section, whose own `scroll-mt-*` clears the header and this strip.
 */

// Where a section counts as being read: under the header (64px) and this
// strip, a third of the way down a phone screen.
const READING_LINE_RATIO = 0.35;
export default function ListingSectionNav({ sections = [], label }) {
  const [active, setActive] = useState(sections[0]?.id || null);
  const lockUntil = useRef(0);
  const ids = sections.map((s) => s.id).join(',');

  useEffect(() => {
    const nodes = ids.split(',').map((id) => document.getElementById(id)).filter(Boolean);
    if (!nodes.length) return undefined;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (Date.now() < lockUntil.current) return;
      const line = Math.max(120, window.innerHeight * READING_LINE_RATIO);
      const next = activeSectionId(nodes.map((node) => ({ id: node.id, top: node.getBoundingClientRect().top })), line);
      if (next) setActive((current) => (current === next ? current : next));
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(measure);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    measure();
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [ids]);

  if (sections.length < 2) return null;

  return (
    <nav
      aria-label={label}
      className="no-scrollbar sticky top-16 z-30 -mx-4 flex gap-1 overflow-x-auto border-b border-line bg-canvas/95 px-3 py-1.5 backdrop-blur-sm lg:hidden"
    >
      {sections.map(({ id, label: text }) => (
        <a
          key={id}
          href={`#${id}`}
          aria-current={active === id ? 'true' : undefined}
          onClick={(event) => {
            const target = document.getElementById(id);
            if (!target) return;
            event.preventDefault();
            setActive(id);
            // Hold the tab the visitor picked while the smooth scroll passes
            // the sections in between.
            lockUntil.current = Date.now() + 900;
            const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
          }}
          className={cn(
            'inline-flex min-h-10 shrink-0 items-center rounded-full px-3.5 text-[0.84375rem] font-bold transition-colors',
            active === id ? 'bg-ink text-white' : 'text-ink-45',
          )}
        >
          {text}
        </a>
      ))}
    </nav>
  );
}
