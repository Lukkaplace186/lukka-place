import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

// The owner's polish pass of 2026-12-13 ("17 design polish tips"). Each test
// holds one rule that had been broken across the site without anyone noticing.

const ROOT = path.resolve(import.meta.dirname, '../..');
const files = ['app', 'components'].flatMap((dir) =>
  readdirSync(path.join(ROOT, dir), { recursive: true })
    .filter((name) => name.endsWith('.js'))
    .map((name) => path.join(dir, name)));
const sources = files.map((file) => [file, readFileSync(path.join(ROOT, file), 'utf8')]);
const offenders = (find) => sources.flatMap(([file, text]) =>
  text.split(/\r?\n/).filter(find).map((line) => `${file}: ${line.trim().slice(0, 140)}`));

test('status colours come from the palette, not from Tailwind red and amber', () => {
  assert.deepEqual(offenders((line) => /(?:^|[\s"'`:])(?:text|bg|border|ring|from|to)-(?:red|amber)-\d/.test(line)), []);
});

test('a snapping rail that bleeds to the screen edge keeps the page gutter', () => {
  assert.deepEqual(offenders((line) => /-mx-4/.test(line) && /\bpx-4\b/.test(line)
    && /snap-mandatory/.test(line) && !/scroll-px-4/.test(line) && !/snap-center/.test(line)), []);
});

test('a full screen is measured in svh, so it does not jump with the browser bar', () => {
  assert.deepEqual(offenders((line) => /min-h-\[calc\(100dvh/.test(line)), []);
});

test('pages share under their own title: the root layout sets none for og and twitter', () => {
  const layout = readFileSync(path.join(ROOT, 'app/layout.js'), 'utf8');
  for (const key of ['openGraph', 'twitter']) {
    const block = layout.slice(layout.indexOf(`    ${key}: {`), layout.indexOf('\n    },', layout.indexOf(`    ${key}: {`)));
    assert.ok(block.length > 20, `${key} block found`);
    assert.doesNotMatch(block, /^ {6}(title|description):/m, key);
  }
});

test('blue-900 is registered, so bg-blue-900 is our navy and not the stock Tailwind blue', () => {
  const css = readFileSync(path.join(ROOT, 'app/globals.css'), 'utf8');
  assert.match(css, /--color-blue-900: var\(--blue-900\);/);
  assert.doesNotMatch(css, /--shadow-card(?:-hover)?:[^;]*rgba\(0, 0, 0/);
});
