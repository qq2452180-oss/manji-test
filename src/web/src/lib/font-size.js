// A browser-wide reading preference, independent of the signed-in account.
export const FONT_SIZE_STORAGE_KEY = 'manji.font-size.v1';
export const FONT_SIZE_OPTIONS = Object.freeze([
  Object.freeze({ value: 'standard', label: '标准' }),
  Object.freeze({ value: 'large', label: '大字' }),
  Object.freeze({ value: 'extra', label: '特大' }),
]);
const scales = { standard: 1, large: 7 / 6, extra: 4 / 3 };
const listeners = new Set();
let current = 'standard', loaded = false, writeFailed = false, initializers = 0;

function normalize(value) {
  return Object.prototype.hasOwnProperty.call(scales, value) ? value : 'standard';
}

function readStored() {
  try { return normalize(window.localStorage.getItem(FONT_SIZE_STORAGE_KEY)); }
  catch { return current; }
}

export function getFontSize() {
  if (!loaded) { current = readStored(); loaded = true; }
  return current;
}

function apply(value) {
  const previous = current;
  current = normalize(value); loaded = true;
  document.documentElement.dataset.manjiFontSize = current;
  document.documentElement.style.setProperty('--manji-text-scale', String(scales[current]));
  if (previous !== current) listeners.forEach(listener => listener(current));
}

export function setFontSize(value) {
  const next = normalize(value);
  writeFailed = false;
  try { window.localStorage.setItem(FONT_SIZE_STORAGE_KEY, next); }
  catch { writeFailed = true; }
  apply(next);
  return !writeFailed;
}

export function subscribeFontSize(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function storageChanged(event) {
  if (event.key !== null && event.key !== FONT_SIZE_STORAGE_KEY) return;
  // Do not interpret the same key in sessionStorage as a browser preference.
  try { if (event.storageArea && event.storageArea !== window.localStorage) return; }
  catch { return; }
  writeFailed = false;
  apply(event.key === null ? 'standard' : event.newValue);
}

function restored() {
  // Keep a working in-page selection if this browser refused to save it.
  if (!writeFailed) apply(readStored());
}

export function initializeFontSize() {
  if (!initializers) {
    restored();
    window.addEventListener('storage', storageChanged);
    window.addEventListener('pageshow', restored);
  }
  initializers++;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (--initializers === 0) {
      window.removeEventListener('storage', storageChanged);
      window.removeEventListener('pageshow', restored);
    }
  };
}
