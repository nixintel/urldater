// Light / Dark / Auto theme switcher. The initial theme is applied by an inline
// script in base.html; this file handles the navbar menu and system changes.
(function () {
    const STORAGE_KEY = 'urldater_theme';
    const ICONS = { light: 'bi-sun', dark: 'bi-moon-stars', auto: 'bi-circle-half' };
    const media = window.matchMedia('(prefers-color-scheme: dark)');

    function getPreference() {
        try { return localStorage.getItem(STORAGE_KEY) || 'auto'; } catch (e) { return 'auto'; }
    }

    function apply(pref) {
        const dark = pref === 'dark' || (pref === 'auto' && media.matches);
        document.documentElement.setAttribute('data-bs-theme', dark ? 'dark' : 'light');

        const icon = document.getElementById('themeIcon');
        if (icon) icon.className = 'bi ' + ICONS[pref];

        document.querySelectorAll('[data-theme-value]').forEach(btn => {
            const active = btn.getAttribute('data-theme-value') === pref;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-pressed', active);
        });

        document.dispatchEvent(new CustomEvent('urldater:themechange', { detail: { dark } }));
    }

    function setPreference(pref) {
        try { localStorage.setItem(STORAGE_KEY, pref); } catch (e) {}
        apply(pref);
    }

    media.addEventListener('change', () => {
        if (getPreference() === 'auto') apply('auto');
    });

    document.addEventListener('DOMContentLoaded', () => {
        apply(getPreference());
        document.querySelectorAll('[data-theme-value]').forEach(btn => {
            btn.addEventListener('click', () => setPreference(btn.getAttribute('data-theme-value')));
        });
    });
})();
