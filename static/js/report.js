// Report exports built from the results data (not screenshots):
//  - PDF: a multi-page A4 report with jsPDF + jspdf-autotable
//  - PNG: a summary card (key findings + timeline) rendered from SVG
//  - JSON: the raw results plus the SHA-256 shown in the PDF
// The timeline is drawn as vector shapes from one shared layout.
import { SERIES, SERIES_ORDER, MODE_LABELS, SOURCE_LABELS, domainOf } from './model.js';
import { formatDay, formatIsoUtc, formatAge, parseUdDate } from './dates.js';

// Exports always use the light palette
const C = {
    ink: '#0F172A',
    text: '#1E293B',
    muted: '#64748B',
    border: '#E2E8F0',
    lane: '#F8FAFC',
    accent: '#0D9488',
    headerSub: '#CBD5E1',
    white: '#FFFFFF',
    ok: '#047857',
    warn: '#B45309',
    fail: '#B91C1C'
};

const DAY = 24 * 3600 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SVG_FONT = 'Helvetica, Arial, sans-serif';

const isoDay = date => date.toISOString().slice(0, 10);
const isoOrRaw = value => { const d = parseUdDate(value); return d ? formatIsoUtc(d) : (value || 'N/A'); };

// ---------------------------------------------------------------------------
// Integrity hash
// ---------------------------------------------------------------------------

/** JSON with sorted keys and no whitespace, so the hash is reproducible. */
export function canonicalJson(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    return '{' + Object.keys(value).sort()
        .filter(key => value[key] !== undefined)
        .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key]))
        .join(',') + '}';
}

function buildPayload(lr) {
    return {
        tool: 'URL Dater',
        url: lr.url,
        mode: lr.searchType,
        analysed_at: lr.analysedAt.toISOString(),
        results: lr.data
    };
}

async function sha256Hex(text) {
    if (!window.crypto || !window.crypto.subtle) return null; // needs HTTPS or localhost
    const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Timeline layout (shared by SVG and PDF renderers)
// ---------------------------------------------------------------------------

function timeTicks(t0, t1) {
    const spanDays = (t1 - t0) / DAY;
    const start = new Date(t0);
    const ticks = [];

    if (spanDays > 60) {
        const spanMonths = spanDays / 30.44;
        const step = [1, 2, 3, 6, 12, 24, 60, 120].find(s => spanMonths / s <= 9) || 240;
        let cur = step >= 12
            ? Date.UTC(Math.floor(start.getUTCFullYear() / (step / 12)) * (step / 12), 0, 1)
            : Date.UTC(start.getUTCFullYear(), Math.floor(start.getUTCMonth() / step) * step, 1);
        while (cur <= t1) {
            const d = new Date(cur);
            if (cur >= t0) {
                ticks.push({ t: cur, label: step >= 12 ? String(d.getUTCFullYear()) : `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` });
            }
            cur = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + step, 1);
        }
    } else {
        const step = spanDays > 21 ? 7 : spanDays > 7 ? 2 : 1;
        let cur = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
        while (cur <= t1) {
            const d = new Date(cur);
            if (cur >= t0) ticks.push({ t: cur, label: `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` });
            cur += step * DAY;
        }
    }
    return ticks;
}

/**
 * Lay out a static timeline in abstract units.
 * measure(text, fontSize) must return the text width in the same units.
 */
export function layoutTimeline(events, { width, measure, fontSize = 7 }) {
    if (!events || !events.length) return null;

    const series = SERIES_ORDER.filter(s => events.some(e => e.series === s));
    const labelW = 92;
    const laneH = 38;
    const top = 16;
    const axisH = 16;
    const plotX0 = labelW;
    const plotX1 = width - 8;
    const bottom = top + series.length * laneH;

    const first = events[0].date.getTime();
    const last = events[events.length - 1].date.getTime();
    const span = last - first;
    const pad = span === 0 ? 180 * DAY : Math.max(span * 0.06, 10 * DAY);
    const t0 = first - pad;
    const t1 = last + pad;
    const x = t => plotX0 + (t - t0) / (t1 - t0) * (plotX1 - plotX0);

    const lanes = series.map((s, i) => ({
        series: s, label: SERIES[s].label, colour: SERIES[s].colour, y: top + i * laneH, h: laneH
    }));
    const laneOf = Object.fromEntries(lanes.map(l => [l.series, l]));

    const markers = events.map(e => {
        const lane = laneOf[e.series];
        return {
            x: x(e.date.getTime()),
            y: lane.y + lane.h - 11,
            r: e.milestone ? 3.2 : 2.3,
            colour: lane.colour,
            milestone: e.milestone
        };
    });

    // Labels for milestones and the oldest media item in each lane, placed in up to
    // two rows above the markers without overlapping
    const shortName = e => ({ Registered: 'Registered', Updated: 'Updated', Certificate: 'First cert' })[e.kind];
    const candidates = [];
    events.forEach(e => { if (e.milestone) candidates.push({ e, text: `${shortName(e) || e.label} ${isoDay(e.date)}` }); });
    ['favicon', 'image'].forEach(s => {
        const oldest = events.find(e => e.series === s);
        if (oldest) candidates.push({ e: oldest, text: `Oldest ${isoDay(oldest.date)}` });
    });

    const occupied = {};
    const labels = [];
    candidates.forEach(({ e, text }) => {
        const lane = laneOf[e.series];
        const w = measure(text, fontSize);
        const cx = x(e.date.getTime());
        const lx = Math.min(Math.max(cx - w / 2, plotX0 + 2), plotX1 - w);
        const rows = occupied[lane.series] = occupied[lane.series] || [[], []];
        for (let row = 0; row < rows.length; row++) {
            if (rows[row].every(([a, b]) => lx + w + 4 < a || lx > b + 4)) {
                rows[row].push([lx, lx + w]);
                labels.push({ x: lx, y: lane.y + lane.h - 11 - 6 - row * 9, w, text, bg: lanes.indexOf(lane) % 2 ? C.white : C.lane });
                break;
            }
        }
    });

    const earliestX = x(first);
    const earliestText = `Earliest evidence ${isoDay(events[0].date)}`;
    const earliestW = measure(earliestText, fontSize);
    const earliest = {
        x: earliestX,
        text: earliestText,
        textX: Math.min(earliestX + 3, plotX1 - earliestW),
        textY: top - 5
    };

    const ticks = timeTicks(t0, t1).map(tick => ({ x: x(tick.t), label: tick.label }));

    return {
        width, height: bottom + axisH, top, bottom, plotX0, plotX1, fontSize,
        lanes, markers, labels, earliest, ticks
    };
}

// ---------------------------------------------------------------------------
// SVG renderer
// ---------------------------------------------------------------------------

function xmlEscape(value) {
    return String(value).replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
    })[ch]);
}

function svgText(x, y, text, { size = 10, fill = C.text, weight = 'normal', anchor = 'start', spacing = 0 } = {}) {
    return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="${SVG_FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}"${spacing ? ` letter-spacing="${spacing}"` : ''}>${xmlEscape(text)}</text>`;
}

export function timelineToSVG(layout, ox = 0, oy = 0) {
    const p = [`<g transform="translate(${ox},${oy})">`];
    const fs = layout.fontSize;

    layout.lanes.forEach((lane, i) => {
        p.push(`<rect x="0" y="${lane.y}" width="${layout.width}" height="${lane.h}" fill="${i % 2 ? C.white : C.lane}"/>`);
        p.push(`<circle cx="6" cy="${lane.y + lane.h / 2}" r="3.5" fill="${lane.colour}"/>`);
        p.push(svgText(14, lane.y + lane.h / 2 + 3, lane.label, { size: fs + 1, weight: 'bold', fill: C.text }));
    });

    layout.ticks.forEach(t => {
        p.push(`<line x1="${t.x}" y1="${layout.top}" x2="${t.x}" y2="${layout.bottom + 3}" stroke="${C.border}" stroke-width="0.6"/>`);
        p.push(svgText(t.x, layout.bottom + 11, t.label, { size: fs, fill: C.muted, anchor: 'middle' }));
    });
    p.push(`<line x1="${layout.plotX0}" y1="${layout.bottom}" x2="${layout.plotX1}" y2="${layout.bottom}" stroke="${C.muted}" stroke-width="0.6"/>`);

    const e = layout.earliest;
    p.push(`<line x1="${e.x}" y1="${layout.top - 2}" x2="${e.x}" y2="${layout.bottom}" stroke="${C.accent}" stroke-width="1" stroke-dasharray="2.5 2"/>`);
    p.push(svgText(e.textX, e.textY, e.text, { size: fs, fill: C.accent, weight: 'bold' }));

    layout.markers.filter(m => !m.milestone).forEach(m => {
        p.push(`<circle cx="${m.x.toFixed(1)}" cy="${m.y}" r="${m.r}" fill="${m.colour}" fill-opacity="0.7"/>`);
    });
    layout.markers.filter(m => m.milestone).forEach(m => {
        p.push(`<circle cx="${m.x.toFixed(1)}" cy="${m.y}" r="${m.r}" fill="${m.colour}" stroke="${C.white}" stroke-width="1"/>`);
    });
    layout.labels.forEach(l => {
        p.push(`<rect x="${(l.x - 1.5).toFixed(1)}" y="${(l.y - fs * 0.85).toFixed(1)}" width="${(l.w + 3).toFixed(1)}" height="${fs * 1.15}" fill="${l.bg}"/>`);
        p.push(svgText(l.x, l.y, l.text, { size: fs, fill: C.text }));
    });

    p.push('</g>');
    return p.join('');
}

// ---------------------------------------------------------------------------
// PDF renderer
// ---------------------------------------------------------------------------

function drawTimelinePDF(doc, layout, ox, oy) {
    const fs = layout.fontSize;

    layout.lanes.forEach((lane, i) => {
        doc.setFillColor(i % 2 ? C.white : C.lane);
        doc.rect(ox, oy + lane.y, layout.width, lane.h, 'F');
        doc.setFillColor(lane.colour);
        doc.circle(ox + 6, oy + lane.y + lane.h / 2, 3, 'F');
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(fs + 1);
        doc.setTextColor(C.text);
        doc.text(lane.label, ox + 14, oy + lane.y + lane.h / 2 + 3);
    });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(fs);
    doc.setLineWidth(0.5);
    layout.ticks.forEach(t => {
        doc.setDrawColor(C.border);
        doc.line(ox + t.x, oy + layout.top, ox + t.x, oy + layout.bottom + 3);
        doc.setTextColor(C.muted);
        doc.text(t.label, ox + t.x, oy + layout.bottom + 11, { align: 'center' });
    });
    doc.setDrawColor(C.muted);
    doc.line(ox + layout.plotX0, oy + layout.bottom, ox + layout.plotX1, oy + layout.bottom);

    const e = layout.earliest;
    doc.setDrawColor(C.accent);
    doc.setLineWidth(0.9);
    doc.setLineDashPattern([2.5, 2], 0);
    doc.line(ox + e.x, oy + layout.top - 2, ox + e.x, oy + layout.bottom);
    doc.setLineDashPattern([], 0);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(C.accent);
    doc.text(e.text, ox + e.textX, oy + e.textY);

    doc.saveGraphicsState();
    doc.setGState(new doc.GState({ opacity: 0.7 }));
    layout.markers.filter(m => !m.milestone).forEach(m => {
        doc.setFillColor(m.colour);
        doc.circle(ox + m.x, oy + m.y, m.r, 'F');
    });
    doc.restoreGraphicsState();

    doc.setDrawColor(C.white);
    doc.setLineWidth(0.8);
    layout.markers.filter(m => m.milestone).forEach(m => {
        doc.setFillColor(m.colour);
        doc.circle(ox + m.x, oy + m.y, m.r, 'FD');
    });

    doc.setFont('helvetica', 'normal');
    doc.setTextColor(C.text);
    layout.labels.forEach(l => {
        doc.setFillColor(l.bg);
        doc.rect(ox + l.x - 1.5, oy + l.y - fs * 0.85, l.w + 3, fs * 1.15, 'F');
        doc.text(l.text, ox + l.x, oy + l.y);
    });
}

// ---------------------------------------------------------------------------
// Shared report content
// ---------------------------------------------------------------------------

function findingRows(findings) {
    const { status } = findings;
    const missing = source => ({
        skipped: source === 'certs' ? 'Skipped (crt.sh not requested)' : 'Skipped',
        ok: 'No dated events',
        empty: 'No results',
        error: 'Unavailable'
    })[status[source].state];

    const row = (label, event, source, detail) => event
        ? [label, formatIsoUtc(event.date), formatAge(event.date), detail(event)]
        : [label, missing(source), '', ''];

    return [
        findings.earliest
            ? ['Earliest evidence', formatIsoUtc(findings.earliest.date), formatAge(findings.earliest.date), findings.earliest.label]
            : ['Earliest evidence', 'No dated evidence', '', ''],
        row('Domain registered', findings.registered, 'rdap', () => 'RDAP registration event'),
        row('Registration last updated', findings.updated, 'rdap', () => 'RDAP last changed event'),
        row('First SSL certificate', findings.firstCert, 'certs', e => e.detail),
        row('Oldest media Last-Modified', findings.oldestMedia, 'headers', e => e.url || ''),
        row('Newest media Last-Modified', findings.newestMedia, 'headers', e => e.url || '')
    ];
}

function statusRows(findings) {
    const { status, counts } = findings;
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const summary = {
        rdap: plural(counts.rdap, 'event'),
        certs: plural(counts.cert, 'certificate'),
        headers: `${plural(counts.favicon, 'favicon')}, ${plural(counts.image, 'image')}`
    };
    const label = { ok: 'Completed', skipped: 'Skipped', empty: 'No results', error: 'Failed' };
    return ['rdap', 'certs', 'headers'].map(source => [
        SOURCE_LABELS[source],
        label[status[source].state],
        status[source].state === 'ok' ? summary[source] : status[source].message
    ]);
}

// Method and caveats, taken from the FAQ and About pages (templates/faq.md, about.md).
// Keep this text in line with those pages rather than adding new claims here.
const NOTES = [
    'Passive: RDAP queries and SSL certificate history lookups are passive and do not interact directly with the target site. RDAP queries will query the relevant RDAP server for that TLD. SSL certificate history is obtained from crt.sh.',
    'Active: Last-Modified header information requires an active connection to the target website. The tool does this by creating a headless browser session, connecting to the URL, and parsing the value of any Last-Modified headers in the response.',
    'RDAP data may not be available for all TLDs. If a domain has expired and no longer has a current RDAP record then it is likely no data will be returned. The tool does not query historic registration databases, only live ones.',
    'Certificate history depends on public CT logs. These have generally been available since 2013, but sites older than this may have been issued with certificates prior to this that do not appear in public CT logs.',
    'Not all webservers choose to use Last-Modified headers. Last-Modified header timestamps are based on when the origin webserver believes that particular content was modified on the server. This tool does not collect image metadata.',
    'The first SSL certificate can appear to predate the domain registration. SSL certificates only have a "Valid from" timestamp, which issuers may backdate (for example Let\'s Encrypt backdates by one hour). Some RDAP results also do not take breaks in domain ownership into account when determining the first registration date.',
    'Integrity: the SHA-256 value is calculated over the canonical JSON (sorted keys, no whitespace) of the fields tool, url, mode, analysed_at and results. The JSON export contains the same fields and hash so the results can be verified.'
];

// ---------------------------------------------------------------------------
// PDF report
// ---------------------------------------------------------------------------

async function exportPdf(lr) {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    const W = doc.internal.pageSize.getWidth();
    const H = doc.internal.pageSize.getHeight();
    const M = 40;
    const CW = W - 2 * M;
    const generatedAt = new Date();
    const domain = domainOf(lr.url);
    const hash = await sha256Hex(canonicalJson(buildPayload(lr)));
    const { norm, findings, events } = lr;

    const tableDefaults = {
        margin: { left: M, right: M, top: M, bottom: 50 },
        styles: { font: 'helvetica', fontSize: 8.5, textColor: C.text, lineColor: C.border, lineWidth: 0.5, cellPadding: 4, overflow: 'linebreak' },
        headStyles: { fillColor: C.ink, textColor: C.white, fontStyle: 'bold', lineWidth: 0 },
        alternateRowStyles: { fillColor: C.lane },
        rowPageBreak: 'avoid',
        theme: 'grid'
    };

    const ensureSpace = (y, needed) => {
        if (y + needed > H - 50) { doc.addPage(); return M + 10; }
        return y;
    };

    const heading = (text, y) => {
        y = ensureSpace(y, 80);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(13);
        doc.setTextColor(C.ink);
        doc.text(text, M, y);
        doc.setDrawColor(C.accent);
        doc.setLineWidth(1.5);
        doc.line(M, y + 5, M + 28, y + 5);
        return y + 16;
    };

    const afterTable = () => doc.lastAutoTable.finalY + 22;

    const linkUrls = urlColumn => ({
        didDrawCell: data => {
            const raw = data.cell.raw;
            if (data.section === 'body' && data.column.index === urlColumn && /^https?:\/\//.test(String(raw))) {
                doc.link(data.cell.x, data.cell.y, data.cell.width, data.cell.height, { url: raw });
            }
        }
    });

    // Header band
    doc.setFillColor(C.ink);
    doc.rect(0, 0, W, 78, 'F');
    doc.setFillColor(C.accent);
    doc.rect(0, 78, W, 3, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(20);
    doc.setTextColor(C.white);
    doc.text('URL Dater Report', M, 38);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(C.headerSub);
    doc.text('Website age analysis', M, 56);
    doc.text(`Generated ${formatIsoUtc(generatedAt)}`, W - M, 38, { align: 'right' });
    doc.text('urldater.app', W - M, 56, { align: 'right' });

    // Analysis details
    const skipped = ['rdap', 'certs', 'headers'].filter(s => !norm.ran.includes(s));
    doc.autoTable({
        ...tableDefaults,
        startY: 100,
        theme: 'plain',
        styles: { ...tableDefaults.styles, lineWidth: 0, cellPadding: { top: 2.5, bottom: 2.5, left: 0, right: 8 }, fontSize: 9 },
        columnStyles: { 0: { cellWidth: 110, fontStyle: 'bold', textColor: C.muted } },
        body: [
            ['Analysed URL', lr.url],
            ['Domain', domain],
            ['Analysis mode', MODE_LABELS[lr.searchType] || lr.searchType],
            ['Checks run', norm.ran.map(s => SOURCE_LABELS[s]).join('; ')],
            ['Checks skipped', skipped.length ? skipped.map(s => SOURCE_LABELS[s]).join('; ') : 'None'],
            ['Analysed at', formatIsoUtc(lr.analysedAt)],
            ['Results SHA-256', hash || 'Unavailable (requires HTTPS)']
        ],
        didParseCell: data => {
            if (data.row.index === 6 && data.column.index === 1) data.cell.styles.font = 'courier';
        },
        ...linkUrls(1)
    });

    // Key findings
    let y = heading('Key findings', afterTable());
    doc.autoTable({
        ...tableDefaults,
        startY: y,
        head: [['Finding', 'Date (UTC)', 'Age', 'Detail']],
        body: findingRows(findings),
        columnStyles: { 0: { cellWidth: 122, fontStyle: 'bold' }, 1: { cellWidth: 112 }, 2: { cellWidth: 108 } },
        didParseCell: data => {
            if (data.section === 'body' && data.row.index === 0) {
                data.cell.styles.fillColor = '#CCFBF1';
            }
        },
        ...linkUrls(3)
    });

    // Source status
    y = heading('Data sources', afterTable());
    const stateColour = { Completed: C.ok, Skipped: C.muted, 'No results': C.warn, Failed: C.fail };
    doc.autoTable({
        ...tableDefaults,
        startY: y,
        head: [['Source', 'Status', 'Result']],
        body: statusRows(findings),
        columnStyles: { 0: { cellWidth: 170, fontStyle: 'bold' }, 1: { cellWidth: 70 } },
        didParseCell: data => {
            if (data.section === 'body' && data.column.index === 1) {
                data.cell.styles.textColor = stateColour[data.cell.raw] || C.text;
                data.cell.styles.fontStyle = 'bold';
            }
        }
    });

    // Timeline
    y = heading('Timeline', afterTable());
    doc.setFont('helvetica', 'normal');
    const measure = (text, size) => doc.getStringUnitWidth(text) * size;
    const layout = layoutTimeline(events, { width: CW, measure });
    if (layout) {
        y = ensureSpace(y, layout.height + 30);
        drawTimelinePDF(doc, layout, M, y);
        y += layout.height + 12;

        // Legend
        let lx = M;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        layout.lanes.forEach(lane => {
            doc.setFillColor(lane.colour);
            doc.circle(lx + 3, y - 3, 3, 'F');
            doc.setTextColor(C.text);
            doc.text(lane.label, lx + 9, y);
            lx += 18 + doc.getTextWidth(lane.label);
        });
        doc.setDrawColor(C.accent);
        doc.setLineWidth(0.9);
        doc.setLineDashPattern([2.5, 2], 0);
        doc.line(lx, y - 6, lx, y + 1);
        doc.setLineDashPattern([], 0);
        doc.text('Earliest evidence', lx + 5, y);
        y += 26;
    } else {
        doc.setFont('helvetica', 'italic');
        doc.setFontSize(9);
        doc.setTextColor(C.muted);
        doc.text('No dated events to plot.', M, y + 4);
        y += 26;
    }

    // Detailed data
    const seriesColour = s => SERIES[s].colour;
    const typeColumnColour = colourFor => ({
        didParseCell: data => {
            if (data.section === 'body' && data.column.index === 0) {
                data.cell.styles.textColor = colourFor(data.cell.raw);
                data.cell.styles.fontStyle = 'bold';
            }
        }
    });
    const noticeLine = (text, yy) => {
        doc.setFont('helvetica', 'italic');
        doc.setFontSize(9);
        doc.setTextColor(C.muted);
        const lines = doc.splitTextToSize(text, CW);
        doc.text(lines, M, yy + 4);
        return yy + 14 * lines.length + 14;
    };

    const isNotice = item => !item || !!item.error || item.type === 'Error' || item.type === 'Info';

    if (norm.ran.includes('rdap')) {
        y = heading('Domain registration (RDAP)', y);
        const rows = norm.rdap.filter(i => !isNotice(i)).map(i => [
            i.type,
            isoOrRaw(i.type === 'Registered' ? (i.registered || i.last_modified) : (i.updated || i.last_modified)),
            i.url
        ]);
        if (rows.length) {
            doc.autoTable({
                ...tableDefaults, startY: y,
                head: [['Event', 'Date (UTC)', 'RDAP source']],
                body: rows,
                columnStyles: { 0: { cellWidth: 80 }, 1: { cellWidth: 120 } },
                ...typeColumnColour(() => seriesColour('rdap')),
                ...linkUrls(2)
            });
            y = afterTable();
        } else {
            y = noticeLine(findings.status.rdap.message, y);
        }
    }

    if (norm.ran.includes('certs')) {
        y = heading('SSL certificate history (crt.sh)', y);
        const rows = norm.certs.filter(i => i && i['First Seen'] && !i.error).map(i => [
            i['Common Name'] || 'N/A', isoOrRaw(i['First Seen']), isoOrRaw(i['Valid From']), i['Source'] || ''
        ]);
        if (rows.length) {
            doc.autoTable({
                ...tableDefaults, startY: y,
                head: [['Common name', 'First seen (UTC)', 'Valid from (UTC)', 'crt.sh record']],
                body: rows,
                ...linkUrls(3)
            });
            y = afterTable();
        } else {
            y = noticeLine(findings.status.certs.message, y);
        }
    }

    if (norm.ran.includes('headers')) {
        y = heading('Last-Modified headers', y);
        const media = events.filter(e => e.source === 'headers');
        const undated = norm.headers.filter(i => !isNotice(i) && !parseUdDate(i.last_modified));
        const rows = [
            ...media.map(e => [e.kind, formatIsoUtc(e.date), e.url]),
            ...undated.map(i => [i.type, i.last_modified || 'N/A', i.url])
        ];
        if (rows.length) {
            doc.autoTable({
                ...tableDefaults, startY: y,
                head: [['Type', 'Last-Modified (UTC)', 'URL']],
                body: rows,
                columnStyles: { 0: { cellWidth: 55 }, 1: { cellWidth: 112 }, 2: { fontSize: 7.5 } },
                ...typeColumnColour(type => seriesColour(type === 'favicon' ? 'favicon' : 'image')),
                ...linkUrls(2)
            });
            y = afterTable();
        } else {
            y = noticeLine(findings.status.headers.message, y);
        }
    }

    // Method and caveats
    y = heading('Method and caveats', y);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(C.text);
    NOTES.forEach(note => {
        const lines = doc.splitTextToSize(note, CW - 12);
        y = ensureSpace(y, lines.length * 11 + 6);
        doc.setFillColor(C.accent);
        doc.circle(M + 2.5, y - 3, 1.6, 'F');
        doc.text(lines, M + 12, y);
        y += lines.length * 11 + 6;
    });

    // Footer on every page
    const pages = doc.getNumberOfPages();
    for (let i = 1; i <= pages; i++) {
        doc.setPage(i);
        doc.setDrawColor(C.border);
        doc.setLineWidth(0.5);
        doc.line(M, H - 34, W - M, H - 34);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        doc.setTextColor(C.muted);
        doc.text(`URL Dater report: ${domain}`, M, H - 22);
        if (hash) doc.text(`SHA-256 ${hash.slice(0, 16)}...`, W / 2, H - 22, { align: 'center' });
        doc.text(`Page ${i} of ${pages}`, W - M, H - 22, { align: 'right' });
    }

    doc.setProperties({
        title: `URL Dater report: ${domain}`,
        subject: `Website age analysis of ${lr.url}`,
        creator: 'URL Dater (urldater.app)'
    });
    doc.save(`${fileStem(lr)}_report.pdf`);
}

// ---------------------------------------------------------------------------
// PNG summary card
// ---------------------------------------------------------------------------

async function exportPng(lr) {
    const hash = await sha256Hex(canonicalJson(buildPayload(lr)));
    const { findings, events } = lr;
    const W = 800;
    const M = 24;
    const SCALE = 2;

    const ctx = document.createElement('canvas').getContext('2d');
    const measure = (text, size, weight = 'normal') => {
        ctx.font = `${weight} ${size}px ${SVG_FONT}`;
        return ctx.measureText(text).width;
    };
    const fit = (text, size, maxWidth, weight) => {
        if (measure(text, size, weight) <= maxWidth) return text;
        let t = text;
        while (t.length > 1 && measure(t + '...', size, weight) > maxWidth) t = t.slice(0, -1);
        return t + '...';
    };

    const p = [];
    // Header
    p.push(`<rect width="${W}" height="84" fill="${C.ink}"/><rect y="84" width="${W}" height="3" fill="${C.accent}"/>`);
    p.push(svgText(M, 26, 'URL DATER  ·  WEBSITE AGE SUMMARY', { size: 9, fill: '#5EEAD4', weight: 'bold', spacing: 1 }));
    p.push(svgText(M, 52, fit(lr.url, 18, W - 2 * M, 'bold'), { size: 18, fill: C.white, weight: 'bold' }));
    p.push(svgText(M, 72, `${MODE_LABELS[lr.searchType] || lr.searchType}  ·  Analysed ${formatIsoUtc(lr.analysedAt)}`, { size: 10, fill: C.headerSub }));

    // Key findings tiles
    const tiles = [
        ['Earliest evidence', findings.earliest, C.accent],
        ['Domain registered', findings.registered, SERIES.rdap.colour],
        ['First SSL certificate', findings.firstCert, SERIES.cert.colour],
        ['Oldest media Last-Modified', findings.oldestMedia, SERIES.image.colour]
    ];
    const tileY = 104;
    const tileH = 70;
    const tileW = (W - 2 * M - 3 * 10) / 4;
    const statusText = source => ({ skipped: 'Skipped', ok: 'No dated events', empty: 'No results', error: 'Unavailable' })[findings.status[source].state];
    const tileSources = [null, 'rdap', 'certs', 'headers'];
    tiles.forEach(([label, event, colour], i) => {
        const x = M + i * (tileW + 10);
        p.push(`<rect x="${x}" y="${tileY}" width="${tileW}" height="${tileH}" rx="8" fill="${C.white}" stroke="${C.border}"/>`);
        p.push(`<rect x="${x}" y="${tileY}" width="${tileW}" height="3" fill="${colour}"/>`);
        p.push(svgText(x + 12, tileY + 22, label.toUpperCase(), { size: 8, fill: C.muted, weight: 'bold', spacing: 0.4 }));
        if (event) {
            p.push(svgText(x + 12, tileY + 44, formatDay(event.date), { size: 17, fill: C.ink, weight: 'bold' }));
            const sub = i === 0 ? `${formatAge(event.date)} · ${event.label}` : formatAge(event.date);
            p.push(svgText(x + 12, tileY + 60, fit(sub, 9, tileW - 24), { size: 9, fill: C.muted }));
        } else {
            const text = i === 0 ? 'No dated evidence' : statusText(tileSources[i]);
            p.push(svgText(x + 12, tileY + 46, text, { size: 13, fill: C.muted }));
        }
    });

    // Timeline
    let y = tileY + tileH + 30;
    p.push(svgText(M, y, 'Timeline', { size: 12, fill: C.ink, weight: 'bold' }));
    y += 10;
    const layout = layoutTimeline(events, { width: W - 2 * M, measure: (t, s) => measure(t, s) });
    if (layout) {
        p.push(timelineToSVG(layout, M, y));
        y += layout.height + 18;
    } else {
        p.push(svgText(M, y + 16, 'No dated events to plot.', { size: 10, fill: C.muted }));
        y += 30;
    }

    // Footer
    p.push(`<line x1="${M}" y1="${y}" x2="${W - M}" y2="${y}" stroke="${C.border}"/>`);
    y += 16;
    p.push(svgText(M, y, `Generated by URL Dater (urldater.app) on ${formatIsoUtc(new Date())}`, { size: 8.5, fill: C.muted }));
    if (hash) p.push(svgText(W - M, y, `SHA-256 ${hash.slice(0, 16)}...`, { size: 8.5, fill: C.muted, anchor: 'end' }));
    const H = y + 14;

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W * SCALE}" height="${H * SCALE}" viewBox="0 0 ${W} ${H}">`
        + `<rect width="${W}" height="${H}" fill="${C.white}"/>${p.join('')}</svg>`;

    const img = new Image();
    await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
    const canvas = document.createElement('canvas');
    canvas.width = W * SCALE;
    canvas.height = H * SCALE;
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    downloadBlob(blob, `${fileStem(lr)}_summary.png`);
}

// ---------------------------------------------------------------------------
// JSON export
// ---------------------------------------------------------------------------

async function exportJson(lr) {
    const payload = buildPayload(lr);
    const hash = await sha256Hex(canonicalJson(payload));
    const output = {
        ...payload,
        generated_at: new Date().toISOString(),
        sha256: hash,
        sha256_note: 'SHA-256 of the canonical JSON (sorted keys, no whitespace) of tool, url, mode, analysed_at and results.'
    };
    const blob = new Blob([JSON.stringify(output, null, 2)], { type: 'application/json' });
    downloadBlob(blob, `${fileStem(lr)}_results.json`);
}

// ---------------------------------------------------------------------------
// Helpers and wiring
// ---------------------------------------------------------------------------

function fileStem(lr) {
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    return `${domainOf(lr.url).replace(/[^a-z0-9.-]/gi, '_')}_${stamp}`;
}

function downloadBlob(blob, filename) {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export function initReportExports() {
    const spinner = document.getElementById('export-spinner');
    const menu = document.getElementById('exportMenu');
    let busy = false;

    const run = (fn, name) => async () => {
        const lr = window.lastResults;
        if (!lr || busy) return;
        busy = true;
        spinner.style.display = 'inline-block';
        menu.classList.add('exporting');
        try {
            await fn(lr);
        } catch (error) {
            console.error(`Error exporting ${name}:`, error);
            alert(`Error creating the ${name}. Please try again.`);
        } finally {
            busy = false;
            spinner.style.display = 'none';
            menu.classList.remove('exporting');
        }
    };

    document.getElementById('exportPdfBtn').addEventListener('click', run(exportPdf, 'PDF report'));
    document.getElementById('exportPngBtn').addEventListener('click', run(exportPng, 'PNG summary'));
    document.getElementById('exportJsonBtn').addEventListener('click', run(exportJson, 'JSON export'));
}
