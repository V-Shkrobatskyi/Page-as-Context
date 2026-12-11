// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
/** @typedef {'light' | 'dark' | 'system'} ThemePreference */
/**
 * @typedef {object} ThemeExtensionApi
 * @property {{ local: { set: (values: Record<string, ThemePreference>) => void | Promise<void> } }} [storage]
 */

(() => {
  const storageKey = 'page-as-context:theme';
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
  /** @param {unknown} value */
  const normalize = value => value === 'light' || value === 'dark' ? value : 'system';
  /** @type {ThemePreference} */
  let preference = 'system';
  try { preference = normalize(localStorage.getItem(storageKey)); } catch { /* Keep the system default when storage is unavailable. */ }

  const pickers = () => Array.from(document.querySelectorAll('[data-theme-picker]')).filter(element => element instanceof HTMLSelectElement);

  function apply() {
    document.documentElement.dataset.theme = preference === 'system'
      ? (systemTheme.matches ? 'dark' : 'light') : preference;
    for (const picker of pickers()) picker.value = preference;
    // Share the preference with the isolated picker without reading visited-site storage.
    try {
      const extension = /** @type {typeof globalThis & { browser?: ThemeExtensionApi, chrome?: ThemeExtensionApi }} */ (globalThis);
      const storage = (extension.browser ?? extension.chrome)?.storage;
      if (storage) void Promise.resolve(storage.local.set({ [storageKey]: preference })).catch(() => {});
    } catch { /* Extension storage is optional for standalone pages. */ }
  }
  apply();
  systemTheme.addEventListener('change', apply);
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) {
      preference = normalize(event.newValue);
      apply();
    }
  });
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    for (const picker of pickers()) {
      picker.addEventListener('change', () => {
        preference = normalize(picker.value);
        apply();
        try { localStorage.setItem(storageKey, preference); } catch { /* Apply the selection for this page even if it cannot be saved. */ }
      });
    }
  });
})();
