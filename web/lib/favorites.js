'use client';

/**
 * Favorites + saved searches — dispatches to localFavorites.js (anonymous,
 * localStorage) or accountFavorites.js (logged-in, server-synced via
 * /api/account/*) based on login state, behind one stable API surface so
 * FavoriteButton.js/SaveSearchButton.js/favoris/page.js never need to know
 * which backend is active.
 *
 * Safe to switch backends mid-session: loginAction/logoutAction always
 * `redirect()`, a full navigation that remounts the tree, so there's no
 * moment where a component holds a subscription to the "wrong" module.
 */
import { isLoggedInClient } from './customerClient';
import * as local from './localFavorites';
import * as account from './accountFavorites';

function active() {
  return isLoggedInClient() ? account : local;
}

export function getFavoriteIds() {
  return active().getFavoriteIds();
}

export function isFavorite(id) {
  return active().isFavorite(id);
}

export function toggleFavorite(id) {
  return active().toggleFavorite(id);
}

export function subscribeFavorites(callback) {
  return active().subscribeFavorites(callback);
}

export function getSavedSearches() {
  return active().getSavedSearches();
}

export function isSearchSaved(queryString) {
  return active().isSearchSaved(queryString);
}

/**
 * Inside the store app, a signed-in customer's new alert arrives as a push
 * notification (owner decision 2026-11-10), so saving one asks for the
 * phone's permission and registers it for the customer side
 * (lib/appBridge.js startAppPush). Fire-and-forget; nothing in a browser, and
 * nothing for a guest, whose search stays on the phone and alerts nobody.
 */
function askAppPushForAlerts() {
  import('./appBridge')
    .then((bridge) => (bridge.inNativeApp() ? bridge.startAppPush({ ask: true, side: 'customer' }) : null))
    .catch(() => {});
}

export function saveSearch(search) {
  const result = active().saveSearch(search);
  if (isLoggedInClient()) askAppPushForAlerts();
  return result;
}

export function removeSavedSearch(queryString) {
  return active().removeSavedSearch(queryString);
}

export function subscribeSavedSearches(callback) {
  return active().subscribeSavedSearches(callback);
}
