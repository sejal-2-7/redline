// Tiny DOM helpers. All text goes in through textContent, never innerHTML,
// so file contents and comments can never be interpreted as markup.

/** @typedef {Node | string | number | null | undefined | false} Child */

/**
 * Creates an element. Attributes starting with "on" become event listeners;
 * "class" sets className; booleans toggle attributes.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, unknown>} [attrs]
 * @param {...(Child | Child[])} children
 * @returns {HTMLElementTagNameMap[K]}
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2), /** @type {EventListener} */ (value));
    } else if (key === 'class') {
      el.className = String(value);
    } else if (value === true) {
      el.setAttribute(key, '');
    } else {
      el.setAttribute(key, String(value));
    }
  }
  append(el, children);
  return el;
}

/**
 * @param {Element} el
 * @param {Array<Child | Child[]>} children
 */
export function append(el, children) {
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === 'number' ? String(child) : child);
  }
}

/**
 * Replaces an element's children.
 * @param {Element} el
 * @param {...(Child | Child[])} children
 */
export function replace(el, ...children) {
  el.replaceChildren();
  append(el, children);
}

/**
 * "3 minutes ago" style times, with the exact time as a tooltip.
 * @param {string | number} when  ISO string or seconds since the epoch
 */
export function timeAgo(when) {
  const date = typeof when === 'number' ? new Date(when * 1000) : new Date(when);
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  /** @type {Array<[number, string]>} */
  const units = [
    [60, 'second'],
    [60, 'minute'],
    [24, 'hour'],
    [30, 'day'],
    [12, 'month'],
    [Infinity, 'year'],
  ];
  let value = Math.max(seconds, 0);
  let text = 'just now';
  for (const [size, unit] of units) {
    if (value < size) {
      if (unit !== 'second') text = `${value} ${unit}${value === 1 ? '' : 's'} ago`;
      else if (value >= 10) text = `${value} seconds ago`;
      break;
    }
    value = Math.floor(value / size);
  }
  return h('time', { datetime: date.toISOString(), title: date.toLocaleString() }, text);
}

/**
 * Shows a short message in the corner.
 * @param {string} message
 * @param {'info' | 'error'} [kind]
 */
export function toast(message, kind = 'info') {
  const box = document.getElementById('toasts');
  if (!box) return;
  const item = h('div', { class: `toast toast-${kind}` }, message);
  box.append(item);
  setTimeout(() => item.remove(), kind === 'error' ? 6000 : 3000);
}

/**
 * Reads a saved UI preference; storage can be unavailable or throw.
 * @param {string} key
 * @param {string} fallback
 */
export function loadPref(key, fallback) {
  try {
    return localStorage.getItem(`redline.${key}`) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * @param {string} key
 * @param {string} value
 */
export function savePref(key, value) {
  try {
    localStorage.setItem(`redline.${key}`, value);
  } catch {
    // Preferences are a convenience; ignore storage failures.
  }
}
