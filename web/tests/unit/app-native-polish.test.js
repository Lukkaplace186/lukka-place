// The store app's "feels native" pass (2026-12-03): the iPhone status bar,
// haptics, the launch screen, long-press menus and edge bounce, one results
// strip, one Carte | Alerte pill, one number on the home card, one chip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const repo = path.join(process.cwd(), '..');
const read = (rel) => readFileSync(path.join(repo, rel), 'utf8');
const web = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8');

test('iPhone: the page sits below the status bar on a white band, and does not bounce', () => {
  const vc = read('mobile/ios/App/App/MainViewController.swift');
  assert.match(vc, /class MainViewController: CAPBridgeViewController/);
  assert.match(vc, /override func capacitorDidLoad\(\)/);
  assert.match(vc, /web\.topAnchor\.constraint\(equalTo: screen\.safeAreaLayoutGuide\.topAnchor\)/);
  assert.match(vc, /web\.bottomAnchor\.constraint\(equalTo: screen\.bottomAnchor\)/);
  assert.match(vc, /web\.scrollView\.bounces = false/);
  assert.match(read('mobile/ios/App/App/Base.lproj/Main.storyboard'), /customClass="MainViewController" customModule="App" customModuleProvider="target"/);
  const pbx = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
  assert.match(pbx, /MainViewController\.swift in Sources \*\/,/);
  // Dark clock text on the white band, also on a phone set to dark mode.
  const plist = read('mobile/ios/App/App/Info.plist');
  assert.match(plist, /<key>UIStatusBarStyle<\/key>\s*<string>UIStatusBarStyleDarkContent<\/string>/);
  assert.match(plist, /<key>UIUserInterfaceStyle<\/key>\s*<string>Light<\/string>/);
});

test('haptics: the plugin ships in both apps, one helper, a browser fallback', () => {
  assert.equal(JSON.parse(read('mobile/package.json')).dependencies['@capacitor/haptics'], '8.0.2');
  assert.match(read('mobile/android/capacitor.settings.gradle'), /':capacitor-haptics'/);
  assert.match(read('mobile/ios/App/CapApp-SPM/Package.swift'), /CapacitorHaptics/);
  const bridge = web('lib/appBridge.js');
  assert.match(bridge, /export function appHaptic\(kind = 'light'\)/);
  assert.match(bridge, /prefers-reduced-motion: reduce/);
  assert.match(bridge, /navigator\.vibrate\(VIBRATE_MS\[kind\]/);
  for (const [file, call] of [
    ['components/FavoriteButton.js', "appHaptic('light')"],
    ['components/AppTabBar.js', "appHaptic('selection')"],
    ['components/app/AppFilterSheet.js', "appHaptic('light')"],
    ['components/ListingsMap.js', "appHaptic('light')"],
    ['components/app/AppPullToRefresh.js', "appHaptic('light')"],
    ['components/app/AppVisitBooking.js', "appHaptic('success')"],
  ]) {
    assert.ok(web(file).includes(call), `${file} ${call}`);
    assert.doesNotMatch(web(file), /navigator\.vibrate/, `${file}: one way to vibrate`);
  }
});

test('the launch screen stays until the page has drawn, 6 s at most', () => {
  const config = JSON.parse(read('mobile/capacitor.config.json'));
  assert.equal(config.plugins.SplashScreen.launchShowDuration, 6000);
  assert.notEqual(config.plugins.SplashScreen.launchAutoHide, false, 'the timeout stays as the fallback');
  assert.match(web('components/AppLaunchReady.js'), /requestAnimationFrame\(\(\) => hideLaunchScreen\(\)\)/);
  const layout = web('app/layout.js');
  assert.match(layout, /\{inApp \? <AppLaunchReady \/> : null\}/);
  assert.match(read('mobile/www/offline.html'), /SplashScreen\.hide\(\)/);
});

test('inside the app: no long-press menus on photos and controls, no edge bounce; text stays selectable', () => {
  assert.match(web('app/layout.js'), /data-app=\{inApp \? '' : undefined\}/);
  const css = web('app/globals.css');
  assert.match(css, /html\[data-app\] \{\n  overscroll-behavior: none;/);
  assert.match(css, /html\[data-app\] :is\(a, img, button, \[role='tab'\], \[role='button'\]\) \{\n  -webkit-touch-callout: none;/);
  assert.match(css, /html\[data-app\] :is\(input, textarea, \[contenteditable='true'\]\) \{\n  -webkit-user-select: text;/);
});

test('results: one scrolling chip strip in the app, one Carte | Alerte pill that hides on the way down', () => {
  const bar = web('components/FilterBar.js');
  assert.match(bar, /\{appMode && showBudgetChips\(transaction, leaseTerm\) \? \(/, 'budget chips ride in the app strip');
  assert.match(bar, /\{!appMode && !condensed && showBudgetChips\(transaction, leaseTerm\) \? \(/, 'their own row on the website only');
  assert.match(bar, /'no-scrollbar max-lg:fade-end /);
  const pill = web('components/FloatingControlBar.js');
  assert.match(pill, /useHideOnScrollDown\(\{ enabled: aboveTabBar \}\)/);
  assert.match(pill, /<SaveSearchButton variant="pill" tone="segment" \/>/);
  assert.match(web('lib/useHideOnScrollDown.js'), /else if \(y > last\.current \+ step\) setHidden\(true\);/);
});

test('one chip: white with a hairline, ink once chosen, read from aria state', () => {
  const css = web('app/globals.css');
  assert.match(css, /\.u-chip \{/);
  assert.match(css, /\.u-chip:is\(\[aria-pressed='true'\], \[aria-current='page'\], \[aria-current='true'\]\) \{\n  border-color: var\(--ink\);\n  background: var\(--ink\);/);
  assert.match(web('components/HomeMarketExplorer.js'), /aria-pressed=\{on\}[\s\S]*className="u-press u-chip"/);
  assert.match(web('components/AppHomeTop.js'), /className="u-press u-chip"/);
  assert.equal(web('components/FilterBar.js').match(/appMode \? 'u-press u-chip' :/g)?.length, 2);
});

test('app home: one row under the search card, commune chips carry their counts, no second chart, faded chip rows', () => {
  const top = web('components/AppHomeTop.js');
  // Resume and "Autour de moi" share one row; the resume word is for screen readers only.
  assert.match(top, /<div className="mx-4 mt-3 flex gap-2">/);
  assert.match(top, /<span className="sr-only">\{t\('appShell\.home\.resume'\)\} <\/span>/);
  assert.match(top, /href=\{localizeHref\('\/listings\?view=map&pres=1', locale\)\}/);
  // Each commune chip shows its live count; the "Où chercher" bars that repeated it are gone.
  // The chips are the chosen city's (2026-12-03, hero-city-select.test.js).
  assert.match(top, /\{chips\.map\(\(\{ commune, count, guideSlug \}\) => \(/);
  assert.doesNotMatch(top, /ChartBars|appShell\.home\.whereTitle/);
  assert.match(top, /className="no-scrollbar fade-end -mx-4 flex gap-2 overflow-x-auto pl-4 pr-8"/);
  assert.match(web('components/HomeMarketExplorer.js'), /max-lg:fade-end/);
  assert.match(web('app/globals.css'), /@utility fade-end \{/);
});
