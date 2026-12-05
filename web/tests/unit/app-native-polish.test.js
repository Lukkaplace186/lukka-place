// The store app's "feels native" pass (2026-12-03): the iPhone status bar,
// haptics, the launch screen, long-press menus and edge bounce, one results
// strip, one Carte | Alerte pill, one number on the home card, one chip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const repo = path.join(process.cwd(), '..');
const read = (rel) => readFileSync(path.join(repo, rel), 'utf8');
// Line endings differ by checkout (CRLF on Windows): compare with LF.
const web = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

test('iPhone: the page sits below the status bar on a white band, and does not bounce', () => {
  const vc = read('mobile/ios/App/App/MainViewController.swift');
  assert.match(vc, /class MainViewController: CAPBridgeViewController/);
  assert.match(vc, /override func capacitorDidLoad\(\)/);
  assert.match(vc, /web\.topAnchor\.constraint\(equalTo: screen\.safeAreaLayoutGuide\.topAnchor\)/);
  assert.match(vc, /web\.bottomAnchor\.constraint\(equalTo: screen\.safeAreaLayoutGuide\.bottomAnchor\)/);
  assert.match(vc, /contentInsetAdjustmentBehavior = \.never/);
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
    ['components/app/AppPullToRefresh.js', "appHaptic('selection')"],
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
  // Near me, resume and the commune chips share ONE row right under the search
  // card (2026-12-04); the resume word is for screen readers only.
  assert.ok(top.indexOf('<SearchBar') < top.indexOf("t('appShell.home.nearMe')"));
  assert.ok(top.indexOf("t('appShell.home.nearMe')") < top.indexOf('chips.map('));
  assert.ok(top.indexOf('chips.map(') < top.indexOf('<AppRailCard'));
  assert.match(top, /<span className="sr-only">\{t\('appShell\.home\.resume'\)\} <\/span>/);
  assert.match(top, /href=\{localizeHref\('\/listings\?view=map&pres=1', locale\)\}/);
  // Each commune chip shows its live count; the "Où chercher" bars that repeated it are gone.
  // The chips are the chosen city's (2026-12-03, hero-city-select.test.js).
  assert.match(top, /\{chips\.map\(\(\{ commune, count, guideSlug \}\) => \(/);
  assert.doesNotMatch(top, /ChartBars|appShell\.home\.whereTitle/);
  assert.match(top, /className="no-scrollbar fade-end mt-3 flex gap-2 overflow-x-auto pl-4 pr-8"/);
  assert.match(web('components/HomeMarketExplorer.js'), /max-lg:fade-end/);
  assert.match(web('app/globals.css'), /@utility fade-end \{/);
});

test('design-skills pass (2026-12-03): prices in their own currency, back closes sheets, no late entrances, gestures that follow the finger', async () => {
  // FC-authored listings show the agent's FC figure as the real one on every app card.
  for (const file of ['AppListingCard', 'AppRailCard', 'AppSavedRow', 'AppListingHeader', 'AppVisitBooking']) {
    assert.match(web(`components/app/${file}.js`), /currency=\{listing\.currency\} priceOriginal=\{listing\.price_original\}/, file);
  }
  // Android back / iPhone edge swipe close these sheets, not the page under them.
  assert.match(web('components/WhatsAppIntentPanel.js'), /useBackToClose\(open, \(\) => show\(false\)\)/);
  assert.match(web('components/BuildingUnitsDrawer.js'), /useBackToClose\(Boolean\(group\)/);
  assert.match(web('components/app/AppMapSheet.js'), /const releaseBack = useBackToClose\(open, \(\) => setOpen\(false\)\)/);
  assert.match(web('components/app/AppMapSheet.js'), /touch-none/);
  // The commune stays whole when the quartier is cut.
  const { placeParts, placeLabel } = await import('@/lib/placeLabel');
  const place = { quartier: 'Terminus,non loin de entrée terminus', commune: 'Lemba' };
  const parts = placeParts(place);
  assert.equal(`${parts.head}, ${parts.tail}`, placeLabel(place));
  assert.equal(parts.tail, 'Lemba');
  assert.deepEqual(placeParts({ commune: 'Gombe' }), { head: '', tail: 'Gombe' });
  // No entrance that the server HTML draws out of place.
  assert.doesNotMatch(web('components/app/AppListingCard.js'), /whileInView|initial=\{\{ y/);
  assert.doesNotMatch(web('components/AppHomeTop.js'), /variants=\{(rise|slide)\}/);
  assert.doesNotMatch(web('components/app/AppHomeHero.js'), /variants=\{rise\}/);
  assert.doesNotMatch(web('components/AppTabBar.js'), /whileTap/);
  // Pull-to-refresh: rubber band past the threshold, never from the map.
  const { pullDecision, PULL_MAX, PULL_THRESHOLD } = await import('@/lib/appPullRules');
  const a = pullDecision({ dy: 200, scrollY: 0 });
  const b = pullDecision({ dy: 260, scrollY: 0 });
  assert.ok(a > PULL_THRESHOLD && b > a && b < PULL_MAX, 'keeps moving, ever slower');
  assert.match(web('components/app/AppPullToRefresh.js'), /view=map/);
  assert.match(web('components/app/AppPullToRefresh.js'), /startRefresh\(\(\) => router\.refresh\(\)\)/);
  // Filter sheet: 1:1 down, velocity-projected close.
  assert.match(web('components/app/AppFilterSheet.js'), /const projected = info\.offset\.y \+ info\.velocity\.y \* 0\.2;/);
  // Shared curves and reduced motion.
  const css = web('app/globals.css');
  assert.match(css, /--ease-out: cubic-bezier\(0\.23, 1, 0\.32, 1\);/);
  assert.match(css, /\[data-slot='sheet-content'\] \{\n    --tw-enter-translate-x: 0 !important;/);
  assert.match(css, /touch-action: manipulation;/);
});

test('photo viewer: the photo follows one finger, a flick or a long drag pages or closes, pinch-zoom stays (2026-12-03)', () => {
  const g = web('components/PhotoGallery.js');
  assert.match(g, /style=\{\{ touchAction: 'pinch-zoom' \}\}/);
  assert.match(g, /layer\.style\.transform = `translate3d\(\$\{dx\}px, 0, 0\)`;/, 'sideways: 1:1 with the finger');
  assert.match(g, /layer\.style\.transform = `translate3d\(0, \$\{dy\}px, 0\)`;/, 'down: 1:1 with the finger');
  assert.match(g, /Math\.abs\(dx\) \/ ms > 0\.4/, 'a quick flick pages');
  assert.match(g, /dy \/ ms > 0\.5/, 'a quick flick down closes');
  assert.match(g, /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(g, /setState\(|setDrag/, 'no React state per finger move');
  assert.doesNotMatch(g, /from 'motion\/react'/, 'the website viewer loads no animation library');
});

test('Android: light bars with dark icons even in dark mode, a light theme, the page resizes for the keyboard (2026-12-03)', () => {
  const cfg = JSON.parse(read('mobile/capacitor.config.json'));
  assert.equal(cfg.plugins.SystemBars.style, 'LIGHT');
  assert.match(read('mobile/android/app/src/main/res/values/styles.xml'), /<style name="AppTheme\.NoActionBar" parent="Theme\.AppCompat\.Light\.NoActionBar">/);
  assert.match(read('mobile/android/app/src/main/AndroidManifest.xml'), /android:windowSoftInputMode="adjustResize"/);
  // The search box: a "Rechercher" key, no autocorrect on place names.
  const box = web('components/LocationAutocomplete.js');
  assert.match(box, /enterKeyHint="search"/);
  assert.match(box, /autoCorrect="off"/);
  // Map pins: opacity-only fade, no hop on the active pin.
  assert.doesNotMatch(web('app/globals.css'), /lkp-pin-bounce|lkp-pin-drop/);
  assert.doesNotMatch(web('lib/mapPinLayer.js'), /#bounce|offsetWidth/);
});
