import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { middleware, config } from '@/middleware';
import robots from '@/app/robots';
import {
  DIRECTORY_FILTER_KEYS,
  isFilteredDirectoryRequest,
  looksLikeImpersonatedChrome,
} from '@/lib/directoryCrawlGuard';

// Crawlers on /agents filter combinations (lib/directoryCrawlGuard.js, 2026-11-24).

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHROME_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const CHROME_ANDROID = 'Mozilla/5.0 (Linux; Android 13; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Mobile Safari/537.36';
const CHROME_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/149.0 Mobile/15E148 Safari/604.1';
const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.1 Mobile/15E148 Safari/604.1';
const GPTBOT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.4; +https://openai.com/gptbot)';

const headersOf = (obj) => new Headers(obj);

function request(pathname, search, headers) {
  const url = `http://localhost:3002${pathname}${search}`;
  return {
    method: 'GET',
    url,
    headers: headersOf(headers),
    nextUrl: { pathname, search, searchParams: new URL(url).searchParams },
    cookies: { get: () => undefined },
  };
}

test('a filtered directory URL is one with a filter key; the plain directory and its pages are not', () => {
  const p = (s) => new URLSearchParams(s);
  assert.equal(isFilteredDirectoryRequest('/agents', p('communes=Gombe,Limete&offre=vente')), true);
  assert.equal(isFilteredDirectoryRequest('/en/agents', p('verifies=1')), true);
  assert.equal(isFilteredDirectoryRequest('/agents', p('commune=Gombe')), true);
  assert.equal(isFilteredDirectoryRequest('/agents', p('')), false);
  assert.equal(isFilteredDirectoryRequest('/agents', p('page=2')), false, 'pagination leads to the profiles');
  assert.equal(isFilteredDirectoryRequest('/agents/12', p('offre=vente')), false, 'a profile is never caught');
  assert.equal(isFilteredDirectoryRequest('/listings', p('communes=Gombe')), false);
});

test('Chrome without Sec-Fetch-Mode is a script wearing its name; real browsers and named bots are not', () => {
  assert.equal(looksLikeImpersonatedChrome(headersOf({ 'user-agent': CHROME_MAC })), true);
  assert.equal(looksLikeImpersonatedChrome(headersOf({ 'user-agent': CHROME_MAC, 'sec-fetch-mode': 'navigate' })), false);
  assert.equal(looksLikeImpersonatedChrome(headersOf({ 'user-agent': CHROME_ANDROID, 'sec-fetch-mode': 'cors' })), false, 'a client-side navigation');
  assert.equal(looksLikeImpersonatedChrome(headersOf({ 'user-agent': CHROME_IOS })), false, 'iOS Chrome sends no Sec-Fetch on older iOS');
  assert.equal(looksLikeImpersonatedChrome(headersOf({ 'user-agent': SAFARI })), false);
  assert.equal(looksLikeImpersonatedChrome(headersOf({ 'user-agent': GPTBOT })), false, 'named bots are robots.txt business');
  assert.equal(looksLikeImpersonatedChrome(headersOf({})), false);
  assert.equal(looksLikeImpersonatedChrome(null), false);
});

test('middleware refuses a fake Chrome on a filtered search before anything renders', () => {
  const res = middleware(request('/agents', '?communes=Selembao%2CKisenso&verifies=1', { 'user-agent': CHROME_MAC }));
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('x-lukka-crawl-guard'), 'directory-filters');
  assert.equal(res.headers.get('x-robots-tag'), 'noindex');
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('the English directory is guarded the same way', () => {
  const res = middleware(request('/en/agents', '?offre=vente', { 'user-agent': CHROME_MAC }));
  assert.equal(res.status, 403);
});

test('a real browser on the same filtered search goes through', () => {
  const res = middleware(request('/agents', '?communes=Gombe&offre=location', { 'user-agent': CHROME_ANDROID, 'sec-fetch-mode': 'navigate' }));
  assert.notEqual(res.status, 403);
  assert.equal(res.headers.get('x-lukka-crawl-guard'), null);
});

test('the matcher carries every filter key, literally (Next reads it at build time)', () => {
  const keys = config.matcher
    .filter((m) => typeof m === 'object' && m.source === '/agents')
    .map((m) => m.has[0].key);
  assert.deepEqual(keys, DIRECTORY_FILTER_KEYS);
  const src = fs.readFileSync(path.join(WEB, 'middleware.js'), 'utf8');
  const literal = [...src.matchAll(/\{ source: '\/agents', has: \[\{ type: 'query', key: '([a-z]+)' \}\] \}/g)].map((m) => m[1]);
  assert.deepEqual(literal, DIRECTORY_FILTER_KEYS);
});

test('robots.txt closes the filtered directory and keeps its pages and the AI assistants open', () => {
  const { rules } = robots();
  const all = rules.find((r) => r.userAgent === '*');
  for (const p of ['/agents?', '/en/agents?']) assert.ok(all.disallow.includes(p), p);
  for (const p of ['/agents?page=', '/en/agents?page=']) assert.ok(all.allow.includes(p), p);
  assert.ok(!all.disallow.includes('/agents'), 'the directory itself stays crawlable');
  const blocked = rules.filter((r) => r.userAgent !== '*').flatMap((r) => r.userAgent);
  for (const bot of ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'PerplexityBot']) {
    assert.ok(!blocked.includes(bot), `${bot} stays welcome on the rest of the site (owner 2026-11-05)`);
  }
});

test('the filter links are nofollow', () => {
  const page = fs.readFileSync(path.join(WEB, 'app', '(portfolio)', 'agents', 'page.js'), 'utf8');
  assert.match(page, /href=\{directoryHref\(params, \{ offre: chip\.value \}\)\}\s+rel="nofollow"/);
  assert.match(page, /href=\{directoryHref\(params, \{ verifies: !params\.verifies \}\)\}\s+rel="nofollow"/);
  assert.match(page, /href=\{href\}\s+rel="nofollow"\s+aria-pressed=\{selected\}/);
});
