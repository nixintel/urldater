// Data tables and key findings
import { parseUdDate, formatDay, formatDateTime, formatAge } from './dates.js';
import { eventId, headerSeries, isNoticeItem } from './model.js';

// Escape text from remote sources (scraped URLs, server messages) before inserting as HTML
export function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
}

// Only allow http(s) links from remote data
function safeHref(value) {
    return /^https?:\/\//i.test(String(value || '')) ? escapeHtml(value) : '#';
}

function noticeRow(colspan, kind, title, message) {
    const icon = {
        info: 'bi-info-circle',
        warning: 'bi-exclamation-triangle-fill',
        secondary: 'bi-skip-forward-circle'
    }[kind];
    const row = document.createElement('tr');
    row.innerHTML = `
        <td colspan="${colspan}">
            <div class="alert alert-${kind} mb-0">
                <i class="bi ${icon} me-2"></i>
                ${title ? `<strong>${escapeHtml(title)}:</strong> ` : ''}${message}
            </div>
        </td>
    `;
    return row;
}

function destroyDataTable(selector) {
    if ($.fn.DataTable.isDataTable(selector)) {
        $(selector).DataTable().destroy();
    }
}

function initDataTable(selector) {
    $(selector).DataTable({
        order: [[2, 'asc']],
        columnDefs: [{ targets: 2, type: 'num' }],
        language: { paginate: { previous: 'Previous', next: 'Next' } },
        pagingType: 'simple',
        pageLength: 10,
        lengthMenu: [[10, 25, 50, -1], [10, 25, 50, 'All']]
    });
}

function setHeadVisible(tableId, visible) {
    const thead = document.querySelector(`#${tableId} thead`);
    if (thead) thead.style.display = visible ? '' : 'none';
}

export function displayDomainResults(data) {
    const tbody = document.getElementById('domain-results');
    destroyDataTable('#domain-table');
    tbody.innerHTML = '';

    if (!data || !data.length) {
        setHeadVisible('domain-table', false);
        tbody.appendChild(noticeRow(3, 'info', '', 'No domain registration information available.'));
        return;
    }

    if (isNoticeItem(data[0])) {
        setHeadVisible('domain-table', false);
        tbody.appendChild(noticeRow(3, 'warning', 'RDAP Service Notice', escapeHtml(data[0].error || data[0].message)));
        return;
    }

    setHeadVisible('domain-table', true);
    data.forEach((item, i) => {
        if (isNoticeItem(item)) return;
        const dateStr = item.type === 'Registered'
            ? (item.registered || item.last_modified)
            : (item.updated || item.last_modified);
        const date = parseUdDate(dateStr);

        const row = document.createElement('tr');
        row.dataset.eventId = eventId('rdap', i);
        row.innerHTML = `
            <td><span class="type-pill rdap">${escapeHtml(item.type)}</span></td>
            <td><a href="${safeHref(item.url)}" target="_blank" rel="noopener">${escapeHtml(item.url)}</a></td>
            <td data-order="${date ? date.getTime() : 0}">${escapeHtml(dateStr)}</td>
        `;
        tbody.appendChild(row);
    });

    initDataTable('#domain-table');
}

export function displayHeadersResults(data) {
    const tbody = document.getElementById('headers-results');
    const filterValue = document.getElementById('type-filter').value;
    destroyDataTable('#headers-table');
    tbody.innerHTML = '';

    // Keep the full array (with original indices) so the type filter can re-render
    window.headerResults = data || [];

    if (!data || !data.length) {
        setHeadVisible('headers-table', false);
        tbody.appendChild(noticeRow(3, 'info', 'Headers Service Notice', 'No last-modified headers found.'));
        return;
    }

    const valid = data
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item && item.type && !isNoticeItem(item));

    if (!valid.length) {
        setHeadVisible('headers-table', false);
        const first = data[0] || {};
        const kind = first.type === 'Info' ? 'info' : 'warning';
        tbody.appendChild(noticeRow(3, kind, 'Headers Service Notice', escapeHtml(first.error || first.message)));
        return;
    }

    setHeadVisible('headers-table', true);
    valid
        .filter(({ item }) => filterValue === 'all' || item.type.toLowerCase() === filterValue)
        .forEach(({ item, index }) => {
            const date = parseUdDate(item.last_modified);
            const series = headerSeries(item);
            const row = document.createElement('tr');
            row.dataset.eventId = eventId('headers', index);
            row.innerHTML = `
                <td><span class="type-pill ${series}">${escapeHtml(item.type || 'Unknown')}</span></td>
                <td><a href="${safeHref(item.url)}" target="_blank" rel="noopener">${escapeHtml(item.url || 'No URL available')}</a></td>
                <td data-order="${date ? date.getTime() : 0}">${escapeHtml(date ? item.last_modified : 'N/A')}</td>
            `;
            tbody.appendChild(row);
        });

    initDataTable('#headers-table');
}

export function displayCertificateResults(data) {
    const tbody = document.getElementById('ssl-certificate-results');
    tbody.innerHTML = '';
    const defaultErrorMessage = 'Unable to connect to crt.sh to retrieve certificate history. The site may be offline.';

    if (data && !Array.isArray(data)) data = [data];

    if (!data || !data.length) {
        setHeadVisible('ssl-certificate-table', false);
        tbody.appendChild(noticeRow(5, 'warning', 'Certificate Service Notice', escapeHtml(defaultErrorMessage)));
        return;
    }

    const first = data[0];
    if (first && first.type === 'SSL Certificate' && first['First Seen'] && !first.error) {
        setHeadVisible('ssl-certificate-table', true);
        data.forEach((item, i) => {
            const row = document.createElement('tr');
            row.dataset.eventId = eventId('certs', i);
            row.innerHTML = `
                <td><span class="type-pill cert">${escapeHtml(item.type)}</span></td>
                <td>${escapeHtml(item['Common Name'] || 'N/A')}</td>
                <td>${escapeHtml(item['First Seen'] || 'N/A')}</td>
                <td>${escapeHtml(item['Valid From'] || 'N/A')}</td>
                <td>${item['Source'] ? `<a href="${safeHref(item['Source'])}" target="_blank" rel="noopener">View certificate</a>` : 'N/A'}</td>
            `;
            tbody.appendChild(row);
        });
    } else {
        setHeadVisible('ssl-certificate-table', false);
        const message = (first && (first.message || first.error)) || defaultErrorMessage;
        tbody.appendChild(noticeRow(5, 'warning', 'Certificate Service Notice', escapeHtml(message)));
    }
}

export function displayCertificateSkipped() {
    const tbody = document.getElementById('ssl-certificate-results');
    setHeadVisible('ssl-certificate-table', false);
    tbody.innerHTML = '';
    tbody.appendChild(noticeRow(5, 'secondary', '',
        'Certificate history (crt.sh) was skipped for this analysis. Select <strong>All Analysis Types</strong> or <strong>Certificate History Only</strong> to include it.'));
}

export function filterHeadersResults() {
    displayHeadersResults(window.headerResults);
}

/** Render the key findings tiles. */
export function renderFindings(findings) {
    const container = document.getElementById('key-findings');
    if (!container) return;

    const tile = (cls, label, event, emptyText) => {
        if (!event) {
            return `
                <div class="finding-tile ${cls}">
                    <div class="finding-label">${label}</div>
                    <div class="finding-value muted">${emptyText}</div>
                </div>`;
        }
        return `
            <div class="finding-tile ${cls}" title="${escapeHtml(formatDateTime(event.date))}">
                <div class="finding-label">${label}</div>
                <div class="finding-value">${formatDay(event.date)}</div>
                <div class="finding-sub">${escapeHtml(formatAge(event.date))}${cls === 'earliest' ? ` &middot; ${escapeHtml(event.label)}` : ''}</div>
            </div>`;
    };

    const { status } = findings;
    const unavailable = source => status[source].state === 'skipped' ? 'Skipped'
        : status[source].state === 'ok' ? 'No dated events' : 'Unavailable';

    container.innerHTML = [
        tile('earliest', 'Earliest evidence', findings.earliest, 'No dated evidence'),
        tile('rdap', 'Domain registered', findings.registered, unavailable('rdap')),
        tile('cert', 'First SSL certificate', findings.firstCert, unavailable('certs')),
        tile('media', 'Oldest media Last-Modified', findings.oldestMedia, unavailable('headers'))
    ].join('');
}

/** Scroll to and briefly highlight the table row for a timeline event. */
export function highlightRow(id) {
    let target = document.querySelector(`tr[data-event-id="${CSS.escape(id)}"]`);

    // Rows on another DataTables page are detached: switch to the right page first
    if (!target) {
        for (const selector of ['#domain-table', '#headers-table']) {
            if (!$.fn.DataTable.isDataTable(selector)) continue;
            const dt = $(selector).DataTable();
            const nodes = dt.rows({ order: 'current', search: 'applied' }).nodes().toArray();
            const index = nodes.findIndex(node => node.dataset.eventId === id);
            if (index >= 0) {
                const len = dt.page.len();
                if (len > 0) dt.page(Math.floor(index / len)).draw('page');
                target = nodes[index];
                break;
            }
        }
    }
    if (!target) return;

    document.querySelectorAll('tr.row-highlight').forEach(r => r.classList.remove('row-highlight'));
    target.classList.add('row-highlight');
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => target.classList.remove('row-highlight'), 2500);
}
