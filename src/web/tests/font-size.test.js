import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let fonts;
const disposers = [];
beforeEach(async () => {
  vi.resetModules();
  fonts = await import('../src/lib/font-size.js');
});
afterEach(() => {
  disposers.splice(0).forEach(dispose => dispose());
  document.documentElement.removeAttribute('data-manji-font-size');
  document.documentElement.style.removeProperty('--manji-text-scale');
});
function initialize() { disposers.push(fonts.initializeFontSize()); }
function changed(value, options = {}) {
  window.dispatchEvent(new StorageEvent('storage', {
    key: fonts.FONT_SIZE_STORAGE_KEY, newValue: value, storageArea: localStorage, ...options,
  }));
}

describe('browser reading size', () => {
  it('starts at the standard size and changes real root text scale while saving the preference', () => {
    initialize();
    expect(fonts.getFontSize()).toBe('standard');
    expect(document.documentElement.dataset.manjiFontSize).toBe('standard');
    expect(fonts.setFontSize('large')).toBe(true);
    expect(localStorage.getItem(fonts.FONT_SIZE_STORAGE_KEY)).toBe('large');
    expect(document.documentElement.style.getPropertyValue('--manji-text-scale')).toBe(String(7 / 6));
    expect(fonts.setFontSize('extra')).toBe(true);
    expect(document.documentElement.dataset.manjiFontSize).toBe('extra');
    expect(document.documentElement.style.getPropertyValue('--manji-text-scale')).toBe(String(4 / 3));
    expect(fonts.setFontSize('standard')).toBe(true);
    expect(document.documentElement.style.getPropertyValue('--manji-text-scale')).toBe('1');
  });

  it('restores a stored preference in a newly loaded page', async () => {
    expect(fonts.setFontSize('extra')).toBe(true);
    vi.resetModules();
    const reopened = await import('../src/lib/font-size.js');
    expect(reopened.getFontSize()).toBe('extra');
    disposers.push(reopened.initializeFontSize());
    expect(document.documentElement.dataset.manjiFontSize).toBe('extra');
  });

  it.each([null, '', 'enormous', 'constructor', '__proto__', '1.33'])('falls back to standard for invalid saved value %s', value => {
    if (value !== null) localStorage.setItem(fonts.FONT_SIZE_STORAGE_KEY, value);
    initialize();
    expect(fonts.getFontSize()).toBe('standard');
    expect(document.documentElement.dataset.manjiFontSize).toBe('standard');
  });

  it('updates subscribers and text when another tab changes or clears the preference', () => {
    initialize();
    const listener = vi.fn();
    const unsubscribe = fonts.subscribeFontSize(listener);
    changed('large');
    expect(listener).toHaveBeenLastCalledWith('large');
    expect(document.documentElement.dataset.manjiFontSize).toBe('large');
    changed('extra');
    expect(fonts.getFontSize()).toBe('extra');
    changed(null, { key: null });
    expect(fonts.getFontSize()).toBe('standard');
    changed('large', { key: 'unrelated-setting' });
    changed('large', { storageArea: sessionStorage });
    expect(fonts.getFontSize()).toBe('standard');
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    fonts.setFontSize('large');
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('resynchronizes the preference on page restoration', () => {
    initialize();
    localStorage.setItem(fonts.FONT_SIZE_STORAGE_KEY, 'extra');
    window.dispatchEvent(new Event('pageshow'));
    expect(fonts.getFontSize()).toBe('extra');
    expect(document.documentElement.dataset.manjiFontSize).toBe('extra');
  });

  it('still changes this page when saving is blocked, without resetting on pageshow', () => {
    initialize();
    const listener = vi.fn();
    disposers.push(fonts.subscribeFontSize(listener));
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Blocked', 'SecurityError'); });
    expect(fonts.setFontSize('extra')).toBe(false);
    expect(fonts.getFontSize()).toBe('extra');
    expect(document.documentElement.dataset.manjiFontSize).toBe('extra');
    expect(listener).toHaveBeenCalledWith('extra');
    window.dispatchEvent(new Event('pageshow'));
    expect(fonts.getFontSize()).toBe('extra');
  });

  it('loads and adjusts safely when localStorage cannot be read', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('Blocked', 'SecurityError'); });
    initialize();
    expect(fonts.getFontSize()).toBe('standard');
    expect(fonts.setFontSize('large')).toBe(true);
    window.dispatchEvent(new Event('pageshow'));
    expect(fonts.getFontSize()).toBe('large');
  });

  it('removes shared event listeners only after all initializers are disposed', () => {
    const first = fonts.initializeFontSize();
    const second = fonts.initializeFontSize();
    first(); first();
    changed('large');
    expect(fonts.getFontSize()).toBe('large');
    second();
    changed('extra');
    expect(fonts.getFontSize()).toBe('large');
    localStorage.setItem(fonts.FONT_SIZE_STORAGE_KEY, 'standard');
    initialize();
    expect(fonts.getFontSize()).toBe('standard');
  });
});
