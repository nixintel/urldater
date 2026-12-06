// Main application logic
import { createTimeline, destroyTimeline } from './timeline.js';
import { saveResults, loadResults, clearCache } from './cache.js';
import {
    displayDomainResults, displayHeadersResults, displayCertificateResults,
    displayCertificateSkipped, filterHeadersResults, renderFindings
} from './data.js';
import { normalizeResults, buildEvents, computeFindings, MODE_LABELS } from './model.js';
import { formatDateTime } from './dates.js';
import { initReportExports } from './report.js';

const SECTION_IDS = { rdap: 'domain-info', headers: 'headers-info', certs: 'ssl-certificate' };

document.addEventListener('DOMContentLoaded', () => {
    debugLog('Page loaded');

    const searchForm = document.getElementById('searchForm');
    const spinner = document.getElementById('spinner');
    const results = document.getElementById('results');
    const errorDiv = document.getElementById('error');
    const urlInput = document.getElementById('url');

    window.lastResults = null;
    window.headerResults = [];

    function destroyTables() {
        ['#domain-table', '#headers-table'].forEach(selector => {
            if ($.fn.DataTable.isDataTable(selector)) $(selector).DataTable().destroy();
        });
    }

    function clearResultsDisplay() {
        destroyTables();
        destroyTimeline();
        ['domain-results', 'headers-results', 'ssl-certificate-results', 'key-findings'].forEach(id => {
            document.getElementById(id).innerHTML = '';
        });
        Object.values(SECTION_IDS).forEach(id => { document.getElementById(id).style.display = 'none'; });
        document.getElementById('timeline').style.display = 'none';
        document.getElementById('visualization').innerHTML = '';
        document.getElementById('type-filter').value = 'all';
        window.lastResults = null;
        window.headerResults = [];
    }

    function displayResults(url, data, searchType, analysedAt) {
        const norm = normalizeResults(data, searchType);
        const events = buildEvents(norm);
        const findings = computeFindings(norm, events);

        window.lastResults = { url, searchType, data, norm, events, findings, analysedAt };

        document.getElementById('analyzed-url').textContent = url;
        document.getElementById('results-meta').textContent =
            `${MODE_LABELS[searchType] || searchType} · Analysed ${formatDateTime(analysedAt)}`;

        // Show the container first so the timeline can measure its width
        document.getElementById('newSearchBtn').style.display = 'inline-block';
        document.getElementById('form-info').style.display = 'none';
        document.querySelector('.hero').style.display = 'none';
        results.style.display = 'block';

        renderFindings(findings);
        createTimeline(events).catch(error => debugError('Timeline error:', error));

        if (norm.ran.includes('rdap')) {
            document.getElementById(SECTION_IDS.rdap).style.display = 'block';
            displayDomainResults(norm.rdap);
        }

        // In combined modes the certificate section is shown even when skipped,
        // so it is clear crt.sh was not checked
        if (norm.ran.includes('certs')) {
            document.getElementById(SECTION_IDS.certs).style.display = 'block';
            displayCertificateResults(norm.certs.length ? norm.certs : null);
        } else if (norm.ran.length > 1) {
            document.getElementById(SECTION_IDS.certs).style.display = 'block';
            displayCertificateSkipped();
        }

        if (norm.ran.includes('headers')) {
            document.getElementById(SECTION_IDS.headers).style.display = 'block';
            displayHeadersResults(norm.headers);
        }
    }

    async function handleSubmit(event) {
        event.preventDefault();

        const url = urlInput.value.trim();
        const searchType = document.querySelector('input[name="searchType"]:checked').value;
        debugLog('Submitting', url, searchType);

        const cached = loadResults();
        if (cached && (cached.url !== url || cached.searchType !== searchType)) clearCache();

        spinner.style.display = 'block';
        results.style.display = 'none';
        errorDiv.classList.add('d-none');
        document.getElementById('form-info').style.display = 'none';
        clearResultsDisplay();

        try {
            const response = await fetch('/analyze', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url, searchType })
            });

            if (!response.ok) {
                let message = `HTTP error! status: ${response.status}`;
                try { message = (await response.json()).error || message; } catch (e) { /* not JSON */ }
                throw new Error(message);
            }

            const data = await response.json();
            debugLog('Data received:', data);

            saveResults(url, searchType, data);
            displayResults(url, data, searchType, new Date());
        } catch (error) {
            debugError('Error:', error);
            let userMessage = 'An error occurred while analysing the URL. ';
            if (error.message.includes('HTTP error')) {
                userMessage += 'The server encountered an error. Please try again later.';
            } else {
                userMessage += error.message;
            }
            errorDiv.textContent = userMessage;
            errorDiv.classList.remove('d-none');
        } finally {
            spinner.style.display = 'none';
        }
    }

    function resetToCleanState() {
        debugLog('Resetting to clean state');
        results.style.display = 'none';
        errorDiv.classList.add('d-none');
        clearResultsDisplay();
        document.getElementById('analyzed-url').textContent = '';
        document.getElementById('results-meta').textContent = '';
        document.getElementById('newSearchBtn').style.display = 'none';
        document.getElementById('form-info').style.display = '';
        document.querySelector('.hero').style.display = '';
        urlInput.value = '';
        clearCache();
        urlInput.focus();
    }
    window.resetToCleanState = resetToCleanState;

    searchForm.addEventListener('submit', handleSubmit);
    window.__urldaterReady = true; // tells the fallback in index.html the app loaded
    document.getElementById('type-filter').addEventListener('change', filterHeadersResults);
    initReportExports();

    // Only restore cached results when explicitly requested
    const cached = loadResults();
    const loadCached = new URLSearchParams(window.location.search).get('loadCached') === 'true';
    if (cached && loadCached) {
        debugLog('Loading cached results');
        urlInput.value = cached.url;
        const radio = document.querySelector(`input[name="searchType"][value="${CSS.escape(cached.searchType)}"]`);
        if (radio) radio.checked = true;
        displayResults(cached.url, cached.data, cached.searchType, new Date(cached.timestamp));
    } else {
        clearCache();
    }

    // Clear cached results when navigating Home
    const homeLink = document.querySelector('a[href="/"]');
    if (homeLink) homeLink.addEventListener('click', () => clearCache());
});
