// Results model shared by the tables, timeline, key findings and reports.
import { parseAnyDate, parseUdDate } from './dates.js';

// Combined analysis modes and the data sources they include (mirrors MODES in app.py)
export const MODES = {
    all: ['rdap', 'headers', 'certs'],
    rdap_headers: ['rdap', 'headers']
};

export const MODE_LABELS = {
    rdap_headers: 'Domain + Last-Modified (crt.sh skipped)',
    all: 'All analysis types',
    rdap: 'Domain history only',
    certs: 'Certificate history only',
    headers: 'Last-Modified headers only'
};

export const SOURCE_LABELS = {
    rdap: 'Domain registration (RDAP)',
    certs: 'SSL certificate history (crt.sh)',
    headers: 'Last-Modified headers'
};

// Timeline series. Light-mode colours are used by exports, which are always light.
export const SERIES = {
    rdap:    { label: 'Domain (RDAP)',   colour: '#2563EB' },
    cert:    { label: 'SSL certificate', colour: '#DC2626' },
    favicon: { label: 'Favicons',        colour: '#D97706' },
    image:   { label: 'Images',          colour: '#059669' }
};
export const SERIES_ORDER = ['rdap', 'cert', 'favicon', 'image'];

/** The data sources a mode ran. */
export function sourcesForMode(mode) {
    if (MODES[mode]) return MODES[mode];
    return ['rdap', 'headers', 'certs'].includes(mode) ? [mode] : [];
}

/** Normalise any /analyze response into { mode, ran, rdap, headers, certs }. */
export function normalizeResults(data, mode) {
    const ran = sourcesForMode(mode);
    const out = { mode, ran, rdap: [], headers: [], certs: [] };
    const asArray = v => Array.isArray(v) ? v : (v ? [v] : []);

    if (Array.isArray(data)) {
        if (ran.length === 1) out[ran[0]] = data;
    } else if (data && typeof data === 'object') {
        ran.forEach(source => { out[source] = asArray(data[source]); });
    }
    return out;
}

/** True for error / info placeholder rows returned by the backend. */
export function isNoticeItem(item) {
    return !item || !!item.error || item.type === 'Error' || item.type === 'Info' || !!(item.status && item.message && !item['First Seen']);
}

/** Series key for a headers item. */
export function headerSeries(item) {
    return item.type === 'favicon' ? 'favicon' : 'image';
}

/** Stable id shared by table rows and timeline items. */
export function eventId(source, index) {
    return `${source}-${index}`;
}

/**
 * Flatten the results into dated events, sorted oldest first.
 * Each event: { id, source, series, label, date, detail, url, milestone }
 */
export function buildEvents(norm) {
    const events = [];

    norm.rdap.forEach((item, i) => {
        if (isNoticeItem(item)) return;
        if (item.type === 'Registered') {
            const date = parseAnyDate(item._registered_dt) || parseUdDate(item.registered || item.last_modified);
            if (date) events.push({
                id: eventId('rdap', i), source: 'rdap', series: 'rdap', kind: 'Registered',
                label: 'Domain registered', date, detail: 'RDAP registration event',
                url: item.url, milestone: true
            });
        } else if (item.type === 'Updated') {
            const date = parseAnyDate(item._updated_dt) || parseUdDate(item.updated || item.last_modified);
            if (date) events.push({
                id: eventId('rdap', i), source: 'rdap', series: 'rdap', kind: 'Updated',
                label: 'Registration updated', date, detail: 'RDAP last changed event',
                url: item.url, milestone: true
            });
        }
    });

    norm.certs.forEach((item, i) => {
        if (!item || !item['First Seen'] || item.error) return;
        const date = parseUdDate(item['First Seen']);
        if (date) events.push({
            id: eventId('certs', i), source: 'certs', series: 'cert', kind: 'Certificate',
            label: 'First SSL certificate', date,
            detail: `Common name: ${item['Common Name'] || 'N/A'}`,
            url: item['Source'], milestone: true
        });
    });

    norm.headers.forEach((item, i) => {
        if (isNoticeItem(item) || !item.last_modified) return;
        const date = parseUdDate(item.last_modified);
        if (!date) return;
        const series = headerSeries(item);
        events.push({
            id: eventId('headers', i), source: 'headers', series, kind: item.type,
            label: series === 'favicon' ? 'Favicon last modified' : 'Image last modified',
            date, detail: item.url, url: item.url, milestone: false
        });
    });

    return events.sort((a, b) => a.date - b.date);
}

/** Per-source status: ok | skipped | empty | error, with a message. */
export function sourceStatus(norm) {
    const status = {};
    ['rdap', 'certs', 'headers'].forEach(source => {
        if (!norm.ran.includes(source)) {
            status[source] = {
                state: 'skipped',
                message: source === 'certs'
                    ? 'Certificate history (crt.sh) was not requested for this analysis.'
                    : 'Not requested for this analysis.'
            };
            return;
        }
        const items = norm[source];
        const valid = items.filter(item => !isNoticeItem(item));
        if (valid.length) {
            status[source] = { state: 'ok', message: '' };
        } else {
            const notice = items.find(Boolean);
            status[source] = {
                state: notice && notice.type === 'Info' ? 'empty' : 'error',
                message: (notice && (notice.message || notice.error)) || 'No results returned.'
            };
        }
    });
    return status;
}

/** Key findings used by the summary tiles and the reports. */
export function computeFindings(norm, events = buildEvents(norm)) {
    const of = series => events.filter(e => e.series === series);
    const rdap = of('rdap');
    const registered = rdap.filter(e => e.kind === 'Registered');
    const updated = rdap.filter(e => e.kind === 'Updated');
    const media = events.filter(e => e.series === 'favicon' || e.series === 'image');

    return {
        earliest: events[0] || null,
        latest: events[events.length - 1] || null,
        registered: registered[0] || null,
        updated: updated[updated.length - 1] || null,
        firstCert: of('cert')[0] || null,
        oldestMedia: media[0] || null,
        newestMedia: media[media.length - 1] || null,
        counts: {
            rdap: rdap.length,
            cert: of('cert').length,
            favicon: of('favicon').length,
            image: of('image').length
        },
        status: sourceStatus(norm)
    };
}

/** Domain part of a URL, for filenames and headings. */
export function domainOf(url) {
    try { return new URL(url).hostname; } catch (e) {
        return String(url || '').replace(/^https?:\/\//, '').split('/')[0];
    }
}
