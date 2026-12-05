// The app's Compte screen (app/(site)/compte/menu/page.js, 2026-12-04): what
// the profile card asks for and what "Ce qui vous attend" lists. Pure, so
// both are tested without the database.

/**
 * What the profile card asks the customer to add, or null when nothing.
 * A full name is two words of letters ("Marie Nsumbu"); a missing name, a
 * single word, or one carrying digits ("Hen 2") is asked for. Nothing is
 * guessed: the card says what is missing, never fills it in.
 */
export function profileGap(name) {
  const words = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return 'name';
  const lettered = words.filter((w) => /^[\p{L}][\p{L}'’.-]*$/u.test(w));
  if (lettered.length < 2 || lettered.length !== words.length) return 'name';
  return null;
}

/**
 * The items of "Ce qui vous attend", in the order they matter, each only
 * when it is real: the visit that needs the customer's answer (or, else, the
 * next confirmed or scheduled visit), unread messages, unread notifications.
 * An empty list means the card is not drawn.
 *
 * @param {{ visit?: object|null, awaiting?: boolean, unreadMessages?: number|null, unreadNotifications?: number|null }} input
 * @returns {Array<{ key: 'visitAnswer'|'visit'|'messages'|'notifications', href: string, count?: number, phrase?: string|null }>}
 */
export function waitingItems({ visit = null, awaiting = false, unreadMessages = null, unreadNotifications = null } = {}) {
  const items = [];
  if (visit?.id != null) {
    items.push({
      key: awaiting ? 'visitAnswer' : 'visit',
      href: `/compte/client/visites?visite=${visit.id}`,
      phrase: visit.phrase || null,
    });
  }
  if (Number(unreadMessages) > 0) items.push({ key: 'messages', href: '/compte/client/messages', count: Number(unreadMessages) });
  if (Number(unreadNotifications) > 0) items.push({ key: 'notifications', href: '/activite', count: Number(unreadNotifications) });
  return items;
}

/**
 * The visit worth naming on Compte: one waiting for the customer's answer,
 * else the next one with a time (today, tomorrow, later). A request no agent
 * has answered yet is waiting on the agent, not the customer, so it is left
 * to Activité.
 */
export function visitToName(groups, answer = []) {
  if (answer?.[0]) return { visit: answer[0], awaiting: true };
  const next = groups?.today?.[0] || groups?.tomorrow?.[0] || groups?.upcoming?.[0] || null;
  return next ? { visit: next, awaiting: false } : { visit: null, awaiting: false };
}
