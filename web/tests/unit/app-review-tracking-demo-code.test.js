// App Review, 2026-12-09 (second round): 2.1(a) the reviewer could not get a sign-in code for
// the demo account; 5.1.2(i) the app must not track without App Tracking
// Transparency. Demo numbers get a fixed code; the app sends nothing to ads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { demoSignInCode } from '@/lib/signInCode';

const read = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8');

test('a demo number has the fixed code only when DEMO_SIGNIN_CODE is six digits', () => {
  const saved = process.env.DEMO_SIGNIN_CODE;
  try {
    delete process.env.DEMO_SIGNIN_CODE;
    assert.equal(demoSignInCode('243000020002'), null, 'unset = off');
    process.env.DEMO_SIGNIN_CODE = '482913';
    assert.equal(demoSignInCode('243000020002'), '482913');
    assert.equal(demoSignInCode('243812345678'), null, 'never a real number');
    assert.equal(demoSignInCode(null), null);
    process.env.DEMO_SIGNIN_CODE = '12345';
    assert.equal(demoSignInCode('243000020002'), null, 'six digits or nothing');
  } finally {
    if (saved === undefined) delete process.env.DEMO_SIGNIN_CODE;
    else process.env.DEMO_SIGNIN_CODE = saved;
  }
});

test('the fixed code is stored like a sent one and nothing goes to WhatsApp', () => {
  const src = read('lib/signInCode.js');
  const fn = src.slice(src.indexOf('export async function sendSignInCode'));
  assert.ok(fn.indexOf('demoSignInCode(customer.phone)') < fn.indexOf('signInCodeEnabled()'), 'before the template check');
  assert.match(fn, /setCustomerOtp\(id, \{ codeHash: hashOtp\(fixed\), expiresAt: otpExpiresAt\(\) \}\)/);
  const demoBranch = fn.slice(fn.indexOf('if (fixed)'), fn.indexOf("if (!signInCodeEnabled()) return 'off';"));
  assert.doesNotMatch(demoBranch, /sendCustomerOtp/);
});

test('no ad pixels and no server ad events inside the store app', () => {
  assert.match(read('app/(site)/layout.js'), /\{app \? null : <AdTracking metaPixelId=\{growth\.metaPixelId\} tiktokPixelId=\{growth\.tiktokPixelId\} \/>\}/);
  const ctx = read('lib/adServerContext.js');
  const fn = ctx.slice(ctx.indexOf('export async function adUserFromRequest'));
  assert.match(fn, /if \(await isAppRequest\(\)\) return null;/);
  assert.ok(fn.indexOf('isAppRequest()') < fn.indexOf('return {'), 'before any user data is gathered');
});
