/*
 * Copyright (C) fake-komga-115 contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

// Inlined in the document head so the theme is available before the first paint.
(() => {
    const themeKey = 'fk115_theme_mode';
    const darkScheme = window.matchMedia?.('(prefers-color-scheme: dark)');
    const { dataset } = document.documentElement;
    const favicon = document.getElementById('app-favicon');
    if (/^\/reader\/(?:manga\/[^/]+\/chapter\/|series\/[^/]+\/book\/)/.test(window.location.pathname)) {
        dataset.readerCanvas = '';
    }

    function syncTheme() {
        let savedMode;
        try {
            savedMode = localStorage.getItem(themeKey);
        } catch {
            // Storage can be unavailable in restricted browser contexts.
        }
        const mode = savedMode === 'light' || savedMode === 'dark' ? savedMode : 'system';
        const dark = mode === 'dark' || (mode === 'system' && darkScheme?.matches);
        dataset.readerTheme = dark ? 'dark' : 'light';
        favicon.href = dark ? '/reader/mangaalpha-icon-dark.png' : '/reader/mangaalpha-icon.png';

        if (dataset.readerThemeMode !== mode) {
            dataset.readerThemeMode = mode;
            window.dispatchEvent(new Event('reader-theme-change'));
        }
    }

    syncTheme();
    darkScheme?.addEventListener('change', syncTheme);
    window.addEventListener('storage', (event) => {
        if (event.key === themeKey || event.key === null) syncTheme();
    });
    window.addEventListener('pageshow', syncTheme);
})();
