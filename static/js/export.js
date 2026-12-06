// CSV exports. Data comes from window.lastResults (set by main.js) rather than the
// DOM, so every row is exported regardless of table paging or filters.
// PDF / PNG / JSON reports live in report.js.

function currentDomain() {
    const url = (window.lastResults && window.lastResults.url) || document.getElementById('url').value;
    return url.replace(/^https?:\/\//, '').split('/')[0];
}

function isNotice(item) {
    return !item || !!item.error || item.type === 'Error' || item.type === 'Info';
}

function csvRows(source) {
    const norm = window.lastResults && window.lastResults.norm;
    if (!norm) return [];

    if (source === 'rdap') {
        return norm.rdap.filter(item => !isNotice(item)).map(item => ({
            type: item.type,
            url: item.url,
            time: item.type === 'Registered' ? (item.registered || item.last_modified) : (item.updated || item.last_modified)
        }));
    }
    if (source === 'certs') {
        return norm.certs.filter(item => item && item['First Seen'] && !item.error).map(item => ({
            type: item.type,
            common_name: item['Common Name'],
            first_seen: item['First Seen'],
            valid_from: item['Valid From'],
            source: item['Source']
        }));
    }
    return norm.headers.filter(item => !isNotice(item)).map(item => ({
        type: item.type,
        url: item.url,
        last_modified: item.last_modified
    }));
}

async function downloadResponse(response, fallbackName) {
    if (!response.ok) throw new Error('Export failed');
    const disposition = response.headers.get('Content-Disposition');
    const filename = disposition && disposition.includes('filename=')
        ? disposition.split('filename=')[1].replace(/"/g, '')
        : fallbackName;

    const blob = await response.blob();
    const href = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(href);
    document.body.removeChild(a);
}

async function exportTable(type) {
    const domain = currentDomain();
    try {
        const response = await fetch(`/export/${type}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ domain, table_data: csvRows(type) })
        });
        const timestamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        await downloadResponse(response, `${domain}_${timestamp}_${type}.csv`);
    } catch (error) {
        console.error('Export error:', error);
        alert('Error exporting data');
    }
}

async function exportAll() {
    const domain = currentDomain();
    const ran = (window.lastResults && window.lastResults.norm.ran) || [];
    const data = { domain };
    if (ran.includes('rdap')) data.rdap_data = csvRows('rdap');
    if (ran.includes('headers')) data.headers_data = csvRows('headers');
    if (ran.includes('certs')) data.cert_data = csvRows('certs');

    try {
        const response = await fetch('/export/all', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
        const timestamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        await downloadResponse(response, `${domain}_${timestamp}_all.zip`);
    } catch (error) {
        console.error('Export error:', error);
        alert('Error exporting data');
    }
}
