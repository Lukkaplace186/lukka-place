// The store app's native shell (2026-12-01): version 1 on Google Play closed
// as soon as it opened, and the next build drew under Android's status bar.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const repo = path.join(process.cwd(), '..');
const read = (rel) => readFileSync(path.join(repo, rel), 'utf8');

test('the Android app has its start screen, and git keeps it', () => {
  const activity = 'mobile/android/app/src/main/java/com/lukkaplace/app/MainActivity.java';
  assert.ok(existsSync(path.join(repo, activity)), 'MainActivity.java exists');
  assert.match(read(activity), /public class MainActivity extends BridgeActivity \{\}/);
  assert.match(read('mobile/android/app/src/main/AndroidManifest.xml'), /android:name="\.MainActivity"/);
  // ".gitignore" once said `lukkaplace/`, which also ignored com/lukkaplace/app/:
  // the class never reached git and the uploaded app crashed on launch.
  assert.match(read('.gitignore'), /^\/lukkaplace\/$/m);
  let ignored = true;
  try {
    execFileSync('git', ['check-ignore', '-q', activity], { cwd: repo });
  } catch {
    ignored = false;
  }
  assert.equal(ignored, false, 'MainActivity.java is not git-ignored');
});

test('inside the app the page does not draw under the status bar; browsers keep viewport-fit=cover', () => {
  const layout = readFileSync(path.join(process.cwd(), 'app/layout.js'), 'utf8');
  assert.match(layout, /export async function generateViewport\(\)/);
  assert.match(layout, /if \(!isAppUserAgent\(userAgent\)\) return VIEWPORT;/);
  assert.match(layout, /const \{ viewportFit: _cover, \.\.\.inApp \} = VIEWPORT;/);
  assert.doesNotMatch(layout, /export const viewport = /, 'one viewport source');
  const config = JSON.parse(read('mobile/capacitor.config.json'));
  assert.equal(config.ios.contentInset, 'always', 'iOS keeps the page below the notch');
  assert.equal(config.server.url, 'https://lukkaplace.com/app');
});
