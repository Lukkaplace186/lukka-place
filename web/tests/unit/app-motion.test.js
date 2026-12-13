// The store app's motion (2026-12-13, owner: "more premium"), five rules:
// ease-out, staggered lists, a press that springs back, 200-300ms, and menus
// and dialogs that grow from where the finger tapped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const read = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');
const css = read('app/globals.css');
const block = css.slice(css.indexOf('/* ── Motion inside the store app'));
const rules = block.replace(/\/\*[\s\S]*?\*\//g, '');

test('every rule is the app\'s own: the website keeps its motion', () => {
  assert.ok(rules.length > 1000);
  const selectors = rules.split('}').map((r) => r.slice(0, r.indexOf('{')).trim()).filter((s) => s && !s.startsWith('@'));
  for (const s of selectors) assert.match(s.replace(/^@media[^{]*\{\s*/, ''), /^html\[data-app\]/, s);
});

test('no linear, no slow start, nothing over 300ms', () => {
  // --ease-in-out is the name of Tailwind's token, pointed at ease-out here.
  assert.doesNotMatch(rules.replace('--ease-in-out: var(--ease-out)', ''), /\blinear\b|\bease-in\b|\bease\b(?!-)/);
  for (const [, ms] of rules.matchAll(/(\d+)ms/g)) assert.ok(Number(ms) <= 300, `${ms}ms`);
  assert.match(rules, /--default-transition-timing-function: var\(--ease-out\)/);
});

test('a press answers at once and comes back on the spring; a disabled button does not move', () => {
  assert.match(rules, /transform 230ms var\(--ease-spring\)/);
  assert.match(rules, /:is\(:active, \[data-pressed\]\):not\(:disabled, \[aria-disabled='true'\]\) \{\n\s*transform: scale\(var\(--app-press\)\);/);
  assert.match(read('components/AppTabBar.js'), /className=\{`u-press flex h-full/);
  for (const f of ['AppListingCard', 'AppRailCard', 'AppSavedRow']) assert.match(read(`components/app/${f}.js`), /<article className="app-press-card /);
});

test('lists enter row after row, and hold nothing afterwards', () => {
  assert.match(rules, /animation: u-rise 260ms var\(--ease-out\) backwards;\n\s*animation-delay: calc\(var\(--u-i, 0\) \* 30ms\)/);
  for (const f of ['components/ListingsFeed.js', 'components/AppHomeTop.js', 'components/app/AppSavedScreen.js', 'components/app/AppRelatedRail.js',
    'components/app/AppPriceDashboard.js', 'components/AgentListingsTable.js', 'app/(site)/activite/page.js', 'app/(site)/compte/menu/page.js',
    'app/compte/agent/menu/page.js', 'app/compte/agent/alertes/page.js']) assert.match(read(f), /app-stagger/, f);
});

test('menus grow from their button, dialogs from the last tap, in the app only', () => {
  assert.match(rules, /transform-origin: var\(--radix-dropdown-menu-content-transform-origin\);/);
  assert.match(rules, /transform-origin: var\(--radix-popover-content-transform-origin\);/);
  assert.match(rules, /calc\(var\(--tap-x, 50vw\) - 50vw \+ 50%\)\s+calc\(var\(--tap-y, 50dvh\) - 50dvh \+ 50%\)/);
  assert.match(read('app/layout.js'), /\{inApp \? <AppTouch \/> : null\}/);
  const tap = read('components/app/AppTouch.js');
  assert.match(tap, /closest\("\[data-slot='dialog-content'\]/);
  assert.match(tap, /passive: true/);
  // A quick tap still shows the press; a scroll cancels it.
  assert.match(tap, /MIN_PRESS_MS = 90/);
  assert.match(tap, /pointercancel: cancel/);
});
