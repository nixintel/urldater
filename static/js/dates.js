// Shared date helpers. The backend formats dates as "DD-MM-YYYY HH:MM:SS UTC"
// (time and zone optional); all are treated as UTC.

const UD_DATE = /^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2}):(\d{2}))?(?:\s+(?:UTC|GMT|Z))?$/;

/** Parse a URL Dater date string into a Date (UTC), or null if invalid. */
export function parseUdDate(value) {
    if (!value || typeof value !== 'string') return null;
    const match = value.trim().match(UD_DATE);
    if (!match) return null;
    const [, day, month, year, hh = '0', mm = '0', ss = '0'] = match;
    const date = new Date(Date.UTC(+year, +month - 1, +day, +hh, +mm, +ss));
    return isNaN(date.getTime()) ? null : date;
}

/** Parse any reasonable date value (Date, ISO/RFC string, or UD format). */
export function parseAnyDate(value) {
    if (!value) return null;
    if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
    const ud = parseUdDate(value);
    if (ud) return ud;
    const date = new Date(value);
    return isNaN(date.getTime()) ? null : date;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "12 Mar 2019" */
export function formatDay(date) {
    if (!date) return 'N/A';
    return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** "12 Mar 2019 14:03 UTC" */
export function formatDateTime(date) {
    if (!date) return 'N/A';
    const pad = n => String(n).padStart(2, '0');
    return `${formatDay(date)} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

/** "2019-03-12 14:03:00 UTC" for reports */
export function formatIsoUtc(date) {
    if (!date) return 'N/A';
    return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

/** Human-readable age, e.g. "6 years, 2 months" */
export function formatAge(date, now = new Date()) {
    if (!date) return '';
    let months = (now.getUTCFullYear() - date.getUTCFullYear()) * 12 + (now.getUTCMonth() - date.getUTCMonth());
    if (now.getUTCDate() < date.getUTCDate()) months -= 1;
    if (months < 1) {
        const days = Math.max(0, Math.floor((now - date) / 86400000));
        return `${days} day${days === 1 ? '' : 's'} ago`;
    }
    const years = Math.floor(months / 12);
    const rem = months % 12;
    const parts = [];
    if (years) parts.push(`${years} year${years === 1 ? '' : 's'}`);
    if (rem) parts.push(`${rem} month${rem === 1 ? '' : 's'}`);
    return parts.join(', ') + ' ago';
}
