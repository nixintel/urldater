// Interactive timeline (vis-timeline): one swim lane per data source,
// zoom/pan, and links from events to their table rows.
import { SERIES, SERIES_ORDER } from './model.js';
import { formatDateTime } from './dates.js';
import { escapeHtml, highlightRow } from './data.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const YEAR = 365.25 * DAY;

const FILTER_IDS = {
    rdap: 'showRdap',
    cert: 'showCerts',
    favicon: 'showFavicons',
    image: 'showImages'
};

const VIS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/vis-timeline/8.2.1/vis-timeline-graph2d.esm.js';

let timeline = null;
let groups = null;
let earliestDate = null;
let visLoader = null;

// vis-timeline is loaded on demand so that if its CDN is blocked, only the
// timeline is lost and the rest of the app still works
function loadVis() {
    if (!visLoader) {
        visLoader = import(VIS_URL).catch(error => {
            visLoader = null; // allow a retry on the next analysis
            throw error;
        });
    }
    return visLoader;
}

export async function createTimeline(events) {
    const container = document.getElementById('visualization');
    const section = document.getElementById('timeline');

    destroyTimeline();
    section.classList.remove('timeline-unavailable');
    container.innerHTML = '';

    if (!events || !events.length) {
        section.style.display = 'none';
        return;
    }

    let DataSet, Timeline;
    try {
        ({ DataSet, Timeline } = await loadVis());
    } catch (error) {
        debugError('Could not load the timeline library:', error);
        section.style.display = 'block';
        section.classList.add('timeline-unavailable');
        container.innerHTML = '<div class="alert alert-warning mb-0"><i class="bi bi-exclamation-triangle-fill me-2"></i>The timeline could not be shown because its library (from cdnjs.cloudflare.com) did not load. This is often caused by a content blocker. All results are still listed below.</div>';
        return;
    }

    const present = new Set(events.map(e => e.series));

    // Filter chips: show only series present in the data, all switched on
    Object.entries(FILTER_IDS).forEach(([series, id]) => {
        const checkbox = document.getElementById(id);
        checkbox.checked = true;
        checkbox.closest('.filter-chip').style.display = present.has(series) ? '' : 'none';
    });

    groups = new DataSet(SERIES_ORDER.filter(s => present.has(s)).map((series, order) => {
        const label = document.createElement('span');
        label.className = 'd-inline-flex align-items-center gap-2';
        label.innerHTML = `<span class="series-dot ${series}"></span>${escapeHtml(SERIES[series].label)}`;
        return { id: series, content: label, order };
    }));

    const items = new DataSet(events.map(e => ({
        id: e.id,
        group: e.series,
        start: e.date,
        type: e.milestone ? 'box' : 'point',
        content: e.milestone ? escapeHtml(e.label) : '',
        className: `tl-${e.series}`,
        title: [
            `<strong>${escapeHtml(e.label)}</strong>`,
            escapeHtml(formatDateTime(e.date)),
            e.detail ? escapeHtml(e.detail) : ''
        ].filter(Boolean).join('<br>')
    })));

    // Pad the navigable range around the data so users can't scroll into empty decades
    const first = events[0].date.getTime();
    const last = events[events.length - 1].date.getTime();
    const span = Math.max(last - first, 30 * DAY);
    // Generous bounds so box labels near either end are never clipped
    const pad = Math.max(span * 0.5, 365 * DAY);
    earliestDate = events[0].date;

    const options = {
        orientation: { axis: 'top', item: 'top' },
        showCurrentTime: false,
        zoomable: true,
        zoomMin: HOUR,
        zoomMax: 40 * YEAR,
        min: new Date(first - pad),
        max: new Date(last + pad),
        groupOrder: 'order',
        // One row per lane: dense media events overlap and separate as you zoom in
        stack: false,
        selectable: true,
        margin: { item: { horizontal: 4, vertical: 6 } },
        tooltip: { followMouse: true, overflowMethod: 'cap' }
    };

    try {
        timeline = new Timeline(container, items, groups, options);
        // fit() accounts for the rendered width of box items
        timeline.fit({ animation: false });

        timeline.addCustomTime(earliestDate, 'earliest');
        timeline.setCustomTimeMarker('Earliest evidence', 'earliest', false);
        timeline.setCustomTimeTitle(`Earliest evidence: ${formatDateTime(earliestDate)}`, 'earliest');
        // Keep the earliest-evidence marker fixed if someone drags it
        timeline.on('timechanged', props => {
            if (props.id === 'earliest') timeline.setCustomTime(earliestDate, 'earliest');
        });

        timeline.on('select', ({ items: selected }) => {
            const id = selected && selected[0];
            if (typeof id === 'string' && /^(rdap|certs|headers)-\d+$/.test(id)) highlightRow(id);
        });

        section.style.display = 'block';
        window.currentTimeline = timeline;
    } catch (e) {
        debugError('Error creating timeline:', e);
        section.style.display = 'none';
    }
}

export function destroyTimeline() {
    if (timeline) {
        timeline.destroy();
        timeline = null;
    }
    groups = null;
    earliestDate = null;
    window.currentTimeline = null;
}

function updateLaneVisibility() {
    if (!groups) return;
    Object.entries(FILTER_IDS).forEach(([series, id]) => {
        if (groups.get(series)) {
            groups.update({ id: series, visible: document.getElementById(id).checked });
        }
    });
}

function jumpToEarliest() {
    if (!timeline || !earliestDate) return;
    const t = earliestDate.getTime();
    const view = timeline.getWindow();
    const width = Math.min(view.end - view.start, 2 * YEAR);
    timeline.setWindow(new Date(t - width * 0.2), new Date(t + width * 0.8), { animation: { duration: 600 } });
}

document.addEventListener('DOMContentLoaded', () => {
    Object.values(FILTER_IDS).forEach(id => {
        document.getElementById(id).addEventListener('change', updateLaneVisibility);
    });

    const on = (id, fn) => document.getElementById(id).addEventListener('click', () => timeline && fn());
    on('tlZoomIn', () => timeline.zoomIn(0.5, { animation: { duration: 300 } }));
    on('tlZoomOut', () => timeline.zoomOut(0.5, { animation: { duration: 300 } }));
    on('tlFit', () => timeline.fit({ animation: { duration: 600, easingFunction: 'easeInOutQuad' } }));
    on('tlEarliest', jumpToEarliest);
});
