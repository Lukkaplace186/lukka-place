/**
 * The /listings map's pins, as HTML over Google's map — one OverlayView
 * holding every pill, instead of one `google.maps.Marker` per listing with an
 * SVG image each (2026-09-23, "sleek map" pass). Why DOM:
 *
 * - the site's own font, crisp at any pixel ratio (the SVG images drew Arial);
 * - CSS transitions and an entrance (app/globals.css, `.lkp-pin`), so a pin
 *   that arrives with a new viewport fetch fades in instead of popping;
 * - no Map ID needed (AdvancedMarkerElement would force one, and a Map ID
 *   would retire the JSON basemap style in lib/mapStyle.js);
 * - and it leaves `google.maps.Marker`, which Google has deprecated.
 *
 * **Every listing shows its price, always.** A first version shrank
 * overlapping pills to dots (2026-09-23); it was removed the same day on
 * product direction — a dot said nothing to a visitor. Overlap is handled the
 * way the reference portals handle it: speech-bubble pills whose stem points
 * at the coordinate, a shadow that keeps stacked pills distinct, and
 * predictable stacking (higher price in front, the active pin above all).
 *
 * Elements keep `role="button"` and `title` = the listing title, the handle
 * the live-site pin test uses (memory: map-pin-click-testing).
 *
 * Built by a factory because `google.maps.OverlayView` only exists once the
 * Maps JS API has loaded. Call only in the browser.
 *
 * @param {google.maps.Map} map
 * @param {{onClick: (pin) => void, onHover: (pin|null) => void}} handlers
 */
/** At this zoom and below the tags are drawn slimmer (app/globals.css, .lkp-layer[data-scale='far']). */
export const SLIM_TAG_MAX_ZOOM = 14;
/** Below this zoom a tap on a pile of tags zooms into it instead of opening one. */
export const PILE_ZOOM_LIMIT = 17;
/** A tag is in a pile when another tag covers at least this share of it. */
export const PILE_OVERLAP = 0.25;
/** Zoom steps a tap on a pile adds. */
export const PILE_ZOOM_STEP = 2;
/** At this zoom and below (the city view) tags are spaced out, never stacked. */
export const DECLUTTER_MAX_ZOOM = 13;
/** Minimum distance between two shown tags' points at the city view, in px. */
export const DECLUTTER_MIN_GAP = 34;

/**
 * Which tags the city view shows (2026-11-28, owner: "the entire city …
 * like a marketplace from above", tags crisp and readable): no two shown
 * tags overlap (2px margin) and no two points are closer than `minGap` px.
 * Priority: the selected tag, then buildings ("3 dès $350", several homes),
 * then the lowest price, then the key, so the same view always shows the
 * same tags. A tag left out is only hidden at this zoom: it appears as the
 * visitor zooms in, and it stays in the count and the cards. Pure.
 *
 * @param {Array<{key: string, x: number, y: number, w: number, h: number,
 *   active?: boolean, building?: boolean, price?: number|null}>} items
 *   x/y = the tag's point (its stem tip), w/h = the tag body's size.
 * @param {{minGap?: number, stem?: number}} options
 * @returns {Set<string>} the keys shown
 */
export function declutter(items, { minGap = DECLUTTER_MIN_GAP, stem = 5 } = {}) {
  const price = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : Infinity);
  const ordered = [...items].sort((a, b) => (Number(Boolean(b.active)) - Number(Boolean(a.active)))
    || (Number(Boolean(b.building)) - Number(Boolean(a.building)))
    || (price(a.price) - price(b.price))
    || String(a.key).localeCompare(String(b.key)));
  const cell = 64;
  const grid = new Map();
  const shown = new Set();
  const near = (x, y) => {
    const out = [];
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    for (let i = cx - 2; i <= cx + 2; i += 1) {
      for (let j = cy - 2; j <= cy + 2; j += 1) out.push(...(grid.get(`${i}:${j}`) || []));
    }
    return out;
  };
  for (const item of ordered) {
    const rect = { left: item.x - item.w / 2 - 2, right: item.x + item.w / 2 + 2, top: item.y - stem - item.h - 2, bottom: item.y - stem + 2 };
    const clash = near(item.x, item.y).some((o) => Math.hypot(o.x - item.x, o.y - item.y) < minGap
      || (rect.left < o.rect.right && o.rect.left < rect.right && rect.top < o.rect.bottom && o.rect.top < rect.bottom));
    if (clash && !item.active) continue;
    shown.add(item.key);
    const key = `${Math.floor(item.x / cell)}:${Math.floor(item.y / cell)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push({ x: item.x, y: item.y, rect });
  }
  return shown;
}

/**
 * Whether `rect` is buried in a pile: another of `others` covers at least
 * PILE_OVERLAP of its area. Pure (plain {left, top, right, bottom}), tested.
 */
export function inPile(rect, others) {
  const area = Math.max(1, (rect.right - rect.left) * (rect.bottom - rect.top));
  return others.some((o) => {
    const w = Math.min(rect.right, o.right) - Math.max(rect.left, o.left);
    const h = Math.min(rect.bottom, o.bottom) - Math.max(rect.top, o.top);
    return w > 0 && h > 0 && (w * h) / area >= PILE_OVERLAP;
  });
}

export function createPinLayer(map, handlers) {
  class PinLayer extends google.maps.OverlayView {
    constructor() {
      super();
      /** key -> { pin, el, labelEl, checkEl, width } */
      this.entries = new Map();
      this.activeId = null;
      this.visited = new Set();
      this.me = null;
      this.meEl = null;
      this.container = null;
      this.declutterOn = true;
    }

    /** Off while a drawn zone is shown: every home inside it is drawn. */
    setDeclutter(on) {
      if (this.declutterOn === Boolean(on)) return;
      this.declutterOn = Boolean(on);
      this.draw();
    }

    #declutter(zoom) {
      const on = this.declutterOn && Number.isFinite(zoom) && zoom <= DECLUTTER_MAX_ZOOM;
      let shown = null;
      if (on) {
        const scale = this.container?.dataset.scale || 'near';
        const items = [];
        for (const entry of this.entries.values()) {
          if (!Number.isFinite(entry.x)) continue;
          if (entry.sizeScale !== scale || entry.labelText !== entry.pin.label) {
            entry.size = { w: entry.body.offsetWidth, h: entry.body.offsetHeight };
            entry.sizeScale = scale;
            entry.labelText = entry.pin.label;
          }
          items.push({ key: entry.pin.key, x: entry.x, y: entry.y, w: entry.size.w, h: entry.size.h, active: entry.el.dataset.active === 'true', building: Boolean(entry.pin.building), price: entry.pin.price });
        }
        shown = declutter(items);
      }
      for (const entry of this.entries.values()) {
        const hidden = Boolean(shown) && !shown.has(entry.pin.key);
        if ((entry.el.dataset.hidden === 'true') === hidden) continue;
        entry.el.dataset.hidden = String(hidden);
        entry.el.tabIndex = hidden ? -1 : 0;
        if (hidden) entry.el.setAttribute('aria-hidden', 'true');
        else entry.el.removeAttribute('aria-hidden');
      }
    }

    onAdd() {
      this.container = document.createElement('div');
      this.container.className = 'lkp-layer';
      this.container.style.position = 'absolute';
      this.container.style.left = '0';
      this.container.style.top = '0';
      this.getPanes().overlayMouseTarget.appendChild(this.container);
      for (const entry of this.entries.values()) this.container.appendChild(entry.el);
      if (this.meEl) this.container.appendChild(this.meEl);
    }

    onRemove() {
      this.container?.remove();
      this.container = null;
    }

    draw() {
      const projection = this.getProjection();
      if (!projection) return;
      // Slimmer tags while the map is zoomed out (2026-11-28, owner: the
      // city view was ~420 overlapping tags); full size from zoom 15.
      const zoom = this.getMap()?.getZoom?.();
      const scale = Number.isFinite(zoom) && zoom <= SLIM_TAG_MAX_ZOOM ? 'far' : 'near';
      if (this.container && this.container.dataset.scale !== scale) this.container.dataset.scale = scale;
      for (const entry of this.entries.values()) {
        const point = projection.fromLatLngToDivPixel(new google.maps.LatLng(entry.pin.lat, entry.pin.lng));
        if (!point) continue;
        entry.x = point.x;
        entry.y = point.y;
        entry.el.style.transform = `translate3d(${point.x.toFixed(1)}px, ${point.y.toFixed(1)}px, 0)`;
      }
      this.#declutter(zoom);
      if (this.meEl && this.me) {
        const point = projection.fromLatLngToDivPixel(new google.maps.LatLng(this.me.lat, this.me.lng));
        if (point) this.meEl.style.transform = `translate3d(${point.x.toFixed(1)}px, ${point.y.toFixed(1)}px, 0)`;
      }
    }

    /**
     * Replace the pin set. A pin whose key survives keeps its element, so a
     * pan never makes the whole map blink; a new one gets the entrance.
     *
     * @param {Array<{key: string, id: string|null, lat: number, lng: number,
     *   label: string, title: string, building: boolean, units: number,
     *   verified: boolean, zIndex: number, payload: any}>} pins
     */
    setPins(pins) {
      const previous = new Map(this.entries);
      const next = new Map();
      let arriving = 0;
      for (const pin of pins) {
        let entry = previous.get(pin.key);
        if (entry) {
          previous.delete(pin.key);
          if (entry.pin.label !== pin.label) entry.labelEl.textContent = pin.label;
          if (entry.pin.verified !== pin.verified) this.#setCheck(entry, pin.verified);
          if (entry.pin.units !== pin.units) this.#setUnits(entry, pin.units);
          entry.pin = pin;
        } else {
          // New pins drop in one after another, 28ms apart (capped), rather
          // than all popping at once when a new area loads.
          entry = this.#createEntry(pin, Math.min(arriving * 28, 420));
          arriving += 1;
          this.container?.appendChild(entry.el);
        }
        this.#applyState(entry);
        next.set(pin.key, entry);
      }
      for (const entry of previous.values()) entry.el.remove();
      this.entries = next;
      this.draw();
    }

    /** The active pin (hovered card, or the open preview): highlighted, above everything. */
    setActive(id) {
      const value = id == null ? null : String(id);
      if (value === this.activeId) return;
      this.activeId = value;
      for (const entry of this.entries.values()) {
        const wasActive = entry.el.dataset.active === 'true';
        this.#applyState(entry);
        // A small hop when a pin becomes the active one — a hovered card on
        // desktop, a swiped card on a phone — so the eye finds it.
        if (!wasActive && entry.el.dataset.active === 'true') this.#bounce(entry.el);
      }
      // The selected home's tag is always shown, even at the city view.
      this.#declutter(this.getMap()?.getZoom?.());
    }

    #bounce(el) {
      el.classList.remove('is-bounce');
      // Restart the animation even if a bounce is still running.
      void el.offsetWidth;
      el.classList.add('is-bounce');
      el.addEventListener('animationend', () => el.classList.remove('is-bounce'), { once: true });
    }

    setVisited(ids) {
      this.visited = new Set([...ids].map(String));
      for (const entry of this.entries.values()) this.#applyState(entry);
    }

    setUserLocation(position) {
      this.me = position;
      if (!position) {
        this.meEl?.remove();
        this.meEl = null;
        return;
      }
      if (!this.meEl) {
        this.meEl = document.createElement('div');
        this.meEl.className = 'lkp-me';
        this.meEl.style.zIndex = '1';
        this.container?.appendChild(this.meEl);
      }
      this.draw();
    }

    /** Where a listing's pin is drawn (its jittered/fanned point), or null. */
    positionOf(id) {
      const value = String(id);
      for (const entry of this.entries.values()) {
        if (!entry.pin.building && entry.pin.id === value) return { lat: entry.pin.lat, lng: entry.pin.lng };
      }
      return null;
    }

    destroy() {
      for (const entry of this.entries.values()) entry.el.remove();
      this.entries = new Map();
      this.setMap(null);
    }

    #createEntry(pin, delayMs = 0) {
      const el = document.createElement('div');
      el.className = 'lkp-pin is-new';
      el.style.setProperty('--lkp-delay', `${delayMs}ms`);
      el.setAttribute('role', 'button');
      el.tabIndex = 0;
      el.title = pin.title || '';
      const body = document.createElement('span');
      body.className = 'lkp-pin__body';
      const labelEl = document.createElement('span');
      labelEl.className = 'lkp-pin__label';
      labelEl.textContent = pin.label;
      body.appendChild(labelEl);
      el.appendChild(body);
      // Dropped once the entrance is over (a timer, not animationend: reduced
      // motion runs no animation and would never fire it).
      setTimeout(() => el.classList.remove('is-new'), delayMs + 450);

      const entry = { pin, el, body, labelEl, checkEl: null, unitsEl: null };
      this.#setCheck(entry, pin.verified);
      this.#setUnits(entry, pin.units);

      // Clicks stop at the pin (the map's own click closes the preview), but
      // drags do not: on a phone a pan that starts on a pill still pans.
      google.maps.OverlayView.preventMapHitsFrom(el);
      // A tap on a tag buried in a pile zooms into the pile (2026-11-28): the
      // tag on top was opened before, and the ones under it were out of reach.
      el.addEventListener('click', () => {
        if (handlers.onPile && this.#buried(entry)) handlers.onPile(entry.pin);
        else handlers.onClick(entry.pin);
      });
      el.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          handlers.onClick(entry.pin);
        }
      });
      el.addEventListener('mouseenter', () => handlers.onHover(entry.pin));
      el.addEventListener('mouseleave', () => handlers.onHover(null));
      return entry;
    }

    // "Vérifié par Lukka Place" (properties.verified_at): a small check in
    // the pill. Only a human verification sets it, so on today's data it is
    // rare, and that is what makes it mean something.
    #setCheck(entry, verified) {
      if (verified && !entry.checkEl) {
        const svgNs = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNs, 'svg');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.setAttribute('class', 'lkp-pin__check');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS(svgNs, 'path');
        path.setAttribute('fill', 'currentColor');
        path.setAttribute('d', 'M8 0.8l1.9 1.4 2.3-.1.8 2.2 1.9 1.3-.7 2.3.7 2.3-1.9 1.3-.8 2.2-2.3-.1L8 15.2l-1.9-1.4-2.3.1-.8-2.2-1.9-1.3.7-2.3-.7-2.3 1.9-1.3.8-2.2 2.3.1zM6.9 10.6l4.4-4.4-1-1-3.4 3.4-1.6-1.6-1 1z');
        svg.appendChild(path);
        entry.body.insertBefore(svg, entry.labelEl);
        entry.checkEl = svg;
      } else if (!verified && entry.checkEl) {
        entry.checkEl.remove();
        entry.checkEl = null;
      }
    }

    // A building's badge (owner's pick B, 2026-11-18): a small navy box with
    // a building glyph and the unit count, before "dès $650".
    #setUnits(entry, units) {
      const count = Number(units) > 1 ? Number(units) : 0;
      if (!count) {
        entry.unitsEl?.remove();
        entry.unitsEl = null;
        return;
      }
      if (!entry.unitsEl) {
        const svgNs = 'http://www.w3.org/2000/svg';
        const badge = document.createElement('span');
        badge.className = 'lkp-pin__units';
        const svg = document.createElementNS(svgNs, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        // lucide building-2, drawn inline (the layer is plain DOM, no React).
        for (const d of ['M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z', 'M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2', 'M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2', 'M10 6h4M10 10h4M10 14h4M10 18h4']) {
          const path = document.createElementNS(svgNs, 'path');
          path.setAttribute('d', d);
          svg.appendChild(path);
        }
        const text = document.createElement('span');
        badge.append(svg, text);
        entry.body.insertBefore(badge, entry.body.firstChild);
        entry.unitsEl = badge;
      }
      entry.unitsEl.lastChild.textContent = String(count);
    }

    #buried(entry) {
      const zoom = this.getMap()?.getZoom?.();
      if (!Number.isFinite(zoom) || zoom >= PILE_ZOOM_LIMIT) return false;
      const rect = entry.body.getBoundingClientRect();
      const others = [];
      for (const other of this.entries.values()) {
        if (other !== entry) others.push(other.body.getBoundingClientRect());
      }
      return inPile(rect, others);
    }

    #applyState(entry) {
      const { pin, el } = entry;
      const active = !pin.building && pin.id != null && pin.id === this.activeId;
      const visited = !active && !pin.building && this.visited.has(pin.id);
      el.dataset.active = String(active);
      el.dataset.visited = String(visited);
      el.dataset.building = String(Boolean(pin.building));
      if (el.title !== (pin.title || '')) el.title = pin.title || '';
      // The badge is a number and a glyph; say what it means to a reader.
      const spoken = pin.building && pin.units > 1 ? `${pin.units} unités${pin.label ? `, ${pin.label}` : ''}` : null;
      if (spoken) el.setAttribute('aria-label', spoken);
      else el.removeAttribute('aria-label');
      this.#applyZ(entry);
    }

    // Stacking: the active pin over everything, then the higher price in
    // front (the rule the SVG markers had).
    #applyZ(entry) {
      const z = entry.el.dataset.active === 'true' ? 3000000 : 1000 + (entry.pin.zIndex || 0);
      const value = String(z);
      if (entry.el.style.zIndex !== value) entry.el.style.zIndex = value;
    }
  }

  const layer = new PinLayer();
  layer.setMap(map);
  return layer;
}
