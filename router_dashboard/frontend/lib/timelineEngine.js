/**
 * Router timeline engine — ported from router_dashboard/script.js
 * Grafana panel API: initTimeline(data, htmlNode)
 */

    /** Grafana htmlNode is a Document; React mounts a plain Element — add getElementById. */
    function ensureDomScope(node) {
        if (!node) return node;
        if (typeof node.getElementById === 'function') return node;
        const el = (node.querySelector && node.querySelector('.timeline-panel')) || node;
        if (el._tlGetElementByIdPatched) return el;
        el.getElementById = function (id) {
            const safeId = String(id || '').trim();
            if (!safeId) return null;
            return el.querySelector('#' + safeId);
        };
        el._tlGetElementByIdPatched = true;
        return el;
    }

    // =====================================================================
    // CONFIGURATION
    // =====================================================================

    const REQUEST_TIMEOUT_MS = 20000;
    const SYNC_MIN_INTERVAL_MS = 15000;
    const DEVICE_REPORTING_PAGE_SIZE = 200;
    const MIN_INCIDENT_DURATION_PERSIST_MINUTES = 10;
    const PRICE_CHECKER_MIN_INCIDENT_DURATION_MINUTES = 120;

    const STORAGE_KEY_REPORTER = 'grafana_custom_panel_reporter_name';
    const STORAGE_KEY_REPORTER_LOGIN = 'grafana_custom_panel_reporter_login';
    const STORAGE_KEY_TIMELINE_MODE = 'grafana_router_timeline_mode';
    const STORAGE_KEY_DEVICE_CATEGORY = 'grafana_router_timeline_device_category';
    const STORAGE_KEY_DEVICE_STATUS = 'grafana_router_timeline_device_status';
    const STORAGE_KEY_ROUTER_CATEGORY = 'grafana_router_timeline_router_category';
    const STORAGE_KEY_TIMELINE_HELP_DONE = 'grafana_router_timeline_help_tour_done';

    window.tlState = window.tlState || {
        reportsCache: [],
        isSyncing: false,
        lastSyncTime: 0,
        syncInFlight: null,
        lastCorsHintAt: 0,
        autoSolveTimeoutId: null,
        timelineMode: 'stores',
        deviceCategoryFilter: 'all',
        deviceStatusFilter: 'all',
        routerCategoryFilter: 'all',
        deviceIncidentsCache: [],
        deviceIncidentsLastSync: 0,
        deviceIncidentsSyncInFlight: null,
        deviceReportedCache: [],
        deviceSolvedCache: [],
        deviceReportingLastSync: 0,
        deviceReportingSyncInFlight: null,
        deviceBulkSelection: null,
        reportViewMode: ''
    };
    if (!window.tlState.deviceBulkSelection) {
        window.tlState.deviceBulkSelection = new Set();
    }
    if (!window.tlState.routerBulkSelection) {
        window.tlState.routerBulkSelection = new Set();
    }
    window.tlState.deviceBulkRangeAnchor = window.tlState.deviceBulkRangeAnchor || null;
    window.tlState.routerBulkRangeAnchor = window.tlState.routerBulkRangeAnchor || null;

    if (!window.tlState.timelineMode) {
        const storedMode = localStorage.getItem(STORAGE_KEY_TIMELINE_MODE);
        window.tlState.timelineMode = storedMode === 'devices' ? 'devices' : 'stores';
    }
    if (!window.tlState.deviceCategoryFilter) {
        window.tlState.deviceCategoryFilter = localStorage.getItem(STORAGE_KEY_DEVICE_CATEGORY) || 'all';
    }
    if (!window.tlState.deviceStatusFilter) {
        window.tlState.deviceStatusFilter = localStorage.getItem(STORAGE_KEY_DEVICE_STATUS) || 'all';
    }
    if (!window.tlState.routerCategoryFilter) {
        window.tlState.routerCategoryFilter = localStorage.getItem(STORAGE_KEY_ROUTER_CATEGORY) || 'all';
    }
    window.tlState.deviceIncidentsCache = window.tlState.deviceIncidentsCache || [];

    let historyTimeSeriesData = [];
    let toastRoot = null;
    let grafanaDisplayName = 'Unknown User';
    let grafanaUserLogin = '';
    let editingReportId = null;
    let incidentSearchQuery = '';
    let draftTimelineStartMs = null;
    let draftTimelineEndMs = null;

    // =====================================================================
    // UTILITIES
    // =====================================================================

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = String(str || '');
        return div.innerHTML;
    }

    function escapeAttr(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/'/g, '&#39;');
    }

    function getTimelineTooltipEl(htmlNode) {
        const cached = window.tlState && window.tlState.tooltipEl;
        if (cached && typeof document !== 'undefined' && document.contains(cached)) {
            return cached;
        }
        if (!htmlNode) return null;
        const el = htmlNode.getElementById('timeline-tooltip')
            || (htmlNode.querySelector && htmlNode.querySelector('#timeline-tooltip'));
        if (el && window.tlState) {
            window.tlState.tooltipEl = el;
        }
        return el;
    }

    /** Put tooltip back in the panel DOM (undo earlier body/shadow portal). */
    function restoreTimelineTooltipToPanel(tooltip) {
        if (!tooltip) return;
        const home = tooltip.__tlTooltipHome;
        if (home && home.parent) {
            if (tooltip.parentElement !== home.parent) {
                if (home.next && home.next.parentNode === home.parent) {
                    home.parent.insertBefore(tooltip, home.next);
                } else {
                    home.parent.appendChild(tooltip);
                }
            }
        } else if (toastRoot) {
            const panel = getTimelinePanelRoot(toastRoot);
            if (panel && !panel.contains(tooltip)) {
                panel.appendChild(tooltip);
            }
        }
        tooltip.classList.remove('timeline-tooltip--floating');
        delete tooltip.dataset.tlFloating;
    }

    function rememberTimelineTooltipHome(tooltip) {
        if (!tooltip || tooltip.__tlTooltipHome) return;
        tooltip.__tlTooltipHome = {
            parent: tooltip.parentElement,
            next: tooltip.nextSibling
        };
    }

    function hideTimelineTooltip(tooltip) {
        if (!tooltip) return;
        tooltip.classList.remove('show');
        tooltip.setAttribute('aria-hidden', 'true');
        tooltip.style.transform = '';
        tooltip.style.visibility = '';
        tooltip.style.opacity = '';
        tooltip.style.left = '';
        tooltip.style.top = '';
        tooltip.style.position = '';
        tooltip.style.zIndex = '';
    }

    const TOOLTIP_CURSOR_GAP_PX = 8;

    /**
     * Cursor-only: stay in panel (keeps CSS), fixed + iterative viewport correction for Grafana scale.
     */
    function positionTimelineTooltip(tooltip, clientX, clientY) {
        if (!tooltip || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return;

        restoreTimelineTooltipToPanel(tooltip);

        const gap = TOOLTIP_CURSOR_GAP_PX;
        const horizPad = 8;

        tooltip.style.position = 'fixed';
        tooltip.style.visibility = 'visible';
        tooltip.style.opacity = '1';
        tooltip.style.pointerEvents = 'none';
        tooltip.style.zIndex = '2147483647';
        tooltip.style.left = Math.round(clientX) + 'px';
        tooltip.style.top = Math.round(clientY) + 'px';
        tooltip.style.transform = 'translate(-50%, calc(-100% - ' + gap + 'px))';

        let i = 0;
        while (i < 12) {
            const tr = tooltip.getBoundingClientRect();
            if (!tr.width && !tr.height) break;
            const dy = (clientY - gap) - tr.bottom;
            const dx = clientX - (tr.left + tr.width / 2);
            if (Math.abs(dy) < 1 && Math.abs(dx) < 1) break;
            const top = parseFloat(tooltip.style.top);
            const left = parseFloat(tooltip.style.left);
            tooltip.style.top = Math.round((Number.isFinite(top) ? top : clientY) + dy) + 'px';
            tooltip.style.left = Math.round((Number.isFinite(left) ? left : clientX) + dx) + 'px';
            tooltip.style.transform = 'translateX(-50%)';
            i += 1;
        }

        const tr2 = tooltip.getBoundingClientRect();
        if (tr2.left < horizPad) {
            const curLeft = parseFloat(tooltip.style.left) || clientX;
            tooltip.style.left = Math.round(curLeft + (horizPad - tr2.left)) + 'px';
        } else if (tr2.right > window.innerWidth - horizPad) {
            const curLeft = parseFloat(tooltip.style.left) || clientX;
            tooltip.style.left = Math.round(curLeft - (tr2.right - (window.innerWidth - horizPad))) + 'px';
        }
    }

    function showTimelineTooltip(tooltip, content, clientX, clientY) {
        if (!tooltip || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
        rememberTimelineTooltipHome(tooltip);
        restoreTimelineTooltipToPanel(tooltip);
        tooltip.innerHTML = content;
        tooltip.classList.add('show');
        tooltip.setAttribute('aria-hidden', 'false');
        positionTimelineTooltip(tooltip, clientX, clientY);
        requestAnimationFrame(function () {
            if (!tooltip.classList.contains('show')) return;
            positionTimelineTooltip(tooltip, clientX, clientY);
        });
    }

    function moveTimelineTooltip(tooltip, clientX, clientY) {
        if (!tooltip || !tooltip.classList.contains('show')) return;
        positionTimelineTooltip(tooltip, clientX, clientY);
    }

    function formatTimestamp(ts) {
        const date = new Date(ts);
        return date.toLocaleString('en-US', {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        });
    }

    function formatDateTime(date) {
        return date.toLocaleString('en-US', {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        });
    }

    const REPORT_DISPLAY_TZ = 'Europe/Bucharest';

    function formatReportDateTime(value) {
        const ms = toEpochMs(value);
        if (!Number.isFinite(ms)) return '—';
        return new Date(ms).toLocaleString('ro-RO', {
            timeZone: REPORT_DISPLAY_TZ,
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        });
    }

    function parseRouterDowntimeFromDescription(description) {
        const desc = String(description || '').trim();
        const sep = ' — ';
        const idx = desc.lastIndexOf(sep);
        const headline = idx >= 0 ? desc.slice(0, idx).trim() : desc;
        const cleaned = headline.replace(/^AR\d+\s*/i, '').trim();
        if (/primary\s+down/i.test(cleaned)) return 'backup';
        if (/\bp\s+down\b/i.test(cleaned) && /\bb\s+up\b/i.test(cleaned)) return 'backup';
        if (/\bp\s+down\b/i.test(cleaned) && !/internet/i.test(cleaned)) return 'backup';
        if (/internet\s+down/i.test(cleaned)) return 'down';
        return '';
    }

    /** Lower rank = worse WAN state (for merging Prometheus samples at the same timestamp). */
    function routerStatusRank(status) {
        if (status === 'down') return 0;
        if (status === 'backup') return 1;
        return 2;
    }

    function wanSeriesRefPriority(refId) {
        const r = String(refId || '').trim().toUpperCase();
        if (r === 'X' || r === 'A') return 0;
        if (r === 'AI' || r === 'B') return 1;
        if (r === 'M') return 2;
        return 3;
    }

    function pickWorseRouterPoint(prev, next) {
        if (!prev) return next;
        if (!next) return prev;
        const pLabels = prev.statusSource === 'labels';
        const nLabels = next.statusSource === 'labels';
        if (pLabels && !nLabels) return prev;
        if (nLabels && !pLabels) return next;
        const pr = routerStatusRank(prev.status);
        const nr = routerStatusRank(next.status);
        if (pr !== nr) return pr < nr ? prev : next;
        const pv = Number(prev.value);
        const nv = Number(next.value);
        if (Number.isFinite(pv) && Number.isFinite(nv) && nv < pv) return next;
        return prev;
    }

    /**
     * Merge router_status4 + router_status4_projects at the same timestamp.
     * Project series often publishes 0 during primary-down; prefer higher tri-state value (1 over 0).
     */
    function mergeRouterPointsAtTimestamp(prev, next) {
        if (!prev) return next;
        if (!next) return prev;
        const pLabels = prev.statusSource === 'labels';
        const nLabels = next.statusSource === 'labels';
        if (pLabels && !nLabels) return prev;
        if (nLabels && !pLabels) return next;
        if (pLabels && nLabels) return pickWorseRouterPoint(prev, next);

        const pv = Number(prev.value);
        const nv = Number(next.value);
        if (Number.isFinite(pv) && Number.isFinite(nv) && pv !== nv) {
            const picked = nv > pv ? next : prev;
            const labels = picked.fieldLabels || {};
            picked.status = resolveWanPointStatus(picked.value, 'tristate', labels);
            picked.statusSource = wanTimelineStatusFromOntLabels(labels) ? 'labels' : 'numeric';
            return picked;
        }

        const pref = wanSeriesRefPriority(prev.wanRefId) - wanSeriesRefPriority(next.wanRefId);
        if (pref !== 0) return pref < 0 ? prev : next;
        return pickWorseRouterPoint(prev, next);
    }

    /**
     * How to read router_status4 numeric values from Prometheus.
     * - tristate: max by (store) — 0=Internet Down, 1=Primary Down, 2=Up
     * - boolean: sum(...)<=1 — 0=Up, 1=outage (cannot split Internet vs Primary)
     */
    function detectWanSeriesValueMode(dataPoints) {
        let saw0 = false;
        let saw1 = false;
        let saw2 = false;
        for (let i = 0; i < dataPoints.length; i++) {
            const v = Number(dataPoints[i].value);
            if (!Number.isFinite(v)) continue;
            if (v >= 2) saw2 = true;
            else if (v === 1) saw1 = true;
            else if (v === 0) saw0 = true;
        }
        if (saw2) return 'tristate';
        /* Only primary-down samples in range (all 1) — still tri-state, not <=1 filter. */
        if (saw1 && !saw0) return 'tristate';
        if (saw0 && !saw1) return 'tristate';
        if (saw0 && saw1) return 'boolean';
        return 'tristate';
    }

    function wanValueToStatus(value, mode) {
        if (mode === 'boolean') {
            if (value === 0) return 'up';
            return 'down';
        }
        if (value === 0) return 'down';
        if (value === 1) return 'backup';
        return 'up';
    }

    function normalizeOntLabel(label) {
        if (label === null || label === undefined) {
            return { status: 'unknown', text: 'UNKNOWN' };
        }
        const normalized = String(label).trim().toLowerCase();
        if (normalized === 'up' || normalized === 'online' || /\bup\b/.test(normalized)) {
            return { status: 'up', text: 'UP' };
        }
        if (normalized === 'down' || normalized === 'offline' || /\bdown\b/.test(normalized)) {
            return { status: 'down', text: 'DOWN' };
        }
        if (normalized === 'none' || normalized === 'n/a' || normalized === 'na' || /\bnone\b/.test(normalized)) {
            return { status: 'none', text: 'NONE' };
        }
        return { status: 'unknown', text: 'UNKNOWN' };
    }

    /** Same rules as Grafana Live `applyOntLabels` — labels beat numeric router_status4. */
    function wanTimelineStatusFromOntLabels(labels) {
        const L = labels || {};
        const primary = normalizeOntLabel(
            L.ONT_Primary ?? L.ont_primary ?? L.ONTPrimary ?? L.ontPrimary
        );
        const backup = normalizeOntLabel(
            L.ONT_Backup ?? L.ont_backup ?? L.ONTBackup ?? L.ontBackup
        );
        if (primary.status === 'unknown' && backup.status === 'unknown') return null;

        if (primary.status === 'up') return 'up';
        if (
            (primary.status === 'down' || primary.status === 'none')
            && backup.status === 'up'
        ) {
            return 'backup';
        }
        if (
            primary.status === 'down'
            || primary.status === 'none'
            || backup.status === 'down'
            || backup.status === 'none'
        ) {
            return 'down';
        }
        return null;
    }

    function resolveWanPointStatus(value, valueMode, labels) {
        const fromLabels = wanTimelineStatusFromOntLabels(labels);
        if (fromLabels) return fromLabels;
        return wanValueToStatus(value, valueMode);
    }

    function inferRouterDowntimeStatusForWindow(storeKey, startMs, endMs) {
        const key = normalizeStoreName(storeKey);
        if (!key || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return '';
        const device = (historyTimeSeriesData || []).find(function (d) {
            return normalizeStoreName(d.storeKey || d.name) === key;
        });
        if (!device || !device.dataPoints || !device.dataPoints.length) return '';

        const points = device.dataPoints.slice().sort(function (a, b) { return a.time - b.time; });
        const inWindow = points.filter(function (p) {
            return p.time >= startMs && p.time <= endMs;
        });
        if (inWindow.length) {
            let maxVal = -1;
            let backupVotes = 0;
            let downVotes = 0;
            inWindow.forEach(function (p) {
                const v = Number(p.value);
                if (Number.isFinite(v) && v > maxVal) maxVal = v;
                if (p.status === 'backup') backupVotes += 1;
                if (p.status === 'down') downVotes += 1;
            });
            if (maxVal === 1) return 'backup';
            if (backupVotes > 0 && backupVotes >= downVotes) return 'backup';
            if (maxVal === 0) return 'down';
        }

        const maxTime = Math.max(endMs, points[points.length - 1].time);
        const segments = buildSegments(points, maxTime).filter(function (s) {
            return isRouterDowntimeSegmentStatus(s.status);
        });
        let backupSeg = 0;
        let downSeg = 0;
        segments.forEach(function (s) {
            if (!intervalsOverlap(s.startTime, s.endTime, startMs, endMs)) return;
            if (s.status === 'backup') backupSeg += 1;
            if (s.status === 'down') downSeg += 1;
        });
        if (backupSeg > 0 && backupSeg >= downSeg) return 'backup';
        if (downSeg > 0) return 'down';
        return '';
    }

    let routerWanBooleanQueryWarned = false;

    function warnRouterWanBooleanQueryOnce(refId) {
        if (routerWanBooleanQueryWarned) return;
        routerWanBooleanQueryWarned = true;
        console.warn(
            '[Timeline] Router query ' + (refId || 'X/AI')
            + ' uses 0 and 1 without 2 (often `sum(...) <= 1`). Primary Down cannot be distinguished from Internet Down. Use `max by (store) (router_status4)`.'
        );
    }

    function parseRouterCategoryFromDescription(description) {
        const desc = String(description || '').trim();
        const sep = ' — ';
        const idx = desc.lastIndexOf(sep);
        if (idx < 0) return '';
        return desc.slice(idx + sep.length).trim();
    }

    function routerReportCategory(report) {
        if (!report) return '';
        const raw = String(
            report.category || report.deviceType || report.device || parseRouterCategoryFromDescription(report.description) || ''
        ).trim();
        if (ROUTER_TIMELINE_CATEGORIES.indexOf(raw) >= 0) return raw;
        if (/power\s*outage/i.test(raw)) return 'Power Outage';
        return raw || 'Network';
    }

    function isPowerOutageRouterReport(report) {
        return routerReportCategory(report) === 'Power Outage';
    }

    /** Internet Down / Primary Down line for report cards (not the category tag). */
    function routerReportDowntimeLabel(report) {
        if (!report) return '';
        const reportStart = Date.parse(report.timelineStart || '');
        const reportEnd = Date.parse(report.timelineEnd || '');
        if (Number.isFinite(reportStart) && Number.isFinite(reportEnd) && reportEnd >= reportStart) {
            const inferred = inferRouterDowntimeStatusForWindow(report.store, reportStart, reportEnd);
            if (inferred) return routerSegmentDowntimeLabel(inferred);
        }
        if (report.segmentStatus) {
            return routerSegmentDowntimeLabel(report.segmentStatus);
        }
        const fromDesc = parseRouterDowntimeFromDescription(report.description);
        if (fromDesc) return routerSegmentDowntimeLabel(fromDesc);
        const desc = String(report.description || '').trim();
        const sep = ' — ';
        const idx = desc.lastIndexOf(sep);
        if (idx >= 0) {
            const headline = desc.slice(0, idx).trim();
            return headline.replace(/^AR\d+\s*/i, '').trim() || headline;
        }
        return desc;
    }

    function routerReportCardDesc(report) {
        return routerReportDowntimeLabel(report);
    }

    function timeAgo(date) {
        const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
        if (seconds < 60) return 'just now';
        if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
        if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
        const days = Math.floor(seconds / 86400);
        if (days === 1) return 'yesterday';
        if (days < 7) return `${days}d ago`;
        return formatDateTime(date);
    }

    function formatDuration(durationMs) {
        const totalSeconds = Math.round(durationMs / 1000);
        const totalMinutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;

        if (totalMinutes === 0) return `${seconds}s`;
        if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;
        return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    }

    function isTimestampInInterval(ts, startMs, endMs) {
        return Number.isFinite(ts)
            && Number.isFinite(startMs)
            && Number.isFinite(endMs)
            && ts >= startMs
            && ts < endMs;
    }

    function intervalsOverlap(startA, endA, startB, endB) {
        return Number.isFinite(startA)
            && Number.isFinite(endA)
            && Number.isFinite(startB)
            && Number.isFinite(endB)
            && startA < endB
            && endA > startB;
    }

    function parseBool(value) {
        if (value === true || value === 1) return true;
        if (value === false || value === 0) return false;
        if (typeof value === 'string') {
            const v = value.trim().toLowerCase();
            if (v === 'true' || v === 'yes' || v === '1') return true;
            if (v === 'false' || v === 'no' || v === '0') return false;
        }
        return false;
    }

    function csvEscape(value, delimiter) {
        if (value === null || value === undefined) return '';
        let str = String(value);
        if (/^[=+\-@\t\r\n]/.test(str)) {
            str = `'${str}`;
        }
        const mustQuote = str.includes(delimiter) || str.includes('"') || str.includes('\n');
        if (!mustQuote) return str;
        return `"${str.replace(/"/g, '""')}"`;
    }

    function downloadFile(content, fileName, mimeType) {
        const blob = new Blob([content], { type: mimeType || 'text/plain;charset=utf-8;' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = fileName;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(link.href);
    }

    function normalizeStoreName(value) {
        const raw = String(value || '').trim();
        if (!raw) return '';

        const compact = raw.replace(/\s+/g, ' ').trim();
        const noArPrefix = compact.replace(/^AR[\s\-_:]*/i, '');

        // Keep named locations stable (e.g. WH 1, OFFICE), but normalize casing.
        if (/[a-zA-Z]/.test(noArPrefix)) {
            return noArPrefix.toLowerCase();
        }

        const digits = noArPrefix.replace(/\D+/g, '');
        if (!digits) return noArPrefix.toLowerCase();

        const normalized = digits.replace(/^0+/, '');
        return normalized || '0';
    }

    function getLocationNumber(value) {
        const raw = String(value || '').trim();
        if (!raw) return '';

        const compact = raw.replace(/\s+/g, ' ').trim();
        const noArPrefix = compact.replace(/^AR[\s\-_:]*/i, '');

        // Keep named locations as-is for display (e.g. WH 1, WH 2, OFFICE).
        if (/[a-zA-Z]/.test(noArPrefix)) {
            return noArPrefix.toUpperCase();
        }

        const digits = noArPrefix.replace(/\D+/g, '');
        if (!digits) return noArPrefix.toUpperCase();

        const normalized = digits.replace(/^0+/, '');
        return normalized || '0';
    }

    function fetchWithTimeout(url, options, timeoutMs) {
        timeoutMs = timeoutMs || REQUEST_TIMEOUT_MS;
        const controller = new AbortController();
        const timer = setTimeout(function () { controller.abort(); }, timeoutMs);
        const opts = Object.assign({}, options || {}, {
            signal: controller.signal,
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
            credentials: 'same-origin'
        });

        return fetch(url, opts).finally(function () {
            clearTimeout(timer);
        });
    }

    function isNetworkFetchError(err) {
        if (!err) return false;
        if (err instanceof TypeError) return true;
        const msg = String(err && err.message || '').toLowerCase();
        return msg.includes('failed to fetch') || msg.includes('networkerror') || msg.includes('load failed');
    }

    function showCorsHintOnce() {
        const now = Date.now();
        const last = window.tlState.lastCorsHintAt || 0;
        if (now - last < 15000) return;
        window.tlState.lastCorsHintAt = now;
        showToast('Network/CORS blocked. Use a same-origin proxy for /incidents-api.', 'error');
    }

    function showToast(message, type) {
        type = type || 'info';
        const container = (toastRoot || document).querySelector('#timeline-toasts')
            || document.getElementById('timeline-toasts');
        if (!container) return;

        const toast = document.createElement('div');
        toast.className = `timeline-toast ${type}`;
        toast.textContent = String(message || '');
        container.appendChild(toast);

        while (container.children.length > 5) {
            container.removeChild(container.firstElementChild);
        }

        setTimeout(function () { toast.remove(); }, 3000);
    }

    function cleanupRuntimeTimers() {
        if (window.tlInterval) {
            clearInterval(window.tlInterval);
            window.tlInterval = null;
        }

        if (window.tlState.autoSolveTimeoutId) {
            clearTimeout(window.tlState.autoSolveTimeoutId);
            window.tlState.autoSolveTimeoutId = null;
        }

    }

    // =====================================================================
    // USERNAME RESOLUTION
    // =====================================================================

    function normalizeUsername(value) {
        if (!value) return '';
        if (typeof value === 'string') return value.trim();
        if (typeof value === 'object') {
            return normalizeUsername(value.login || value.username || value.name || value.email || value.text || value.value || '');
        }
        return String(value).trim();
    }

    function normalizeAccessUsername(value) {
        return normalizeUsername(value).toLowerCase();
    }

    function canManageReports(username) {
        // Access control disabled: anyone can create/manage reports.
        return true;
    }

    function canManageComment(comment) {
        if (canManageReports(grafanaUserLogin)) return true;

        const myLogin = normalizeAccessUsername(grafanaUserLogin);
        const myDisplay = normalizeUsername(grafanaDisplayName);

        if (comment && typeof comment === 'object') {
            const commentLogin = normalizeAccessUsername(comment.userLogin || comment.login || comment.username || '');
            if (commentLogin && myLogin) return commentLogin === myLogin;
            return normalizeUsername(comment.user || comment.author || comment.by || '') === myDisplay;
        }

        return normalizeUsername(comment) === myDisplay;
    }

    function loginIdentityTokens(value) {
        const raw = String(value || '').trim().toLowerCase();
        if (!raw) return [];
        const tokens = new Set();
        tokens.add(raw);
        tokens.add(raw.replace(/[^a-z0-9]/g, ''));
        raw.split(/[.\-_@]+/).filter(Boolean).forEach(function (part) {
            tokens.add(part);
            tokens.add(part.replace(/[^a-z0-9]/g, ''));
        });
        return Array.from(tokens).filter(Boolean);
    }

    function loginIdentitiesMatch(a, b) {
        const ta = loginIdentityTokens(a);
        const tb = loginIdentityTokens(b);
        if (!ta.length || !tb.length) return false;
        for (let i = 0; i < ta.length; i++) {
            for (let j = 0; j < tb.length; j++) {
                if (ta[i] === tb[j]) return true;
                if (ta[i].length >= 3 && tb[j].length >= 3
                    && (ta[i].includes(tb[j]) || tb[j].includes(ta[i]))) {
                    return true;
                }
            }
        }
        const la = String(a || '').trim().toLowerCase().split(/[.\-_@]+/).filter(Boolean);
        const lb = String(b || '').trim().toLowerCase().split(/[.\-_@]+/).filter(Boolean);
        if (la.length && lb.length && la[la.length - 1] === lb[lb.length - 1]
            && la[0].charAt(0) === lb[0].charAt(0)) {
            return true;
        }
        return false;
    }

    function displayNameToLoginSlug(display) {
        const parts = String(display || '').trim().split(/\s+/).filter(Boolean);
        if (parts.length < 2) return '';
        const first = parts[0];
        const last = parts[parts.length - 1];
        if (!first || !last) return '';
        return (first.charAt(0) + '.' + last).toLowerCase();
    }

    function looksLikeLoginSlug(value) {
        const v = String(value || '').trim();
        return v.length > 0 && !/\s/.test(v) && /^[\w.\-]+$/i.test(v);
    }

    function reportOwnerMatchesCurrentUser(report) {
        if (!report) return false;
        const myLogins = [
            grafanaUserLogin,
            localStorage.getItem(STORAGE_KEY_REPORTER_LOGIN),
            grafanaDisplayName,
            localStorage.getItem(STORAGE_KEY_REPORTER)
        ].filter(Boolean);
        const mySlugs = myLogins.map(displayNameToLoginSlug).filter(Boolean);
        const ownerFields = [
            report.userLogin,
            report.reporter_login,
            report.reporterLogin,
            report.login,
            report.username,
            report.user,
            report.reporter,
            report.author
        ];
        for (let i = 0; i < ownerFields.length; i++) {
            const owner = ownerFields[i];
            if (!owner) continue;
            for (let j = 0; j < myLogins.length; j++) {
                if (loginIdentitiesMatch(owner, myLogins[j])) return true;
            }
            const ownerNorm = normalizeAccessUsername(owner);
            if (looksLikeLoginSlug(owner)) {
                for (let s = 0; s < mySlugs.length; s++) {
                    if (ownerNorm === mySlugs[s]) return true;
                }
            }
        }
        return false;
    }

    function canModifyReport(report) {
        if (!canManageReports(grafanaUserLogin)) return false;
        return reportOwnerMatchesCurrentUser(report);
    }

    function getReporterDisplayName() {
        const loginNorm = normalizeAccessUsername(grafanaUserLogin);
        const display = normalizeUsername(grafanaDisplayName);
        if (display && normalizeAccessUsername(display) !== 'unknown user' && normalizeAccessUsername(display) !== loginNorm) {
            return display;
        }

        const storedDisplay = normalizeUsername(localStorage.getItem(STORAGE_KEY_REPORTER));
        if (storedDisplay && normalizeAccessUsername(storedDisplay) !== 'unknown user' && normalizeAccessUsername(storedDisplay) !== loginNorm) {
            return storedDisplay;
        }

        return 'Unknown User';
    }

    function resolveIdentity(data) {
        function buildIdentity(rawUser) {
            if (!rawUser) return null;
            const login = normalizeUsername(rawUser.login || rawUser.username || rawUser.user || rawUser.userName || rawUser.value || rawUser.text || '');
            const displayName = normalizeUsername(rawUser.name || rawUser.fullName || rawUser.displayName || rawUser.email || '');
            if (!login && !displayName) return null;
            return {
                login: login,
                displayName: displayName || 'Unknown User'
            };
        }

        if (typeof window !== 'undefined') {
            const boot = window.grafanaBootData || window.__grafanaBootData;
            if (boot && boot.user) {
                const fromBoot = buildIdentity(boot.user);
                if (fromBoot) return fromBoot;
            }
        }

        const sv = data && data.request && data.request.scopedVars;
        if (sv) {
            const keys = ['__user', 'user', 'username', '__username'];
            for (let i = 0; i < keys.length; i++) {
                const entry = sv[keys[i]];
                if (entry) {
                    const fromScoped = buildIdentity(typeof entry === 'object' ? entry : { value: entry, text: entry });
                    if (fromScoped) return fromScoped;
                }
            }
        }

        const storedName = normalizeUsername(localStorage.getItem(STORAGE_KEY_REPORTER));
        const storedLogin = normalizeUsername(localStorage.getItem(STORAGE_KEY_REPORTER_LOGIN));
        if (storedName || storedLogin) {
            return {
                login: storedLogin,
                displayName: storedName || 'Unknown User'
            };
        }

        return { login: '', displayName: 'Unknown User' };
    }

    async function resolveIdentityAsync() {
        try {
            const res = await fetchWithTimeout('/api/user', {
                method: 'GET',
                headers: { 'Accept': 'application/json' }
            });
            if (!res.ok) return null;
            const user = await res.json();
            const login = normalizeUsername(user.login || user.username || '');
            const displayName = normalizeUsername(user.name || user.fullName || user.displayName || user.email || '');
            if (!login && !displayName) return null;
            return {
                login: login,
                displayName: displayName || 'Unknown User'
            };
        } catch (e) {
            return null;
        }
    }

    // =====================================================================
    // REPORTS API (Postgres via gfn_api /incidents-api)
    // =====================================================================

    function normalizeComments(value) {
        if (!Array.isArray(value)) return [];
        const out = [];
        for (let i = 0; i < value.length; i++) {
            const c = value[i];
            let id = '';
            let user = 'Unknown User';
            let userLogin = '';
            let text = '';
            let ts = '';

            if (typeof c === 'string') {
                text = c;
                ts = new Date().toISOString();
            } else if (c && typeof c === 'object') {
                id = String(c.id || c.commentId || c._id || '').trim();
                const rawCommentUser = normalizeUsername(c.user || c.author || c.author_name || c.by || c.login || c.username || c.name || c.reporter || c.email) || '';
                userLogin = normalizeUsername(c.userLogin || c.author_login || c.login || c.username || c.user_name || '');
                user = formatReporterDisplayName(rawCommentUser, userLogin) || 'Unknown User';
                text = String(c.text || c.comment || c.message || c.body || '');
                ts = String(c.timestamp || c.time || c.createdAt || c.created_at || c.created || '');
            } else {
                continue;
            }

            text = String(text || '').trim();
            if (!text) continue;
            if (text.length > 2000) text = text.slice(0, 2000);

            let dt = ts ? new Date(ts) : null;
            if (!dt || isNaN(dt.getTime())) dt = new Date();

            if (!id) {
                id = String(dt.getTime()) + '-' + String(i) + '-' + String(Math.random()).slice(2, 8);
            }

            out.push({
                id: String(id),
                user: normalizeUsername(user) || 'Unknown User',
                userLogin: normalizeUsername(userLogin),
                text: text,
                timestamp: dt.toISOString()
            });

            if (out.length >= 200) break;
        }

        out.sort(function (a, b) {
            const at = Date.parse(a && a.timestamp || '') || 0;
            const bt = Date.parse(b && b.timestamp || '') || 0;
            return bt - at;
        });

        return out;
    }

    function countTotalComments(comments) {
        return normalizeComments(comments).length;
    }

    function getPanelTimeRange(data) {
        const fromRaw = data && data.request && data.request.range && data.request.range.from;
        const toRaw = data && data.request && data.request.range && data.request.range.to;
        const from = fromRaw ? (typeof fromRaw.valueOf === 'function' ? fromRaw.valueOf() : new Date(fromRaw).getTime()) : null;
        const to = toRaw ? (typeof toRaw.valueOf === 'function' ? toRaw.valueOf() : new Date(toRaw).getTime()) : null;

        return {
            from: Number.isFinite(from) ? from : null,
            to: Number.isFinite(to) ? to : null
        };
    }

    function setPanelData(data) {
        if (data) window.tlState.panelData = data;
    }

    function getPanelData(fallback) {
        return window.tlState.panelData || fallback;
    }

    function getTimelineRangeRaw(data) {
        try {
            if (typeof window !== 'undefined' && window.location && window.location.search) {
                const urlParams = new URLSearchParams(window.location.search);
                const from = urlParams.get('from');
                const to = urlParams.get('to');
                if (from && to) return { from: from, to: to };
            }
        } catch (_e) { /* ignore */ }
        return data && data.request && data.request.range && data.request.range.raw;
    }

    /** Timeline axis + API window: dashboard URL (`from`/`to`), then panel range. */
    function getTimelineDisplayRange(data) {
        const bounds = getReportingRangeBounds(data);
        const nowMs = Date.now();
        let minTime = bounds.from;
        let maxTime = bounds.to;
        if (!Number.isFinite(minTime) || !Number.isFinite(maxTime) || minTime >= maxTime) {
            minTime = nowMs - 6 * 60 * 60 * 1000;
            maxTime = nowMs;
        }
        return {
            minTime: minTime,
            maxTime: maxTime,
            raw: getTimelineRangeRaw(data)
        };
    }

    /** Same window as Grafana Live (`getEffectiveRangeBounds`): dashboard URL, then panel range. */
    function getReportingRangeBounds(data) {
        const nowMs = Date.now();
        try {
            if (typeof window !== 'undefined' && window.location && window.location.search) {
                const urlParams = new URLSearchParams(window.location.search);
                const fromRaw = urlParams.get('from');
                const toRaw = urlParams.get('to');
                if (fromRaw && toRaw) {
                    let fromMs = null;
                    let toMs = null;
                    if (toRaw === 'now') {
                        toMs = nowMs;
                    } else {
                        const toNum = Number(toRaw);
                        if (!Number.isNaN(toNum)) toMs = toNum;
                    }
                    const fromNum = Number(fromRaw);
                    if (!Number.isNaN(fromNum)) {
                        fromMs = fromNum;
                    } else {
                        const match = /^now-(\d+)([hd])$/.exec(fromRaw);
                        if (match) {
                            const value = Number(match[1]);
                            const unit = match[2];
                            const deltaMs = unit === 'd'
                                ? value * 24 * 60 * 60 * 1000
                                : value * 60 * 60 * 1000;
                            fromMs = nowMs - deltaMs;
                        }
                    }
                    if (fromMs !== null && toMs !== null && toMs >= fromMs) {
                        return { from: fromMs, to: toMs };
                    }
                }
            }
        } catch (_e) { /* ignore */ }

        const panel = getPanelTimeRange(data);
        if (panel.from !== null && panel.to !== null) {
            return panel;
        }
        const fallbackMs = 30 * 24 * 60 * 60 * 1000;
        return {
            from: panel.from !== null ? panel.from : nowMs - fallbackMs,
            to: panel.to !== null ? panel.to : nowMs
        };
    }

    const ROUTER_CATEGORY_TO_TAG = {
        'Network': 'network-issue',
        'Power Outage': 'power-outage',
        'Planned': 'planned',
        'Other': 'network-issue'
    };

    function formatStoreCodeFromInput(code) {
        const raw = String(code || '').trim();
        if (!raw) return '';
        const compact = raw.toUpperCase().replace(/\s/g, '');
        const arMatch = /^AR(\d+)$/.exec(compact);
        if (arMatch) return 'AR' + arMatch[1].padStart(4, '0');
        const digits = raw.replace(/\D/g, '');
        if (digits && /^\d+$/.test(digits)) return 'AR' + digits.padStart(4, '0');
        return compact;
    }

    function categoryToReportTag(category) {
        return ROUTER_CATEGORY_TO_TAG[String(category || '').trim()] || 'network-issue';
    }

    function resolveIncidentsApiBase() {
        const api = typeof window !== 'undefined' && window.GFN_API_BASE;
        if (api && typeof api.resolveApiBase === 'function') return api.resolveApiBase();
        const configured =
            (typeof window !== 'undefined' && window.__CRM_TICKET_API_BASE__) ||
            (typeof window !== 'undefined' && window.CRM_TICKET_API_BASE) ||
            '';
        return String(configured || '/incidents-api').replace(/\/+$/, '');
    }

    async function apiJson(method, path, body) {
        const url = resolveIncidentsApiBase() + path;
        const opts = {
            method: method,
            headers: { Accept: 'application/json' },
            cache: 'no-store',
            credentials: 'include'
        };
        if (body !== undefined) {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        const res = await fetchWithTimeout(url, opts);
        if (!res.ok) {
            let detail = '';
            try { detail = await res.text(); } catch (_e) { /* ignore */ }
            throw new Error(detail || ('HTTP ' + res.status));
        }
        if (res.status === 204) return null;
        return res.json();
    }

    function upsertReportInCache(report) {
        if (!report) return;
        const idx = window.tlState.reportsCache.findIndex(function (r) { return r.id === report.id; });
        if (idx === -1) window.tlState.reportsCache.unshift(report);
        else window.tlState.reportsCache[idx] = report;
        window.tlState.reportsCache.sort(function (a, b) {
            return (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0);
        });
    }

    function removeReportFromCache(reportId) {
        window.tlState.reportsCache = window.tlState.reportsCache.filter(function (r) {
            return r.id !== reportId;
        });
    }

    function normalizeReportRecord(r) {
        const idNum = (r && r.id !== undefined && r.id !== null) ? parseInt(r.id, 10) : NaN;
        const updates = r && (r.updates || r.comments || r.comment || r.notes);
        const storeRaw = String((r && (r.store || r.store_code)) || '').trim();
        const reportedMs = toEpochMs(r && (r.reported_at || r.timestamp));
        const crmUrl = String((r && (r.crm_ticket_url || r.ticket_url)) || '').trim();
        const rawReporter = String((r && (r.user || r.reporter || r.reporter_name)) || '').trim();
        const rawLogin = String((r && (r.userLogin || r.reporterLogin || r.reporter_login || r.login || r.username)) || '').trim();
        const displayUser = formatReporterDisplayName(rawReporter, rawLogin);
        return {
            id: Number.isFinite(idNum) ? idNum : null,
            store: formatStoreCodeFromInput(storeRaw) || storeRaw,
            category: String((r && (r.category || r.deviceType || r.device)) || '').trim(),
            deviceType: String((r && (r.deviceType || r.device || r.category)) || '').trim(),
            crm_ticket_url: crmUrl,
            ticket_url: crmUrl,
            description: String((r && r.description) || '').trim(),
            user: displayUser || 'Unknown User',
            userLogin: rawLogin || (looksLikeLoginSlug(rawReporter) ? rawReporter : ''),
            timestamp: Number.isFinite(reportedMs) ? new Date(reportedMs).toISOString() : new Date().toISOString(),
            timelineStart: (function () {
                const ms = toEpochMs(r && (
                    r.timelineStart || r.timeline_start || r.offline_started_at
                    || r.windowStart || r.segmentStart || r.startDate
                ));
                return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
            })(),
            timelineEnd: (function () {
                const ms = toEpochMs(r && (
                    r.timelineEnd || r.timeline_end || r.offline_ended_at
                    || r.windowEnd || r.segmentEnd || r.endDate
                ));
                return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
            })(),
            resolved: parseBool(r && (r.resolved !== undefined ? r.resolved : (r.done !== undefined ? r.done : r.isResolved))),
            resolvedAuto: parseBool(r && (r.resolvedAuto !== undefined ? r.resolvedAuto : r.resolved_auto)),
            segmentStatus: parseRouterDowntimeFromDescription(r && r.description) || '',
            comments: normalizeComments(updates)
        };
    }

    function getTimelineMode() {
        return window.tlState.timelineMode === 'devices' ? 'devices' : 'stores';
    }

    function setTimelineMode(mode, htmlNode) {
        const next = mode === 'devices' ? 'devices' : 'stores';
        if (window.tlState.timelineMode === next) return;
        window.tlState.timelineMode = next;
        localStorage.setItem(STORAGE_KEY_TIMELINE_MODE, next);
        updateTimelineChrome(htmlNode);
        const panelData = getPanelData();
        if (next === 'stores') {
            applyRouterSeriesFromPanelData(panelData);
        }
        if (next === 'devices') {
            const wrapper = htmlNode.getElementById('timeline-wrapper');
            if (wrapper) wrapper.innerHTML = '<div class="timeline-loading">Loading device incidents…</div>';
            Promise.all([
                syncDeviceIncidents(true, panelData),
                syncDeviceReportingLists(true, panelData)
            ]).then(function () {
                refreshAllViews(htmlNode);
            }).catch(function (err) {
                console.error('[Timeline] Device incidents load failed:', err);
                if (wrapper) {
                    wrapper.innerHTML = '<div class="timeline-loading">Could not load device incidents. Check /incidents-api.</div>';
                }
            });
        } else {
            refreshAllViews(htmlNode);
        }
    }

    function setDeviceCategoryFilter(category, htmlNode) {
        const next = String(category || 'all').trim() || 'all';
        if (window.tlState.deviceCategoryFilter === next) return;
        window.tlState.deviceCategoryFilter = next;
        localStorage.setItem(STORAGE_KEY_DEVICE_CATEGORY, next);
        syncDeviceFilterChipState(htmlNode, getPanelData());
        refreshAllViews(htmlNode);
    }

    function setDeviceStatusFilter(status, htmlNode) {
        const next = String(status || 'all').trim() || 'all';
        if (window.tlState.deviceStatusFilter === next) return;
        window.tlState.deviceStatusFilter = next;
        localStorage.setItem(STORAGE_KEY_DEVICE_STATUS, next);
        syncDeviceFilterChipState(htmlNode, getPanelData());
        refreshAllViews(htmlNode);
    }

    function setRouterCategoryFilter(category, htmlNode) {
        const next = String(category || 'all').trim() || 'all';
        if (window.tlState.routerCategoryFilter === next) return;
        window.tlState.routerCategoryFilter = next;
        localStorage.setItem(STORAGE_KEY_ROUTER_CATEGORY, next);
        syncRouterFilterChipState(htmlNode, getPanelData());
        refreshAllViews(htmlNode);
    }

    function syncRouterFilterChipState(htmlNode, data) {
        const catFilters = htmlNode.getElementById('timeline-router-category-filters');
        if (catFilters) {
            const cat = window.tlState.routerCategoryFilter;
            catFilters.querySelectorAll('.timeline-filter-chip[data-router-category]').forEach(function (chip) {
                chip.classList.toggle('is-active', chip.getAttribute('data-router-category') === cat);
            });
        }
        updateRouterFilterChipCounts(htmlNode, data);
    }

    function syncDeviceFilterChipState(htmlNode, data) {
        const catFilters = htmlNode.getElementById('timeline-category-filters');
        if (catFilters) {
            const cat = window.tlState.deviceCategoryFilter;
            catFilters.querySelectorAll('.timeline-filter-chip[data-category]').forEach(function (chip) {
                chip.classList.toggle('is-active', chip.getAttribute('data-category') === cat);
            });
        }
        const statusFilters = htmlNode.getElementById('timeline-status-filters');
        if (statusFilters) {
            const st = window.tlState.deviceStatusFilter;
            statusFilters.querySelectorAll('.timeline-filter-chip[data-status]').forEach(function (chip) {
                chip.classList.toggle('is-active', chip.getAttribute('data-status') === st);
            });
        }
        updateDeviceFilterChipCounts(htmlNode, data);
    }

    function getTimelinePanelRoot(htmlNode) {
        if (!htmlNode) return null;
        if (htmlNode.classList && htmlNode.classList.contains('timeline-panel')) return htmlNode;
        const nested = htmlNode.querySelector && htmlNode.querySelector('.timeline-panel');
        return nested || htmlNode;
    }

    function timelineLookupRoots(htmlNode) {
        const roots = [];
        const seen = new Set();
        function add(node) {
            if (!node || seen.has(node)) return;
            seen.add(node);
            roots.push(node);
        }
        add(getTimelinePanelRoot(htmlNode));
        add(htmlNode);
        add(toastRoot);
        return roots;
    }

    function timelineGetById(htmlNode, id) {
        const safeId = String(id || '').trim();
        if (!safeId) return null;
        const roots = timelineLookupRoots(htmlNode);
        for (let i = 0; i < roots.length; i++) {
            const r = roots[i];
            if (typeof r.getElementById === 'function') {
                const hit = r.getElementById(safeId);
                if (hit) return hit;
            }
            if (typeof r.querySelector === 'function') {
                const hit = r.querySelector('#' + safeId);
                if (hit) return hit;
            }
        }
        if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
            return document.getElementById(safeId);
        }
        return null;
    }

    function getDashboardRoot(fallback) {
        return toastRoot || fallback || null;
    }

    /** Range for router report list/timeline — same as Devices (URL + now), not stale panel snapshot. */
    function getReportsFilterRange(data) {
        const bounds = getReportingRangeBounds(data);
        const nowMs = Date.now();
        return {
            from: bounds.from,
            to: Math.max(bounds.to, nowMs)
        };
    }

    function reportInPanelRange(report, panelRange) {
        if (!report) return false;
        if (!report.resolved) return true;
        const reportedTs = Date.parse(report.timestamp);
        if (Number.isFinite(reportedTs)) {
            if (panelRange.from !== null && reportedTs < panelRange.from) return false;
            if (panelRange.to !== null && reportedTs > panelRange.to) return false;
            return true;
        }
        const startTs = Date.parse(report.timelineStart || '');
        const endTs = Date.parse(report.timelineEnd || '');
        if (Number.isFinite(startTs) && Number.isFinite(endTs)) {
            if (panelRange.to !== null && startTs > panelRange.to) return false;
            if (panelRange.from !== null && endTs < panelRange.from) return false;
            return true;
        }
        return true;
    }

    function updateTimelineChrome(htmlNode) {
        const mode = getTimelineMode();
        const panel = getTimelinePanelRoot(htmlNode);
        if (panel) {
            panel.classList.toggle('timeline-panel--devices', mode === 'devices');
            panel.classList.toggle('timeline-panel--stores', mode === 'stores');
        }
        const tabs = htmlNode.getElementById('timeline-mode-tabs')
            || (panel && panel.querySelector('#timeline-mode-tabs'));
        if (tabs) {
            tabs.querySelectorAll('.timeline-mode-tab').forEach(function (btn) {
                const active = btn.getAttribute('data-mode') === mode;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-selected', active ? 'true' : 'false');
            });
        }
        const deviceFilters = htmlNode.getElementById('timeline-device-filters')
            || (panel && panel.querySelector('#timeline-device-filters'));
        if (deviceFilters) {
            deviceFilters.hidden = mode !== 'devices';
            deviceFilters.setAttribute('aria-hidden', mode === 'devices' ? 'false' : 'true');
        }
        const routerFilters = htmlNode.getElementById('timeline-router-filters')
            || (panel && panel.querySelector('#timeline-router-filters'));
        if (routerFilters) {
            routerFilters.hidden = mode !== 'stores';
            routerFilters.setAttribute('aria-hidden', mode === 'stores' ? 'false' : 'true');
        }
        if (mode === 'devices') {
            syncDeviceFilterChipState(htmlNode, getPanelData());
            clearRouterBulkSelection(htmlNode);
        } else {
            syncRouterFilterChipState(htmlNode, getPanelData());
            clearDeviceBulkSelection(htmlNode);
        }
        updateTimelineBulkReportBar(htmlNode);
    }

    function bindTimelineModeHandlers(htmlNode) {
        if (htmlNode.__tlModeHandlersBound) return;
        htmlNode.__tlModeHandlersBound = true;

        const tabs = htmlNode.getElementById('timeline-mode-tabs');
        if (tabs) {
            tabs.addEventListener('click', function (e) {
                const btn = e.target.closest('.timeline-mode-tab');
                if (!btn) return;
                setTimelineMode(btn.getAttribute('data-mode'), htmlNode);
            });
        }

        const catFilters = htmlNode.getElementById('timeline-category-filters');
        if (catFilters && !catFilters._tlCategoryBound) {
            catFilters._tlCategoryBound = true;
            catFilters.addEventListener('click', function (e) {
                const chip = e.target.closest('.timeline-filter-chip[data-category]');
                if (!chip) return;
                setDeviceCategoryFilter(chip.getAttribute('data-category'), htmlNode);
            });
        }
        const statusFilters = htmlNode.getElementById('timeline-status-filters');
        if (statusFilters && !statusFilters._tlStatusBound) {
            statusFilters._tlStatusBound = true;
            statusFilters.addEventListener('click', function (e) {
                const chip = e.target.closest('.timeline-filter-chip[data-status]');
                if (!chip) return;
                setDeviceStatusFilter(chip.getAttribute('data-status'), htmlNode);
            });
        }
        syncDeviceFilterChipState(htmlNode, getPanelData());

        const routerCatFilters = htmlNode.getElementById('timeline-router-category-filters');
        if (routerCatFilters && !routerCatFilters._tlRouterCategoryBound) {
            routerCatFilters._tlRouterCategoryBound = true;
            routerCatFilters.addEventListener('click', function (e) {
                const chip = e.target.closest('.timeline-filter-chip[data-router-category]');
                if (!chip) return;
                setRouterCategoryFilter(chip.getAttribute('data-router-category'), htmlNode);
            });
        }
        syncRouterFilterChipState(htmlNode, getPanelData());

        const bulkBtn = htmlNode.getElementById('device-bulk-report-btn');
        const bulkClear = htmlNode.getElementById('device-bulk-report-clear');
        if (bulkBtn && !bulkBtn._tlBulkBound) {
            bulkBtn._tlBulkBound = true;
            bulkBtn.addEventListener('click', function () {
                const mode = getTimelineMode();
                const targets = mode === 'devices'
                    ? getBulkSelectionTargets()
                    : getRouterBulkSelectionTargets();
                if (!targets.length) {
                    showToast(
                        mode === 'devices'
                            ? 'Select at least one incident (Ctrl+click)'
                            : 'Select at least one unreported segment (Ctrl+click)',
                        'info'
                    );
                    return;
                }
                openBulkPcTicketModal(htmlNode, targets, data, mode);
            });
        }
        if (bulkClear && !bulkClear._tlBulkBound) {
            bulkClear._tlBulkBound = true;
            bulkClear.addEventListener('click', function () {
                clearTimelineBulkSelection(getTimelineUiRoot(htmlNode));
            });
        }
        if (!window.__tlBulkEscapeBound) {
            window.__tlBulkEscapeBound = true;
            document.addEventListener('keydown', function (ev) {
                if (ev.key !== 'Escape') return;
                if (handleTimelineEscapeKey(toastRoot || htmlNode)) {
                    ev.preventDefault();
                    ev.stopPropagation();
                }
            }, true);
        }

        bindTimelineBulkSelectGuard(htmlNode);
    }

    /** Prevent browser text/range selection while Ctrl+clicking segments for bulk report. */
    function bindTimelineBulkSelectGuard(htmlNode) {
        const wrapper = htmlNode.getElementById('timeline-wrapper');
        if (!wrapper || wrapper._tlBulkSelectGuard) return;
        wrapper._tlBulkSelectGuard = true;

        wrapper.addEventListener('mousedown', function (e) {
            if (!isBulkSelectModifier(e)) return;
            e.preventDefault();
        }, true);

        wrapper.addEventListener('selectstart', function (e) {
            if (!isBulkSelectModifier(e)) return;
            e.preventDefault();
        });

        if (!window.__tlBulkModifierClassGuard) {
            window.__tlBulkModifierClassGuard = true;
            const syncModifierClass = function () {
                document.querySelectorAll('#timeline-wrapper').forEach(function (w) {
                    w.classList.toggle('timeline-bulk-selecting', !!window.__tlBulkModifierDown);
                });
            };
            document.addEventListener('keydown', function (e) {
                if (e.key !== 'Control' && e.key !== 'Meta') return;
                window.__tlBulkModifierDown = true;
                syncModifierClass();
            });
            document.addEventListener('keyup', function (e) {
                if (e.key !== 'Control' && e.key !== 'Meta') return;
                window.__tlBulkModifierDown = false;
                syncModifierClass();
            });
            window.addEventListener('blur', function () {
                window.__tlBulkModifierDown = false;
                syncModifierClass();
            });
        }
    }

    async function fetchDeviceIncidents(data) {
        const range = getReportingRangeBounds(data);
        const params = new URLSearchParams();
        if (range.from !== null) params.set('from_ms', String(range.from));
        if (range.to !== null) params.set('to_ms', String(range.to));
        /* Category filtered client-side so filter chips can show per-option counts. */
        const q = params.toString();
        const payload = await apiJson('GET', '/router-timeline/device-incidents' + (q ? ('?' + q) : ''));
        return Array.isArray(payload && payload.incidents) ? payload.incidents : [];
    }

    async function syncDeviceIncidents(force, data) {
        if (window.tlState.deviceIncidentsSyncInFlight) {
            try { await window.tlState.deviceIncidentsSyncInFlight; } catch (_e) { /* ignore */ }
            return window.tlState.deviceIncidentsCache;
        }
        if (!force && window.tlState.deviceIncidentsCache.length > 0
            && Date.now() - window.tlState.deviceIncidentsLastSync < SYNC_MIN_INTERVAL_MS) {
            return window.tlState.deviceIncidentsCache;
        }

        window.tlState.deviceIncidentsSyncInFlight = (async function () {
            const rows = await fetchDeviceIncidents(data);
            window.tlState.deviceIncidentsCache = consolidateDeviceIncidentsForCache(
                filterCascadeIncidents(rows)
            );
            window.tlState.deviceIncidentsLastSync = Date.now();
            return window.tlState.deviceIncidentsCache;
        })();

        try {
            return await window.tlState.deviceIncidentsSyncInFlight;
        } catch (err) {
            console.error('[Timeline] syncDeviceIncidents failed:', err);
            if (isNetworkFetchError(err)) showCorsHintOnce();
            throw err;
        } finally {
            window.tlState.deviceIncidentsSyncInFlight = null;
        }
    }

    function buildReportingRangeQuery(data) {
        const range = getReportingRangeBounds(data);
        const fromMs = range.from;
        const toMs = range.to;
        const spanMs = Math.max(0, toMs - fromMs);
        const days = Math.max(1, Math.ceil(spanMs / (1000 * 60 * 60 * 24)));
        const params = new URLSearchParams();
        params.set('days', String(days));
        params.set('from_ms', String(Math.floor(fromMs)));
        params.set('to_ms', String(Math.floor(toMs)));
        return params.toString();
    }

    function extractStoreCode(value) {
        const match = String(value || '').trim().match(/^(AR\d+)/i);
        return match ? match[1].toUpperCase() : '';
    }

    function isStoreFullWanBlackoutRouter(routerDev) {
        if (!routerDev) return false;
        const pStat = String(routerDev.ontPrimaryStatus || '').toLowerCase();
        const bStat = String(routerDev.ontBackupStatus || '').toLowerCase();
        const pTxt = String(routerDev.ontPrimaryText || '').toLowerCase();
        const bTxtRaw = String(routerDev.ontBackupText != null ? routerDev.ontBackupText : 'UNKNOWN').trim();
        const bTxt = bTxtRaw.toLowerCase();
        const primaryIsDown = pStat === 'down' || /\bdown\b/.test(pTxt);
        const primaryIsNone = pStat === 'none' || /\bnone\b/.test(pTxt);
        const hasBackupOnt = bTxtRaw.toUpperCase() !== 'NONE';
        const backupIsNone = bStat === 'none' || bTxtRaw.toUpperCase() === 'NONE';
        const backupIsDown = hasBackupOnt && (bStat === 'down' || /\bdown\b/.test(bTxt));
        return (primaryIsDown && (backupIsDown || backupIsNone))
            || (primaryIsNone && (backupIsDown || backupIsNone));
    }

    function buildRouterByStoreFromTimeline() {
        const map = new Map();
        (historyTimeSeriesData || []).forEach(function (device) {
            if (!device) return;
            const code = extractStoreCode(device.storeKey || device.name || '');
            if (!code || map.has(code)) return;
            map.set(code, {
                ontPrimaryStatus: device.ontPrimaryStatus,
                ontBackupStatus: device.ontBackupStatus,
                ontPrimaryText: device.ontPrimaryText,
                ontBackupText: device.ontBackupText
            });
        });
        return map;
    }

    /** Same as Grafana Live `shouldHideWanLinkRowDuringFullWan`. */
    function shouldHideWanLinkRowDuringFullWan(row, allRows, routerByStore) {
        const dt = incidentRowDeviceType(row);
        if (dt !== 'primary-link' && dt !== 'backup-link') return false;
        const store = String(row.store_code || extractStoreCode(row.device_name)).trim().toUpperCase();
        if (!store) return false;
        const alertNm = String(row.source_alert || row.sourceAlert || '').trim();
        if (alertNm === STORE_WAN_BLACKOUT_ALERT && dt === 'backup-link') return true;
        const router = routerByStore && routerByStore.get ? routerByStore.get(store) : null;
        if (router && isStoreFullWanBlackoutRouter(router) && dt === 'backup-link') return true;
        if (Array.isArray(allRows)) {
            for (let i = 0; i < allRows.length; i++) {
                const other = allRows[i];
                if (!other || other === row) continue;
                const otherStore = String(other.store_code || extractStoreCode(other.device_name)).toUpperCase();
                if (otherStore !== store) continue;
                if (incidentRowDeviceType(other) !== 'primary-link') continue;
                if (String(other.source_alert || other.sourceAlert || '').trim() !== STORE_WAN_BLACKOUT_ALERT) continue;
                if (dt === 'backup-link') return true;
            }
        }
        return false;
    }

    /** Grafana Live default for Reported/Solved toolbar (not persisted). */
    const LIVE_REPORTED_STATUS_FILTER_DEFAULT = 'still_offline';

    /** Same as Grafana `filteredLiveReportedSolvedList` open-status gate on Reported. */
    function reportingRowPassesLiveOpenFilter(row, section) {
        if (section !== 'reported') return true;
        const mode = String(
            (window.tlState && window.tlState.liveReportedStatusFilter) || LIVE_REPORTED_STATUS_FILTER_DEFAULT
        ).trim();
        if (mode !== 'still_offline') return true;
        const st = row && row.incident_status;
        if (st == null || String(st).trim() === '') return true;
        return String(st).toLowerCase() === 'open';
    }

    /** Reported/Solved lists: same filters as Grafana Live `filteredLiveReportedSolvedList`. */
    function filterReportingListRows(rows, categoryFilter, allRowsForWanMask, section) {
        const allRows = Array.isArray(allRowsForWanMask) && allRowsForWanMask.length
            ? allRowsForWanMask
            : (rows || []);
        const routerByStore = buildRouterByStoreFromTimeline();
        const out = [];
        (rows || []).forEach(function (row) {
            if (!deviceRowMatchesCategoryFilter(row, categoryFilter)) return;
            if (!reportingRowPassesLiveOpenFilter(row, section)) return;
            if (shouldHideWanLinkRowDuringFullWan(row, allRows, routerByStore)) return;
            out.push(enrichDeviceReportingRow(row));
        });
        return out;
    }

    function deviceIncidentEffectiveDurationMinutes(inc) {
        const closed = String((inc && inc.incident_status) || '').trim().toLowerCase() === 'closed';
        if (closed) return Number(inc && inc.duration_minutes) || 0;
        const start = Date.parse(inc && inc.offline_started_at);
        if (!Number.isFinite(start)) return 0;
        return Math.max(0, Math.floor((Date.now() - start) / 60000));
    }

    function deviceIncidentMeetsDisplayDurationThreshold(inc) {
        const dt = String((inc && inc.device_type) || '').trim().toLowerCase();
        const minMins = dt === 'price-checkers'
            ? PRICE_CHECKER_MIN_INCIDENT_DURATION_MINUTES
            : MIN_INCIDENT_DURATION_PERSIST_MINUTES;
        if (deviceIncidentEffectiveDurationMinutes(inc) >= minMins) return true;
        if (dt === 'price-checkers') return false;
        return String((inc && inc.incident_status) || '').trim().toLowerCase() === 'open';
    }

    function deviceRowMatchesCategoryFilter(row, filterCategory) {
        const cat = String(filterCategory || 'all').trim();
        if (!cat || cat === 'all') return true;
        const dt = String((row && row.device_type) || '').trim().toLowerCase();
        if (cat === 'Price Checkers') return dt === 'price-checkers';
        if (cat === 'Music') return dt === 'music' || dt === 'inside-music' || dt === 'outside-music';
        if (cat === 'Cash Registers') return dt.indexOf('cash-register') === 0;
        if (cat === 'Switches') return dt.indexOf('switches') === 0;
        return true;
    }

    function deviceRowMatchesStatusFilter(row, filterStatus) {
        const st = String(filterStatus || 'all').trim();
        if (!st || st === 'all') return true;
        const visual = mapDeviceIncidentVisualStatus(row);
        if (st === 'solved-reported') return visual === 'up';
        if (st === 'solved-unreported') return visual === 'solved-unreported';
        if (st === 'unreported') return visual === 'down';
        if (st === 'reported-offline') return visual === 'backup';
        return true;
    }

    function deviceSegmentMatchesStatusFilter(segment, filterStatus) {
        const st = String(filterStatus || 'all').trim();
        if (!st || st === 'all') return true;
        const css = segment && segment.status;
        if (st === 'solved-reported') return css === 'up';
        if (st === 'solved-unreported') return css === 'solved-unreported';
        if (st === 'unreported') return css === 'down';
        if (st === 'reported-offline') return css === 'backup';
        return true;
    }

    function getDeviceIncidentsForView() {
        const cat = window.tlState.deviceCategoryFilter;
        const status = window.tlState.deviceStatusFilter;
        return (window.tlState.deviceIncidentsCache || []).filter(function (inc) {
            return deviceIncidentMeetsDisplayDurationThreshold(inc)
                && deviceRowMatchesCategoryFilter(inc, cat)
                && deviceRowMatchesStatusFilter(inc, status);
        });
    }

    function getDeviceFilterChipBaseLabel(chip) {
        if (!chip) return '';
        const stored = chip.getAttribute('data-filter-label');
        if (stored) return stored;
        const base = String(chip.textContent || '')
            .replace(/\s*\(\d+\)\s*$/, '')
            .trim();
        if (base) chip.setAttribute('data-filter-label', base);
        return base;
    }

    function formatDeviceFilterChipLabel(baseLabel, count) {
        const base = String(baseLabel || '').trim();
        const n = Number(count);
        const safe = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
        return base + ' (' + safe + ')';
    }

    function deviceIncidentsInTimelineRange(data) {
        const range = getDeviceTimelinePanelRange(data || getPanelData());
        const minTime = range.minTime;
        const maxTime = range.maxTime;
        return (window.tlState.deviceIncidentsCache || []).filter(function (inc) {
            return !!clipDeviceIncidentSegment(inc, minTime, maxTime);
        });
    }

    /** Timeline bars in range (merged segments), same basis as the device timeline. */
    /**
     * Count timeline bars (merged segments) with the same rules as the visible timeline.
     * PC >=2h is enforced on incidents before segments are built, not on clipped bar width.
     */
    function countDeviceTimelineSegmentsForFilters(categoryFilter, statusFilter, data) {
        const range = getDeviceTimelinePanelRange(data || getPanelData());
        const minTime = range.minTime;
        const maxTime = range.maxTime;
        const incidents = deviceIncidentsInTimelineRange(data).filter(function (inc) {
            return deviceIncidentMeetsDisplayDurationThreshold(inc);
        });
        const rows = buildDeviceTimelineRows(incidents, minTime, maxTime);
        let n = 0;
        rows.forEach(function (row) {
            const pseudo = { device_type: row.deviceType || '' };
            if (!deviceRowMatchesCategoryFilter(pseudo, categoryFilter)) return;
            (row.segments || []).forEach(function (segment) {
                if (!deviceSegmentMatchesStatusFilter(segment, statusFilter)) return;
                n += 1;
            });
        });
        return n;
    }

    function updateDeviceFilterChipCounts(htmlNode, data) {
        if (getTimelineMode() !== 'devices') return;
        const catFilters = htmlNode.getElementById('timeline-category-filters');
        const statusFilters = htmlNode.getElementById('timeline-status-filters');
        if (!catFilters && !statusFilters) return;

        const activeCat = window.tlState.deviceCategoryFilter;
        const activeStatus = window.tlState.deviceStatusFilter;

        if (catFilters) {
            catFilters.querySelectorAll('.timeline-filter-chip[data-category]').forEach(function (chip) {
                const cat = chip.getAttribute('data-category') || 'all';
                const count = countDeviceTimelineSegmentsForFilters(cat, activeStatus, data);
                chip.textContent = formatDeviceFilterChipLabel(getDeviceFilterChipBaseLabel(chip), count);
            });
        }
        if (statusFilters) {
            statusFilters.querySelectorAll('.timeline-filter-chip[data-status]').forEach(function (chip) {
                const st = chip.getAttribute('data-status') || 'all';
                const count = countDeviceTimelineSegmentsForFilters(activeCat, st, data);
                chip.textContent = formatDeviceFilterChipLabel(getDeviceFilterChipBaseLabel(chip), count);
            });
        }
    }

    function getSegmentPrimaryIncidentId(segment) {
        return String(segment.getAttribute('data-incident-id') || '').trim();
    }

    /** All DB rows represented by one timeline segment (merged flap window). */
    function getSegmentAllIncidentIds(segment) {
        const merged = String(segment.getAttribute('data-merged-incident-ids') || '').trim();
        if (merged) {
            return merged.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
        }
        const id = getSegmentPrimaryIncidentId(segment);
        return id ? [id] : [];
    }

    function expandBulkSelectionIncidentIds(idStr) {
        const id = String(idStr || '').trim();
        if (!id) return [];
        const inc = findDeviceIncidentById(id);
        if (inc && Array.isArray(inc.merged_incident_ids) && inc.merged_incident_ids.length) {
            return inc.merged_incident_ids.map(function (n) { return String(n); }).filter(Boolean);
        }
        if (inc) {
            const cluster = findIncidentClusterForAnchor(
                listDeviceIncidentsSameRow(inc),
                null,
                id
            );
            if (cluster.length > 1) {
                return cluster.map(function (row) {
                    return String(row.incident_id != null ? row.incident_id : row.id);
                }).filter(Boolean);
            }
        }
        return [id];
    }

    function isSegmentBulkReportable(status, inc) {
        if (status === 'up') return false;
        if (status === 'backup') return false;
        if (inc && incidentIsReported(inc)) return false;
        return status === 'down' || status === 'solved-unreported';
    }

    function routerBulkSegmentKey(storeKey, startTime, endTime, status) {
        return 'r|'
            + normalizeStoreName(storeKey) + '|'
            + String(startTime) + '|'
            + String(endTime) + '|'
            + String(status || '');
    }

    function parseRouterBulkSegmentKey(key) {
        const parts = String(key || '').split('|');
        if (parts.length < 5 || parts[0] !== 'r') return null;
        const startTime = parseInt(parts[2], 10);
        const endTime = parseInt(parts[3], 10);
        if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return null;
        return {
            storeKey: parts[1],
            startTime: startTime,
            endTime: endTime,
            segmentStatus: parts[4] || 'down',
            deviceName: internetDeviceNameForStore(parts[1])
        };
    }

    /** Timeline segments are bounded outages — persist as closed rows (multiple per store). */
    function routerTimelineSegmentResolved(startTime, endTime) {
        const start = Number(startTime);
        const end = Number(endTime);
        return Number.isFinite(start) && Number.isFinite(end) && end > start;
    }

    function getRouterReportTimelineBounds(report, segmentEndFallback) {
        const reportStart = Date.parse(report.timelineStart || '');
        let reportEnd = Date.parse(report.timelineEnd || '');
        if (!Number.isFinite(reportStart)) return null;
        if (!Number.isFinite(reportEnd) || reportEnd < reportStart) {
            reportEnd = Number.isFinite(segmentEndFallback) ? segmentEndFallback : Date.now();
        }
        return { start: reportStart, end: reportEnd };
    }

    function routerReportOverlapsSegment(report, startTime, endTime) {
        if (!report || !Number.isFinite(startTime) || !Number.isFinite(endTime)) return false;
        const bounds = getRouterReportTimelineBounds(report, endTime);
        if (bounds && intervalsOverlap(startTime, endTime, bounds.start, bounds.end)) return true;
        const ts = Date.parse(report.timestamp);
        return isTimestampInInterval(ts, startTime, endTime);
    }

    /** Link reports filed after the outage (reported_at > segment end) to the correct segment. */
    function routerReportLinkedToSegment(report, startTime, endTime, segmentStatus) {
        if (routerReportOverlapsSegment(report, startTime, endTime)) return true;
        if (!report || !Number.isFinite(startTime) || !Number.isFinite(endTime)) return false;

        const seg = String(segmentStatus || '').trim();
        const reportSeg = String(
            report.segmentStatus || parseRouterDowntimeFromDescription(report.description) || ''
        ).trim();
        if (seg && reportSeg && reportSeg !== seg) return false;

        const ts = Date.parse(report.timestamp);
        if (!Number.isFinite(ts)) return false;

        const REPORT_LINK_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
        if (ts < startTime - 60000 || ts > endTime + REPORT_LINK_GRACE_MS) return false;

        const bounds = getRouterReportTimelineBounds(report, endTime);
        if (bounds) {
            if (Math.abs(bounds.start - startTime) <= 5 * 60 * 1000) return true;
            if (intervalsOverlap(startTime, endTime, bounds.start, bounds.end)) return true;
        }

        return ts >= startTime && ts <= endTime + REPORT_LINK_GRACE_MS;
    }

    function routerReportsForSegmentWindow(reports, startTime, endTime, segmentStatus) {
        return (reports || []).filter(function (r) {
            return routerReportLinkedToSegment(r, startTime, endTime, segmentStatus);
        });
    }

    function segmentHasRouterReportInWindow(reports, startTime, endTime, segmentStatus) {
        return routerReportsForSegmentWindow(reports, startTime, endTime, segmentStatus).length > 0;
    }

    /** '' | ' router-has-report' | ' router-has-report-power' */
    function routerSegmentReportHatchClass(reports, startTime, endTime, segmentStatus) {
        const overlapping = routerReportsForSegmentWindow(reports, startTime, endTime, segmentStatus);
        if (!overlapping.length) return '';
        if (overlapping.some(isPowerOutageRouterReport)) return ' router-has-report-power';
        return ' router-has-report';
    }

    function routerSegmentReportSummaryLabel(reports, startTime, endTime, segmentStatus) {
        const linked = routerReportsForSegmentWindow(reports, startTime, endTime, segmentStatus);
        if (!linked.length) return '';
        const categories = linked.map(function (r) { return routerReportCategory(r); }).filter(Boolean);
        const unique = categories.filter(function (c, i, arr) { return arr.indexOf(c) === i; });
        return unique.join(', ');
    }

    function isBulkSelectModifier(e) {
        return !!(e && (e.ctrlKey || e.metaKey));
    }

    function isBulkRangeSelectModifier(e) {
        return isBulkSelectModifier(e) && !!(e && e.shiftKey);
    }

    function isBulkToggleSelectModifier(e) {
        return isBulkSelectModifier(e) && !(e && e.shiftKey);
    }

    function getTimelineRowSegments(segment) {
        const row = segment && segment.closest ? segment.closest('.timeline-row') : null;
        if (!row) return segment ? [segment] : [];
        const bar = row.querySelector('.timeline-bar');
        if (!bar) return [segment];
        const segs = Array.from(bar.querySelectorAll('.timeline-segment'));
        segs.sort(function (a, b) {
            return (parseInt(a.getAttribute('data-start-time'), 10) || 0)
                - (parseInt(b.getAttribute('data-start-time'), 10) || 0);
        });
        return segs;
    }

    function segmentStartTimeMs(segment) {
        return parseInt(segment.getAttribute('data-start-time'), 10);
    }

    function deviceTimelineRowKeyFromSegment(segment) {
        return deviceTimelineRowKey({
            store_code: segment.getAttribute('data-store') || '',
            device_name: segment.getAttribute('data-device-name') || '',
            device_type: segment.getAttribute('data-device-type') || ''
        });
    }

    function addDeviceSegmentToBulkSelection(segment) {
        const id = getSegmentPrimaryIncidentId(segment);
        if (!id) return 0;
        window.tlState.deviceBulkSelection.add(String(id));
        return 1;
    }

    function selectDeviceRowRange(htmlNode, anchor, segment) {
        const rowKey = deviceTimelineRowKeyFromSegment(segment);
        const rowSegments = getTimelineRowSegments(segment);
        const currentStart = segmentStartTimeMs(segment);
        const selected = window.tlState.deviceBulkSelection;

        if (!anchor || anchor.rowKey !== rowKey) {
            window.tlState.deviceBulkRangeAnchor = { rowKey: rowKey, startTime: currentStart };
            const status = segment.getAttribute('data-status');
            const inc = findDeviceIncidentForSegment(
                segment.getAttribute('data-incident-id'),
                segment.getAttribute('data-device-name'),
                segment.getAttribute('data-store'),
                currentStart,
                parseInt(segment.getAttribute('data-end-time'), 10)
            );
            if (!isSegmentBulkReportable(status, inc)) {
                showToast('Only unreported incidents can be added (solid red segments)', 'info');
                return;
            }
            addDeviceSegmentToBulkSelection(segment);
            updateTimelineBulkReportBar(htmlNode);
            refreshBulkSegmentHighlights(htmlNode);
            return;
        }

        const anchorIdx = rowSegments.findIndex(function (s) {
            return segmentStartTimeMs(s) === anchor.startTime;
        });
        const currentIdx = rowSegments.indexOf(segment);
        const i0 = anchorIdx >= 0 ? anchorIdx : currentIdx;
        const i1 = currentIdx >= 0 ? currentIdx : i0;
        const lo = Math.min(i0, i1);
        const hi = Math.max(i0, i1);
        let added = 0;

        for (let i = lo; i <= hi; i++) {
            const seg = rowSegments[i];
            const status = seg.getAttribute('data-status');
            const inc = findDeviceIncidentForSegment(
                seg.getAttribute('data-incident-id'),
                seg.getAttribute('data-device-name'),
                seg.getAttribute('data-store'),
                segmentStartTimeMs(seg),
                parseInt(seg.getAttribute('data-end-time'), 10)
            );
            if (!isSegmentBulkReportable(status, inc)) continue;
            added += addDeviceSegmentToBulkSelection(seg) ? 1 : 0;
        }

        window.tlState.deviceBulkRangeAnchor = { rowKey: rowKey, startTime: currentStart };
        updateTimelineBulkReportBar(htmlNode);
        refreshBulkSegmentHighlights(htmlNode);
        if (added === 0) {
            showToast('No unreported incidents in this range', 'info');
        }
    }

    function addRouterSegmentToBulkSelection(segment, reportsByStore) {
        const storeKey = segment.getAttribute('data-store');
        const startTime = segmentStartTimeMs(segment);
        const endTime = parseInt(segment.getAttribute('data-end-time'), 10);
        const status = segment.getAttribute('data-status');
        if (!isRouterSegmentBulkReportable(status, storeKey, startTime, endTime, reportsByStore)) {
            return false;
        }
        const key = routerBulkSegmentKey(storeKey, startTime, endTime, status);
        window.tlState.routerBulkSelection.add(key);
        return true;
    }

    function selectRouterRowRange(htmlNode, anchor, segment, reportsByStore) {
        const storeKey = normalizeStoreName(segment.getAttribute('data-store') || '');
        const rowSegments = getTimelineRowSegments(segment);
        const currentStart = segmentStartTimeMs(segment);

        if (!anchor || normalizeStoreName(anchor.storeKey) !== storeKey) {
            window.tlState.routerBulkRangeAnchor = { storeKey: storeKey, startTime: currentStart };
            if (!addRouterSegmentToBulkSelection(segment, reportsByStore)) {
                showToast('This segment already has a report', 'info');
                return;
            }
            updateTimelineBulkReportBar(htmlNode);
            refreshBulkSegmentHighlights(htmlNode);
            return;
        }

        const anchorIdx = rowSegments.findIndex(function (s) {
            return segmentStartTimeMs(s) === anchor.startTime;
        });
        const currentIdx = rowSegments.indexOf(segment);
        const i0 = anchorIdx >= 0 ? anchorIdx : currentIdx;
        const i1 = currentIdx >= 0 ? currentIdx : i0;
        const lo = Math.min(i0, i1);
        const hi = Math.max(i0, i1);
        let added = 0;

        for (let i = lo; i <= hi; i++) {
            if (addRouterSegmentToBulkSelection(rowSegments[i], reportsByStore)) added += 1;
        }

        window.tlState.routerBulkRangeAnchor = { storeKey: storeKey, startTime: currentStart };
        updateTimelineBulkReportBar(htmlNode);
        refreshBulkSegmentHighlights(htmlNode);
        if (added === 0) {
            showToast('No unreported segments in this range', 'info');
        }
    }

    function isRouterSegmentBulkReportable(status, storeKey, startTime, endTime, reportsByStore) {
        if (!isRouterDowntimeSegmentStatus(status)) return false;
        const storeReports = reportsByStore.get(normalizeStoreName(storeKey)) || [];
        return !segmentHasRouterReportInWindow(storeReports, startTime, endTime, status);
    }

    function clearDeviceBulkSelection(htmlNode) {
        window.tlState.deviceBulkSelection.clear();
        updateTimelineBulkReportBar(htmlNode);
        refreshBulkSegmentHighlights(htmlNode);
    }

    function clearRouterBulkSelection(htmlNode) {
        window.tlState.routerBulkSelection.clear();
        updateTimelineBulkReportBar(htmlNode);
        refreshBulkSegmentHighlights(htmlNode);
    }

    function clearTimelineBulkSelection(htmlNode) {
        window.tlState.deviceBulkSelection.clear();
        window.tlState.routerBulkSelection.clear();
        window.tlState.deviceBulkRangeAnchor = null;
        window.tlState.routerBulkRangeAnchor = null;
        updateTimelineBulkReportBar(htmlNode);
        refreshBulkSegmentHighlights(htmlNode);
    }

    function updateTimelineBulkReportBar(htmlNode) {
        const bar = timelineGetById(htmlNode, 'device-bulk-report-bar');
        const countEl = timelineGetById(htmlNode, 'device-bulk-report-count');
        const mode = getTimelineMode();
        const n = mode === 'devices'
            ? getBulkSelectionTargets().length
            : window.tlState.routerBulkSelection.size;
        if (bar) {
            bar.hidden = n === 0;
            bar.setAttribute('aria-hidden', bar.hidden ? 'true' : 'false');
        }
        if (countEl) {
            const unit = mode === 'devices' ? 'incident' : 'segment';
            countEl.textContent = n === 1 ? ('1 ' + unit + ' selected') : (n + ' ' + unit + 's selected');
        }
    }

    function refreshBulkSegmentHighlights(htmlNode) {
        const wrapper = timelineGetById(htmlNode, 'timeline-wrapper');
        if (!wrapper) return;
        const deviceSelected = window.tlState.deviceBulkSelection;
        const routerSelected = window.tlState.routerBulkSelection;
        wrapper.querySelectorAll('.timeline-segment').forEach(function (seg) {
            const bulkKey = seg.getAttribute('data-bulk-key');
            if (bulkKey) {
                seg.classList.toggle('is-bulk-selected', routerSelected.has(bulkKey));
                return;
            }
            const primaryId = getSegmentPrimaryIncidentId(seg);
            const legacyIds = getSegmentAllIncidentIds(seg);
            const on = (primaryId && deviceSelected.has(primaryId))
                || legacyIds.some(function (id) { return deviceSelected.has(String(id)); });
            seg.classList.toggle('is-bulk-selected', on);
        });
    }

    function pruneRouterBulkSelection(reportsByStore) {
        const selected = window.tlState.routerBulkSelection;
        if (!selected.size) return;
        const toRemove = [];
        selected.forEach(function (key) {
            const t = parseRouterBulkSegmentKey(key);
            if (!t) {
                toRemove.push(key);
                return;
            }
            const reports = reportsByStore.get(normalizeStoreName(t.storeKey)) || [];
            if (segmentHasRouterReportInWindow(reports, t.startTime, t.endTime, t.segmentStatus)) {
                toRemove.push(key);
            }
        });
        toRemove.forEach(function (key) { selected.delete(key); });
    }

    function toggleRouterBulkSelectionForSegment(segment, htmlNode, reportsByStore) {
        const storeKey = segment.getAttribute('data-store');
        const startTime = parseInt(segment.getAttribute('data-start-time'), 10);
        const endTime = parseInt(segment.getAttribute('data-end-time'), 10);
        const status = segment.getAttribute('data-status');
        const key = routerBulkSegmentKey(storeKey, startTime, endTime, status);
        const selected = window.tlState.routerBulkSelection;
        if (selected.has(key)) {
            selected.delete(key);
        } else {
            if (!isRouterSegmentBulkReportable(status, storeKey, startTime, endTime, reportsByStore)) {
                showToast('This segment already has a report', 'info');
                return;
            }
            selected.add(key);
        }
        window.tlState.routerBulkRangeAnchor = {
            storeKey: normalizeStoreName(storeKey || ''),
            startTime: startTime
        };
        updateTimelineBulkReportBar(htmlNode);
        refreshBulkSegmentHighlights(htmlNode);
    }

    function getRouterBulkSelectionTargets() {
        const out = [];
        window.tlState.routerBulkSelection.forEach(function (key) {
            const t = parseRouterBulkSegmentKey(key);
            if (t) out.push(t);
        });
        return out.sort(function (a, b) {
            const sa = String(a.storeKey).localeCompare(String(b.storeKey), undefined, { numeric: true });
            if (sa) return sa;
            return (a.startTime || 0) - (b.startTime || 0);
        });
    }

    function toggleBulkSelectionForSegment(segment, inc, htmlNode) {
        const primaryId = getSegmentPrimaryIncidentId(segment);
        if (!primaryId) {
            showToast('No incident id on this segment', 'warning');
            return;
        }
        const selected = window.tlState.deviceBulkSelection;
        const legacyIds = getSegmentAllIncidentIds(segment);
        const isOn = selected.has(primaryId)
            || legacyIds.some(function (id) { return selected.has(String(id)); });
        legacyIds.forEach(function (id) { selected.delete(String(id)); });
        if (isOn) {
            selected.delete(primaryId);
        } else {
            selected.add(primaryId);
        }
        window.tlState.deviceBulkRangeAnchor = {
            rowKey: deviceTimelineRowKeyFromSegment(segment),
            startTime: segmentStartTimeMs(segment)
        };
        updateTimelineBulkReportBar(htmlNode);
        refreshBulkSegmentHighlights(htmlNode);
    }

    function getBulkSelectionTargets() {
        const out = [];
        const seen = new Set();
        window.tlState.deviceBulkSelection.forEach(function (idStr) {
            expandBulkSelectionIncidentIds(idStr).forEach(function (mid) {
                if (seen.has(mid)) return;
                seen.add(mid);
                const inc = findDeviceIncidentById(mid);
                if (!inc) return;
                out.push({
                    incidentId: mid,
                    deviceName: String(inc.device_name || '').trim(),
                    deviceType: String(inc.device_type || '').trim(),
                    storeKey: normalizeStoreName(inc.store_code),
                    startTime: toEpochMs(inc.offline_started_at),
                    endTime: inc.offline_ended_at ? toEpochMs(inc.offline_ended_at) : null
                });
            });
        });
        return collapseBulkTargetsByMergeGap(out);
    }

    function bulkReportTagOptions(targets) {
        if (!targets.length) return DEVICE_REPORT_TAGS.slice();
        let opts = allowedTagsForDevice(targets[0].deviceType, targets[0].deviceName).slice();
        for (let i = 1; i < targets.length; i++) {
            const allowed = allowedTagsForDevice(targets[i].deviceType, targets[i].deviceName);
            opts = opts.filter(function (t) { return allowed.indexOf(t) >= 0; });
        }
        return opts;
    }

    function openBulkPcTicketModal(root, targets, data, mode) {
        const bulkKind = mode === 'devices' ? 'device' : 'router';
        if (targets.length === 1) {
            const t = targets[0];
            if (bulkKind === 'router') {
                openPcTicketModal(root, {
                    kind: 'router',
                    storeKey: t.storeKey,
                    startTime: t.startTime,
                    endTime: t.endTime,
                    segmentStatus: t.segmentStatus,
                    timestampMs: Math.floor((t.startTime + t.endTime) / 2)
                }, data);
            } else {
                openPcTicketModal(root, {
                    kind: 'device',
                    deviceName: t.deviceName,
                    deviceType: t.deviceType,
                    storeKey: t.storeKey,
                    startTime: t.startTime,
                    endTime: t.endTime,
                    incidentId: t.incidentId
                }, data);
            }
            return;
        }
        openPcTicketModal(root, {
            kind: bulkKind,
            bulkTargets: targets
        }, data);
    }

    function renderPcTicketBulkTargetHtml(t) {
        if (t && t.segmentStatus && !t.incidentId) {
            const statusLabel = routerSegmentDowntimeLabel(t.segmentStatus) || 'Internet Down';
            const startMs = t.startTime;
            const endMs = t.endTime;
            const startLabel = Number.isFinite(startMs) ? formatDowntimeDateTime(new Date(startMs)) : '—';
            const endLabel = Number.isFinite(endMs) ? formatDowntimeDateTime(new Date(endMs)) : '—';
            let durationLabel = '—';
            if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
                durationLabel = formatDowntimeDuration(Math.max(0, endMs - startMs));
            }
            return ''
                + '<article class="pc-ticket-bulk-item">'
                + '<div class="pc-ticket-bulk-item__head">'
                + '<span class="pc-ticket-bulk-item__store">Store ' + escapeHtml(getLocationNumber(t.storeKey)) + '</span>'
                + '<span class="pc-ticket-bulk-item__device">' + escapeHtml(statusLabel) + '</span>'
                + '</div>'
                + '<dl class="pc-ticket-bulk-item__times">'
                + '<div class="pc-ticket-bulk-item__field"><dt>Start</dt><dd>' + escapeHtml(startLabel) + '</dd></div>'
                + '<div class="pc-ticket-bulk-item__field"><dt>End</dt><dd>' + escapeHtml(endLabel) + '</dd></div>'
                + '<div class="pc-ticket-bulk-item__field"><dt>Duration</dt><dd>' + escapeHtml(durationLabel) + '</dd></div>'
                + '</dl>'
                + '</article>';
        }
        const label = formatDeviceTicketTitle(t.deviceName, t.deviceType);
        const startMs = Number.isFinite(t.startTime) ? t.startTime : null;
        const endMs = Number.isFinite(t.endTime) ? t.endTime : null;
        const endForDur = endMs != null ? endMs : Date.now();
        const startLabel = startMs != null ? formatDowntimeDateTime(new Date(startMs)) : '—';
        const endLabel = endMs != null ? formatDowntimeDateTime(new Date(endMs)) : 'Unresolved';
        const durationLabel = startMs != null
            ? formatDowntimeDuration(Math.max(0, endForDur - startMs))
            : '—';
        const endOpenClass = endMs == null ? ' pc-ticket-bulk-item__value--open' : '';

        return ''
            + '<article class="pc-ticket-bulk-item">'
            + '<div class="pc-ticket-bulk-item__head">'
            + '<span class="pc-ticket-bulk-item__store">Store ' + escapeHtml(getLocationNumber(t.storeKey)) + '</span>'
            + '<span class="pc-ticket-bulk-item__device">' + escapeHtml(label) + '</span>'
            + '<span class="pc-ticket-bulk-item__id">#' + escapeHtml(String(t.incidentId)) + '</span>'
            + '</div>'
            + '<dl class="pc-ticket-bulk-item__times">'
            + '<div class="pc-ticket-bulk-item__field"><dt>Start</dt><dd>' + escapeHtml(startLabel) + '</dd></div>'
            + '<div class="pc-ticket-bulk-item__field"><dt>End</dt><dd class="' + endOpenClass.trim() + '">' + escapeHtml(endLabel) + '</dd></div>'
            + '<div class="pc-ticket-bulk-item__field"><dt>Duration</dt><dd>' + escapeHtml(durationLabel) + '</dd></div>'
            + '</dl>'
            + '</article>';
    }

    function extractCrmTaskIdFromTicketUrl(url) {
        if (!url) return '';
        const s = String(url).trim();
        const m = s.match(/\/tasks\/task\/view\/(\d+)/i)
            || s.match(/\/view\/(\d+)(?:\/|$|\?|#)/i)
            || s.match(/crm\.avroraro\.lan\/+(\d+)(?:\/|$|\?|#)/i);
        return m ? m[1] : '';
    }

    function reportTicketIdBadgeHtml(reportOrRow) {
        const ticketUrl = String(
            (reportOrRow && (reportOrRow.crm_ticket_url || reportOrRow.ticket_url)) || ''
        ).trim();
        if (!ticketUrl) return '';
        const ticketId = extractCrmTaskIdFromTicketUrl(ticketUrl);
        const label = ticketId ? ('#' + ticketId) : 'CRM';
        return '<a class="report-ticket-id-badge" href="' + escapeAttr(crmTicketLinkHref(ticketUrl))
            + '" target="_blank" rel="noopener noreferrer" title="Open CRM ticket" onclick="event.stopPropagation()">'
            + escapeHtml(label) + '</a>';
    }

    function findDeviceIncidentForReportingRow(row) {
        if (!row) return null;
        const idStr = row.incident_id != null ? String(row.incident_id).trim() : '';
        if (idStr) {
            const byId = findDeviceIncidentById(idStr);
            if (byId) return byId;
        }
        const store = normalizeStoreName(row.store_code);
        const name = String(row.device_name || '').trim();
        if (!store || !name) return null;
        const rowStart = toEpochMs(row.incident_offline_started_at || row.offline_started_at);
        const matches = (window.tlState.deviceIncidentsCache || []).filter(function (inc) {
            if (normalizeStoreName(inc.store_code) !== store) return false;
            if (String(inc.device_name || '').trim() !== name) return false;
            if (rowStart == null) return true;
            const incStart = toEpochMs(inc.offline_started_at);
            if (incStart == null) return true;
            return Math.abs(incStart - rowStart) <= 120000;
        });
        if (!matches.length) return null;
        matches.sort(function (a, b) {
            return (toEpochMs(b.offline_started_at) || 0) - (toEpochMs(a.offline_started_at) || 0);
        });
        return matches[0];
    }

    function reportingRowForClusterKey(row) {
        return {
            store_code: row.store_code,
            device_name: row.device_name,
            device_type: row.device_type,
            incident_id: row.incident_id,
            incident_status: row.incident_status,
            offline_started_at: row.incident_offline_started_at || row.offline_started_at,
            offline_ended_at: row.incident_offline_ended_at || row.offline_ended_at
        };
    }

    function consolidateReportingListRows(rows) {
        const list = Array.isArray(rows) ? rows : [];
        if (list.length < 2) return list;
        const nowMs = Date.now();
        const byKey = new Map();
        const manual = [];
        list.forEach(function (row) {
            const key = deviceTimelineRowKey(reportingRowForClusterKey(row));
            if (!key || key.indexOf('|') < 0) {
                manual.push(row);
                return;
            }
            if (!byKey.has(key)) byKey.set(key, []);
            byKey.get(key).push(row);
        });
        const out = [];
        byKey.forEach(function (group) {
            const clusters = clusterIncidentsByMergeGap(
                group.map(function (r) { return reportingRowForClusterKey(r); }),
                nowMs
            );
            clusters.forEach(function (cluster, ci) {
                const primary = cluster.slice().sort(function (a, b) {
                    const aOpen = String(a.incident_status || '').toLowerCase() === 'open' ? 0 : 1;
                    const bOpen = String(b.incident_status || '').toLowerCase() === 'open' ? 0 : 1;
                    if (aOpen !== bOpen) return aOpen - bOpen;
                    return (toEpochMs(b.offline_started_at) || 0) - (toEpochMs(a.offline_started_at) || 0);
                })[0];
                const source = group.find(function (r) {
                    return String(r.incident_id) === String(primary.incident_id);
                }) || group[0];
                const bounds = boundsFromIncidentCluster(cluster, null);
                const merged = Object.assign({}, source);
                if (Number.isFinite(bounds.startMs)) {
                    merged.incident_offline_started_at = new Date(bounds.startMs).toISOString();
                }
                if (bounds.anyOpen) {
                    merged.incident_status = 'open';
                    merged.incident_offline_ended_at = null;
                } else if (Number.isFinite(bounds.endMs)) {
                    merged.incident_status = 'closed';
                    merged.incident_offline_ended_at = new Date(bounds.endMs).toISOString();
                }
                const ids = cluster.map(function (inc) {
                    return inc.incident_id != null ? inc.incident_id : inc.id;
                }).filter(function (id) { return id != null; });
                if (ids.length) {
                    merged.merged_incident_ids = ids;
                    merged.incident_id = primary.incident_id != null ? primary.incident_id : primary.id;
                }
                out.push(merged);
            });
        });
        manual.forEach(function (row) { out.push(row); });
        out.sort(function (a, b) {
            return (toEpochMs(b.created_at || b.incident_reported_at) || 0)
                - (toEpochMs(a.created_at || a.incident_reported_at) || 0);
        });
        return out;
    }

    function getDeviceTimelinePanelRange(data) {
        const display = getTimelineDisplayRange(data);
        return { minTime: display.minTime, maxTime: display.maxTime };
    }

    function applyRouterSeriesFromPanelData(data) {
        const wanParsed = [];
        const seriesList = (data && data.series) ? data.series.slice() : [];

        seriesList.forEach(function (series) {
            const parsed = parseHistoricalSeries(series);
            if (parsed) wanParsed.push(parsed);
        });

        historyTimeSeriesData = mergeRouterTimelineSeriesByStore(wanParsed);
    }

    function buildReportingRowFromTimelineSegment(segment, timelineRow, sectionKind) {
        const inc = findDeviceIncidentForSegment(
            segment.incidentId,
            segment.deviceName,
            segment.storeKey,
            segment.startTime,
            segment.endTime
        );
        const repRow = findReportingRow(segment.incidentId, segment.deviceName, sectionKind);
        let row;
        if (repRow) {
            row = Object.assign({}, repRow);
        } else if (inc) {
            row = {
                store_code: inc.store_code,
                device_name: inc.device_name,
                device_type: inc.device_type,
                incident_id: inc.incident_id != null ? inc.incident_id : inc.id,
                incident_status: inc.incident_status,
                owner_name: inc.owner_name,
                report_tag: inc.report_tag,
                ticket_url: inc.crm_ticket_url,
                offline_started_at: inc.offline_started_at,
                offline_ended_at: inc.offline_ended_at,
                created_at: inc.reported_at,
                incident_reported_at: inc.reported_at
            };
        } else {
            row = {
                store_code: timelineRow.storeKey,
                device_name: segment.deviceName,
                device_type: segment.deviceType,
                incident_id: segment.incidentId,
                incident_status: segment.status === 'up' ? 'closed' : 'open'
            };
        }
        row = enrichDeviceReportingRow(row);
        row.incident_offline_started_at = new Date(segment.startTime).toISOString();
        if (segment.status === 'backup' && String(row.incident_status || '').toLowerCase() === 'open') {
            row.incident_offline_ended_at = null;
        } else {
            row.incident_offline_ended_at = new Date(segment.endTime).toISOString();
        }
        if (segment.mergedIncidentIds && segment.mergedIncidentIds.length) {
            row.merged_incident_ids = segment.mergedIncidentIds.slice();
            if (segment.incidentId != null) row.incident_id = segment.incidentId;
        }
        row._segmentStartMs = segment.startTime;
        row._segmentEndMs = segment.endTime;
        return row;
    }

    function findTimelineReportingRow(incidentId, deviceName, section, startMs) {
        const pool = section === 'Solved'
            ? (window.tlState.deviceTimelineSolvedList || [])
            : (window.tlState.deviceTimelineReportedList || []);
        const idStr = String(incidentId || '').trim();
        const name = String(deviceName || '').trim();
        const start = Number(startMs);
        const hit = pool.find(function (r) {
            const rowStart = r._segmentStartMs != null ? r._segmentStartMs : toEpochMs(r.incident_offline_started_at || r.offline_started_at);
            if (Number.isFinite(start) && Number.isFinite(rowStart) && rowStart !== start) return false;
            if (idStr && r.incident_id != null && String(r.incident_id) === idStr) return true;
            return name && String(r.device_name || '').trim() === name;
        });
        if (hit) return hit;
        return findReportingRow(incidentId, deviceName, section);
    }

    /** Reported/Solved lists mirror visible timeline segments (backup / up). */
    function buildDeviceReportingListsFromTimeline(data) {
        const range = getDeviceTimelinePanelRange(data);
        const deviceRows = buildDeviceTimelineRows(
            getDeviceIncidentsForView(),
            range.minTime,
            range.maxTime
        );
        const allRowsForWan = (window.tlState.deviceReportedCache || []).concat(window.tlState.deviceSolvedCache || []);
        const routerByStore = buildRouterByStoreFromTimeline();
        const cat = window.tlState.deviceCategoryFilter;
        const reported = [];
        const solved = [];

        deviceRows.forEach(function (timelineRow) {
            timelineRow.segments.forEach(function (segment) {
                if (segment.status !== 'backup' && segment.status !== 'up') return;
                const sectionKind = segment.status === 'up' ? 'Solved' : 'Reported';
                const inc = findDeviceIncidentForSegment(
                    segment.incidentId,
                    segment.deviceName,
                    segment.storeKey,
                    segment.startTime,
                    segment.endTime
                );
                if (!incidentIsReported(inc)) {
                    const repProbe = findReportingRow(segment.incidentId, segment.deviceName, sectionKind);
                    if (!repProbe || !String(repProbe.ticket_url || '').trim()) return;
                }
                const row = buildReportingRowFromTimelineSegment(segment, timelineRow, sectionKind);
                if (!deviceRowMatchesCategoryFilter(row, cat)) return;
                if (sectionKind === 'Reported' && !reportingRowPassesLiveOpenFilter(row, 'reported')) return;
                if (shouldHideWanLinkRowDuringFullWan(row, allRowsForWan, routerByStore)) return;
                if (sectionKind === 'Reported') reported.push(row);
                else solved.push(row);
            });
        });

        function sortBySegmentStart(a, b) {
            return (b._segmentStartMs || 0) - (a._segmentStartMs || 0);
        }
        reported.sort(sortBySegmentStart);
        solved.sort(sortBySegmentStart);
        return { reported: reported, solved: solved };
    }

    function enrichDeviceReportingRow(row) {
        if (!row) return row;
        const inc = findDeviceIncidentForReportingRow(row);
        const ticketUrl = String(row.ticket_url || (inc && inc.crm_ticket_url) || '').trim();
        const owner = String(row.owner_name || (inc && inc.owner_name) || '').trim();
        const tag = String(row.report_tag || (inc && inc.report_tag) || '').trim();
        return Object.assign({}, row, {
            ticket_url: ticketUrl,
            owner_name: owner,
            report_tag: tag,
            incident_offline_started_at: row.incident_offline_started_at || (inc && inc.offline_started_at),
            offline_started_at: row.offline_started_at || (inc && inc.offline_started_at),
            incident_offline_ended_at: row.incident_offline_ended_at || (inc && inc.offline_ended_at),
            offline_ended_at: row.offline_ended_at || (inc && inc.offline_ended_at),
            incident_id: row.incident_id != null ? row.incident_id : (inc && inc.incident_id),
            incident_status: row.incident_status || (inc && inc.incident_status)
        });
    }

    async function fetchReportingReportedRows(data) {
        const q = buildReportingRangeQuery(data);
        const payload = await apiJson(
            'GET',
            '/reporting/reported?' + q + '&status=open&limit=' + DEVICE_REPORTING_PAGE_SIZE + '&offset=0'
        );
        return Array.isArray(payload && payload.rows) ? payload.rows : [];
    }

    async function fetchReportingSolvedRows(data) {
        const q = buildReportingRangeQuery(data);
        const payload = await apiJson(
            'GET',
            '/reporting/solved?' + q + '&limit=' + DEVICE_REPORTING_PAGE_SIZE + '&offset=0'
        );
        return Array.isArray(payload && payload.rows) ? payload.rows : [];
    }

    async function syncDeviceReportingLists(force, data) {
        if (window.tlState.deviceReportingSyncInFlight) {
            try { await window.tlState.deviceReportingSyncInFlight; } catch (_e) { /* ignore */ }
            return {
                reported: window.tlState.deviceReportedCache,
                solved: window.tlState.deviceSolvedCache
            };
        }
        if (!force && window.tlState.deviceReportingLastSync > 0
            && Date.now() - window.tlState.deviceReportingLastSync < SYNC_MIN_INTERVAL_MS) {
            return {
                reported: window.tlState.deviceReportedCache,
                solved: window.tlState.deviceSolvedCache
            };
        }

        window.tlState.deviceReportingSyncInFlight = (async function () {
            await syncDeviceIncidents(force, data);
            const reportedRaw = await fetchReportingReportedRows(data);
            const solvedRaw = await fetchReportingSolvedRows(data);
            const cat = window.tlState.deviceCategoryFilter;
            const wanMaskContext = (reportedRaw || []).concat(solvedRaw || []);
            window.tlState.deviceReportedCache = consolidateReportingListRows(
                filterReportingListRows(reportedRaw, cat, wanMaskContext, 'reported')
            );
            window.tlState.deviceSolvedCache = consolidateReportingListRows(
                filterReportingListRows(solvedRaw, cat, wanMaskContext, 'solved')
            );
            window.tlState.deviceReportingLastSync = Date.now();
            return {
                reported: window.tlState.deviceReportedCache,
                solved: window.tlState.deviceSolvedCache
            };
        })();

        try {
            return await window.tlState.deviceReportingSyncInFlight;
        } catch (err) {
            console.error('[Timeline] syncDeviceReportingLists failed:', err);
            if (isNetworkFetchError(err)) showCorsHintOnce();
            return {
                reported: window.tlState.deviceReportedCache,
                solved: window.tlState.deviceSolvedCache
            };
        } finally {
            window.tlState.deviceReportingSyncInFlight = null;
        }
    }

    const WAN_DEPENDENT_RECOVERY_GRACE_MS = 15 * 60 * 1000;
    const PRIMARY_DOWN_BACKUP_UP_ALERT = 'DeviceOfflineRouterPrimary';
    const STORE_WAN_BLACKOUT_ALERT = 'DeviceStoreNoInternet';

    const CASCADE_DEPENDENT_TYPES = new Set([
        'price-checkers',
        'music',
        'inside-music',
        'outside-music',
        'switches-primary',
        'switches-secondary',
        'cash-register',
        'cash-register-1',
        'cash-register-2',
        'cash-register-3'
    ]);

    function toEpochMs(value) {
        if (!value) return null;
        const dt = new Date(value);
        if (Number.isNaN(dt.getTime())) return null;
        return dt.getTime();
    }

    function incidentRowDeviceType(row) {
        if (!row) return '';
        const dt = row.device_type;
        if (dt != null && String(dt).trim() !== '') return String(dt).trim().toLowerCase();
        const camel = row.deviceType;
        if (camel != null && String(camel).trim() !== '') return String(camel).trim().toLowerCase();
        return '';
    }

    /** Same cascade mask as Grafana Live/Reporting: hide floor devices during store WAN outage. */
    function filterCascadeIncidents(rows) {
        const allRows = Array.isArray(rows) ? rows : [];
        if (!allRows.length) return allRows;

        const linkRowsByStore = Object.create(null);
        const nowMs = Date.now();
        let hasAnyLink = false;

        for (let i = 0; i < allRows.length; i++) {
            const row = allRows[i];
            if (incidentRowDeviceType(row) !== 'primary-link') continue;
            if (String(row.source_alert || '').trim() === PRIMARY_DOWN_BACKUP_UP_ALERT) continue;
            const store = String(row.store_code || '').trim().toUpperCase();
            if (!store) continue;
            const startMs = toEpochMs(row.offline_started_at);
            if (startMs === null) continue;
            let endMs;
            if (row.offline_ended_at) {
                const e = toEpochMs(row.offline_ended_at);
                if (e === null) continue;
                endMs = e + WAN_DEPENDENT_RECOVERY_GRACE_MS;
            } else {
                endMs = nowMs;
            }
            row._cascStart = startMs;
            row._cascEnd = endMs;
            const bucket = linkRowsByStore[store];
            if (bucket) bucket.push(row); else linkRowsByStore[store] = [row];
            hasAnyLink = true;
        }
        if (!hasAnyLink) return allRows;

        const out = [];
        for (let i = 0; i < allRows.length; i++) {
            const row = allRows[i];
            if (!CASCADE_DEPENDENT_TYPES.has(incidentRowDeviceType(row))) {
                out.push(row);
                continue;
            }
            const store = String(row.store_code || '').trim().toUpperCase();
            const links = linkRowsByStore[store];
            if (!links) {
                out.push(row);
                continue;
            }
            const rowStartMs = toEpochMs(row.offline_started_at);
            if (rowStartMs === null) {
                out.push(row);
                continue;
            }
            let masked = false;
            for (let j = 0; j < links.length; j++) {
                const link = links[j];
                if (rowStartMs >= link._cascStart && rowStartMs <= link._cascEnd) {
                    masked = true;
                    break;
                }
            }
            if (!masked) out.push(row);
        }
        return out;
    }

    function deviceTimelineRowKey(inc) {
        const store = normalizeStoreName(inc.store_code);
        const type = String(inc.device_type || '').trim().toLowerCase();
        const name = String(inc.device_name || '').trim().toUpperCase();
        if (type === 'price-checkers') {
            return store + '|' + type + '|' + formatDeviceTimelineSlotLabel(inc.device_name, inc.device_type).toUpperCase();
        }
        if (type === 'inside-music' || type === 'outside-music' || type === 'music') {
            return store + '|music|' + formatDeviceTimelineSlotLabel(inc.device_name, inc.device_type).toUpperCase();
        }
        return store + '|' + type + '|' + name;
    }

    const DEVICE_INCIDENT_MERGE_GAP_MINUTES = 15;

    function deviceEpisodeEndMs(inc, nowMs) {
        const now = Number.isFinite(nowMs) ? nowMs : Date.now();
        const closed = String((inc && inc.incident_status) || '').toLowerCase() === 'closed';
        if (!inc || !closed || !inc.offline_ended_at) return now;
        const end = toEpochMs(inc.offline_ended_at);
        return end != null ? end : now;
    }

    /**
     * Gap between episodes (prev end → next start) ≤ 15 minutes.
     * Uses floor on elapsed minutes so 15m15s still merges when the UI shows 18:51 → 19:06.
     */
    function deviceIncidentMergeGapAllows(endMs, startMs) {
        if (!Number.isFinite(endMs) || !Number.isFinite(startMs)) return false;
        if (startMs <= endMs) return true;
        const gapMinutes = Math.floor((startMs - endMs) / 60000);
        return gapMinutes <= DEVICE_INCIDENT_MERGE_GAP_MINUTES;
    }

    function listDeviceIncidentsSameRow(inc) {
        if (!inc) return [];
        const key = deviceTimelineRowKey(inc);
        return (window.tlState.deviceIncidentsCache || []).filter(function (row) {
            return deviceTimelineRowKey(row) === key;
        });
    }

    function clusterIncidentsByMergeGap(incidents, nowMs) {
        const now = Number.isFinite(nowMs) ? nowMs : Date.now();
        const sorted = (incidents || []).slice().sort(function (a, b) {
            return (toEpochMs(a.offline_started_at) || 0) - (toEpochMs(b.offline_started_at) || 0);
        });
        const clusters = [];
        let cur = [];
        sorted.forEach(function (inc) {
            if (!cur.length) {
                cur.push(inc);
                return;
            }
            const prev = cur[cur.length - 1];
            const prevEnd = deviceEpisodeEndMs(prev, now);
            const start = toEpochMs(inc.offline_started_at);
            if (deviceIncidentMergeGapAllows(prevEnd, start)) {
                cur.push(inc);
            } else {
                clusters.push(cur);
                cur = [inc];
            }
        });
        if (cur.length) clusters.push(cur);
        return clusters;
    }

    function findIncidentClusterForAnchor(incidents, anchorStartMs, anchorIncidentId) {
        const nowMs = Date.now();
        const clusters = clusterIncidentsByMergeGap(incidents, nowMs);
        const anchorId = anchorIncidentId != null ? String(anchorIncidentId).trim() : '';
        for (let i = 0; i < clusters.length; i++) {
            const cluster = clusters[i];
            let clusterStart = Infinity;
            let clusterEnd = -Infinity;
            for (let j = 0; j < cluster.length; j++) {
                const row = cluster[j];
                const id = String(row.incident_id || row.id || '').trim();
                if (anchorId && id === anchorId) return cluster;
                const s = toEpochMs(row.offline_started_at);
                const e = deviceEpisodeEndMs(row, nowMs);
                if (s != null) clusterStart = Math.min(clusterStart, s);
                if (e != null) clusterEnd = Math.max(clusterEnd, e);
            }
            if (Number.isFinite(anchorStartMs) && Number.isFinite(clusterStart) && Number.isFinite(clusterEnd)
                && anchorStartMs >= clusterStart && anchorStartMs <= clusterEnd) {
                return cluster;
            }
        }
        if (anchorId) {
            const hit = (incidents || []).find(function (row) {
                return String(row.incident_id || row.id || '').trim() === anchorId;
            });
            return hit ? [hit] : [];
        }
        return incidents && incidents.length ? [incidents[0]] : [];
    }

    function boundsFromIncidentCluster(cluster, segmentEndMs) {
        const nowMs = Date.now();
        let startMs = null;
        let endMs = null;
        let anyOpen = false;
        (cluster || []).forEach(function (inc) {
            const s = toEpochMs(inc.offline_started_at);
            const closed = String(inc.incident_status || '').toLowerCase() === 'closed';
            let e = inc.offline_ended_at ? toEpochMs(inc.offline_ended_at) : null;
            if (!closed) {
                anyOpen = true;
                e = nowMs;
            } else if (e == null) {
                e = nowMs;
            }
            if (s != null) startMs = startMs == null ? s : Math.min(startMs, s);
            endMs = endMs == null ? e : Math.max(endMs, e);
        });
        if (Number.isFinite(segmentEndMs) && !anyOpen) {
            endMs = endMs == null ? segmentEndMs : Math.max(endMs, segmentEndMs);
        }
        if (anyOpen) endMs = nowMs;
        return { startMs: startMs, endMs: endMs, anyOpen: anyOpen, cluster: cluster || [] };
    }

    function mergeIncidentClusterRow(cluster, nowMs) {
        const now = Number.isFinite(nowMs) ? nowMs : Date.now();
        const bounds = boundsFromIncidentCluster(cluster, null);
        const primary = cluster.slice().sort(function (a, b) {
            const aOpen = String(a.incident_status || '').toLowerCase() === 'open' ? 0 : 1;
            const bOpen = String(b.incident_status || '').toLowerCase() === 'open' ? 0 : 1;
            if (aOpen !== bOpen) return aOpen - bOpen;
            return (toEpochMs(b.offline_started_at) || 0) - (toEpochMs(a.offline_started_at) || 0);
        })[0];
        const merged = Object.assign({}, primary);
        const ids = cluster.map(function (row) {
            const rid = row.incident_id != null ? row.incident_id : row.id;
            return rid != null ? Number(rid) : null;
        }).filter(function (id) { return id != null; });
        merged.incident_id = primary.incident_id != null ? primary.incident_id : primary.id;
        merged.merged_incident_ids = ids;
        if (Number.isFinite(bounds.startMs)) {
            merged.offline_started_at = new Date(bounds.startMs).toISOString();
        }
        if (bounds.anyOpen) {
            merged.incident_status = 'open';
            merged.offline_ended_at = null;
            merged.duration_minutes = null;
        } else if (Number.isFinite(bounds.endMs)) {
            merged.incident_status = 'closed';
            merged.offline_ended_at = new Date(bounds.endMs).toISOString();
            merged.duration_minutes = Math.max(
                0,
                Math.floor((bounds.endMs - (bounds.startMs || bounds.endMs)) / 60000)
            );
        }
        for (let i = 0; i < cluster.length; i++) {
            const row = cluster[i];
            if (String(row.crm_ticket_url || '').trim()) {
                merged.crm_ticket_url = row.crm_ticket_url;
                merged.report_tag = row.report_tag;
                merged.reported_at = row.reported_at;
                if (String(row.owner_name || '').trim()) merged.owner_name = row.owner_name;
                break;
            }
        }
        return merged;
    }

    function consolidateDeviceIncidentsForCache(rows) {
        const list = Array.isArray(rows) ? rows : [];
        if (list.length < 2) return list;
        const nowMs = Date.now();
        const byKey = new Map();
        list.forEach(function (row) {
            const key = deviceTimelineRowKey(row);
            if (!byKey.has(key)) byKey.set(key, []);
            byKey.get(key).push(row);
        });
        const out = [];
        byKey.forEach(function (group) {
            const clusters = clusterIncidentsByMergeGap(group, nowMs);
            clusters.forEach(function (cluster) {
                if (cluster.length === 1) {
                    const one = Object.assign({}, cluster[0]);
                    const rid = one.incident_id != null ? one.incident_id : one.id;
                    one.merged_incident_ids = rid != null ? [Number(rid)] : [];
                    out.push(one);
                } else {
                    out.push(mergeIncidentClusterRow(cluster, nowMs));
                }
            });
        });
        out.sort(function (a, b) {
            const sa = String(a.store_code || '').localeCompare(String(b.store_code || ''), undefined, { numeric: true });
            if (sa) return sa;
            return (toEpochMs(a.offline_started_at) || 0) - (toEpochMs(b.offline_started_at) || 0);
        });
        return out;
    }

    function resolveDeviceDowntimeContext(ctx, inc, repRow) {
        const storeKey = String(ctx.storeKey || (inc && inc.store_code) || '').trim();
        const deviceName = String(ctx.deviceName || (inc && inc.device_name) || '').trim();
        const deviceType = String(ctx.deviceType || (inc && inc.device_type) || '').trim();

        const mergedIdsFromCtx = Array.isArray(ctx.mergedIncidentIds)
            ? ctx.mergedIncidentIds.map(function (id) { return String(id).trim(); }).filter(Boolean)
            : [];
        if (mergedIdsFromCtx.length > 1) {
            const cluster = mergedIdsFromCtx.map(function (id) { return findDeviceIncidentById(id); }).filter(Boolean);
            if (cluster.length) {
                const bounds = boundsFromIncidentCluster(
                    cluster,
                    Number.isFinite(ctx.endTime) ? ctx.endTime : null
                );
                const primary = cluster.slice().sort(function (a, b) {
                    const aOpen = String(a.incident_status || '').toLowerCase() === 'open' ? 0 : 1;
                    const bOpen = String(b.incident_status || '').toLowerCase() === 'open' ? 0 : 1;
                    if (aOpen !== bOpen) return aOpen - bOpen;
                    return (toEpochMs(b.offline_started_at) || 0) - (toEpochMs(a.offline_started_at) || 0);
                })[0];
                let startMs = bounds.startMs;
                let endMs = bounds.endMs;
                if (!Number.isFinite(startMs) && repRow) {
                    startMs = toEpochMs(repRow.incident_offline_started_at || repRow.offline_started_at);
                }
                if (!Number.isFinite(endMs) && repRow) {
                    endMs = toEpochMs(repRow.incident_offline_ended_at || repRow.offline_ended_at);
                }
                if (!Number.isFinite(endMs)) endMs = Date.now();
                return {
                    inc: primary,
                    cluster: cluster,
                    startMs: startMs,
                    endMs: endMs,
                    anyOpen: bounds.anyOpen
                };
            }
        }

        const seed = inc || {
            store_code: storeKey,
            device_name: deviceName,
            device_type: deviceType
        };
        const rowIncidents = listDeviceIncidentsSameRow(seed);
        const anchorStart = Number.isFinite(ctx.startTime) ? ctx.startTime : null;
        const cluster = findIncidentClusterForAnchor(
            rowIncidents,
            anchorStart,
            ctx.incidentId || (inc && (inc.incident_id || inc.id))
        );
        const bounds = boundsFromIncidentCluster(
            cluster,
            Number.isFinite(ctx.endTime) ? ctx.endTime : null
        );
        let primary = inc;
        if (cluster.length) {
            primary = cluster.slice().sort(function (a, b) {
                const aOpen = String(a.incident_status || '').toLowerCase() === 'open' ? 0 : 1;
                const bOpen = String(b.incident_status || '').toLowerCase() === 'open' ? 0 : 1;
                if (aOpen !== bOpen) return aOpen - bOpen;
                return (toEpochMs(b.offline_started_at) || 0) - (toEpochMs(a.offline_started_at) || 0);
            })[0];
        }
        let startMs = bounds.startMs;
        let endMs = bounds.endMs;
        if (!Number.isFinite(startMs) && repRow) {
            startMs = toEpochMs(repRow.incident_offline_started_at || repRow.offline_started_at);
        }
        if (!Number.isFinite(endMs) && repRow) {
            endMs = toEpochMs(repRow.incident_offline_ended_at || repRow.offline_ended_at);
        }
        if (!Number.isFinite(endMs)) endMs = Date.now();
        return {
            inc: primary,
            cluster: cluster,
            startMs: startMs,
            endMs: endMs,
            anyOpen: bounds.anyOpen
        };
    }

    function bulkTargetIncidentIds(targets) {
        const ids = [];
        (targets || []).forEach(function (t) {
            if (Array.isArray(t.incidentIds) && t.incidentIds.length) {
                t.incidentIds.forEach(function (id) {
                    if (id) ids.push(String(id));
                });
            } else if (t.incidentId != null && t.incidentId !== '') {
                ids.push(String(t.incidentId));
            }
        });
        return ids;
    }

    function collapseBulkTargetsByMergeGap(targets) {
        if (!targets || targets.length < 2) return targets || [];
        const groups = new Map();
        targets.forEach(function (t) {
            const key = deviceTimelineRowKey({
                store_code: t.storeKey,
                device_name: t.deviceName,
                device_type: t.deviceType
            });
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(t);
        });
        const out = [];
        groups.forEach(function (list) {
            list.sort(function (a, b) { return (a.startTime || 0) - (b.startTime || 0); });
            let cur = null;
            list.forEach(function (t) {
                if (!cur) {
                    cur = {
                        incidentId: t.incidentId,
                        incidentIds: [String(t.incidentId)],
                        deviceName: t.deviceName,
                        deviceType: t.deviceType,
                        storeKey: t.storeKey,
                        startTime: t.startTime,
                        endTime: t.endTime
                    };
                    return;
                }
                const prevEnd = cur.endTime != null ? cur.endTime : Date.now();
                if (deviceIncidentMergeGapAllows(prevEnd, t.startTime)) {
                    if (t.endTime == null || cur.endTime == null) cur.endTime = null;
                    else cur.endTime = Math.max(cur.endTime, t.endTime);
                    cur.incidentIds.push(String(t.incidentId));
                } else {
                    out.push(cur);
                    cur = {
                        incidentId: t.incidentId,
                        incidentIds: [String(t.incidentId)],
                        deviceName: t.deviceName,
                        deviceType: t.deviceType,
                        storeKey: t.storeKey,
                        startTime: t.startTime,
                        endTime: t.endTime
                    };
                }
            });
            if (cur) out.push(cur);
        });
        return out.sort(function (a, b) {
            const sa = String(a.storeKey).localeCompare(String(b.storeKey), undefined, { numeric: true });
            if (sa) return sa;
            return String(a.deviceName).localeCompare(String(b.deviceName));
        });
    }

    function incidentIsReported(inc) {
        if (!inc) return false;
        if (String(inc.crm_ticket_url || '').trim()) return true;
        const tag = String(inc.report_tag || '').trim().toLowerCase();
        if (!inc.reported_at || !tag) return false;
        const dt = incidentRowDeviceType(inc);
        const dn = String(inc.device_name || '').trim().toUpperCase();
        const isInternet = dt === 'primary-link' || dt === 'backup-link' || dn.endsWith('-INTERNET');
        return isInternet && (tag === 'power-outage' || tag === 'planned');
    }

    function mapDeviceIncidentVisualStatus(inc) {
        const closed = String(inc.incident_status || '').trim().toLowerCase() === 'closed';
        const reported = incidentIsReported(inc);
        if (closed) return reported ? 'up' : 'solved-unreported';
        if (reported) return 'backup';
        return 'down';
    }

    function deviceSegmentStatusLabel(cssStatus) {
        if (cssStatus === 'up') return 'Solved · reported';
        if (cssStatus === 'solved-unreported') return 'Solved · Unreported';
        if (cssStatus === 'backup') return 'Reported · Offline';
        return 'Unreported';
    }

    function routerSegmentDowntimeLabel(status) {
        if (status === 'down') return 'Internet Down';
        if (status === 'backup') return 'Primary Down';
        return '';
    }

    function isRouterDowntimeSegmentStatus(status) {
        return status === 'down' || status === 'backup';
    }

    function routerSegmentMatchesCategoryFilter(segment, filterCategory) {
        const cat = String(filterCategory || 'all').trim();
        if (!cat || cat === 'all') return true;
        const status = segment && segment.status;
        if (cat === 'down' || cat === 'Internet Down') return status === 'down';
        if (cat === 'backup' || cat === 'Primary Down') return status === 'backup';
        return true;
    }

    function collectRouterDowntimeSegmentsInRange(data) {
        const displayRange = getTimelineDisplayRange(data || getPanelData());
        const minTime = displayRange.minTime;
        const maxTime = displayRange.maxTime;
        const list = [];
        (historyTimeSeriesData || []).forEach(function (device) {
            const points = (device.dataPoints || []).slice().sort(function (a, b) {
                return a.time - b.time;
            });
            if (!points.length) return;
            const rangeEnd = Number.isFinite(maxTime) ? maxTime : points[points.length - 1].time;
            const segments = buildSegments(points, rangeEnd).filter(function (segment) {
                return isRouterDowntimeSegmentStatus(segment.status);
            });
            segments.forEach(function (segment) {
                if (!intervalsOverlap(segment.startTime, segment.endTime, minTime, maxTime)) return;
                list.push({ device: device, segment: segment });
            });
        });
        return list;
    }

    function countRouterSegmentsForCategory(categoryFilter, data) {
        let n = 0;
        collectRouterDowntimeSegmentsInRange(data).forEach(function (item) {
            if (!routerSegmentMatchesCategoryFilter(item.segment, categoryFilter)) return;
            n += 1;
        });
        return n;
    }

    function updateRouterFilterChipCounts(htmlNode, data) {
        if (getTimelineMode() !== 'stores') return;
        const catFilters = htmlNode.getElementById('timeline-router-category-filters');
        if (!catFilters) return;
        catFilters.querySelectorAll('.timeline-filter-chip[data-router-category]').forEach(function (chip) {
            const cat = chip.getAttribute('data-router-category') || 'all';
            const count = countRouterSegmentsForCategory(cat, data);
            chip.textContent = formatDeviceFilterChipLabel(getDeviceFilterChipBaseLabel(chip), count);
        });
    }

    function categoryRequiresCrmLink(category) {
        const c = String(category || '').trim();
        return c === 'Network' || c === 'Other';
    }

    function pcTicketCrmLinkIsOptional(kind, tagRaw, inputEl) {
        if (kind === 'router') {
            const category = String(tagRaw || '').trim();
            return category && !categoryRequiresCrmLink(category);
        }
        const tag = normalizeReportTag(tagRaw);
        if (!tag) return false;
        const deviceType = inputEl ? inputEl.getAttribute('data-ticket-device-type') || '' : '';
        const deviceName = inputEl ? inputEl.getAttribute('data-device-name') || '' : '';
        return internetReportTagAllowsNoTicket(tag) && isInternetIssueType(deviceType, deviceName);
    }

    function updatePcTicketCrmLinkLabel(root) {
        const block = root.getElementById('pc-ticket-link-block');
        const label = block ? block.querySelector('label[for="pc-ticket-link-input"]') : null;
        const inputEl = root.getElementById('pc-ticket-link-input');
        const tagEl = root.getElementById('pc-ticket-tag-select');
        if (!label) return;
        const kind = inputEl ? inputEl.getAttribute('data-ticket-kind') || 'device' : 'device';
        const tagRaw = tagEl ? tagEl.value : '';
        if (pcTicketCrmLinkIsOptional(kind, tagRaw, inputEl)) {
            label.textContent = 'CRM Ticket Link (OPTIONAL )';
        } else {
            label.textContent = 'CRM Ticket Link';
        }
    }

    function internetDeviceNameForStore(store) {
        const sc = formatStoreCodeFromInput(store);
        return sc ? sc + '-INTERNET' : '';
    }

    function buildRouterReportTitle(storeKey, segmentStatus) {
        const arCode = formatStoreCodeFromInput(storeKey) || String(storeKey || '').trim().toUpperCase();
        if (!arCode) return '';
        const status = segmentStatus || '';
        const downtime = routerSegmentDowntimeLabel(status);
        return { arCode: arCode, downtime: downtime, status: status };
    }

    const ROUTER_TIMELINE_CATEGORIES = ['Network', 'Power Outage', 'Planned', 'Other'];

    /** Power Outage only when every segment is Internet Down (no Primary Down in bulk). */
    function routerTimelineAllowsPowerOutageCategory(segmentStatus, bulkTargets) {
        if (Array.isArray(bulkTargets) && bulkTargets.length) {
            return bulkTargets.every(function (t) {
                return String(t.segmentStatus || '').trim().toLowerCase() === 'down';
            });
        }
        return String(segmentStatus || '').trim().toLowerCase() !== 'backup';
    }

    function routerTimelineCategoriesForContext(segmentStatus, bulkTargets) {
        if (routerTimelineAllowsPowerOutageCategory(segmentStatus, bulkTargets)) {
            return ROUTER_TIMELINE_CATEGORIES.slice();
        }
        return ROUTER_TIMELINE_CATEGORIES.filter(function (c) { return c !== 'Power Outage'; });
    }

    function sanitizeRouterCategoryForContext(category, segmentStatus, bulkTargets) {
        const cat = String(category || '').trim() || 'Network';
        const allowed = routerTimelineCategoriesForContext(segmentStatus, bulkTargets);
        if (allowed.indexOf(cat) >= 0) return cat;
        return 'Network';
    }

    const DEVICE_REPORT_TAGS = ['troubleshooting', 'partial-replacement', 'full-replacement'];
    const INTERNET_REPORT_TAGS = ['power-outage', 'network-issue', 'planned'];
    const INTERNET_REPORT_TAGS_NO_TICKET = ['power-outage', 'planned'];

    function normalizeReportTag(value) {
        return String(value || '').trim().toLowerCase();
    }

    function reportTagLabel(value, fallback) {
        const tag = normalizeReportTag(value);
        if (!tag) return fallback || '';
        return tag.split('-').map(function (p) {
            return p.charAt(0).toUpperCase() + p.slice(1);
        }).join(' ');
    }

    function isInternetIssueType(deviceType, deviceName) {
        const dt = String(deviceType || '').trim().toLowerCase();
        const dn = String(deviceName || '').trim().toUpperCase();
        return dt === 'primary-link' || dt === 'backup-link' || dn.endsWith('-INTERNET');
    }

    function internetReportTagAllowsNoTicket(tag) {
        return INTERNET_REPORT_TAGS_NO_TICKET.indexOf(normalizeReportTag(tag)) >= 0;
    }

    function allowedTagsForDevice(deviceType, deviceName) {
        return isInternetIssueType(deviceType, deviceName) ? INTERNET_REPORT_TAGS : DEVICE_REPORT_TAGS;
    }

    function formatDeviceTicketTitle(deviceName, deviceType) {
        const typeLabel = formatDeviceTimelineTypeLabel(deviceType, '');
        const slotLabel = formatDeviceTimelineSlotLabel(deviceName, deviceType);
        return (typeLabel + ' ' + slotLabel).trim() || String(deviceName || '').trim();
    }

    function formatDowntimeDateTime(date) {
        const mo = date.toLocaleString('en-US', { month: 'short' });
        const day = date.getDate();
        const year = date.getFullYear();
        const time = date.toLocaleString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        });
        return mo + ' ' + day + ', ' + year + ' at ' + time;
    }

    function reportTagToRouterCategory(tag) {
        const t = normalizeReportTag(tag);
        if (t === 'power-outage') return 'Power Outage';
        if (t === 'planned') return 'Planned';
        return 'Network';
    }

    function buildRouterReportDescription(storeKey, segmentStatus, category) {
        const parts = buildRouterReportTitle(storeKey, segmentStatus);
        const headline = parts.downtime ? parts.arCode + ' ' + parts.downtime : parts.arCode;
        return (headline + ' — ' + category).trim();
    }

    function formatDowntimeDuration(durationMs) {
        const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
        const days = Math.floor(totalSeconds / 86400);
        const hours = Math.floor((totalSeconds % 86400) / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const parts = [];
        if (days) parts.push(days + 'd');
        if (hours) parts.push(hours + 'h');
        if (minutes || !parts.length) parts.push(minutes + 'm');
        return parts.join(' ');
    }

    const CRM_TICKET_URL_PREFIX = 'https://crm.avroraro.lan/';

    function crmTicketLinkHref(url) {
        const raw = String(url || '').trim();
        if (isValidTicketUrl(raw)) return raw;
        const id = extractCrmTaskIdFromTicketUrl(raw);
        if (id) return CRM_TICKET_URL_PREFIX + 'tasks/task/view/' + id;
        return CRM_TICKET_URL_PREFIX;
    }

    /** Full CRM URL is stored in DB; links use that URL when valid. */
    function normalizeCrmTicketUrlForSave(url) {
        return String(url || '').trim();
    }

    const CRM_TICKET_URL_INVALID_MSG = 'Use a HTTPS CRM URL on ' + CRM_TICKET_URL_PREFIX;

    function isValidTicketUrl(link) {
        const raw = String(link || '').trim();
        if (!raw) return false;
        try {
            const parsed = new URL(raw);
            if (parsed.protocol !== 'https:') return false;
            if (parsed.hostname.toLowerCase() !== 'crm.avroraro.lan') return false;
            return raw.toLowerCase().startsWith(CRM_TICKET_URL_PREFIX.toLowerCase());
        } catch (_e) {
            return false;
        }
    }

    function findDeviceIncidentById(id) {
        if (!id) return null;
        return (window.tlState.deviceIncidentsCache || []).find(function (inc) {
            return String(inc.incident_id) === String(id) || String(inc.id) === String(id);
        }) || null;
    }

    function findDeviceIncidentForSegment(incidentId, deviceName, storeKey, startTime, endTime) {
        let inc = findDeviceIncidentById(incidentId);
        if (inc) return inc;
        const name = String(deviceName || '').trim().toUpperCase();
        const store = normalizeStoreName(storeKey);
        if (!name || !store) return null;
        const segStart = Number(startTime);
        const segEnd = Number(endTime);
        return (window.tlState.deviceIncidentsCache || []).find(function (row) {
            if (normalizeStoreName(row.store_code) !== store) return false;
            if (String(row.device_name || '').trim().toUpperCase() !== name) return false;
            const rowStart = toEpochMs(row.offline_started_at);
            const rowEnd = row.offline_ended_at ? toEpochMs(row.offline_ended_at) : Date.now();
            if (!Number.isFinite(rowStart) || !Number.isFinite(segStart) || !Number.isFinite(segEnd)) return false;
            return rowStart <= segEnd && rowEnd >= segStart;
        }) || null;
    }

    function deviceReportViewStatusLabel(visualStatus, inc) {
        const closed = String((inc && inc.incident_status) || '').toLowerCase() === 'closed';
        if (visualStatus === 'up' || closed) return 'Solved';
        return 'Reported';
    }

    function reportViewItemHtml(label, valueHtml, full) {
        return '<div class="report-view-item' + (full ? ' full' : '') + '">'
            + '<span>' + escapeHtml(label) + '</span>'
            + '<strong>' + valueHtml + '</strong></div>';
    }

    function reportViewFieldSlotHtml(slotId, full) {
        return '<div class="report-view-item report-view-item--field' + (full ? ' full' : '') + '">'
            + '<div class="report-view-field-value" id="' + escapeAttr(slotId) + '"></div></div>';
    }

    function getTicketFormHome(root) {
        return root.getElementById('ticket-form-body');
    }

    function restoreTicketFormControlsToPcTicket(root) {
        const home = getTicketFormHome(root);
        if (!home) return;
        const bulk = root.getElementById('pc-ticket-bulk-summary');
        const link = root.getElementById('pc-ticket-link-block');
        const tagLabel = root.getElementById('pc-ticket-tag-label');
        const tagStack = root.querySelector('.pc-ticket-tag-stack');
        const footer = root.querySelector('.pc-ticket-footer');
        const actionsHost = root.getElementById('device-ticket-actions-host');
        if (bulk && bulk.parentElement !== home) {
            home.insertBefore(bulk, home.firstChild);
        }
        if (link && link.parentElement !== home) {
            home.appendChild(link);
        }
        if (tagLabel) {
            tagLabel.classList.remove('report-view-field-label');
            tagLabel.textContent = 'Tag';
            if (tagStack && tagLabel.parentElement !== tagStack) {
                tagStack.insertBefore(tagLabel, tagStack.firstChild);
            }
        }
        if (tagStack && tagStack.parentElement !== home) {
            home.appendChild(tagStack);
        }
        if (footer && footer.parentElement !== home) {
            home.appendChild(footer);
        }
        setReportViewTagSelectMode(root, false);
        if (actionsHost) {
            actionsHost.hidden = true;
            actionsHost.innerHTML = '';
        }
    }

    function setReportViewTagSelectMode(root, enabled) {
        const picker = root.getElementById('pc-ticket-tag-picker');
        const tagEl = root.getElementById('pc-ticket-tag-select');
        const tagStack = root.querySelector('.pc-ticket-tag-stack');
        if (!tagEl) return;
        if (enabled) {
            if (tagStack) tagStack.classList.add('report-view-tag-field');
            if (picker) {
                picker.hidden = true;
                picker.setAttribute('aria-hidden', 'true');
            }
            tagEl.classList.remove('pc-ticket-tag-select-sr');
            tagEl.classList.add('pc-ticket-input', 'report-view-tag-select');
            tagEl.tabIndex = 0;
            closePcTicketTagMenu(root);
        } else {
            if (tagStack) tagStack.classList.remove('report-view-tag-field');
            if (picker) {
                picker.hidden = false;
                picker.removeAttribute('aria-hidden');
            }
            tagEl.classList.add('pc-ticket-tag-select-sr');
            tagEl.classList.remove('pc-ticket-input', 'report-view-tag-select');
            tagEl.tabIndex = -1;
        }
    }

    function mountDeviceTicketFormFields(root) {
        const crmSlot = root.getElementById('device-ticket-crm-slot');
        const tagSlot = root.getElementById('device-ticket-tag-slot');
        const actionsHost = root.getElementById('device-ticket-actions-host');
        const link = root.getElementById('pc-ticket-link-block');
        const tagLabel = root.getElementById('pc-ticket-tag-label');
        const tagStack = root.querySelector('.pc-ticket-tag-stack');
        const footer = root.querySelector('.pc-ticket-footer');
        if (crmSlot && link) crmSlot.appendChild(link);
        if (tagSlot && tagStack) {
            if (tagLabel) {
                tagLabel.classList.add('report-view-field-label');
                if (tagLabel.parentElement !== tagStack) {
                    tagStack.insertBefore(tagLabel, tagStack.firstChild);
                }
            }
            tagSlot.appendChild(tagStack);
        }
        if (actionsHost && footer) {
            actionsHost.hidden = false;
            actionsHost.appendChild(footer);
        }
        setReportViewTagSelectMode(root, false);
    }

    function closeDeviceTicketFormState(root) {
        restoreTicketFormControlsToPcTicket(root);
        window.tlState.reportViewMode = '';
        closePcTicketTagMenu(root);
        editingReportId = null;
        draftTimelineStartMs = null;
        draftTimelineEndMs = null;
        const inputEl = root.getElementById('pc-ticket-link-input');
        if (inputEl) {
            inputEl.removeAttribute('data-bulk-mode');
            inputEl.removeAttribute('data-bulk-incident-ids');
            inputEl.removeAttribute('data-bulk-router-keys');
        }
        const bulkSummaryEl = root.getElementById('pc-ticket-bulk-summary');
        if (bulkSummaryEl) {
            bulkSummaryEl.hidden = true;
            bulkSummaryEl.style.display = 'none';
            bulkSummaryEl.innerHTML = '';
        }
        const modal = root.getElementById('report-view-modal');
        if (modal) {
            modal.classList.remove('show');
            modal.setAttribute('aria-hidden', 'true');
        }
        const view = root.getElementById('report-view');
        if (view) view.innerHTML = '';
    }

    function openDeviceTicketInReportView(root, ctx, data) {
        const modal = root.getElementById('report-view-modal');
        const view = root.getElementById('report-view');
        const list = root.getElementById('report-list');
        const title = root.getElementById('report-view-title');
        const inputEl = root.getElementById('pc-ticket-link-input');
        const tagEl = root.getElementById('pc-ticket-tag-select');
        const pickerEl = root.getElementById('pc-ticket-tag-picker');
        const bulkSummaryEl = root.getElementById('pc-ticket-bulk-summary');
        const tagLabel = root.getElementById('pc-ticket-tag-label');
        if (!modal || !view || !inputEl || !tagEl) return;

        restoreTicketFormControlsToPcTicket(root);
        window.tlState.reportViewMode = 'device-ticket';
        if (tagLabel) tagLabel.textContent = 'Tag';

        const bulkTargets = Array.isArray(ctx.bulkTargets) ? ctx.bulkTargets : null;
        if (bulkTargets && bulkTargets.length > 1) {
            if (title) title.textContent = 'Multiple Report (' + bulkTargets.length + ')';
            if (list) list.classList.remove('show');
            if (bulkSummaryEl) {
                bulkSummaryEl.hidden = false;
                bulkSummaryEl.style.display = '';
                bulkSummaryEl.innerHTML = bulkTargets.map(renderPcTicketBulkTargetHtml).join('');
                const card = modal.querySelector('.report-modal-card');
                if (card && bulkSummaryEl.parentElement !== card) {
                    card.insertBefore(bulkSummaryEl, view);
                }
            }
            view.style.display = 'grid';
            view.innerHTML = reportViewFieldSlotHtml('device-ticket-crm-slot', true)
                + reportViewFieldSlotHtml('device-ticket-tag-slot', true);
            editingReportId = null;
            draftTimelineStartMs = null;
            draftTimelineEndMs = null;
            inputEl.value = '';
            inputEl.setAttribute('data-ticket-kind', 'device');
            inputEl.setAttribute('data-bulk-mode', '1');
            inputEl.removeAttribute('data-device-name');
            inputEl.removeAttribute('data-ticket-device-type');
            inputEl.removeAttribute('data-store-code');
            inputEl.removeAttribute('data-segment-status');
            inputEl.removeAttribute('data-bulk-router-keys');
            const incidentIds = bulkTargetIncidentIds(bulkTargets);
            inputEl.setAttribute('data-bulk-incident-ids', incidentIds.join(','));
            const bulkTags = bulkReportTagOptions(bulkTargets);
            tagEl.innerHTML = '<option value="">Select tag</option>'
                + bulkTags.map(function (t) {
                    return '<option value="' + escapeAttr(normalizeReportTag(t)) + '">'
                        + escapeHtml(reportTagLabel(t, t)) + '</option>';
                }).join('');
            tagEl.value = '';
            rebuildPcTicketTagMenu(root, bulkTags, false);
            updatePcTicketTagTriggerText(root);
            updatePcTicketCrmLinkLabel(root);
            const trigger = root.getElementById('pc-ticket-tag-trigger');
            if (trigger) trigger.disabled = !canManageReports(grafanaUserLogin);
            inputEl.disabled = !canManageReports(grafanaUserLogin);
            mountDeviceTicketFormFields(root);
            updatePcTicketSaveButtonState(root);
            closePcTicketTagMenu(root);
            modal.classList.add('show');
            modal.setAttribute('aria-hidden', 'false');
            setTimeout(function () { inputEl.focus(); }, 50);
            return;
        }

        if (bulkSummaryEl) {
            bulkSummaryEl.hidden = true;
            bulkSummaryEl.style.display = 'none';
            bulkSummaryEl.innerHTML = '';
        }

        const segmentStatus = String(ctx.segmentStatus || ctx.status || '').trim();
        const startTime = Number(ctx.startTime);
        const endTime = Number(ctx.endTime);
        let storeKey = String(ctx.storeKey || '').trim();
        let deviceName = String(ctx.deviceName || '').trim();
        let deviceType = String(ctx.deviceType || '').trim();
        let inc = findDeviceIncidentById(ctx.incidentId);
        const repRow = ctx.reportingRow || null;
        const downtimeCtx = resolveDeviceDowntimeContext(ctx, inc, repRow);
        inc = downtimeCtx.inc || inc;

        let currentLink = String((inc && inc.crm_ticket_url) || (repRow && repRow.ticket_url) || '').trim();
        let currentTagValue = normalizeReportTag((inc && inc.report_tag) || (repRow && repRow.report_tag));

        const isReported = !!(inc && incidentIsReported(inc)) || !!repRow || ctx.section === 'Reported';
        const incidentClosed = !downtimeCtx.anyOpen && (
            String((inc && inc.incident_status) || (repRow && repRow.incident_status) || '').toLowerCase() === 'closed'
            || ctx.section === 'Solved'
        );

        let startMs = downtimeCtx.startMs;
        let endMs = downtimeCtx.endMs;
        if (!Number.isFinite(startMs) && Number.isFinite(startTime)) startMs = startTime;
        if (!Number.isFinite(endMs) && Number.isFinite(endTime)) endMs = endTime;
        if (!Number.isFinite(endMs)) endMs = Date.now();

        const deviceLabel = formatDeviceTicketTitle(deviceName, deviceType);
        let statusLabel = deviceReportViewStatusLabel(segmentStatus, inc);
        if (!isReported && statusLabel === 'Reported') statusLabel = 'Unreported';

        const startLabel = Number.isFinite(startMs) ? formatDowntimeDateTime(new Date(startMs)) : '—';
        const endLabel = !incidentClosed
            ? 'Unresolved'
            : (Number.isFinite(endMs) ? formatDowntimeDateTime(new Date(endMs)) : '—');
        const durationLabel = Number.isFinite(startMs) && Number.isFinite(endMs)
            ? formatDowntimeDuration(Math.max(0, endMs - startMs))
            : '—';
        if (title) {
            title.textContent = isReported ? 'Edit Device Report' : 'Device Report';
        }
        if (list) list.classList.remove('show');
        view.style.display = 'grid';

        let viewHtml = reportViewItemHtml('Store', escapeHtml(getLocationNumber(storeKey)))
            + reportViewItemHtml('Device', escapeHtml(deviceLabel))
            + reportViewItemHtml('Status', escapeHtml(statusLabel));

        if (isReported) {
            const ownerFromRecord = String((inc && inc.owner_name) || (repRow && repRow.owner_name) || '').trim();
            const ownerLabel = ownerFromRecord
                ? formatOwnerDisplayName(ownerFromRecord)
                : '—';
            viewHtml += reportViewItemHtml('Owner', escapeHtml(ownerLabel));
        }

        viewHtml += reportViewItemHtml('Start Downtime', escapeHtml(startLabel))
            + reportViewItemHtml('End Downtime', escapeHtml(endLabel))
            + reportViewItemHtml('Duration', escapeHtml(durationLabel))
            + reportViewFieldSlotHtml('device-ticket-crm-slot', true)
            + reportViewFieldSlotHtml('device-ticket-tag-slot', true);
        view.innerHTML = viewHtml;

        editingReportId = null;
        draftTimelineStartMs = Number.isFinite(startMs) ? startMs : null;
        draftTimelineEndMs = Number.isFinite(endMs) ? endMs : null;

        inputEl.value = currentLink;
        inputEl.setAttribute('data-ticket-kind', 'device');
        inputEl.setAttribute('data-device-name', deviceName);
        inputEl.setAttribute('data-ticket-device-type', deviceType);
        inputEl.setAttribute('data-store-code', storeKey);
        inputEl.setAttribute('data-segment-status', segmentStatus);
        inputEl.removeAttribute('data-bulk-mode');
        inputEl.removeAttribute('data-bulk-incident-ids');
        inputEl.removeAttribute('data-bulk-router-keys');

        const tags = allowedTagsForDevice(deviceType, deviceName);
        tagEl.innerHTML = '<option value="">Select tag</option>'
            + tags.map(function (t) {
                const val = normalizeReportTag(t);
                return '<option value="' + escapeAttr(val) + '">' + escapeHtml(reportTagLabel(t, t)) + '</option>';
            }).join('');
        tagEl.value = normalizeReportTag(currentTagValue);
        rebuildPcTicketTagMenu(root, tags, false);
        updatePcTicketTagTriggerText(root);
        updatePcTicketCrmLinkLabel(root);
        inputEl.disabled = !canManageReports(grafanaUserLogin);
        const trigger = root.getElementById('pc-ticket-tag-trigger');
        if (trigger) trigger.disabled = !canManageReports(grafanaUserLogin);

        mountDeviceTicketFormFields(root);
        updatePcTicketSaveButtonState(root);
        closePcTicketTagMenu(root);

        modal.classList.add('show');
        modal.setAttribute('aria-hidden', 'false');
        setTimeout(function () { inputEl.focus(); }, 50);
    }

    function openRouterTicketInReportView(root, ctx, data) {
        const modal = root.getElementById('report-view-modal');
        const view = root.getElementById('report-view');
        const list = root.getElementById('report-list');
        const title = root.getElementById('report-view-title');
        const inputEl = root.getElementById('pc-ticket-link-input');
        const tagEl = root.getElementById('pc-ticket-tag-select');
        const pickerEl = root.getElementById('pc-ticket-tag-picker');
        const bulkSummaryEl = root.getElementById('pc-ticket-bulk-summary');
        const tagLabel = root.getElementById('pc-ticket-tag-label');
        if (!modal || !view || !inputEl || !tagEl) return;

        restoreTicketFormControlsToPcTicket(root);
        window.tlState.reportViewMode = 'device-ticket';
        if (tagLabel) tagLabel.textContent = 'Category';

        const bulkTargets = Array.isArray(ctx.bulkTargets) ? ctx.bulkTargets : null;
        if (bulkTargets && bulkTargets.length > 1) {
            if (title) title.textContent = 'Multiple Router Report (' + bulkTargets.length + ')';
            if (list) list.classList.remove('show');
            if (bulkSummaryEl) {
                bulkSummaryEl.hidden = false;
                bulkSummaryEl.style.display = '';
                bulkSummaryEl.innerHTML = bulkTargets.map(renderPcTicketBulkTargetHtml).join('');
                const card = modal.querySelector('.report-modal-card');
                if (card && bulkSummaryEl.parentElement !== card) {
                    card.insertBefore(bulkSummaryEl, view);
                }
            }
            view.style.display = 'grid';
            view.innerHTML = reportViewFieldSlotHtml('device-ticket-crm-slot', true)
                + reportViewFieldSlotHtml('device-ticket-tag-slot', true);
            editingReportId = null;
            draftTimelineStartMs = null;
            draftTimelineEndMs = null;
            inputEl.value = '';
            inputEl.setAttribute('data-ticket-kind', 'router');
            inputEl.setAttribute('data-bulk-mode', '1');
            inputEl.removeAttribute('data-device-name');
            inputEl.removeAttribute('data-ticket-device-type');
            inputEl.removeAttribute('data-store-code');
            inputEl.removeAttribute('data-segment-status');
            inputEl.removeAttribute('data-bulk-incident-ids');
            const routerKeys = bulkTargets.map(function (t) {
                return routerBulkSegmentKey(t.storeKey, t.startTime, t.endTime, t.segmentStatus);
            });
            inputEl.setAttribute('data-bulk-router-keys', routerKeys.join(';;'));
            const bulkCategories = routerTimelineCategoriesForContext('', bulkTargets);
            tagEl.innerHTML = '<option value="">Select category</option>'
                + bulkCategories.map(function (cat) {
                    return '<option value="' + escapeAttr(cat) + '">' + escapeHtml(cat) + '</option>';
                }).join('');
            tagEl.value = '';
            rebuildPcTicketTagMenu(root, bulkCategories, true);
            updatePcTicketTagTriggerText(root);
            updatePcTicketCrmLinkLabel(root);
            const trigger = root.getElementById('pc-ticket-tag-trigger');
            if (trigger) trigger.disabled = !canManageReports(grafanaUserLogin);
            inputEl.disabled = !canManageReports(grafanaUserLogin);
            mountDeviceTicketFormFields(root);
            updatePcTicketSaveButtonState(root);
            closePcTicketTagMenu(root);
            modal.classList.add('show');
            modal.setAttribute('aria-hidden', 'false');
            setTimeout(function () { inputEl.focus(); }, 50);
            return;
        }

        if (bulkSummaryEl) {
            bulkSummaryEl.hidden = true;
            bulkSummaryEl.style.display = 'none';
            bulkSummaryEl.innerHTML = '';
        }

        const report = ctx.report || null;
        let segmentStatus = String(ctx.segmentStatus || ctx.status || '').trim();
        const startTime = Number(ctx.startTime);
        const endTime = Number(ctx.endTime);
        const storeKey = String(ctx.storeKey || (report && report.store) || '').trim();
        const deviceName = internetDeviceNameForStore(storeKey);
        let inc = findDeviceIncidentById(ctx.incidentId || (report && report.id));
        if (!inc && report && report.id) inc = findDeviceIncidentById(report.id);

        let currentLink = String(
            (inc && inc.crm_ticket_url)
            || (report && (report.crm_ticket_url || report.ticket_url))
            || ''
        ).trim();
        let currentTagValue = report
            ? String(report.deviceType || report.device || 'Network').trim()
            : (reportTagToRouterCategory(inc && inc.report_tag) || 'Network');

        const isReported = !!(report || incidentIsReported(inc));
        if (report && !canModifyReport(report)) {
            openReportView(report);
            return;
        }
        const segmentResolved = routerTimelineSegmentResolved(startTime, endTime)
            || !!(report && report.resolved);
        const titleParts = buildRouterReportTitle(storeKey, segmentStatus);
        const downtimeLabel = titleParts.downtime || routerSegmentDowntimeLabel(segmentStatus) || '—';

        let startMs = Number.isFinite(startTime) ? startTime
            : (report && Date.parse(report.timelineStart)) || (inc ? toEpochMs(inc.offline_started_at) : null);
        let endMs = Number.isFinite(endTime) ? endTime
            : (report && Date.parse(report.timelineEnd)) || (inc && inc.offline_ended_at ? toEpochMs(inc.offline_ended_at) : null);
        if (!Number.isFinite(endMs)) endMs = Date.now();

        const inferredStatus = inferRouterDowntimeStatusForWindow(storeKey, startMs, endMs);
        if (inferredStatus) segmentStatus = inferredStatus;

        const startLabel = Number.isFinite(startMs) ? formatDowntimeDateTime(new Date(startMs)) : '—';
        const endLabel = !segmentResolved
            ? 'Unresolved'
            : (Number.isFinite(endMs) ? formatDowntimeDateTime(new Date(endMs)) : '—');
        const durationLabel = Number.isFinite(startMs) && Number.isFinite(endMs)
            ? formatDowntimeDuration(Math.max(0, endMs - startMs))
            : '—';

        if (title) {
            title.textContent = isReported ? 'Edit Router Report' : 'Router Report';
        }
        if (list) list.classList.remove('show');
        view.style.display = 'grid';

        let viewHtml = reportViewItemHtml('Store', escapeHtml(getLocationNumber(storeKey)))
            + reportViewItemHtml('Status', escapeHtml(downtimeLabel))
            + reportViewItemHtml('Start Downtime', escapeHtml(startLabel))
            + reportViewItemHtml('End Downtime', escapeHtml(endLabel))
            + reportViewItemHtml('Duration', escapeHtml(durationLabel))
            + reportViewFieldSlotHtml('device-ticket-crm-slot', true)
            + reportViewFieldSlotHtml('device-ticket-tag-slot', true);
        view.innerHTML = viewHtml;

        editingReportId = report ? report.id : null;
        draftTimelineStartMs = Number.isFinite(startMs) ? startMs : null;
        draftTimelineEndMs = Number.isFinite(endMs) ? endMs : null;

        inputEl.value = currentLink;
        inputEl.setAttribute('data-ticket-kind', 'router');
        inputEl.setAttribute('data-device-name', deviceName);
        inputEl.setAttribute('data-ticket-device-type', 'primary-link');
        inputEl.setAttribute('data-store-code', storeKey);
        inputEl.setAttribute('data-segment-status', segmentStatus);
        inputEl.setAttribute('data-timestamp-ms', String(
            ctx.timestampMs || (report && Date.parse(report.timestamp)) || Date.now()
        ));
        inputEl.removeAttribute('data-bulk-mode');
        inputEl.removeAttribute('data-bulk-incident-ids');
        inputEl.removeAttribute('data-bulk-router-keys');

        const routerCategories = routerTimelineCategoriesForContext(segmentStatus, null);
        currentTagValue = sanitizeRouterCategoryForContext(currentTagValue, segmentStatus, null);
        tagEl.innerHTML = '<option value="">Select category</option>'
            + routerCategories.map(function (cat) {
                return '<option value="' + escapeAttr(cat) + '">' + escapeHtml(cat) + '</option>';
            }).join('');
        tagEl.value = currentTagValue;
        rebuildPcTicketTagMenu(root, routerCategories, true);
        updatePcTicketTagTriggerText(root);
        updatePcTicketCrmLinkLabel(root);
        inputEl.disabled = !canManageReports(grafanaUserLogin);
        const trigger = root.getElementById('pc-ticket-tag-trigger');
        if (trigger) trigger.disabled = !canManageReports(grafanaUserLogin);

        mountDeviceTicketFormFields(root);
        updatePcTicketSaveButtonState(root);
        closePcTicketTagMenu(root);

        modal.classList.add('show');
        modal.setAttribute('aria-hidden', 'false');

        function finishRouterTicketModalOpen() {
            updatePcTicketSaveButtonState(root);
            setTimeout(function () { inputEl.focus(); }, 50);
        }

        if (!currentLink && deviceName) {
            fetchCrmTicketUrlForDevice(deviceName).then(function (url) {
                if (url && modal.classList.contains('show')) {
                    inputEl.value = url;
                    updatePcTicketSaveButtonState(root);
                }
                finishRouterTicketModalOpen();
            }).catch(function () {
                finishRouterTicketModalOpen();
            });
        } else {
            finishRouterTicketModalOpen();
        }
    }

    function priceCheckerTicketAlias(deviceName) {
        const m = String(deviceName || '').trim().match(/^(AR\d+)-(P|PC)(\d+)$/i);
        if (!m) return null;
        const store = m[1].toUpperCase();
        const num = m[3];
        return store + '-' + (m[2].toUpperCase() === 'P' ? 'PC' : 'P') + num;
    }

    async function fetchDeviceTicketOwner(deviceName) {
        const names = [];
        const primary = String(deviceName || '').trim();
        if (primary) names.push(primary);
        const alias = priceCheckerTicketAlias(primary);
        if (alias && names.indexOf(alias) === -1) names.push(alias);
        for (let i = 0; i < names.length; i++) {
            try {
                const payload = await apiJson('GET', '/tickets/' + encodeURIComponent(names[i]));
                const owner = String(payload && payload.ticket && payload.ticket.owner_name || '').trim();
                if (owner) return owner;
            } catch (_e) { /* ignore */ }
        }
        return '';
    }

    async function fetchCrmTicketUrlForDevice(deviceName) {
        const names = [];
        const primary = String(deviceName || '').trim();
        if (primary) names.push(primary);
        const alias = priceCheckerTicketAlias(primary);
        if (alias && names.indexOf(alias) === -1) names.push(alias);
        for (let i = 0; i < names.length; i++) {
            try {
                const payload = await apiJson('GET', '/tickets/' + encodeURIComponent(names[i]));
                const url = String(payload && payload.ticket && payload.ticket.ticket_url || '').trim();
                if (url) return url;
            } catch (_e) { /* ignore */ }
        }
        return '';
    }

    function capitalizeLabelPart(part) {
        const p = String(part || '').trim();
        if (!p) return '';
        return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
    }

    function slugToDisplayName(slug) {
        return String(slug || '')
            .trim()
            .split(/[-_.]+/)
            .filter(Boolean)
            .map(capitalizeLabelPart)
            .join(' ');
    }

    function formatReporterDisplayName(value, loginHint) {
        const raw = String(value || '').trim();
        if (!raw) return 'Unknown User';
        if (/\s/.test(raw) && raw.indexOf('@') === -1) return raw;

        const displayName = normalizeUsername(grafanaDisplayName);
        const matchesCurrentUser = function (candidate) {
            const c = String(candidate || '').trim();
            if (!c) return false;
            if (grafanaUserLogin && loginIdentitiesMatch(c, grafanaUserLogin)) return true;
            if (loginHint && loginIdentitiesMatch(c, loginHint)) return true;
            return loginIdentitiesMatch(c, raw);
        };

        if (displayName && displayName !== 'Unknown User' && matchesCurrentUser(raw)) {
            return displayName;
        }

        if (raw.indexOf('@') !== -1) {
            const local = raw.split('@')[0].trim();
            return slugToDisplayName(local.replace(/\./g, '-'));
        }

        if (looksLikeLoginSlug(raw)) {
            if (/[-_.]/.test(raw)) return slugToDisplayName(raw);
            return capitalizeLabelPart(raw);
        }

        return raw;
    }

    function formatOwnerDisplayName(owner) {
        const label = formatReporterDisplayName(owner, '');
        return label === 'Unknown User' ? '—' : label;
    }

    function reportUserLabel(report) {
        if (!report) return 'Unknown User';
        return formatReporterDisplayName(
            report.user || report.reporter || '',
            report.userLogin || report.reporter_login || report.reporterLogin || ''
        );
    }

    function ownerIdentityKeys(value) {
        const keys = new Set();
        const raw = String(value || '').trim();
        if (!raw) return keys;
        const login = normalizeAccessUsername(raw);
        const display = normalizeUsername(raw);
        if (login) keys.add(login);
        if (display) keys.add(display);
        const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (compact) keys.add(compact);
        const local = raw.indexOf('@') > 0 ? raw.slice(0, raw.indexOf('@')).trim() : raw;
        local.toLowerCase().split(/[.\s_-]+/).filter(Boolean).forEach(function (part) {
            keys.add(part);
        });
        return keys;
    }

    function isCurrentUserDeviceReportOwner(ownerName) {
        const ownerKeys = ownerIdentityKeys(ownerName);
        if (!ownerKeys.size) return false;
        const myKeys = new Set();
        ownerIdentityKeys(grafanaUserLogin).forEach(function (k) { myKeys.add(k); });
        ownerIdentityKeys(grafanaDisplayName).forEach(function (k) { myKeys.add(k); });
        ownerIdentityKeys(getReporterDisplayName()).forEach(function (k) { myKeys.add(k); });
        for (const k of ownerKeys) {
            if (myKeys.has(k)) return true;
        }
        return false;
    }

    async function openDeviceReportView(htmlNode, inc, visualStatus, data, repRow) {
        if (window.tlState.reportViewMode === 'device-ticket') {
            restoreTicketFormControlsToPcTicket(toastRoot);
        }
        const modal = toastRoot.getElementById('report-view-modal');
        const view = toastRoot.getElementById('report-view');
        const list = toastRoot.getElementById('report-list');
        const title = toastRoot.getElementById('report-view-title');
        if (!modal || !view) return;

        const row = repRow || {};
        const storeCode = String((inc && inc.store_code) || row.store_code || '').trim();
        const deviceName = String((inc && inc.device_name) || row.device_name || '').trim();
        const deviceType = String((inc && inc.device_type) || row.device_type || '').trim();
        let owner = String((inc && inc.owner_name) || row.owner_name || '').trim();
        if (!owner && deviceName) {
            owner = await fetchDeviceTicketOwner(deviceName);
        }
        const ownerLabel = formatOwnerDisplayName(owner);
        const tagRaw = String((inc && inc.report_tag) || row.report_tag || '').trim();
        const tagLabel = tagRaw ? reportTagLabel(tagRaw, tagRaw) : '—';
        const ticketUrl = String((inc && inc.crm_ticket_url) || row.ticket_url || '').trim();
        const statusLabel = deviceReportViewStatusLabel(visualStatus, inc);
        const deviceLabel = formatDeviceTicketTitle(deviceName, deviceType);
        const downtimeCtx = resolveDeviceDowntimeContext({
            storeKey: storeCode,
            deviceName: deviceName,
            deviceType: deviceType,
            incidentId: (inc && (inc.incident_id || inc.id)) || row.incident_id,
            startTime: toEpochMs(
                (inc && inc.offline_started_at)
                || row.incident_offline_started_at
                || row.offline_started_at
            )
        }, inc, row);
        const startMs = downtimeCtx.startMs;
        const endMs = downtimeCtx.anyOpen ? null : downtimeCtx.endMs;
        const reportedMs = toEpochMs((inc && inc.reported_at) || row.created_at || row.incident_reported_at);
        const startLabel = Number.isFinite(startMs) ? formatDowntimeDateTime(new Date(startMs)) : '—';
        const endLabel = downtimeCtx.anyOpen || !Number.isFinite(endMs)
            ? 'Unresolved'
            : formatDowntimeDateTime(new Date(endMs));
        let durationLabel = '—';
        if (Number.isFinite(startMs)) {
            const endForDur = Number.isFinite(endMs) ? endMs : Date.now();
            durationLabel = formatDowntimeDuration(Math.max(0, endForDur - startMs));
        }
        const reportedLabel = reportedMs ? formatDowntimeDateTime(new Date(reportedMs)) : '—';
        const isReported = !!(ticketUrl || (tagRaw && reportedMs));
        const canOwnerDelete = isReported && isCurrentUserDeviceReportOwner(owner);
        const canOwnerEdit = canOwnerDelete;
        const ticketId = extractCrmTaskIdFromTicketUrl(ticketUrl);
        const crmBlock = ticketUrl
            ? '<div class="report-view-item full">'
                + '<span>CRM Ticket</span>'
                + '<strong><a class="incident-crm-link device-report-ticket-link" href="' + escapeAttr(crmTicketLinkHref(ticketUrl)) + '" target="_blank" rel="noopener noreferrer">'
                + escapeHtml(ticketId || 'CRM Link') + '</a></strong>'
                + '</div>'
            : '';

        window.tlState.reportViewMode = 'device-view';
        if (title) title.textContent = 'Device Report Details';
        if (list) list.classList.remove('show');
        view.style.display = 'grid';

        view.innerHTML = ''
            + '<div class="report-view-item"><span>Store</span><strong>' + escapeHtml(getLocationNumber(storeCode)) + '</strong></div>'
            + '<div class="report-view-item"><span>Device</span><strong>' + escapeHtml(deviceLabel) + '</strong></div>'
            + '<div class="report-view-item"><span>Status</span><strong>' + escapeHtml(statusLabel) + '</strong></div>'
            + '<div class="report-view-item"><span>Tag</span><strong>' + escapeHtml(tagLabel) + '</strong></div>'
            + '<div class="report-view-item"><span>Owner</span><strong>' + escapeHtml(ownerLabel) + '</strong></div>'
            + '<div class="report-view-item full"><span>Reported At</span><strong>' + escapeHtml(reportedLabel) + '</strong></div>'
            + '<div class="report-view-item"><span>Start Downtime</span><strong>' + escapeHtml(startLabel) + '</strong></div>'
            + '<div class="report-view-item"><span>End Downtime</span><strong>' + escapeHtml(endLabel) + '</strong></div>'
            + '<div class="report-view-item"><span>Duration</span><strong>' + escapeHtml(durationLabel) + '</strong></div>'
            + crmBlock
            + '<div class="report-view-actions">'
            + (canOwnerEdit
                ? '<button type="button" class="btn ghost compact" id="device-report-edit-btn">Edit Report</button>'
                : '')
            + (canOwnerDelete
                ? '<button type="button" class="btn ghost compact danger" id="device-report-delete-btn">Delete Report</button>'
                : '')
            + '</div>';

        const editBtn = toastRoot.getElementById('device-report-edit-btn');
        if (editBtn) {
            editBtn.onclick = function () {
                closeReportView();
                openPcTicketModal(htmlNode, {
                    kind: 'device',
                    deviceName: deviceName,
                    deviceType: deviceType,
                    storeKey: storeCode,
                    startTime: startMs,
                    endTime: endMs,
                    status: downtimeCtx.anyOpen ? 'down' : (statusLabel === 'Solved' ? 'up' : 'backup'),
                    incidentId: (downtimeCtx.inc && (downtimeCtx.inc.incident_id || downtimeCtx.inc.id))
                        || (inc && (inc.incident_id || inc.id))
                        || row.incident_id,
                    section: statusLabel,
                    reportingRow: repRow || row
                }, data);
            };
        }

        const deleteBtn = toastRoot.getElementById('device-report-delete-btn');
        if (deleteBtn) {
            deleteBtn.onclick = async function () {
                if (!isCurrentUserDeviceReportOwner(owner)) {
                    showToast('You can delete only your own reports', 'warning');
                    return;
                }
                if (!deviceName) {
                    showToast('Device name is missing', 'warning');
                    return;
                }
                const ok = await openConfirmModal(
                    'Delete this CRM report for ' + deviceLabel + '? The incident may remain in the timeline as unreported.'
                );
                if (!ok) return;
                deleteBtn.disabled = true;
                try {
                    await deleteDeviceTicket(deviceName);
                    showToast('Report deleted', 'success');
                    closeReportView();
                    await syncDeviceIncidents(true, data);
                    await syncDeviceReportingLists(true, data);
                    refreshAllViews(htmlNode, data);
                } catch (err) {
                    console.error('Delete device report failed:', err);
                    showToast('Failed to delete report', 'error');
                } finally {
                    deleteBtn.disabled = false;
                }
            };
        }

        modal.classList.add('show');
        modal.setAttribute('aria-hidden', 'false');
    }

    function findReportingRow(incidentId, deviceName, section) {
        const pool = section === 'Solved'
            ? (window.tlState.deviceSolvedCache || [])
            : (window.tlState.deviceReportedCache || []);
        const idStr = String(incidentId || '').trim();
        const name = String(deviceName || '').trim();
        return pool.find(function (r) {
            if (idStr && r.incident_id != null && String(r.incident_id) === idStr) return true;
            return name && String(r.device_name || '').trim() === name;
        }) || null;
    }

    function closePcTicketTagMenu(root) {
        const menu = root.getElementById('pc-ticket-tag-menu');
        const trigger = root.getElementById('pc-ticket-tag-trigger');
        if (menu) menu.hidden = true;
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
    }

    function openPcTicketTagMenu(root) {
        const menu = root.getElementById('pc-ticket-tag-menu');
        const trigger = root.getElementById('pc-ticket-tag-trigger');
        if (menu) menu.hidden = false;
        if (trigger) trigger.setAttribute('aria-expanded', 'true');
    }

    function updatePcTicketTagTriggerText(root) {
        const tagEl = root.getElementById('pc-ticket-tag-select');
        const textEl = root.getElementById('pc-ticket-tag-trigger-text');
        const inputEl = root.getElementById('pc-ticket-link-input');
        if (!tagEl || !textEl) return;
        const kind = inputEl ? inputEl.getAttribute('data-ticket-kind') : 'device';
        const raw = String(tagEl.value || '').trim();
        const trigger = root.getElementById('pc-ticket-tag-trigger');
        if (raw) {
            textEl.textContent = kind === 'router' ? raw : reportTagLabel(raw, raw);
            textEl.classList.remove('is-placeholder');
            if (trigger) trigger.classList.add('has-value');
        } else {
            textEl.textContent = 'Select tag';
            textEl.classList.add('is-placeholder');
            if (trigger) trigger.classList.remove('has-value');
        }
    }

    function rebuildPcTicketTagMenu(root, tagKeys, useRouterCategories) {
        const menu = root.getElementById('pc-ticket-tag-menu');
        const tagEl = root.getElementById('pc-ticket-tag-select');
        if (!menu) return;
        menu.innerHTML = '';
        const currentValue = tagEl ? String(tagEl.value || '').trim() : '';
        function addItem(slug, label, isPlaceholder) {
            if (isPlaceholder) return;
            const li = document.createElement('li');
            li.setAttribute('role', 'none');
            const btn = document.createElement('button');
            btn.type = 'button';
            const isEmpty = !String(slug || '').trim();
            btn.className = 'pc-ticket-tag-menu-item' + (isEmpty ? ' is-clear-option' : '');
            if (String(slug) === currentValue) btn.classList.add('is-selected');
            btn.setAttribute('role', 'option');
            btn.setAttribute('aria-selected', String(slug) === currentValue ? 'true' : 'false');
            btn.dataset.value = slug;
            btn.textContent = label;
            btn.addEventListener('click', function (ev) {
                ev.preventDefault();
                ev.stopPropagation();
                const sel = root.getElementById('pc-ticket-tag-select');
                if (sel) sel.value = slug;
                updatePcTicketTagTriggerText(root);
                closePcTicketTagMenu(root);
                updatePcTicketCrmLinkLabel(root);
                updatePcTicketSaveButtonState(root);
            });
            li.appendChild(btn);
            menu.appendChild(li);
        }
        addItem('', 'Select tag…', false);
        (Array.isArray(tagKeys) ? tagKeys : []).forEach(function (t) {
            if (useRouterCategories) {
                const cat = String(t || '').trim();
                if (!cat) return;
                addItem(cat, cat, false);
            } else {
                const slug = normalizeReportTag(t);
                if (!slug) return;
                addItem(slug, reportTagLabel(slug, slug), false);
            }
        });
    }

    function updatePcTicketSaveButtonState(root) {
        const saveBtn = root.getElementById('pc-ticket-save-btn');
        const inputEl = root.getElementById('pc-ticket-link-input');
        const tagEl = root.getElementById('pc-ticket-tag-select');
        if (!saveBtn || !inputEl) return;
        if (!canManageReports(grafanaUserLogin)) {
            saveBtn.disabled = true;
            return;
        }
        const link = String(inputEl.value || '').trim();
        const kind = inputEl.getAttribute('data-ticket-kind') || 'device';
        const tagRaw = tagEl ? tagEl.value : '';
        const isBulk = inputEl.getAttribute('data-bulk-mode') === '1';

        if (isBulk) {
            if (!tagRaw) {
                saveBtn.disabled = true;
            } else if (kind === 'router') {
                const crmRequired = categoryRequiresCrmLink(tagRaw);
                if (!link) {
                    saveBtn.disabled = crmRequired;
                } else {
                    saveBtn.disabled = !isValidTicketUrl(link);
                }
            } else if (!link) {
                saveBtn.disabled = true;
            } else {
                saveBtn.disabled = !isValidTicketUrl(link);
            }
            updatePcTicketCrmLinkLabel(root);
            return;
        }

        if (kind === 'router') {
            const category = String(tagRaw || '').trim();
            const crmRequired = categoryRequiresCrmLink(category);
            if (!category) {
                saveBtn.disabled = true;
            } else if (!link) {
                saveBtn.disabled = crmRequired;
            } else {
                saveBtn.disabled = !isValidTicketUrl(link);
            }
            updatePcTicketCrmLinkLabel(root);
            return;
        }

        const tag = normalizeReportTag(tagRaw);
        const deviceType = inputEl.getAttribute('data-ticket-device-type') || '';
        const deviceName = inputEl.getAttribute('data-device-name') || '';
        const tagAllowsNoTicket = internetReportTagAllowsNoTicket(tag) && isInternetIssueType(deviceType, deviceName);
        if (!tag) {
            saveBtn.disabled = true;
        } else if (!link) {
            saveBtn.disabled = !tagAllowsNoTicket;
        } else {
            saveBtn.disabled = !isValidTicketUrl(link);
        }
        updatePcTicketCrmLinkLabel(root);
    }

    function wirePcTicketTagPicker(root) {
        const trigger = root.getElementById('pc-ticket-tag-trigger');
        const menu = root.getElementById('pc-ticket-tag-menu');
        if (!trigger || !menu || trigger._pcTicketTagPickerBound) return;
        trigger._pcTicketTagPickerBound = true;
        trigger.addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            if (trigger.disabled) return;
            if (menu.hidden) openPcTicketTagMenu(root);
            else closePcTicketTagMenu(root);
        });
        if (!window.__tlPcTagDocBound) {
            window.__tlPcTagDocBound = true;
            document.addEventListener('click', function (ev) {
                const activeMenu = toastRoot.getElementById('pc-ticket-tag-menu');
                if (!activeMenu || activeMenu.hidden) return;
                if (ev.target.closest && ev.target.closest('#pc-ticket-tag-picker')) return;
                closePcTicketTagMenu(toastRoot);
            }, true);
        }
    }

    function openPcTicketModal(root, ctx, data) {
        if (!canManageReports(grafanaUserLogin)) {
            showToast('You do not have permission to create or edit reports', 'warning');
            return;
        }

        const kind = ctx.kind === 'router' ? 'router' : 'device';
        if (kind === 'device') {
            openDeviceTicketInReportView(root, ctx, data);
            return;
        }
        openRouterTicketInReportView(root, ctx, data);
    }

    function closePcTicketModal(root) {
        if (window.tlState.reportViewMode === 'device-ticket') {
            closeDeviceTicketFormState(root);
        }
    }

    function setupTicketForm(root, data) {
        const saveBtn = root.getElementById('pc-ticket-save-btn');
        const inputEl = root.getElementById('pc-ticket-link-input');
        const tagEl = root.getElementById('pc-ticket-tag-select');

        if (!inputEl) return;

        wirePcTicketTagPicker(root);
        if (inputEl && !inputEl._pcTicketInputBound) {
            inputEl._pcTicketInputBound = true;
            inputEl.addEventListener('input', function () {
                updatePcTicketSaveButtonState(root);
            });
        }
        if (tagEl && !tagEl._pcTicketTagChangeBound) {
            tagEl._pcTicketTagChangeBound = true;
            tagEl.addEventListener('change', function () {
                updatePcTicketTagTriggerText(root);
                updatePcTicketCrmLinkLabel(root);
                updatePcTicketSaveButtonState(root);
            });
        }

        if (saveBtn && !saveBtn._pcTicketSaveBound) {
            saveBtn._pcTicketSaveBound = true;
            saveBtn.onclick = async function () {
                if (!canManageReports(grafanaUserLogin)) {
                    showToast('You do not have permission to save reports', 'warning');
                    return;
                }
                const kind = inputEl.getAttribute('data-ticket-kind') || 'device';
                const deviceName = String(inputEl.getAttribute('data-device-name') || '').trim();
                const deviceType = String(inputEl.getAttribute('data-ticket-device-type') || '').trim();
                const storeCode = formatStoreCodeFromInput(inputEl.getAttribute('data-store-code') || '');
                const storeRaw = String(inputEl.getAttribute('data-store-code') || '').trim();
                const segmentStatus = inputEl.getAttribute('data-segment-status') || '';
                let ticketUrl = String(inputEl.value || '').trim();
                const tagRaw = tagEl ? String(tagEl.value || '').trim() : '';
                const isBulk = inputEl.getAttribute('data-bulk-mode') === '1';
                const bulkIdsRaw = inputEl.getAttribute('data-bulk-incident-ids') || '';
                const bulkRouterKeysRaw = inputEl.getAttribute('data-bulk-router-keys') || '';

                if (isBulk) {
                    if (!tagRaw) {
                        showToast(kind === 'router' ? 'Select a category' : 'Select a tag', 'warning');
                        return;
                    }
                    if (kind === 'router') {
                        const bulkRouterTargets = bulkRouterKeysRaw.split(';;').map(parseRouterBulkSegmentKey).filter(Boolean);
                        if (tagRaw === 'Power Outage' && !routerTimelineAllowsPowerOutageCategory('', bulkRouterTargets)) {
                            showToast('Power Outage requires all selected segments to be Internet Down', 'warning');
                            return;
                        }
                        if (categoryRequiresCrmLink(tagRaw) && !ticketUrl) {
                            showToast('CRM ticket link is required for Network and Other', 'warning');
                            return;
                        }
                    } else if (!ticketUrl) {
                        showToast('CRM ticket link is required', 'warning');
                        return;
                    }
                    if (ticketUrl && !isValidTicketUrl(ticketUrl)) {
                        showToast(CRM_TICKET_URL_INVALID_MSG, 'warning');
                        return;
                    }
                    ticketUrl = normalizeCrmTicketUrlForSave(ticketUrl);
                    saveBtn.disabled = true;
                    saveBtn.textContent = 'Saving…';
                    try {
                        let linked = 0;
                        let skipped = 0;
                        if (kind === 'router') {
                            const targets = bulkRouterKeysRaw.split(';;').map(parseRouterBulkSegmentKey).filter(Boolean);
                            if (!targets.length) {
                                showToast('No segments selected', 'warning');
                                return;
                            }
                            const result = await saveBulkRouterReportsIndividually(targets, ticketUrl, tagRaw);
                            linked = result && result.saved_count != null
                                ? Number(result.saved_count)
                                : (result && result.saved ? result.saved.length : 0);
                            skipped = result && Array.isArray(result.skipped) ? result.skipped.length : 0;
                        } else {
                            const incidentIds = bulkIdsRaw.split(',').map(function (s) {
                                return parseInt(s.trim(), 10);
                            }).filter(function (n) { return Number.isFinite(n) && n > 0; });
                            if (!incidentIds.length) {
                                showToast('No incidents selected', 'warning');
                                return;
                            }
                            const result = await saveBulkDeviceReportsIndividually(
                                incidentIds,
                                ticketUrl,
                                tagRaw
                            );
                            linked = result && result.linked_count != null
                                ? Number(result.linked_count)
                                : (result && result.linked ? result.linked.length : 0);
                            skipped = result && Array.isArray(result.skipped) ? result.skipped.length : 0;
                            await syncDeviceIncidents(true, data);
                            await syncDeviceReportingLists(true, data);
                        }
                        const uiRoot = getDashboardRoot(root);
                        if (uiRoot) {
                            clearTimelineBulkSelection(uiRoot);
                        }
                        closePcTicketModal(root);
                        if (uiRoot) {
                            if (kind === 'router') {
                                await publishReportsUi(uiRoot, data);
                            } else {
                                await refreshAllViews(uiRoot, data, {
                                    forceReports: false,
                                    forceDeviceLists: true
                                });
                            }
                        }
                        let msg = 'Saved ' + linked + ' separate report(s)';
                        if (skipped > 0) msg += ' (' + skipped + ' skipped)';
                        showToast(msg, skipped > 0 ? 'warning' : 'success');
                    } catch (err) {
                        console.error('Multiple report save failed:', err);
                        const skippedN = err && Array.isArray(err.skipped) ? err.skipped.length : 0;
                        showToast(
                            skippedN > 0 ? 'No reports saved — all segments skipped' : 'Failed to save reports',
                            'error'
                        );
                    } finally {
                        saveBtn.disabled = false;
                        saveBtn.textContent = 'Save';
                        updatePcTicketSaveButtonState(root);
                        const uiRoot = getDashboardRoot(root);
                        if (uiRoot && window.tlState.routerBulkSelection.size === 0
                            && window.tlState.deviceBulkSelection.size === 0) {
                            updateTimelineBulkReportBar(uiRoot);
                            refreshBulkSegmentHighlights(uiRoot);
                        }
                    }
                    return;
                }

                if (!deviceName && kind === 'device') {
                    showToast('Device name is missing', 'warning');
                    return;
                }
                if (!tagRaw) {
                    showToast('Select a tag', 'warning');
                    return;
                }

                if (kind === 'router') {
                    if (tagRaw === 'Power Outage' && !routerTimelineAllowsPowerOutageCategory(segmentStatus, null)) {
                        showToast('Power Outage is only for Internet Down, not Primary Down', 'warning');
                        return;
                    }
                    if (categoryRequiresCrmLink(tagRaw) && !ticketUrl) {
                        showToast('CRM ticket link is required for Network and Other', 'warning');
                        return;
                    }
                } else {
                    const tag = normalizeReportTag(tagRaw);
                    const tagAllowsNoTicket = internetReportTagAllowsNoTicket(tag) && isInternetIssueType(deviceType, deviceName);
                    if (!ticketUrl && !tagAllowsNoTicket) {
                        showToast('CRM ticket link is required for this tag', 'warning');
                        return;
                    }
                }
                if (ticketUrl && !isValidTicketUrl(ticketUrl)) {
                    showToast(CRM_TICKET_URL_INVALID_MSG, 'warning');
                    return;
                }
                ticketUrl = normalizeCrmTicketUrlForSave(ticketUrl);

                saveBtn.disabled = true;
                saveBtn.textContent = 'Saving…';
                try {
                    if (kind === 'router') {
                        const routerTag = sanitizeRouterCategoryForContext(tagRaw, segmentStatus, null);
                        const desc = buildRouterReportDescription(storeRaw, segmentStatus, routerTag);
                        const tsValue = parseInt(inputEl.getAttribute('data-timestamp-ms'), 10) || Date.now();
                        let savedReportId = editingReportId;
                        let savedReport = null;
                        if (editingReportId) {
                            const resolved = routerTimelineSegmentResolved(
                                draftTimelineStartMs,
                                draftTimelineEndMs
                            );
                            savedReport = await updateReport(editingReportId, {
                                store: storeRaw,
                                deviceType: routerTag,
                                description: desc,
                                resolved: resolved,
                                timestampMs: tsValue,
                                timelineStartMs: draftTimelineStartMs,
                                timelineEndMs: draftTimelineEndMs
                            });
                            savedReportId = editingReportId;
                        } else {
                            const resolved = routerTimelineSegmentResolved(
                                draftTimelineStartMs,
                                draftTimelineEndMs
                            );
                            const segStart = draftTimelineStartMs;
                            const segEnd = draftTimelineEndMs;
                            const storeNorm = normalizeStoreName(storeRaw);
                            const overlapping = (window.tlState.reportsCache || []).filter(function (r) {
                                return normalizeStoreName(r.store) === storeNorm
                                    && routerReportLinkedToSegment(r, segStart, segEnd, segmentStatus);
                            }).sort(function (a, b) {
                                return (parseInt(b.id, 10) || 0) - (parseInt(a.id, 10) || 0);
                            })[0];
                            if (overlapping && overlapping.id != null) {
                                savedReportId = overlapping.id;
                                editingReportId = savedReportId;
                                savedReport = await updateReport(savedReportId, {
                                    store: storeRaw,
                                    deviceType: routerTag,
                                    description: desc,
                                    resolved: resolved,
                                    timestampMs: tsValue,
                                    timelineStartMs: draftTimelineStartMs,
                                    timelineEndMs: draftTimelineEndMs
                                });
                                if (!savedReport) {
                                    throw new Error('Could not update existing report for this segment');
                                }
                            } else {
                                const created = await addReport(
                                    storeRaw,
                                    routerTag,
                                    desc,
                                    getReporterDisplayName(),
                                    grafanaUserLogin,
                                    resolved,
                                    Date.now(),
                                    draftTimelineStartMs,
                                    draftTimelineEndMs
                                );
                                const createdId = created && created.id != null
                                    ? parseInt(created.id, 10)
                                    : NaN;
                                if (!Number.isFinite(createdId)) {
                                    throw new Error('Router report saved but incident id is missing');
                                }
                                savedReportId = createdId;
                                savedReport = created;
                                if (savedReport) {
                                    savedReport.id = createdId;
                                    savedReport.segmentStatus = segmentStatus || parseRouterDowntimeFromDescription(desc);
                                    upsertReportInCache(savedReport);
                                }
                            }
                        }
                        if (ticketUrl) {
                            if (!deviceName) {
                                throw new Error('Cannot save CRM link: store device name is missing');
                            }
                            if (savedReportId == null || !Number.isFinite(Number(savedReportId))) {
                                throw new Error('Cannot save CRM link: incident id is missing');
                            }
                            const ticketBody = {
                                ticketUrl: ticketUrl,
                                deviceType: deviceType,
                                storeCode: storeCode,
                                actorName: getReporterDisplayName(),
                                reportTag: categoryToReportTag(tagRaw),
                                incidentId: Number(savedReportId)
                            };
                            const ticketRes = await putDeviceTicket(deviceName, ticketBody);
                            const savedUrl = String(
                                ticketRes && ticketRes.ticket && ticketRes.ticket.ticket_url || ticketUrl
                            ).trim();
                            if (savedReport && savedUrl) {
                                savedReport.crm_ticket_url = savedUrl;
                                savedReport.ticket_url = savedUrl;
                                upsertReportInCache(savedReport);
                            }
                        }
                        showToast('Router report saved', 'success');
                    } else {
                        await putDeviceTicket(deviceName, {
                            ticketUrl: ticketUrl,
                            deviceType: deviceType,
                            storeCode: storeCode,
                            actorName: getReporterDisplayName(),
                            reportTag: normalizeReportTag(tagRaw)
                        });
                        await syncDeviceIncidents(true, data);
                        showToast('Device report saved', 'success');
                    }
                    closePcTicketModal(root);
                    const uiRoot = getDashboardRoot(root);
                    if (uiRoot) {
                        clearTimelineBulkSelection(uiRoot);
                        if (kind === 'router') {
                            await publishReportsUi(uiRoot, data);
                        } else {
                            await refreshAllViews(uiRoot, data, {
                                forceReports: false,
                                forceDeviceLists: true
                            });
                        }
                    }
                } catch (err) {
                    console.error('Ticket save failed:', err);
                    let msg = 'Failed to save report';
                    if (err && err.message) {
                        try {
                            const parsed = JSON.parse(err.message);
                            if (parsed && parsed.detail) msg = String(parsed.detail);
                            else msg = err.message;
                        } catch (_parseErr) {
                            msg = err.message.length > 200 ? err.message.slice(0, 200) : err.message;
                        }
                    }
                    showToast(msg, 'error');
                } finally {
                    saveBtn.disabled = false;
                    saveBtn.textContent = 'Save';
                    updatePcTicketSaveButtonState(root);
                }
            };
        }
    }

    /** TYPE column: Price Checker, Music, Cash Register, Switch */
    function formatDeviceTimelineTypeLabel(deviceType, deviceCategory) {
        const dt = String(deviceType || '').trim().toLowerCase();
        if (dt === 'price-checkers') return 'Price Checker';
        if (dt === 'inside-music' || dt === 'outside-music' || dt === 'music') return 'Music';
        if (dt === 'cash-register' || /^cash-register-\d+$/.test(dt)) return 'Cash Register';
        if (dt === 'switches-primary' || dt === 'switches-secondary' || dt.indexOf('switches') === 0) return 'Switch';

        const cat = String(deviceCategory || '').trim();
        if (cat === 'Price Checkers') return 'Price Checker';
        if (cat === 'Music') return 'Music';
        if (cat === 'Cash Registers') return 'Cash Register';
        if (cat === 'Switches') return 'Switch';
        return cat || 'Device';
    }

    /** DEVICE column slot only: P1, M1, 3, 1 */
    function formatDeviceTimelineSlotLabel(deviceName, deviceType) {
        const name = String(deviceName || '').trim();
        const head = name.split('.')[0];
        const dt = String(deviceType || '').trim().toLowerCase();

        if (dt === 'price-checkers') {
            let m = head.match(/-PC(\d+)$/i);
            if (m) return 'P' + m[1];
            m = head.match(/-P(\d+)$/i);
            if (m) return 'P' + m[1];
            m = head.match(/-p(\d+)(?:\.|$)/i);
            if (m) return 'P' + m[1];
            m = name.match(/(?:^|[^a-z0-9])PC(\d+)(?:[^a-z0-9]|$)/i);
            if (m) return 'P' + m[1];
            m = name.match(/(?:^|[^a-z0-9])P(\d+)(?:[^a-z0-9]|$)/i);
            if (m) return 'P' + m[1];
            return 'P';
        }
        if (dt === 'inside-music') return 'M1';
        if (dt === 'outside-music') return 'M2';
        if (dt === 'music') {
            const m = head.match(/-M([12])(?:[.\-_]|$)/i) || name.match(/(?:^|[^a-z0-9])M([12])(?:[^a-z0-9]|$)/i);
            return m ? 'M' + m[1] : 'M1';
        }
        if (dt === 'switches-primary') return '1';
        if (dt === 'switches-secondary') return '2';
        if (dt.indexOf('switches') === 0) {
            const sw = head.match(/SW(\d+)/i);
            return sw ? sw[1] : '1';
        }
        if (dt === 'cash-register' || /^cash-register-\d+$/.test(dt)) {
            const casa = name.match(/Casa[_\-\s]?(\d+)/i);
            if (casa) return casa[1];
            const cr = name.match(/(?:^|[^a-z0-9])CR(\d+)(?:[^a-z0-9]|$)/i);
            if (cr) return cr[1];
            const tm = dt.match(/^cash-register-(\d+)$/);
            if (tm) return tm[1];
            return '1';
        }

        const tail = head.includes('-') ? head.split('-').pop() : head;
        return String(tail || '?');
    }

    function mergeAdjacentDeviceTimelineSegments(segments) {
        if (!segments || segments.length < 2) return segments || [];

        function incidentIdList(seg) {
            const ids = [];
            if (Array.isArray(seg.mergedIncidentIds) && seg.mergedIncidentIds.length) {
                seg.mergedIncidentIds.forEach(function (id) {
                    const s = String(id).trim();
                    if (s) ids.push(s);
                });
            } else if (seg.incidentId != null && seg.incidentId !== '') {
                ids.push(String(seg.incidentId));
            }
            return ids;
        }

        function statusRank(status) {
            if (status === 'down') return 0;
            if (status === 'solved-unreported') return 1;
            if (status === 'backup') return 2;
            if (status === 'up') return 3;
            return 9;
        }

        function mergeStatus(a, b) {
            return statusRank(a) <= statusRank(b) ? a : b;
        }

        const sorted = segments.slice().sort(function (a, b) {
            return a.startTime - b.startTime;
        });
        const out = [];
        let cur = null;

        sorted.forEach(function (seg) {
            if (!cur) {
                cur = Object.assign({}, seg);
                cur.mergedIncidentIds = incidentIdList(seg);
                return;
            }
            if (deviceIncidentMergeGapAllows(cur.endTime, seg.startTime)) {
                cur.endTime = Math.max(cur.endTime, seg.endTime);
                cur.status = mergeStatus(cur.status, seg.status);
                if (String(seg.incidentStatus || '').toLowerCase() === 'open'
                    || String(cur.incidentStatus || '').toLowerCase() === 'open') {
                    cur.incidentStatus = 'open';
                }
                if (!cur.incidentId && seg.incidentId) cur.incidentId = seg.incidentId;
                incidentIdList(seg).forEach(function (id) {
                    if (cur.mergedIncidentIds.indexOf(id) < 0) cur.mergedIncidentIds.push(id);
                });
            } else {
                out.push(cur);
                cur = Object.assign({}, seg);
                cur.mergedIncidentIds = incidentIdList(seg);
            }
        });
        if (cur) out.push(cur);
        return out;
    }

    function clipDeviceIncidentSegment(inc, minTime, maxTime) {
        const start = Date.parse(inc.offline_started_at);
        let end = inc.offline_ended_at ? Date.parse(inc.offline_ended_at) : Date.now();
        if (!Number.isFinite(start)) return null;
        if (!Number.isFinite(end)) end = Date.now();
        const clipStart = Math.max(start, minTime);
        const clipEnd = Math.min(end, maxTime);
        if (clipEnd <= clipStart) return null;
        return {
            startTime: clipStart,
            endTime: clipEnd,
            status: mapDeviceIncidentVisualStatus(inc),
            incidentId: inc.incident_id,
            mergedIncidentIds: Array.isArray(inc.merged_incident_ids) ? inc.merged_incident_ids : null,
            deviceName: inc.device_name,
            deviceType: inc.device_type || '',
            storeKey: normalizeStoreName(inc.store_code),
            durationMinutes: inc.duration_minutes,
            incidentStatus: inc.incident_status
        };
    }

    function buildDeviceTimelineRows(incidents, minTime, maxTime) {
        const rowsMap = new Map();
        (incidents || []).forEach(function (inc) {
            const seg = clipDeviceIncidentSegment(inc, minTime, maxTime);
            if (!seg) return;
            const key = deviceTimelineRowKey(inc);
            if (!rowsMap.has(key)) {
                rowsMap.set(key, {
                    storeKey: normalizeStoreName(inc.store_code),
                    deviceName: inc.device_name,
                    deviceType: inc.device_type || '',
                    deviceCategory: inc.device_category || '',
                    deviceTypeLabel: formatDeviceTimelineTypeLabel(inc.device_type, inc.device_category),
                    deviceSlotLabel: formatDeviceTimelineSlotLabel(inc.device_name, inc.device_type),
                    segments: []
                });
            }
            rowsMap.get(key).segments.push(seg);
        });

        const rows = Array.from(rowsMap.values());
        rows.forEach(function (row) {
            row.segments.sort(function (a, b) { return a.startTime - b.startTime; });
            row.segments = mergeAdjacentDeviceTimelineSegments(row.segments);
        });
        rows.sort(function (a, b) {
            const na = parseInt(a.storeKey, 10);
            const nb = parseInt(b.storeKey, 10);
            if (Number.isFinite(na) && Number.isFinite(nb) && String(na) === a.storeKey && String(nb) === b.storeKey) {
                if (na !== nb) return na - nb;
            } else {
                const sc = a.storeKey.localeCompare(b.storeKey, undefined, { numeric: true });
                if (sc) return sc;
            }
            const tc = String(a.deviceTypeLabel || '').localeCompare(String(b.deviceTypeLabel || ''));
            if (tc) return tc;
            return String(a.deviceSlotLabel || '').localeCompare(String(b.deviceSlotLabel || ''), undefined, { numeric: true });
        });
        return rows;
    }

    async function fetchReports() {
        try {
            const data = await apiJson('GET', '/router-timeline/reports');
            const rows = Array.isArray(data && data.reports) ? data.reports : [];
            return rows.map(normalizeReportRecord).filter(function (r) {
                return r.store && (r.deviceType || r.description);
            });
        } catch (e) {
            console.warn('[Timeline] Reports API unavailable (check gfn_api + SQL migration):', e);
            if (isNetworkFetchError(e)) showCorsHintOnce();
            return window.tlState.reportsCache;
        }
    }

    async function syncReports(force) {
        if (window.tlState.isSyncing && window.tlState.syncInFlight) {
            try { await window.tlState.syncInFlight; } catch (e) { /* ignore */ }
            if (!force) return window.tlState.reportsCache;
            window.tlState.lastSyncTime = 0;
        }
        if (!force && window.tlState.reportsCache.length > 0 && Date.now() - window.tlState.lastSyncTime < SYNC_MIN_INTERVAL_MS) {
            return window.tlState.reportsCache;
        }
        if (force) {
            window.tlState.lastSyncTime = 0;
        }

        window.tlState.isSyncing = true;
        window.tlState.syncInFlight = (async function () {
            const reports = await fetchReports();
            window.tlState.reportsCache = Array.isArray(reports) ? reports : [];
            window.tlState.lastSyncTime = Date.now();
            return window.tlState.reportsCache;
        })();

        try { await window.tlState.syncInFlight; } catch (e) { console.error('[Timeline] Sync failed:', e); }
        finally { window.tlState.isSyncing = false; window.tlState.syncInFlight = null; }

        return window.tlState.reportsCache;
    }

    async function putDeviceTicket(deviceName, body) {
        return apiJson('PUT', '/tickets/' + encodeURIComponent(deviceName), body);
    }

    async function deleteDeviceTicket(deviceName) {
        const name = String(deviceName || '').trim();
        if (!name) throw new Error('device name required');
        const q = 'actorName=' + encodeURIComponent(getReporterDisplayName());
        return apiJson('DELETE', '/tickets/' + encodeURIComponent(name) + '?' + q);
    }

    /** Multiple report shortcut: same CRM link/tag, one PUT /tickets/{device} per incident. */
    async function saveBulkDeviceReportsIndividually(incidentIds, ticketUrl, reportTag) {
        const actorName = getReporterDisplayName();
        const tag = normalizeReportTag(reportTag);
        const linked = [];
        const skipped = [];
        for (let i = 0; i < incidentIds.length; i++) {
            const incId = incidentIds[i];
            const inc = findDeviceIncidentById(incId);
            if (!inc) {
                skipped.push({ incident_id: incId, reason: 'not_found' });
                continue;
            }
            const deviceName = String(inc.device_name || '').trim();
            const deviceType = String(inc.device_type || '').trim();
            const storeCode = formatStoreCodeFromInput(inc.store_code || '');
            if (!deviceName) {
                skipped.push({ incident_id: incId, reason: 'missing_device' });
                continue;
            }
            if (String(inc.crm_ticket_url || '').trim()) {
                skipped.push({ incident_id: incId, reason: 'already_reported' });
                continue;
            }
            try {
                await putDeviceTicket(deviceName, {
                    ticketUrl: ticketUrl,
                    deviceType: deviceType,
                    storeCode: storeCode,
                    actorName: actorName,
                    reportTag: tag
                });
                linked.push({ id: incId, device_name: deviceName });
            } catch (err) {
                const detail = err && err.message ? err.message : 'save_failed';
                skipped.push({ incident_id: incId, reason: detail });
            }
        }
        if (!linked.length) {
            const err = new Error('No incidents were reported');
            err.skipped = skipped;
            throw err;
        }
        return { linked: linked, linked_count: linked.length, skipped: skipped };
    }

    /** Multiple router report: one timeline report per selected down/backup segment. */
    async function saveBulkRouterReportsIndividually(targets, ticketUrl, category) {
        const actorName = getReporterDisplayName();
        const saved = [];
        const skipped = [];
        const crmTag = categoryToReportTag(category);
        for (let i = 0; i < targets.length; i++) {
            const t = targets[i];
            const storeRaw = formatStoreCodeFromInput(t.storeKey) || String(t.storeKey || '').trim();
            if (!storeRaw) {
                skipped.push({ key: t.storeKey, reason: 'missing_store' });
                continue;
            }
            try {
                const storeNorm = normalizeStoreName(storeRaw);
                const storeReports = (window.tlState.reportsCache || []).filter(function (r) {
                    return normalizeStoreName(r.store) === storeNorm;
                });
                if (segmentHasRouterReportInWindow(storeReports, t.startTime, t.endTime, t.segmentStatus)) {
                    skipped.push({ store: storeRaw, reason: 'already_reported' });
                    continue;
                }
                const catForSegment = sanitizeRouterCategoryForContext(category, t.segmentStatus, null);
                const desc = buildRouterReportDescription(storeRaw, t.segmentStatus, catForSegment);
                const resolved = routerTimelineSegmentResolved(t.startTime, t.endTime);
                const report = await addReport(
                    storeRaw,
                    catForSegment,
                    desc,
                    getReporterDisplayName(),
                    grafanaUserLogin,
                    resolved,
                    Date.now(),
                    t.startTime,
                    t.endTime
                );
                if (report) {
                    report.segmentStatus = t.segmentStatus || parseRouterDowntimeFromDescription(desc);
                    upsertReportInCache(report);
                }
                if (ticketUrl) {
                    const devName = internetDeviceNameForStore(storeRaw);
                    const ticketBody = {
                        ticketUrl: ticketUrl,
                        deviceType: 'primary-link',
                        storeCode: storeRaw,
                        actorName: actorName,
                        reportTag: crmTag
                    };
                    if (report && report.id != null) {
                        ticketBody.incidentId = report.id;
                    }
                    await putDeviceTicket(devName, ticketBody);
                }
                saved.push(report || { store: storeRaw, startTime: t.startTime });
            } catch (err) {
                const detail = err && err.message ? err.message : 'save_failed';
                skipped.push({ store: storeRaw, reason: detail });
            }
        }
        if (!saved.length) {
            const err = new Error('No router reports were saved');
            err.skipped = skipped;
            throw err;
        }
        return { saved: saved, saved_count: saved.length, skipped: skipped };
    }

    async function addReport(store, deviceType, description, userDisplayName, userLogin, resolved, timestampMs, timelineStartMs, timelineEndMs) {
        const ts = Number.isFinite(timestampMs) ? timestampMs : Date.now();
        const payload = {
            storeCode: store.trim(),
            category: deviceType,
            description: description.trim(),
            reporterName: normalizeUsername(userDisplayName) || 'Unknown User',
            reporterLogin: normalizeUsername(userLogin || ''),
            reportedAtMs: ts,
            resolved: !!resolved
        };
        if (Number.isFinite(timelineStartMs)) payload.timelineStartMs = timelineStartMs;
        if (Number.isFinite(timelineEndMs)) payload.timelineEndMs = timelineEndMs;
        const row = await apiJson('POST', '/router-timeline/reports', payload);
        const report = normalizeReportRecord(row);
        if (Number.isFinite(timelineStartMs) && Number.isFinite(timelineEndMs)) {
            report.segmentStatus = report.segmentStatus || '';
        }
        upsertReportInCache(report);
        return report;
    }

    function mergeReportsCacheSnapshot(snapshot) {
        if (!Array.isArray(snapshot) || !snapshot.length) return;
        snapshot.forEach(function (r) {
            if (!r || r.id == null) return;
            const found = (window.tlState.reportsCache || []).some(function (x) {
                return x && x.id === r.id;
            });
            if (!found) upsertReportInCache(r);
        });
    }

    function renderRouterReportsUi(htmlNode, data) {
        const root = getDashboardRoot(htmlNode) || htmlNode;
        if (!root) return;
        updateTimelineChrome(root);
        renderTimeline(root, data);
        renderIncidentReportsList(root, data);
        updateTimelineBulkReportBar(root);
        refreshBulkSegmentHighlights(root);
    }

    async function publishReportsUi(htmlNode, data) {
        const root = getDashboardRoot(htmlNode) || htmlNode;
        if (!root) return;
        const snapshot = (window.tlState.reportsCache || []).slice();
        renderRouterReportsUi(root, data);
        window.tlState.lastSyncTime = 0;
        try {
            await syncReports(true);
        } catch (e) {
            console.warn('[Timeline] publishReportsUi sync failed:', e);
        }
        mergeReportsCacheSnapshot(snapshot);
        renderRouterReportsUi(root, data);
    }

    async function updateReport(reportId, updates) {
        const current = window.tlState.reportsCache.find(function (r) { return r.id === reportId; });
        if (!current) return null;
        if (!canModifyReport(current)) throw new Error('Forbidden: cannot edit this report');
        const ts = Number.isFinite(updates && updates.timestampMs)
            ? updates.timestampMs
            : Date.parse(current.timestamp) || Date.now();
        const payload = {
            storeCode: String(updates.store || current.store || '').trim(),
            category: String(updates.deviceType || current.deviceType || '').trim(),
            description: String(updates.description || current.description || '').trim(),
            reportedAtMs: ts,
            resolved: !!(updates && updates.resolved)
        };
        if (updates && Object.prototype.hasOwnProperty.call(updates, 'timelineStartMs')) {
            payload.timelineStartMs = Number.isFinite(updates.timelineStartMs) ? updates.timelineStartMs : null;
        }
        if (updates && Object.prototype.hasOwnProperty.call(updates, 'timelineEndMs')) {
            payload.timelineEndMs = Number.isFinite(updates.timelineEndMs) ? updates.timelineEndMs : null;
        }
        const row = await apiJson('PATCH', '/router-timeline/reports/' + reportId, payload);
        const report = normalizeReportRecord(row);
        upsertReportInCache(report);
        return report;
    }

    async function deleteReport(reportId) {
        const deleted = window.tlState.reportsCache.find(function (r) { return r.id === reportId; });
        if (!deleted) return null;
        if (!canModifyReport(deleted)) throw new Error('Forbidden: cannot delete this report');
        await apiJson('DELETE', '/router-timeline/reports/' + reportId);
        removeReportFromCache(reportId);
        return deleted;
    }

    async function updateReportResolved(reportId, resolved, resolvedAuto) {
        const row = await apiJson('PATCH', '/router-timeline/reports/' + reportId + '/resolved', {
            resolved: !!resolved,
            resolvedAuto: !!resolvedAuto
        });
        const report = normalizeReportRecord(row);
        upsertReportInCache(report);
        return report;
    }

    async function addReportComment(reportId, userDisplayName, userLogin, text) {
        const msg = String(text || '').trim();
        if (!msg) throw new Error('Empty comment');
        const row = await apiJson('POST', '/router-timeline/reports/' + reportId + '/updates', {
            authorName: normalizeUsername(userDisplayName) || 'Unknown User',
            authorLogin: normalizeUsername(userLogin || ''),
            body: msg
        });
        const report = normalizeReportRecord(row);
        upsertReportInCache(report);
        return report;
    }

    async function updateReportComment(reportId, commentId, userDisplayName, userLogin, text) {
        const msg = String(text || '').trim();
        if (!msg) throw new Error('Empty comment');
        const row = await apiJson('PATCH', '/router-timeline/reports/' + reportId + '/updates/' + commentId, {
            authorName: normalizeUsername(userDisplayName) || 'Unknown User',
            authorLogin: normalizeUsername(userLogin || ''),
            body: msg
        });
        const report = normalizeReportRecord(row);
        upsertReportInCache(report);
        return report;
    }

    async function deleteReportComment(reportId, commentId) {
        const row = await apiJson('DELETE', '/router-timeline/reports/' + reportId + '/updates/' + commentId);
        const report = normalizeReportRecord(row);
        upsertReportInCache(report);
        return report;
    }

    // =====================================================================
    // TIMELINE DATA
    // =====================================================================

    function parseHistoricalSeries(series) {
        if (!series || !series.fields || series.fields.length < 2) return null;

        const timeField = series.fields.find(function (f) { return f.type === 'time' || (f.name || '').toLowerCase() === 'time'; })
            || series.fields[0];
        const valueField = series.fields.find(function (f) {
            return (f.type === 'number' && f !== timeField) || (f.name || '').toLowerCase().includes('value');
        }) || series.fields.find(function (f) { return f !== timeField; }) || series.fields[1];

        if (!timeField || !valueField || !timeField.values || !valueField.values) return null;

        const labelStore = valueField.labels && (valueField.labels.store || valueField.labels.location || valueField.labels.instance);
        const deviceName = String(labelStore || valueField.name || 'Unknown').trim();

        const dataPoints = [];
        for (let i = 0; i < timeField.values.length; i++) {
            const timestamp = timeField.values.get(i);
            const value = valueField.values.get(i);
            if (timestamp === null || value === null) continue;

            dataPoints.push({
                time: timestamp,
                value: value,
                status: 'up'
            });
        }

        if (dataPoints.length === 0) return null;

        const valueMode = detectWanSeriesValueMode(dataPoints);
        if (valueMode === 'boolean') warnRouterWanBooleanQueryOnce(series.refId);
        const fieldLabels = valueField.labels || {};
        const labelStatus = wanTimelineStatusFromOntLabels(fieldLabels);
        const wanRefId = series && series.refId;
        for (let j = 0; j < dataPoints.length; j++) {
            dataPoints[j].status = resolveWanPointStatus(
                dataPoints[j].value,
                valueMode,
                fieldLabels
            );
            dataPoints[j].statusSource = labelStatus ? 'labels' : 'numeric';
            dataPoints[j].fieldLabels = fieldLabels;
            dataPoints[j].wanRefId = wanRefId;
        }

        return {
            name: deviceName,
            storeKey: normalizeStoreName(deviceName),
            dataPoints: dataPoints,
            fieldLabels: fieldLabels,
            wanRefId: wanRefId
        };
    }

    /**
     * Grafana often returns two series per logical store (e.g. main + project router query,
     * or `store` vs `AR0087` labels that both normalize to "87"). Without merging, the timeline
     * shows duplicate rows for the same location number.
     */
    function mergeRouterTimelineSeriesByStore(parsedList) {
        const list = (Array.isArray(parsedList) ? parsedList : []).filter(Boolean);
        if (list.length < 2) return list;

        const groups = new Map();
        list.forEach(function (parsed) {
            const key = normalizeStoreName(parsed.storeKey || parsed.name);
            if (!key) {
                if (!groups.has('__orphan__')) groups.set('__orphan__', []);
                groups.get('__orphan__').push(parsed);
                return;
            }
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(parsed);
        });

        function pickPreferredDeviceName(parts) {
            let best = '';
            parts.forEach(function (p) {
                const s = String((p && p.name) || '').trim();
                if (!s) return;
                if (!best) {
                    best = s;
                    return;
                }
                if (/AR\d+/i.test(s) && !/AR\d+/i.test(best)) {
                    best = s;
                    return;
                }
                if (/AR\d+/i.test(s) && /AR\d+/i.test(best) && s.length > best.length) best = s;
            });
            return best || (parts[0] && parts[0].name) || '';
        }

        const out = [];
        groups.forEach(function (parts, key) {
            if (key === '__orphan__') {
                parts.forEach(function (p) {
                    out.push(p);
                });
                return;
            }
            if (parts.length === 1) {
                out.push(parts[0]);
                return;
            }

            const allPoints = [];
            parts.forEach(function (p) {
                if (p.dataPoints && p.dataPoints.length) {
                    for (let i = 0; i < p.dataPoints.length; i++) {
                        allPoints.push(p.dataPoints[i]);
                    }
                }
            });
            allPoints.sort(function (a, b) {
                return a.time - b.time;
            });

            const byTime = new Map();
            for (let i = 0; i < allPoints.length; i++) {
                const p = allPoints[i];
                const t = p.time;
                if (!byTime.has(t)) {
                    byTime.set(t, p);
                    continue;
                }
                const prev = byTime.get(t);
                byTime.set(t, mergeRouterPointsAtTimestamp(prev, p));
            }

            const mergedPoints = Array.from(byTime.keys())
                .sort(function (a, b) {
                    return a - b;
                })
                .map(function (t) {
                    return byTime.get(t);
                });

            out.push({
                name: pickPreferredDeviceName(parts),
                storeKey: key,
                dataPoints: mergedPoints
            });
        });

        out.sort(function (a, b) {
            const ka = String(a.storeKey || '');
            const kb = String(b.storeKey || '');
            const na = parseInt(ka, 10);
            const nb = parseInt(kb, 10);
            if (String(na) === ka && String(nb) === kb && Number.isFinite(na) && Number.isFinite(nb)) {
                return na - nb;
            }
            return ka.localeCompare(kb, undefined, { numeric: true });
        });

        return out;
    }

    function buildSegments(dataPoints, maxTime) {
        if (!dataPoints || dataPoints.length === 0) return [];
        const segments = [];
        const MAX_ALLOWED_GAP = 20 * 60 * 1000;
        let expectedInterval = 2 * 60 * 1000;
        const lastTime = dataPoints[dataPoints.length - 1].time;
        const rangeCap = Number.isFinite(maxTime) ? maxTime : lastTime;
        const deltas = [];

        for (let i = 1; i < dataPoints.length; i++) {
            const delta = dataPoints[i].time - dataPoints[i - 1].time;
            if (delta > 0 && delta <= MAX_ALLOWED_GAP) deltas.push(delta);
        }

        if (deltas.length) {
            deltas.sort(function (a, b) { return a - b; });
            expectedInterval = deltas[Math.floor(deltas.length / 2)];
        }

        if (!Number.isFinite(expectedInterval) || expectedInterval <= 0) expectedInterval = 2 * 60 * 1000;

        const contiguousGap = expectedInterval * 1.5;

        const capTime = Math.min(rangeCap, lastTime + expectedInterval);

        let current = null;

        for (let i = 0; i < dataPoints.length; i++) {
            const point = dataPoints[i];
            const next = dataPoints[i + 1];
            const gap = next ? (next.time - point.time) : 0;
            const withinGap = next && gap <= MAX_ALLOWED_GAP;
            const contiguous = next && gap <= contiguousGap;
            const rawEnd = withinGap
                ? (contiguous ? next.time : (point.time + expectedInterval))
                : (point.time + expectedInterval);
            const endTime = Math.min(rawEnd, capTime);

            if (!current) {
                current = {
                    status: point.status,
                    startTime: point.time,
                    endTime: endTime,
                    startValue: point.value,
                    endValue: point.value
                };
                continue;
            }

            if (point.status === current.status && point.time - current.endTime <= contiguousGap) {
                current.endTime = endTime;
                current.endValue = point.value;
            } else {
                if (current.endTime < current.startTime) current.endTime = current.startTime;
                segments.push(current);
                current = {
                    status: point.status,
                    startTime: point.time,
                    endTime: endTime,
                    startValue: point.value,
                    endValue: point.value
                };
            }
        }

        if (current) {
            if (current.endTime < current.startTime) current.endTime = current.startTime;
            segments.push(current);
        }

        return segments;
    }

    function getTimeRangeLabel(rangeFrom, rangeTo, rawRange) {
        if (rawRange && rawRange.from && rawRange.to) {
            const rawFrom = String(rawRange.from).toLowerCase();
            const rawTo = String(rawRange.to).toLowerCase();
            if (rawFrom.startsWith('now-') && rawTo === 'now') {
                return `Last ${rawFrom.replace('now-', '')}`;
            }
        }

        if (Number.isFinite(rangeFrom) && Number.isFinite(rangeTo)) {
            return `${formatTimestamp(rangeFrom)} - ${formatTimestamp(rangeTo)}`;
        }

        return 'Custom range';
    }

    function getTimelineDividerMode(timeRangeMs) {
        const dayMs = 24 * 60 * 60 * 1000;
        if (!Number.isFinite(timeRangeMs) || timeRangeMs <= 0) return null;

        const days = timeRangeMs / dayMs;
        if (days < 0.75) return null;
        // Tier rules requested by ops:
        //   ~1 week  -> daily
        //   ~2 weeks -> every 2 days
        //   ~1 month -> weekly
        //   ~3 months -> monthly
        //   ~6 months -> every 2 months
        //   longer   -> 3 / 6 months
        if (days <= 9)   return { kind: 'day',    stepUnit: 'day',   step: 1 };
        if (days <= 17)  return { kind: 'day',    stepUnit: 'day',   step: 2 };
        if (days <= 75)  return { kind: 'period', stepUnit: 'day',   step: 7 };
        if (days <= 135) return { kind: 'period', stepUnit: 'month', step: 1 };
        if (days <= 270) return { kind: 'period', stepUnit: 'month', step: 2 };
        if (days <= 540) return { kind: 'period', stepUnit: 'month', step: 3 };
        return                 { kind: 'period', stepUnit: 'month', step: 6 };
    }

    function formatTimelineDividerLabel(mode, startMs, endMs) {
        const start = new Date(startMs);
        const end = new Date(Math.max(startMs, endMs - 1));

        if (mode.stepUnit === 'day') {
            if (mode.step <= 2) {
                return start.toLocaleDateString('en-US', { day: 'numeric', month: 'long' });
            }
            const startDay = start.getDate();
            const endDay = end.getDate();
            const startMonth = start.toLocaleDateString('en-US', { month: 'long' });
            const endMonth = end.toLocaleDateString('en-US', { month: 'long' });
            if (startMonth === endMonth) {
                return `${startDay}-${endDay} ${startMonth}`;
            }
            return `${startDay} ${startMonth} - ${endDay} ${endMonth}`;
        }

        if (mode.stepUnit === 'month') {
            if (mode.step === 1) {
                return start.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
            }
            const startLabel = start.toLocaleDateString('en-US', { month: 'short' });
            const endLabel = end.toLocaleDateString('en-US', { month: 'short' });
            const startYear = start.getFullYear();
            const endYear = end.getFullYear();
            if (startYear === endYear) {
                return `${startLabel} - ${endLabel} ${endYear}`;
            }
            return `${startLabel} ${startYear} - ${endLabel} ${endYear}`;
        }

        return '';
    }

    function buildTimelineDividers(minTime, maxTime, includeLabels) {
        const timeRange = maxTime - minTime;
        const mode = getTimelineDividerMode(timeRange);
        if (!mode) return { linesHtml: '', labelsHtml: '' };

        const boundaries = [];
        const cursor = new Date(minTime);
        cursor.setHours(0, 0, 0, 0);

        if (mode.stepUnit === 'day') {
            if (mode.step === 7) {
                // Weekly dividers align to Monday for consistent buckets.
                const day = cursor.getDay();
                const toNextMonday = day === 0 ? 1 : (8 - day);
                cursor.setDate(cursor.getDate() + toNextMonday);
            } else {
                cursor.setDate(cursor.getDate() + mode.step);
            }
            const stepMs = mode.step * 24 * 60 * 60 * 1000;
            let t = cursor.getTime();
            while (t < maxTime) {
                if (t > minTime) boundaries.push(t);
                t += stepMs;
            }
        } else {
            // Month steps must use Date arithmetic — month lengths vary.
            cursor.setDate(1);
            cursor.setMonth(cursor.getMonth() + mode.step);
            while (cursor.getTime() < maxTime) {
                const t = cursor.getTime();
                if (t > minTime) boundaries.push(t);
                cursor.setMonth(cursor.getMonth() + mode.step);
            }
        }

        const cssMode = mode.kind === 'day' ? 'day' : 'period';

        let linesHtml = '';
        boundaries.forEach(function (boundaryMs) {
            const left = ((boundaryMs - minTime) / timeRange) * 100;
            linesHtml += `<span class="timeline-divider timeline-divider-${cssMode}" style="left:${left}%;" aria-hidden="true"></span>`;
        });

        if (!includeLabels) {
            return { linesHtml: linesHtml, labelsHtml: '' };
        }

        const bucketEnds = boundaries.concat([maxTime]);
        let bucketStart = minTime;
        let labelsHtml = '';

        bucketEnds.forEach(function (bucketEnd) {
            const center = ((bucketStart + bucketEnd) / 2 - minTime) / timeRange * 100;
            const label = formatTimelineDividerLabel(mode, bucketStart, bucketEnd);
            labelsHtml += `<span class="timeline-divider-label timeline-divider-label-${cssMode}" style="left:${center}%;" aria-hidden="true">${escapeHtml(label)}</span>`;
            bucketStart = bucketEnd;
        });

        return { linesHtml: linesHtml, labelsHtml: labelsHtml };
    }

    function renderDeviceTimeline(htmlNode, data) {
        const wrapper = htmlNode.getElementById('timeline-wrapper');
        if (!wrapper) return;

        const displayRange = getTimelineDisplayRange(data);
        const minTime = displayRange.minTime;
        const maxTime = displayRange.maxTime;

        const timeRange = maxTime - minTime;
        const rangeEl = htmlNode.getElementById('timeline-range');
        if (rangeEl) {
            rangeEl.textContent = getTimeRangeLabel(minTime, maxTime, displayRange.raw);
        }
        const rows = buildDeviceTimelineRows(getDeviceIncidentsForView(), minTime, maxTime);
        if (!rows.length) {
            const status = window.tlState.deviceStatusFilter;
            const msg = status && status !== 'all'
                ? 'No device incidents match the selected category and status filters.'
                : 'No device incidents in the selected time range.';
            wrapper.innerHTML = '<div class="timeline-loading">' + escapeHtml(msg) + '</div>';
            return;
        }

        const timelineDividers = buildTimelineDividers(minTime, maxTime, true);
        let html = '<div class="timeline-content timeline-content-devices">';
        html += '<div class="timeline-row timeline-row-head">';
        html += '<div class="timeline-label timeline-label-head">';
        html += '<span class="timeline-cell">STORE</span>';
        html += '<span class="timeline-cell timeline-cell-type">TYPE</span>';
        html += '<span class="timeline-cell timeline-cell-device">DEVICE</span>';
        html += '</div>';
        html += '<div class="timeline-bar timeline-bar-head" aria-hidden="true">' + timelineDividers.linesHtml + timelineDividers.labelsHtml + '</div>';
        html += '</div>';

        rows.forEach(function (row) {
            const storeLabel = getLocationNumber(row.storeKey || '');
            const deviceFullName = String(row.deviceName || '').trim();
            const typeLabel = String(row.deviceTypeLabel || formatDeviceTimelineTypeLabel(row.deviceType, row.deviceCategory)).trim();
            const slotLabel = String(row.deviceSlotLabel || formatDeviceTimelineSlotLabel(deviceFullName, row.deviceType)).trim();

            html += '<div class="timeline-row">';
            html += '<div class="timeline-label">';
            html += '<span class="device-name timeline-cell">' + escapeHtml(storeLabel) + '</span>';
            html += '<span class="timeline-cell timeline-cell-type" title="' + escapeAttr(typeLabel) + '">' + escapeHtml(typeLabel) + '</span>';
            html += '<span class="timeline-cell timeline-cell-device" title="' + escapeAttr(deviceFullName) + '">' + escapeHtml(slotLabel) + '</span>';
            html += '</div>';
            html += '<div class="timeline-bar" data-store="' + escapeAttr(row.storeKey) + '" data-device="' + escapeAttr(slotLabel) + '">';
            html += timelineDividers.linesHtml;

            row.segments.forEach(function (segment) {
                const startPercent = ((segment.startTime - minTime) / timeRange) * 100;
                const endPercent = ((segment.endTime - minTime) / timeRange) * 100;
                const widthPercent = Math.max(endPercent - startPercent, 0.4);
                html += '<div class="timeline-segment ' + segment.status + '"'
                    + ' style="left:' + startPercent + '%;width:' + widthPercent + '%;"'
                    + ' data-start-time="' + segment.startTime + '"'
                    + ' data-end-time="' + segment.endTime + '"'
                    + ' data-status="' + segment.status + '"'
                    + ' data-device-name="' + escapeAttr(segment.deviceName) + '"'
                    + ' data-device-type="' + escapeAttr(segment.deviceType) + '"'
                    + ' data-store="' + escapeAttr(segment.storeKey) + '"'
                    + ' data-incident-id="' + escapeAttr(segment.incidentId) + '"'
                    + (segment.mergedIncidentIds && segment.mergedIncidentIds.length
                        ? ' data-merged-incident-ids="' + escapeAttr(segment.mergedIncidentIds.join(',')) + '"'
                        : '')
                    + '></div>';
            });

            html += '</div></div>';
        });

        html += '</div>';
        wrapper.innerHTML = html;

        const tooltip = getTimelineTooltipEl(htmlNode);
        const segments = wrapper.querySelectorAll('.timeline-segment');

        let tooltipSegmentKey = '';

        function hideTooltip() {
            if (tooltip) hideTimelineTooltip(tooltip);
            tooltipSegmentKey = '';
        }

        segments.forEach(function (segment) {
            segment.addEventListener('mousemove', function (e) {
                if (!tooltip) return;
                const startTime = parseInt(segment.getAttribute('data-start-time'), 10);
                const endTime = parseInt(segment.getAttribute('data-end-time'), 10);
                const status = segment.getAttribute('data-status');
                const deviceName = segment.getAttribute('data-device-name');
                const storeKey = segment.getAttribute('data-store');
                const incidentId = segment.getAttribute('data-incident-id');
                const mergedIdsRaw = segment.getAttribute('data-merged-incident-ids') || '';
                const deviceType = segment.getAttribute('data-device-type') || '';
                const totalDuration = endTime - startTime;
                const typeLabel = formatDeviceTimelineTypeLabel(deviceType, '');
                const slotLabel = formatDeviceTimelineSlotLabel(deviceName, deviceType);
                let incidentLine = '';
                if (mergedIdsRaw) {
                    const ids = mergedIdsRaw.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
                    if (ids.length > 1) {
                        incidentLine = '<div class="tooltip-muted">Incidents #' + escapeHtml(ids.join(', #')) + '</div>';
                    } else if (incidentId) {
                        incidentLine = '<div class="tooltip-muted">Incident #' + escapeHtml(incidentId) + '</div>';
                    }
                } else if (incidentId) {
                    incidentLine = '<div class="tooltip-muted">Incident #' + escapeHtml(incidentId) + '</div>';
                }
                const content = ''
                    + '<div class="tooltip-title">' + escapeHtml(typeLabel) + ' ' + escapeHtml(slotLabel) + ' · Store ' + escapeHtml(getLocationNumber(storeKey)) + '</div>'
                    + '<div class="tooltip-muted">' + escapeHtml(formatTimestamp(startTime)) + ' - ' + escapeHtml(formatTimestamp(endTime)) + '</div>'
                    + '<div>Status: <strong>' + escapeHtml(deviceSegmentStatusLabel(status)) + '</strong></div>'
                    + '<div>Duration: ' + escapeHtml(formatDuration(totalDuration)) + '</div>'
                    + incidentLine;
                const segKey = [storeKey, deviceName, startTime, endTime, status, incidentId, mergedIdsRaw].join('|');
                if (segKey !== tooltipSegmentKey) {
                    tooltipSegmentKey = segKey;
                    showTimelineTooltip(tooltip, content, e.clientX, e.clientY);
                } else {
                    moveTimelineTooltip(tooltip, e.clientX, e.clientY);
                }
            });
            segment.addEventListener('mouseleave', hideTooltip);
            segment.addEventListener('mousedown', function (e) {
                if (isBulkSelectModifier(e)) e.preventDefault();
            });
            segment.addEventListener('click', function (e) {
                if (getTimelineMode() !== 'devices') return;
                const status = segment.getAttribute('data-status');
                const startTime = parseInt(segment.getAttribute('data-start-time'), 10);
                const endTime = parseInt(segment.getAttribute('data-end-time'), 10);
                const deviceName = segment.getAttribute('data-device-name');
                const deviceType = segment.getAttribute('data-device-type');
                const storeKey = segment.getAttribute('data-store');
                const incidentId = segment.getAttribute('data-incident-id');
                const inc = findDeviceIncidentForSegment(incidentId, deviceName, storeKey, startTime, endTime);

                if (isBulkRangeSelectModifier(e) || isBulkToggleSelectModifier(e)) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!canManageReports(grafanaUserLogin)) {
                        showToast('You do not have permission to report incidents', 'warning');
                        return;
                    }
                    if (isBulkRangeSelectModifier(e)) {
                        selectDeviceRowRange(htmlNode, window.tlState.deviceBulkRangeAnchor, segment);
                        return;
                    }
                    if (!isSegmentBulkReportable(status, inc)) {
                        showToast('Only unreported incidents can be added (solid red segments)', 'info');
                        return;
                    }
                    toggleBulkSelectionForSegment(segment, inc, htmlNode);
                    return;
                }

                if ((status === 'backup' || status === 'up') && incidentIsReported(inc)) {
                    openDeviceReportView(htmlNode, inc, status, data);
                    return;
                }

                if (status === 'up') return;

                const mergedIdsRaw = segment.getAttribute('data-merged-incident-ids') || '';
                const mergedIncidentIds = mergedIdsRaw
                    ? mergedIdsRaw.split(',').map(function (s) { return s.trim(); }).filter(Boolean)
                    : [];
                openPcTicketModal(htmlNode, {
                    kind: 'device',
                    deviceName: deviceName,
                    deviceType: deviceType,
                    storeKey: storeKey,
                    startTime: startTime,
                    endTime: endTime,
                    status: status,
                    incidentId: incidentId,
                    mergedIncidentIds: mergedIncidentIds
                }, data);
            });
        });

        refreshBulkSegmentHighlights(htmlNode);
        updateTimelineBulkReportBar(htmlNode);
    }

    function renderTimeline(htmlNode, data) {
        const uiRoot = getDashboardRoot(htmlNode) || htmlNode;
        if (getTimelineMode() === 'devices') {
            renderDeviceTimeline(uiRoot, data);
            return;
        }

        const wrapper = timelineGetById(uiRoot, 'timeline-wrapper');
        if (!wrapper) return;

        applyRouterSeriesFromPanelData(data);

        if (!historyTimeSeriesData.length) {
            wrapper.innerHTML = '<div class="timeline-loading">No incidents in the selected time range.</div>';
            return;
        }

        const displayRange = getTimelineDisplayRange(data);
        const minTime = displayRange.minTime;
        const maxTime = displayRange.maxTime;

        const timeRange = maxTime - minTime;
        const rangeEl = htmlNode.getElementById('timeline-range');
        if (rangeEl) {
            rangeEl.textContent = getTimeRangeLabel(minTime, maxTime, displayRange.raw);
        }

        const panelReportRange = getReportsFilterRange(data);
        const reports = window.tlState.reportsCache.slice();
        const reportsInRange = reports.filter(function (r) {
            return reportInPanelRange(r, panelReportRange);
        });

        const reportsByStore = new Map();
        reportsInRange.forEach(function (r) {
            const key = normalizeStoreName(r.store);
            if (!key) return;
            if (!reportsByStore.has(key)) reportsByStore.set(key, []);
            reportsByStore.get(key).push(r);
        });

        const allReportsByStore = new Map();
        reports.forEach(function (r) {
            const key = normalizeStoreName(r.store);
            if (!key) return;
            if (!allReportsByStore.has(key)) allReportsByStore.set(key, []);
            allReportsByStore.get(key).push(r);
        });

        const AUTO_SOLVE_DELAY_MS = 15 * 60 * 1000;
        const now = Date.now();
        const reportsToAutoSolve = new Map();

        historyTimeSeriesData.forEach(function (device) {
            const key = normalizeStoreName(device.storeKey);
            const points = device.dataPoints.slice().sort(function (a, b) { return a.time - b.time; });
            const segments = buildSegments(points, maxTime);
            if (!segments.length) return;

            const downSegments = segments.filter(function (s) {
                return isRouterDowntimeSegmentStatus(s.status)
                    && Number.isFinite(s.startTime) && Number.isFinite(s.endTime);
            });

            const storeReports = allReportsByStore.get(key) || [];
            storeReports.forEach(function (report) {
                if (!report || report.resolved) return;
                const ts = Date.parse(report.timestamp);
                if (!Number.isFinite(ts)) return;

                const reportStart = Date.parse(report.timelineStart || '');
                const reportEnd = Date.parse(report.timelineEnd || '');
                const hasTimelineWindow = Number.isFinite(reportStart) && Number.isFinite(reportEnd) && reportEnd >= reportStart;

                let anchorEnd = NaN;
                if (hasTimelineWindow) {
                    const relatedDownSegments = downSegments.filter(function (segment) {
                        return intervalsOverlap(segment.startTime, segment.endTime, reportStart, reportEnd);
                    });

                    // Backup-only reports may not overlap any down segment; use report end as anchor.
                    anchorEnd = relatedDownSegments.length
                        ? relatedDownSegments.reduce(function (maxEnd, segment) {
                            return Math.max(maxEnd, segment.endTime);
                        }, 0)
                        : reportEnd;
                } else {
                    const relatedDownSegments = downSegments.filter(function (segment) {
                        return isTimestampInInterval(ts, segment.startTime, segment.endTime);
                    });
                    // If we don't have explicit timeline window, fall back to report timestamp anchor.
                    anchorEnd = relatedDownSegments.length
                        ? relatedDownSegments.reduce(function (maxEnd, segment) {
                            return Math.max(maxEnd, segment.endTime);
                        }, 0)
                        : ts;
                }

                if (!Number.isFinite(anchorEnd) || anchorEnd <= 0) return;

                // If new downtime appears during grace, extend the anchor to that downtime end.
                let expanded = true;
                while (expanded) {
                    expanded = false;
                    const recoverAt = anchorEnd + AUTO_SOLVE_DELAY_MS;
                    downSegments.forEach(function (segment) {
                        if (segment.startTime < recoverAt && segment.endTime > anchorEnd) {
                            anchorEnd = segment.endTime;
                            expanded = true;
                        }
                    });
                }

                if (now < anchorEnd + AUTO_SOLVE_DELAY_MS) return;

                reportsToAutoSolve.set(report.id, report);
            });
        });

        if (window.tlState.autoSolveTimeoutId) {
            clearTimeout(window.tlState.autoSolveTimeoutId);
            window.tlState.autoSolveTimeoutId = null;
        }

        if (reportsToAutoSolve.size > 0) {
            window.tlState.autoSolveTimeoutId = setTimeout(async function () {
                let changed = false;
                let autoSolvedCount = 0;
                for (const report of reportsToAutoSolve.values()) {
                    if (!report || report.resolved) continue;
                    try {
                        const updated = await updateReportResolved(report.id, true, true);
                        if (updated) {
                            changed = true;
                            autoSolvedCount += 1;
                        }
                    } catch (err) {
                        console.error('[Timeline] Auto-resolve report failed:', err);
                    }
                }
                if (changed) {
                    await syncReports(true);
                    refreshAllViews(htmlNode, data);
                    showToast('Auto-solved ' + autoSolvedCount + ' report' + (autoSolvedCount === 1 ? '' : 's') + ' after 15m recovery', 'success');
                }
                window.tlState.autoSolveTimeoutId = null;
            }, 0);
        }

        const timelineDividers = buildTimelineDividers(minTime, maxTime, true);

        let html = '<div class="timeline-content">';
        html += '<div class="timeline-row timeline-row-head">';
        html += '<div class="timeline-label timeline-label-head">';
        html += '<span class="timeline-cell">STORE</span>';
        html += '<span class="timeline-cell">DOWN</span>';
        html += '<span class="timeline-cell">BACKUP</span>';
        html += '<span class="timeline-cell">REPORT</span>';
        html += '</div>';
        html += `<div class="timeline-bar timeline-bar-head" aria-hidden="true">${timelineDividers.linesHtml}${timelineDividers.labelsHtml}</div>`;
        html += '</div>';

        const routerCategoryFilter = window.tlState.routerCategoryFilter || 'all';
        let routerRowsRendered = 0;

        historyTimeSeriesData.forEach(function (device) {
            const points = device.dataPoints.slice().sort(function (a, b) { return a.time - b.time; });
            const allSegments = buildSegments(points, maxTime);
            const segments = allSegments.filter(function (segment) {
                return isRouterDowntimeSegmentStatus(segment.status)
                    && routerSegmentMatchesCategoryFilter(segment, routerCategoryFilter)
                    && intervalsOverlap(segment.startTime, segment.endTime, minTime, maxTime);
            });
            if (!segments.length) return;

            routerRowsRendered += 1;

            const deviceReports = reportsByStore.get(normalizeStoreName(device.storeKey)) || [];
            const statusCounts = { down: 0, backup: 0 };
            const statusDetails = { down: [], backup: [] };

            segments.forEach(function (segment) {
                if (!statusCounts.hasOwnProperty(segment.status)) return;
                statusCounts[segment.status] += 1;
                const duration = segment.endTime - segment.startTime;
                const kind = routerSegmentDowntimeLabel(segment.status) || segment.status;
                statusDetails[segment.status].push(
                    `${kind}: ${formatTimestamp(segment.startTime)} - ${formatTimestamp(segment.endTime)} (Duration: ${formatDuration(duration)})`
                );
            });

            const totalDown = statusCounts.down + statusCounts.backup;
            const downDetailLines = statusDetails.down.concat(statusDetails.backup);
            const downTitle = totalDown > 0
                ? `Downtime ${totalDown} times:\n${downDetailLines.join('\n')}`
                : 'Downtime 0 times';

            const downCell = totalDown > 0
                ? `<span class="counter-badge down timeline-cell" data-badge-status="down" data-badge-title="${escapeHtml(downTitle)}">${totalDown}</span>`
                : '<span class="timeline-cell timeline-cell-empty" aria-hidden="true"></span>';

            const backupCell = '<span class="timeline-cell timeline-cell-empty" aria-hidden="true"></span>';

            const countersHtml = downCell + backupCell;

            const reportCount = deviceReports.length;
            const badge = reportCount > 0
                ? `<button type="button" class="report-badge" data-store="${escapeAttr(device.storeKey)}" aria-label="Open ${reportCount} reports">${reportCount}</button>`
                : '<span class="timeline-cell timeline-cell-empty" aria-hidden="true"></span>';

            html += '<div class="timeline-row">';
            html += `<div class="timeline-label"><span class="device-name timeline-cell">${escapeHtml(getLocationNumber(device.name || device.storeKey || ''))}</span>${countersHtml}<span class="timeline-cell">${badge}</span></div>`;
            html += `<div class="timeline-bar" data-store="${escapeAttr(device.storeKey)}">`;
            html += timelineDividers.linesHtml;

            if (segments.length > 0) {
                segments.forEach(function (segment) {
                    const startPercent = ((segment.startTime - minTime) / timeRange) * 100;
                    const endPercent = ((segment.endTime - minTime) / timeRange) * 100;
                    const widthPercent = Math.max(endPercent - startPercent, 0.4);

                    const bulkKey = routerBulkSegmentKey(device.storeKey, segment.startTime, segment.endTime, segment.status);
                    const hasRouterReport = segmentHasRouterReportInWindow(
                        deviceReports,
                        segment.startTime,
                        segment.endTime,
                        segment.status
                    );
                    const reportHatchClass = routerSegmentReportHatchClass(
                        deviceReports,
                        segment.startTime,
                        segment.endTime,
                        segment.status
                    );
                    html += `<div class="timeline-segment ${segment.status}${reportHatchClass}"`
                        + ` style="left:${startPercent}%;width:${widthPercent}%;"`
                        + ` data-start-time="${segment.startTime}"`
                        + ` data-end-time="${segment.endTime}"`
                        + ` data-status="${segment.status}"`
                        + ` data-device-name="${escapeAttr(device.name)}"`
                        + ` data-store="${escapeAttr(device.storeKey)}"`
                        + ` data-bulk-key="${escapeAttr(bulkKey)}"`
                        + ` data-has-report="${hasRouterReport ? '1' : '0'}"`
                        + `></div>`;
                });
            }

            html += '</div>';
            html += '</div>';
        });

        if (routerRowsRendered === 0) {
            const cat = window.tlState.routerCategoryFilter;
            const msg = cat && cat !== 'all'
                ? 'No router incidents match the selected category filter.'
                : 'No incidents in the selected time range.';
            wrapper.innerHTML = '<div class="timeline-loading">' + escapeHtml(msg) + '</div>';
            return;
        }

        html += '</div>';

        wrapper.innerHTML = html;

        const tooltip = getTimelineTooltipEl(htmlNode);
        const segments = wrapper.querySelectorAll('.timeline-segment:not(.up)');
        const badges = wrapper.querySelectorAll('.report-badge');
        const countBadges = wrapper.querySelectorAll('.counter-badge[data-badge-title]');

        let tooltipSegmentKey = '';

        function hideTooltip() {
            if (tooltip) hideTimelineTooltip(tooltip);
            tooltipSegmentKey = '';
        }

        segments.forEach(function (segment) {
            segment.addEventListener('mousemove', function (e) {
                if (!tooltip) return;
                const startTime = parseInt(segment.getAttribute('data-start-time'), 10);
                const endTime = parseInt(segment.getAttribute('data-end-time'), 10);
                const status = segment.getAttribute('data-status');
                const deviceName = segment.getAttribute('data-device-name');
                const storeKey = segment.getAttribute('data-store');

                const totalDuration = endTime - startTime;
                const deviceReports = reportsByStore.get(normalizeStoreName(storeKey)) || [];
                const segmentReports = routerReportsForSegmentWindow(deviceReports, startTime, endTime, status);
                const reportSummary = routerSegmentReportSummaryLabel(deviceReports, startTime, endTime, status);

                const statusLabel = routerSegmentDowntimeLabel(status) || 'Up';
                const statusLine = reportSummary
                    ? statusLabel + ' · <strong>Reported</strong> (' + escapeHtml(reportSummary) + ')'
                    : statusLabel;
                const reportHtml = segmentReports.length
                    ? segmentReports.slice(0, 3).map(function (r) {
                        const cat = routerReportCategory(r);
                        const when = formatTimestamp(Date.parse(r.timestamp));
                        const desc = routerReportCardDesc(r);
                        return '<div class="tooltip-muted">' + escapeHtml(when)
                            + ' · <strong>' + escapeHtml(cat) + '</strong>'
                            + (desc ? ' — ' + escapeHtml(desc) : '')
                            + '</div>';
                    }).join('')
                    : '<div class="tooltip-muted">No reports for this segment</div>';

                const reportNote = segmentReports.length > 3
                    ? `<div class="tooltip-muted">+${segmentReports.length - 3} more</div>`
                    : '';

                const content = `
                    <div class="tooltip-title">${escapeHtml(deviceName)}</div>
                    <div class="tooltip-muted">${escapeHtml(formatTimestamp(startTime))} - ${escapeHtml(formatTimestamp(endTime))}</div>
                    <div>Status: <strong>${statusLine}</strong></div>
                    <div>Duration: ${escapeHtml(formatDuration(totalDuration))}</div>
                    <div class="tooltip-divider"></div>
                    <div><strong>Reports</strong></div>
                    ${reportHtml}
                    ${reportNote}
                `;

                const segKey = [storeKey, deviceName, startTime, endTime, status].join('|');
                if (segKey !== tooltipSegmentKey) {
                    tooltipSegmentKey = segKey;
                    showTimelineTooltip(tooltip, content, e.clientX, e.clientY);
                } else {
                    moveTimelineTooltip(tooltip, e.clientX, e.clientY);
                }
            });

            segment.addEventListener('mouseleave', hideTooltip);
            segment.addEventListener('mousedown', function (e) {
                if (isBulkSelectModifier(e)) e.preventDefault();
            });

            segment.addEventListener('click', function (e) {
                const startTime = parseInt(segment.getAttribute('data-start-time'), 10);
                const endTime = parseInt(segment.getAttribute('data-end-time'), 10);
                const status = segment.getAttribute('data-status');
                const storeKey = segment.getAttribute('data-store');

                if (isBulkRangeSelectModifier(e) || isBulkToggleSelectModifier(e)) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!canManageReports(grafanaUserLogin)) {
                        showToast('You do not have permission to report incidents', 'warning');
                        return;
                    }
                    if (isBulkRangeSelectModifier(e)) {
                        selectRouterRowRange(
                            htmlNode,
                            window.tlState.routerBulkRangeAnchor,
                            segment,
                            reportsByStore
                        );
                        return;
                    }
                    if (!isRouterSegmentBulkReportable(status, storeKey, startTime, endTime, reportsByStore)) {
                        showToast('This segment already has a report', 'info');
                        return;
                    }
                    toggleRouterBulkSelectionForSegment(segment, htmlNode, reportsByStore);
                    return;
                }

                if (!canManageReports(grafanaUserLogin)) {
                    showToast('Only users with report management permissions can create reports', 'warning');
                    return;
                }

                if (!isRouterDowntimeSegmentStatus(status)) {
                    showToast('Only downtime segments can be reported or edited', 'warning');
                    return;
                }

                const rect = segment.getBoundingClientRect();
                const percentInSegment = (e.clientX - rect.left) / rect.width;
                const timeAtCursor = startTime + ((endTime - startTime) * percentInSegment);
                const deviceReports = reportsByStore.get(normalizeStoreName(storeKey)) || [];
                const segmentReports = routerReportsForSegmentWindow(deviceReports, startTime, endTime, status);
                const existingReport = segmentReports.slice().sort(function (a, b) {
                    return (Date.parse(b.timelineEnd || b.timestamp) || 0)
                        - (Date.parse(a.timelineEnd || a.timestamp) || 0);
                })[0] || null;

                if (existingReport && !canModifyReport(existingReport)) {
                    openReportView(existingReport);
                    return;
                }

                openPcTicketModal(htmlNode, {
                    kind: 'router',
                    storeKey: storeKey,
                    startTime: startTime,
                    endTime: endTime,
                    segmentStatus: status,
                    timestampMs: timeAtCursor,
                    report: existingReport
                }, data);
            });
        });

        pruneRouterBulkSelection(reportsByStore);
        refreshBulkSegmentHighlights(htmlNode);
        updateTimelineBulkReportBar(htmlNode);

        badges.forEach(function (badge) {
            badge.addEventListener('click', function (e) {
                e.stopPropagation();
                const storeKey = badge.getAttribute('data-store');
                const storeReports = reportsByStore.get(normalizeStoreName(storeKey)) || [];
                if (!storeReports.length) {
                    showToast('No reports for this store', 'warning');
                    return;
                }
                if (storeReports.length > 1) {
                    openReportList(storeReports, data);
                    return;
                }
                const latest = storeReports.slice().sort(function (a, b) {
                    return (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0);
                })[0];
                if (latest) openReportView(latest);
            });
        });

        countBadges.forEach(function (cbadge) {
            cbadge.addEventListener('mousemove', function (e) {
                if (!tooltip) return;
                const badgeTitle = cbadge.getAttribute('data-badge-title') || '';
                const badgeStatus = cbadge.getAttribute('data-badge-status') || '';
                const lines = badgeTitle.split('\n');
                const header = lines[0].replace(/:$/, '');
                const details = lines.slice(1);

                const statusColor = badgeStatus === 'down' ? '#fca5a5' : '#fde68a';
                const icon = badgeStatus === 'down' ? '▼' : '⚡';

                const detailHtml = details.length
                    ? '<div class="tooltip-divider"></div>' + details.map(function (l) {
                        return '<div class="tooltip-muted">' + escapeHtml(l) + '</div>';
                    }).join('')
                    : '';

                const content = '<div class="tooltip-title" style="color:' + statusColor + '">' + icon + ' ' + escapeHtml(header) + '</div>' + detailHtml;
                const badgeKey = badgeTitle + '|' + badgeStatus;
                if (badgeKey !== tooltipSegmentKey) {
                    tooltipSegmentKey = badgeKey;
                    showTimelineTooltip(tooltip, content, e.clientX, e.clientY);
                } else {
                    moveTimelineTooltip(tooltip, e.clientX, e.clientY);
                }
            });
            cbadge.addEventListener('mouseleave', hideTooltip);
        });
    }

    // =====================================================================
    // MODALS
    // =====================================================================

    function openConfirmModal(message) {
        return new Promise(function (resolve) {
            const modal = toastRoot.getElementById('confirm-modal');
            const msgEl = toastRoot.getElementById('confirm-modal-message');
            const okBtn = toastRoot.getElementById('confirm-ok');
            const cancelBtn = toastRoot.getElementById('confirm-cancel');
            if (!modal) { resolve(false); return; }

            if (msgEl) msgEl.textContent = message || 'This action cannot be undone.';
            modal.classList.add('show');
            modal.setAttribute('aria-hidden', 'false');
            setTimeout(function () { if (okBtn) okBtn.focus(); }, 50);

            function closeModal(result) {
                modal.classList.remove('show');
                modal.setAttribute('aria-hidden', 'true');
                if (okBtn) okBtn.onclick = null;
                if (cancelBtn) cancelBtn.onclick = null;
                resolve(result);
            }

            if (okBtn) okBtn.onclick = function () { closeModal(true); };
            if (cancelBtn) cancelBtn.onclick = function () { closeModal(false); };
        });
    }

    function openEditUpdateModal(initialText) {
        return new Promise(function (resolve) {
            const modal = toastRoot.getElementById('edit-update-modal');
            const textarea = toastRoot.getElementById('edit-update-text');
            const doneBtn = toastRoot.getElementById('edit-update-done');
            const cancelBtn = toastRoot.getElementById('edit-update-cancel');
            const closeBtn = toastRoot.getElementById('edit-update-close');
            if (!modal || !textarea) { resolve(null); return; }

            textarea.value = initialText;
            modal.classList.add('show');
            modal.setAttribute('aria-hidden', 'false');
            setTimeout(function () { textarea.focus(); }, 50);

            function closeModal(result) {
                modal.classList.remove('show');
                modal.setAttribute('aria-hidden', 'true');
                if (doneBtn) doneBtn.onclick = null;
                if (cancelBtn) cancelBtn.onclick = null;
                if (closeBtn) closeBtn.onclick = null;
                resolve(result);
            }

            if (doneBtn) doneBtn.onclick = function () { closeModal(textarea.value); };
            if (cancelBtn) cancelBtn.onclick = function () { closeModal(null); };
            if (closeBtn) closeBtn.onclick = function () { closeModal(null); };
        });
    }

    function openReportView(report) {
        const modal = toastRoot.getElementById('report-view-modal');
        const view = toastRoot.getElementById('report-view');
        const list = toastRoot.getElementById('report-list');
        const title = toastRoot.getElementById('report-view-title');
        if (!modal || !view || !report) return;
        const canDeleteReport = canModifyReport(report);

        const resolvedLabel = report.resolved ? 'Auto Solved' : 'Active';

        const reportComments = normalizeComments(report.comments);
        const updatesCount = reportComments.length;
        const commentBoxes = reportComments.length
            ? reportComments.map(function (c) {
                const when = timeAgo(new Date(c.timestamp));
                const canManageUpdate = canManageComment(c);
                const actions = canManageUpdate
                    ? '<div class="update-item-actions">'
                        + '<button type="button" class="update-action-btn" data-update-action="edit" data-update-id="' + escapeAttr(String(c.id)) + '">✏ Edit</button>'
                        + '<button type="button" class="update-action-btn danger" data-update-action="delete" data-update-id="' + escapeAttr(String(c.id)) + '">✕ Delete</button>'
                    + '</div>'
                    : '';

                return '<div class="update-item">'
                    + '<div class="update-item-header">'
                    + '<span class="update-item-author">' + escapeHtml(c.user || 'Unknown') + '</span>'
                    + '<span class="update-item-time">' + escapeHtml(when) + '</span>'
                    + '</div>'
                    + '<div class="update-item-text">' + escapeHtml(c.text) + '</div>'
                    + actions
                    + '</div>';
            }).join('')
            : '<div class="comment-box empty">No updates yet</div>';

        const canEditReport = canModifyReport(report);
        const ticketBadge = reportTicketIdBadgeHtml(report);

        if (title) title.textContent = canEditReport ? 'Report Details' : 'Report Details (read-only)';
        if (list) list.classList.remove('show');
        view.style.display = 'grid';

        view.innerHTML = `
            <div class="report-view-item">
                <span>Store</span>
                <strong>${escapeHtml(getLocationNumber(report.store || ''))}</strong>
            </div>
            <div class="report-view-item">
                <span>Category</span>
                <strong>${escapeHtml(report.deviceType || report.device || '')}</strong>
            </div>
            <div class="report-view-item">
                <span>Status</span>
                <strong>${escapeHtml(resolvedLabel)}</strong>
            </div>
            <div class="report-view-item full">
                <span>Reported</span>
                <strong>${escapeHtml(reportUserLabel(report))} · ${escapeHtml(formatReportDateTime(report.timestamp))}</strong>
            </div>
            <div class="report-view-item full">
                <span>Description</span>
                <strong>${escapeHtml(routerReportCardDesc(report))}</strong>
            </div>
            ${updatesCount > 0 ? `
            <div class="report-view-item full" style="margin-top:8px;">
                <span>Updates ( ${updatesCount} )</span>
                <div class="comment-box-container">${commentBoxes}</div>
            </div>` : ''}
            <div class="report-view-actions">
                ${ticketBadge}
                <button type="button" class="btn ghost compact" id="report-add-update-btn">Updates</button>
                ${canDeleteReport ? '<button type="button" class="btn ghost compact danger" id="report-delete-btn">Delete Report</button>' : ''}
            </div>
        `;

        const addUpdateBtn = toastRoot.getElementById('report-add-update-btn');
        if (addUpdateBtn) {
            addUpdateBtn.onclick = async function () {
                const nextText = await openEditUpdateModal('');
                if (nextText === null) return;
                const message = String(nextText).trim();
                if (!message) {
                    showToast('Update cannot be empty', 'warning');
                    return;
                }

                try {
                    const updatedReport = await addReportComment(
                        report.id,
                        getReporterDisplayName(),
                        grafanaUserLogin,
                        message
                    );
                    if (!updatedReport) {
                        showToast('Report not found', 'warning');
                        return;
                    }

                    showToast('Update added', 'success');
                    refreshAllViews(toastRoot, data);
                    openReportView(updatedReport);
                } catch (err) {
                    console.error('Add update failed:', err);
                    showToast('Failed to add update', 'error');
                }
            };
        }

        const deleteBtn = toastRoot.getElementById('report-delete-btn');
        if (deleteBtn) {
            deleteBtn.onclick = async function () {
                if (!canModifyReport(report)) {
                    showToast('You can delete only your own reports', 'warning');
                    return;
                }
                const ok = window.confirm('Delete this report? This action cannot be undone.');
                if (!ok) return;

                deleteBtn.disabled = true;
                try {
                    const deleted = await deleteReport(report.id);
                    if (!deleted) {
                        showToast('Report not found', 'warning');
                    } else {
                        showToast('Report deleted', 'success');
                        closeReportView();
                        refreshAllViews(toastRoot, data);
                    }
                } catch (err) {
                    console.error('Delete report failed:', err);
                    showToast('Failed to delete report', 'error');
                } finally {
                    deleteBtn.disabled = false;
                }
            };
        }

        const updateActionButtons = view.querySelectorAll('[data-update-action]');
        updateActionButtons.forEach(function (button) {
            button.addEventListener('click', async function (e) {
                e.stopPropagation();

                const action = button.getAttribute('data-update-action');
                const updateId = button.getAttribute('data-update-id');
                const existing = reportComments.find(function (c) { return String(c.id) === String(updateId); });
                if (!existing) {
                    showToast('Update not found', 'warning');
                    return;
                }

                if (!canManageComment(existing)) {
                    showToast('You can only modify your own updates', 'warning');
                    return;
                }

                try {
                    if (action === 'edit') {
                        const nextText = await openEditUpdateModal(String(existing.text || ''));
                        if (nextText === null) return;
                        const message = String(nextText).trim();
                        if (!message) {
                            showToast('Update cannot be empty', 'warning');
                            return;
                        }

                        const updatedReport = await updateReportComment(
                            report.id,
                            updateId,
                            getReporterDisplayName(),
                            grafanaUserLogin,
                            message
                        );
                        if (!updatedReport) {
                            showToast('Update not found', 'warning');
                            return;
                        }
                        showToast('Update edited', 'success');
                        openReportView(updatedReport);
                        refreshAllViews(toastRoot, data);
                        return;
                    }

                    if (action === 'delete') {
                        const ok = await openConfirmModal('Do you want to delete this update? This action cannot be undone.');
                        if (!ok) return;

                        const updatedReport = await deleteReportComment(report.id, updateId);
                        if (!updatedReport) {
                            showToast('Update not found', 'warning');
                            return;
                        }
                        showToast('Update deleted', 'success');
                        openReportView(updatedReport);
                        refreshAllViews(toastRoot, data);
                        return;
                    }
                } catch (err) {
                    console.error('Update action failed:', err);
                    showToast('Action failed', 'error');
                }
            });
        });

        modal.classList.add('show');
        modal.setAttribute('aria-hidden', 'false');
    }

    function openReportList(storeReports, panelData) {
        const modal = toastRoot.getElementById('report-view-modal');
        const view = toastRoot.getElementById('report-view');
        const list = toastRoot.getElementById('report-list');
        const title = toastRoot.getElementById('report-view-title');
        if (!modal || !view || !list || !storeReports || storeReports.length === 0) return;

        const sorted = storeReports.slice().sort(function (a, b) {
            return (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0);
        });
        const storeName = String(sorted[0].store || '').toUpperCase();

        if (title) title.textContent = `${storeName} Reports (${sorted.length})`;
        view.style.display = 'none';
        list.classList.add('show');

        list.innerHTML = sorted.map(function (report) {
            const statusClass = report.resolved ? 'resolved' : 'active';
            const statusLabel = report.resolved ? 'Auto Solved' : 'Active';
            const timeLabel = formatTimestamp(Date.parse(report.timestamp));
            const category = report.deviceType || report.device || '';
            const reporter = reportUserLabel(report);
            const desc = report.description || '';

            return `
                <button class="report-list-item" type="button" data-report-id="${report.id}">
                    <div class="report-list-meta">${escapeHtml(timeLabel)}</div>
                    <div class="report-list-main">
                        <div class="report-list-title">${escapeHtml(category)} - ${escapeHtml(reporter)}</div>
                        <div class="report-list-desc">${escapeHtml(desc)}</div>
                    </div>
                    <div>
                        <button type="button" class="report-comment-btn" data-list-action="update" data-report-id="${report.id}">Updates</button>
                        <div class="report-status-chip ${statusClass}" style="margin-top:6px;">${escapeHtml(statusLabel)}</div>
                    </div>
                </button>
            `;
        }).join('');

        const items = list.querySelectorAll('.report-list-item');
        items.forEach(function (item) {
            item.addEventListener('click', function () {
                const id = parseInt(item.getAttribute('data-report-id'), 10);
                const report = sorted.find(function (r) { return r.id === id; });
                if (report) openReportView(report);
            });
        });

        const updateButtons = list.querySelectorAll('[data-list-action="update"]');
        updateButtons.forEach(function (button) {
            button.addEventListener('click', async function (e) {
                e.stopPropagation();
                const id = parseInt(button.getAttribute('data-report-id'), 10);
                if (!Number.isFinite(id)) return;
                const report = sorted.find(function (r) { return r.id === id; });
                if (!report) {
                    showToast('Report not found', 'warning');
                    return;
                }

                const nextText = await openEditUpdateModal('');
                if (nextText === null) return;
                const message = String(nextText).trim();
                if (!message) {
                    showToast('Update cannot be empty', 'warning');
                    return;
                }

                try {
                    const updatedReport = await addReportComment(
                        report.id,
                        getReporterDisplayName(),
                        grafanaUserLogin,
                        message
                    );
                    if (!updatedReport) {
                        showToast('Report not found', 'warning');
                        return;
                    }

                    showToast('Update added', 'success');
                    refreshAllViews(toastRoot, panelData || data);
                    openReportView(updatedReport);
                } catch (err) {
                    console.error('Add update failed:', err);
                    showToast('Failed to add update', 'error');
                }
            });
        });

        modal.classList.add('show');
        modal.setAttribute('aria-hidden', 'false');
    }

    function getTimelineUiRoot(fallback) {
        return getDashboardRoot(fallback) || getTimelinePanelRoot(fallback) || fallback || toastRoot || null;
    }

    function timelineModalShown(htmlNode, modalId) {
        const el = timelineGetById(htmlNode, modalId);
        return !!(el && el.classList && el.classList.contains('show'));
    }

    function closeReportView(root) {
        const scope = getTimelineUiRoot(root);
        if (!scope) return;
        if (window.tlState.reportViewMode === 'device-ticket') {
            closeDeviceTicketFormState(scope);
            return;
        }
        window.tlState.reportViewMode = '';
        const modal = timelineGetById(scope, 'report-view-modal');
        if (!modal) return;
        modal.classList.remove('show');
        modal.setAttribute('aria-hidden', 'true');
        const list = timelineGetById(scope, 'report-list');
        if (list) list.classList.remove('show');
    }

    let timelineHelpStepIndex = 0;
    let timelineHelpVisitedSteps = new Set();

    const TIMELINE_HELP_PAGES = [
        {
            id: 'routers',
            title: 'Routers timeline',
            html: ''
                + '<p class="timeline-help-lead">Each store row shows WAN downtime. Colors and patterns tell you what failed and whether a report was filed.</p>'
                + '<div class="timeline-help-legend">'
                + '<div class="timeline-help-legend-item"><span class="timeline-help-swatch timeline-help-swatch--down" aria-hidden="true"></span><div><strong>Internet Down</strong><span>Full WAN outage — solid red bar.</span></div></div>'
                + '<div class="timeline-help-legend-item"><span class="timeline-help-swatch timeline-help-swatch--backup" aria-hidden="true"></span><div><strong>Primary Down</strong><span>Backup link still up — orange bar.</span></div></div>'
                + '<div class="timeline-help-legend-item"><span class="timeline-help-swatch timeline-help-swatch--down timeline-help-swatch--hatch-diag" aria-hidden="true"></span><div><strong>Reported</strong><span>White diagonal hatch on red or orange.</span></div></div>'
                + '<div class="timeline-help-legend-item"><span class="timeline-help-swatch timeline-help-swatch--down timeline-help-swatch--hatch-power" aria-hidden="true"></span><div><strong>Power Outage report</strong><span>Three white horizontal lines on the bar.</span></div></div>'
                + '</div>'
                + '<h4 class="timeline-help-subtitle">Category filters</h4>'
                + '<p>Use <strong>Internet Down</strong> / <strong>Primary Down</strong> chips above the timeline. Numbers in parentheses count downtime segments in the current Grafana time range.</p>'
                + '<h4 class="timeline-help-subtitle">Report category (per incident)</h4>'
                + '<p>Click a downtime bar to open a report: <strong>Network</strong>, <strong>Planned</strong>, <strong>Other</strong> (CRM link required for Network/Other), or <strong>Power Outage</strong> — only when the segment is <strong>Internet Down</strong>, not Primary Down.</p>'
                + '<p class="timeline-help-muted">You can only edit your own reports. Others open read-only with the CRM ticket number when linked.</p>'
        },
        {
            id: 'devices',
            title: 'Devices timeline',
            html: ''
                + '<p class="timeline-help-lead">Peripherals (price checkers, music, cash registers, switches) appear as rows per store. Status colors match Reporting / Live.</p>'
                + '<div class="timeline-help-legend">'
                + '<div class="timeline-help-legend-item"><span class="timeline-help-swatch timeline-help-swatch--device-down" aria-hidden="true"></span><div><strong>Unreported</strong><span>Solid red — still offline, no CRM report.</span></div></div>'
                + '<div class="timeline-help-legend-item"><span class="timeline-help-swatch timeline-help-swatch--device-backup timeline-help-swatch--device-hatch-diag" aria-hidden="true"></span><div><strong>Reported · Offline</strong><span>Red + white diagonal hatch.</span></div></div>'
                + '<div class="timeline-help-legend-item"><span class="timeline-help-swatch timeline-help-swatch--device-up timeline-help-swatch--device-hatch-diag" aria-hidden="true"></span><div><strong>Solved · reported</strong><span>Green + white diagonal hatch.</span></div></div>'
                + '<div class="timeline-help-legend-item"><span class="timeline-help-swatch timeline-help-swatch--device-solved-unreported" aria-hidden="true"></span><div><strong>Solved · Unreported</strong><span>Solid green — back online without report.</span></div></div>'
                + '</div>'
                + '<h4 class="timeline-help-subtitle">Filters</h4>'
                + '<p><strong>Category</strong> — All, Price Checkers <em>&gt;2h</em> (only incidents at least 2 hours offline), Music, Cash Registers, Switches.</p>'
                + '<p><strong>Status</strong> — All, Solved · reported, Solved · Unreported, Unreported, Reported · Offline. Category and Status counts use the same rules as the visible bars.</p>'
                + '<p>Click a bar to report or view CRM details. Lists on the right show <strong>Reported</strong> and <strong>Solved</strong> cards for the selected range.</p>'
        },
        {
            id: 'shortcuts',
            title: 'Shortcuts & multi-select',
            html: ''
                + '<p class="timeline-help-lead">Select several segments and file one CRM link for all of them (Routers or Devices).</p>'
                + '<ul class="timeline-help-list">'
                + '<li><span class="timeline-help-kbd">Ctrl</span> + click a segment — add or remove from selection (<strong>unreported</strong> solid red on Devices only).</li>'
                + '<li><span class="timeline-help-kbd">Ctrl</span> + <span class="timeline-help-kbd">Shift</span> + click — select every unreported segment between the anchor and the current one (same store row on Routers, same device row on Devices).</li>'
                + '<li>When at least one segment is selected, the <strong>Multiple Report</strong> bar appears — one CRM link and tag/category for all selected segments.</li>'
                + '<li><span class="timeline-help-kbd">Escape</span> — closes an open modal first; otherwise clears the selection (same as <strong>Clear selection</strong>).</li>'
                + '</ul>'
                + '<p class="timeline-help-muted">Re-open this tour anytime with the <strong>?</strong> button next to the time range.</p>'
        }
    ];

    function resetTimelineHelpVisitState() {
        timelineHelpVisitedSteps = new Set();
    }

    function renderTimelineHelpStep(root, stepIndex) {
        const pages = TIMELINE_HELP_PAGES;
        const idx = Math.max(0, Math.min(stepIndex, pages.length - 1));
        timelineHelpStepIndex = idx;
        timelineHelpVisitedSteps.add(idx);
        const page = pages[idx];

        const stepLabel = root.getElementById('timeline-help-step-label');
        const title = root.getElementById('timeline-help-title');
        const body = root.getElementById('timeline-help-body');
        const stepsEl = root.getElementById('timeline-help-steps');
        const backBtn = root.getElementById('timeline-help-back');
        const forwardBtn = root.getElementById('timeline-help-forward');

        if (stepLabel) stepLabel.textContent = 'Step ' + (idx + 1) + ' of ' + pages.length;
        if (title) title.textContent = page.title;
        if (body) body.innerHTML = page.html;

        if (stepsEl) {
            stepsEl.innerHTML = pages.map(function (p, i) {
                const active = i === idx ? ' is-active' : '';
                const done = timelineHelpVisitedSteps.has(i) && i !== idx ? ' is-done' : '';
                return '<span class="timeline-help-step-dot' + active + done + '" role="presentation" data-step="' + i + '" title="' + escapeAttr(p.title) + '"></span>';
            }).join('');
        }

        const isFirst = idx === 0;
        const isLast = idx === pages.length - 1;

        if (backBtn) {
            backBtn.classList.toggle('timeline-help-nav-btn--off', isFirst);
            if (isFirst) {
                backBtn.setAttribute('hidden', '');
                backBtn.disabled = true;
                backBtn.tabIndex = -1;
            } else {
                backBtn.removeAttribute('hidden');
                backBtn.disabled = false;
                backBtn.tabIndex = 0;
            }
        }
        if (forwardBtn) {
            forwardBtn.hidden = false;
            forwardBtn.disabled = false;
            if (isLast) {
                forwardBtn.textContent = 'Got it';
                forwardBtn.setAttribute('data-action', 'done');
            } else {
                forwardBtn.textContent = 'Next page';
                forwardBtn.setAttribute('data-action', 'next');
            }
        }
    }

    function markTimelineHelpTourDone() {
        try {
            localStorage.setItem(STORAGE_KEY_TIMELINE_HELP_DONE, '1');
        } catch (e) { /* ignore */ }
    }

    function maybeShowTimelineHelpTour(root) {
        try {
            if (localStorage.getItem(STORAGE_KEY_TIMELINE_HELP_DONE)) return;
        } catch (e) { /* show tour */ }
        openTimelineHelpModal(root, 0);
    }

    /** Escape: close popups/modals first, else same as Clear selection. */
    function handleTimelineEscapeKey(fallbackRoot) {
        const uiRoot = getTimelineUiRoot(fallbackRoot);
        if (!uiRoot) return false;

        const tagMenu = timelineGetById(uiRoot, 'pc-ticket-tag-menu');
        if (tagMenu && !tagMenu.hidden) {
            closePcTicketTagMenu(uiRoot);
            return true;
        }

        const tooltip = getTimelineTooltipEl(uiRoot) || timelineGetById(uiRoot, 'timeline-tooltip');
        if (tooltip && tooltip.classList.contains('show')) {
            hideTimelineTooltip(tooltip);
            return true;
        }

        if (timelineModalShown(uiRoot, 'timeline-help-modal')) {
            closeTimelineHelpModal(uiRoot);
            return true;
        }

        if (timelineModalShown(uiRoot, 'confirm-modal')) {
            const cancelBtn = timelineGetById(uiRoot, 'confirm-cancel');
            if (cancelBtn) cancelBtn.click();
            else {
                const confirmModal = timelineGetById(uiRoot, 'confirm-modal');
                if (confirmModal) {
                    confirmModal.classList.remove('show');
                    confirmModal.setAttribute('aria-hidden', 'true');
                }
            }
            return true;
        }

        if (timelineModalShown(uiRoot, 'edit-update-modal')) {
            const cancelBtn = timelineGetById(uiRoot, 'edit-update-cancel');
            if (cancelBtn) cancelBtn.click();
            else {
                const editModal = timelineGetById(uiRoot, 'edit-update-modal');
                if (editModal) {
                    editModal.classList.remove('show');
                    editModal.setAttribute('aria-hidden', 'true');
                }
            }
            return true;
        }

        if (timelineModalShown(uiRoot, 'report-view-modal')) {
            closeReportView(uiRoot);
            return true;
        }

        if (window.tlState.deviceBulkSelection.size > 0
            || window.tlState.routerBulkSelection.size > 0) {
            clearTimelineBulkSelection(uiRoot);
            return true;
        }
        return false;
    }

    function openTimelineHelpModal(root, stepIndex, resetVisitState) {
        const modal = root.getElementById('timeline-help-modal');
        if (!modal) return;
        const step = stepIndex == null ? 0 : stepIndex;
        if (resetVisitState || step === 0) resetTimelineHelpVisitState();
        renderTimelineHelpStep(root, step);
        modal.classList.add('show');
        modal.setAttribute('aria-hidden', 'false');
    }

    function closeTimelineHelpModal(root, markDone) {
        const modal = root.getElementById('timeline-help-modal');
        if (!modal) return;
        modal.classList.remove('show');
        modal.setAttribute('aria-hidden', 'true');
        if (markDone) markTimelineHelpTourDone();
    }

    function bindTimelineHelpModal(root) {
        const btn = root.getElementById('timeline-help-btn');
        const modal = root.getElementById('timeline-help-modal');
        const closeBtn = root.getElementById('timeline-help-close');
        const forwardBtn = root.getElementById('timeline-help-forward');
        const backBtn = root.getElementById('timeline-help-back');
        const stepsEl = root.getElementById('timeline-help-steps');

        if (btn && !btn._timelineHelpBound) {
            btn._timelineHelpBound = true;
            btn.addEventListener('click', function () {
                openTimelineHelpModal(root, 0, true);
            });
        }
        function closeWithoutDone() {
            closeTimelineHelpModal(root, false);
        }
        function finishTour() {
            closeTimelineHelpModal(root, true);
        }
        if (closeBtn && !closeBtn._timelineHelpBound) {
            closeBtn._timelineHelpBound = true;
            closeBtn.addEventListener('click', closeWithoutDone);
        }
        if (forwardBtn && !forwardBtn._timelineHelpBound) {
            forwardBtn._timelineHelpBound = true;
            forwardBtn.addEventListener('click', function () {
                const action = forwardBtn.getAttribute('data-action') || 'next';
                if (action === 'done') {
                    finishTour();
                    return;
                }
                if (timelineHelpStepIndex >= TIMELINE_HELP_PAGES.length - 1) return;
                renderTimelineHelpStep(root, timelineHelpStepIndex + 1);
            });
        }
        if (backBtn && !backBtn._timelineHelpBound) {
            backBtn._timelineHelpBound = true;
            backBtn.addEventListener('click', function () {
                if (timelineHelpStepIndex <= 0) return;
                renderTimelineHelpStep(root, timelineHelpStepIndex - 1);
            });
        }
        if (stepsEl && !stepsEl._timelineHelpBound) {
            stepsEl._timelineHelpBound = true;
            stepsEl.addEventListener('click', function (e) {
                const dot = e.target.closest('.timeline-help-step-dot[data-step]');
                if (!dot) return;
                const step = parseInt(dot.getAttribute('data-step'), 10);
                if (Number.isFinite(step)) renderTimelineHelpStep(root, step);
            });
        }
        if (modal && !modal._timelineHelpBackdropBound) {
            modal._timelineHelpBackdropBound = true;
            modal.addEventListener('click', function (e) {
                if (e.target === modal) closeWithoutDone();
            });
        }
    }

    async function refreshAllViews(htmlNode, data, options) {
        const opts = options || {};
        const panelNode = getDashboardRoot(htmlNode) || htmlNode;
        const panelData = getPanelData(data);
        if (panelData) setPanelData(panelData);
        updateTimelineChrome(panelNode);
        if (getTimelineMode() === 'devices') {
            try {
                if (opts.forceDeviceLists) await syncDeviceReportingLists(true, panelData);
                else await syncDeviceReportingLists(false, panelData);
            } catch (e) { /* render with cache */ }
        } else if (opts.forceReports) {
            try { await syncReports(true); } catch (e) { /* render with cache */ }
        } else {
            try { await syncReports(false); } catch (e) { /* render with cache */ }
        }
        renderTimeline(panelNode, panelData);
        renderIncidentReportsList(panelNode, panelData);
        updateTimelineBulkReportBar(panelNode);
        refreshBulkSegmentHighlights(panelNode);
        if (getTimelineMode() === 'devices') {
            updateDeviceFilterChipCounts(panelNode, panelData);
        } else if (getTimelineMode() === 'stores') {
            updateRouterFilterChipCounts(panelNode, panelData);
        }
    }

    function exportReportsCSV() {
        const reports = (window.tlState.reportsCache || []).slice().sort(function (a, b) {
            return (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0);
        });
        const d = ',';
        const headers = ['Timestamp', 'Store', 'Category', 'Description', 'User', 'Status', 'Start Date', 'End Date', 'Duration', 'Comments'];
        const rows = reports.map(function (r) {
            const startTs = Date.parse(r.timelineStart || '');
            const endTs = Date.parse(r.timelineEnd || '');
            const hasWindow = Number.isFinite(startTs) && Number.isFinite(endTs);
            const startLabel = hasWindow ? formatDateTime(new Date(startTs)) : '';
            const endLabel = hasWindow ? formatDateTime(new Date(endTs)) : '';
            const durationLabel = hasWindow ? formatDuration(Math.max(endTs - startTs, 0)) : '';

            return [
                csvEscape(formatDateTime(new Date(r.timestamp)), d),
                csvEscape(r.store, d),
                csvEscape(r.deviceType || r.device || '', d),
                csvEscape(r.description, d),
                csvEscape(reportUserLabel(r), d),
                csvEscape(r.resolved ? 'Auto Solved' : 'Active', d),
                csvEscape(startLabel, d),
                csvEscape(endLabel, d),
                csvEscape(durationLabel, d),
                csvEscape(countTotalComments(r.comments), d)
            ].join(d);
        });

        const csv = '\uFEFF' + headers.map(function (h) { return csvEscape(h, d); }).join(d) + '\n' + rows.join('\n');
        downloadFile(csv, 'incident_reports_' + new Date().toISOString().split('T')[0] + '.csv', 'text/csv;charset=utf-8;');
    }

    function exportTimelineCSV(data) {
        const panelData = getPanelData(data);
        const displayRange = getTimelineDisplayRange(panelData);
        const rangeFrom = displayRange.minTime;
        const rangeTo = displayRange.maxTime;

        if (getTimelineMode() === 'devices') {
            const minTime = displayRange.minTime;
            const maxTime = displayRange.maxTime;
            const deviceRows = buildDeviceTimelineRows(getDeviceIncidentsForView(), minTime, maxTime);
            const rows = [];
            deviceRows.forEach(function (row) {
                row.segments.forEach(function (segment) {
                    rows.push([
                        csvEscape(row.storeKey, ','),
                        csvEscape(row.deviceTypeLabel || formatDeviceTimelineTypeLabel(row.deviceType, row.deviceCategory), ','),
                        csvEscape(row.deviceSlotLabel || formatDeviceTimelineSlotLabel(row.deviceName, row.deviceType), ','),
                        csvEscape(deviceSegmentStatusLabel(segment.status), ','),
                        csvEscape(formatDateTime(new Date(segment.startTime)), ','),
                        csvEscape(formatDateTime(new Date(segment.endTime)), ','),
                        csvEscape(formatDuration(Math.max(segment.endTime - segment.startTime, 0)), ',')
                    ].join(','));
                });
            });
            const headers = ['Store', 'Type', 'Device', 'Status', 'Start', 'End', 'Duration'];
            const csv = '\uFEFF' + headers.join(',') + '\n' + rows.join('\n');
            downloadFile(csv, 'device_timeline_' + new Date().toISOString().split('T')[0] + '.csv', 'text/csv;charset=utf-8;');
            return;
        }

        const rows = [];
        historyTimeSeriesData.forEach(function (device) {
            const points = (device.dataPoints || []).slice().sort(function (a, b) { return a.time - b.time; });
            if (!points.length) return;

            const maxTime = Number.isFinite(rangeTo) ? rangeTo : points[points.length - 1].time;
            const segments = buildSegments(points, maxTime).filter(function (segment) {
                return isRouterDowntimeSegmentStatus(segment.status);
            });

            segments.forEach(function (segment) {
                const start = segment.startTime;
                const end = segment.endTime;
                if (Number.isFinite(rangeFrom) && end < rangeFrom) return;
                if (Number.isFinite(rangeTo) && start > rangeTo) return;

                const statusLabel = routerSegmentDowntimeLabel(segment.status);
                if (!statusLabel) return;
                rows.push([
                    csvEscape(device.name, ','),
                    csvEscape(statusLabel, ','),
                    csvEscape(formatDateTime(new Date(start)), ','),
                    csvEscape(formatDateTime(new Date(end)), ','),
                    csvEscape(formatDuration(Math.max(end - start, 0)), ',')
                ].join(','));
            });
        });

        const headers = ['Store', 'Status', 'Start', 'End', 'Duration'];
        const csv = '\uFEFF' + headers.join(',') + '\n' + rows.join('\n');
        downloadFile(csv, 'timeline_status_' + new Date().toISOString().split('T')[0] + '.csv', 'text/csv;charset=utf-8;');
    }

    function deviceReportingRowMatchesSearch(row) {
        if (!incidentSearchQuery) return true;
        const hay = [
            row.store_code,
            row.device_name,
            row.device_type,
            row.owner_name,
            row.report_tag,
            row.ticket_url,
            reportTagLabel(row.report_tag, '')
        ].join(' ').toLowerCase();
        return hay.includes(incidentSearchQuery);
    }

    function renderDeviceReportingCard(row, sectionKind, htmlNode, data) {
        const storeCode = String(row.store_code || '').trim();
        const deviceName = String(row.device_name || '').trim();
        const deviceType = String(row.device_type || '').trim();
        const owner = String(row.owner_name || '').trim() || '—';
        const tagRaw = String(row.report_tag || '').trim();
        const tagLabel = tagRaw ? reportTagLabel(tagRaw, tagRaw) : '—';
        const ticketUrl = String(row.ticket_url || '').trim();
        const startMs = toEpochMs(row.incident_offline_started_at || row.offline_started_at);
        const endMs = toEpochMs(row.incident_offline_ended_at || row.offline_ended_at);
        const isOpen = String(row.incident_status || '').toLowerCase() === 'open';
        const statusClass = sectionKind === 'Solved' ? 'resolved' : 'active';
        const deviceLabel = formatDeviceTicketTitle(deviceName, deviceType);
        const startLabel = Number.isFinite(startMs) ? formatDowntimeDateTime(new Date(startMs)) : '—';
        const endLabel = isOpen || !Number.isFinite(endMs)
            ? 'Unresolved'
            : formatDowntimeDateTime(new Date(endMs));
        let durationLabel = '—';
        if (Number.isFinite(startMs)) {
            const endForDur = Number.isFinite(endMs) ? endMs : Date.now();
            durationLabel = formatDowntimeDuration(Math.max(0, endForDur - startMs));
        }
        const ticketId = extractCrmTaskIdFromTicketUrl(ticketUrl);
        const ticketDd = ticketUrl
            ? '<a class="device-report-ticket-link" href="' + escapeAttr(crmTicketLinkHref(ticketUrl)) + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">'
                + escapeHtml(ticketId || 'CRM Link') + '</a>'
            : '<span class="device-report-card__value--muted">No link</span>';

        return ''
            + '<div class="incident-card device-report-card ' + statusClass + '" role="button" tabindex="0"'
            + ' data-device-name="' + escapeAttr(deviceName) + '"'
            + ' data-device-type="' + escapeAttr(deviceType) + '"'
            + ' data-store="' + escapeAttr(storeCode) + '"'
            + ' data-incident-id="' + escapeAttr(row.incident_id != null ? row.incident_id : '') + '"'
            + ' data-start-time="' + escapeAttr(Number.isFinite(startMs) ? startMs : '') + '"'
            + ' data-end-time="' + escapeAttr(Number.isFinite(endMs) ? endMs : '') + '"'
            + ' data-section="' + escapeAttr(sectionKind) + '">'
            + '<div class="device-report-card__header">'
            + '<div class="device-report-card__identity">'
            + '<span class="device-report-card__store">' + escapeHtml(getLocationNumber(storeCode)) + '</span>'
            + '<span class="device-report-card__device">' + escapeHtml(deviceLabel) + '</span>'
            + '</div>'
            + '</div>'
            + '<dl class="device-report-card__details">'
            + '<div class="device-report-card__field"><dt>Tag</dt><dd>' + escapeHtml(tagLabel) + '</dd></div>'
            + '<div class="device-report-card__field"><dt>Owner</dt><dd>' + escapeHtml(owner) + '</dd></div>'
            + '<div class="device-report-card__field"><dt>Ticket</dt><dd>' + ticketDd + '</dd></div>'
            + '<div class="device-report-card__field"><dt>Start</dt><dd>' + escapeHtml(startLabel) + '</dd></div>'
            + '<div class="device-report-card__field"><dt>End</dt><dd class="' + (isOpen ? 'device-report-card__value--open' : '') + '">' + escapeHtml(endLabel) + '</dd></div>'
            + '<div class="device-report-card__field"><dt>Duration</dt><dd class="device-report-card__duration">' + escapeHtml(durationLabel) + '</dd></div>'
            + '</dl>'
            + '</div>';
    }

    function bindDeviceReportingCardClicks(container, htmlNode, data) {
        if (!container || container._deviceReportCardsBound) return;
        container._deviceReportCardsBound = true;
        container.addEventListener('click', function (e) {
            const card = e.target.closest('.device-report-card');
            if (!card) return;
            const deviceName = card.getAttribute('data-device-name');
            const deviceType = card.getAttribute('data-device-type');
            const storeKey = card.getAttribute('data-store');
            const incidentId = card.getAttribute('data-incident-id');
            const startTime = parseInt(card.getAttribute('data-start-time'), 10);
            const endTime = parseInt(card.getAttribute('data-end-time'), 10);
            const section = card.getAttribute('data-section') || 'Reported';
            const repRow = findTimelineReportingRow(incidentId, deviceName, section, startTime);
            const inc = findDeviceIncidentForSegment(incidentId, deviceName, storeKey, startTime, endTime);
            const visualStatus = section === 'Solved' ? 'up' : 'backup';
            openDeviceReportView(htmlNode, inc, visualStatus, data, repRow);
        });
        container.addEventListener('keydown', function (e) {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            const card = e.target.closest('.device-report-card');
            if (!card) return;
            e.preventDefault();
            card.click();
        });
    }

    function renderDeviceIncidentReportsList(htmlNode, data) {
        const list = htmlNode.getElementById('incident-reports-list');
        if (!list) return;

        const timelineLists = buildDeviceReportingListsFromTimeline(data);
        window.tlState.deviceTimelineReportedList = timelineLists.reported;
        window.tlState.deviceTimelineSolvedList = timelineLists.solved;

        const reported = timelineLists.reported.filter(deviceReportingRowMatchesSearch);
        const solved = timelineLists.solved.filter(deviceReportingRowMatchesSearch);

        const reportedHtml = reported.length
            ? reported.map(function (row) { return renderDeviceReportingCard(row, 'Reported', htmlNode, data); }).join('')
            : '<div class="incident-empty incident-empty--compact">No reported incidents</div>';
        const solvedHtml = solved.length
            ? solved.map(function (row) { return renderDeviceReportingCard(row, 'Solved', htmlNode, data); }).join('')
            : '<div class="incident-empty incident-empty--compact">No solved incidents</div>';

        list.innerHTML = ''
            + '<div class="device-incident-reports-grid">'
            + '<section class="device-incident-reports-section">'
            + '<h4 class="device-incident-reports-heading">'
            + 'Reported <span class="device-incident-reports-count">' + reported.length + '</span></h4>'
            + '<div class="device-incident-reports-column" id="device-reported-column">' + reportedHtml + '</div>'
            + '</section>'
            + '<section class="device-incident-reports-section">'
            + '<h4 class="device-incident-reports-heading">'
            + 'Solved <span class="device-incident-reports-count">' + solved.length + '</span></h4>'
            + '<div class="device-incident-reports-column" id="device-solved-column">' + solvedHtml + '</div>'
            + '</section>'
            + '</div>';

        bindDeviceReportingCardClicks(list, htmlNode, data);
    }

    function renderIncidentReportsList(htmlNode, data) {
        const list = timelineGetById(htmlNode, 'incident-reports-list');
        const summary = timelineGetById(htmlNode, 'incident-summary');
        if (!list) return;

        if (getTimelineMode() === 'devices') {
            renderDeviceIncidentReportsList(htmlNode, data);
            return;
        }

        const panelRange = getReportsFilterRange(data);

        const reports = (window.tlState.reportsCache || []).slice().sort(function (a, b) {
            return (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0);
        });

        const scoped = reports.filter(function (report) {
            return reportInPanelRange(report, panelRange);
        });

        const filtered = scoped.filter(function (report) {
            if (!incidentSearchQuery) return true;
            const hay = [
                report.store,
                report.deviceType || report.device || '',
                report.description,
                reportUserLabel(report),
                report.resolved ? 'solved' : 'active'
            ].join(' ').toLowerCase();
            return hay.includes(incidentSearchQuery);
        });

        if (summary) {
            summary.textContent = `${filtered.length} / ${scoped.length} reports`;
        }

        if (!filtered.length) {
            list.innerHTML = '<div class="incident-empty">No incident reports found</div>';
            return;
        }

        list.innerHTML = filtered.map(function (report) {
            const statusClass = report.resolved ? 'resolved' : 'active';
            const statusLabel = report.resolved ? 'Auto Solved' : 'Active';
            const canOwnerActions = canModifyReport(report);
            const updatesCount = countTotalComments(report.comments);
            const ticketBadge = reportTicketIdBadgeHtml(report);

            const canEditActions = `
                ${canOwnerActions ? `<button type="button" class="incident-action danger" data-action="delete" data-id="${report.id}">Delete</button>` : ''}
            `;

            const updatesLabel = updatesCount > 0 ? `Updates (${updatesCount})` : 'Updates';
            const updatedAction = `<button type="button" class="incident-action incident-comments-badge" data-action="updated" data-id="${report.id}">${updatesLabel}</button>`;

            return `
                <div class="incident-card ${statusClass}" data-id="${report.id}">
                    <div class="incident-head">
                        <div class="incident-meta">
                            <span class="incident-store">${escapeHtml(getLocationNumber(report.store || ''))}</span>
                            <span class="incident-category">${escapeHtml(report.deviceType || report.device || '')}</span>
                            <span class="incident-status ${statusClass}">${statusLabel}</span>
                        </div>
                    </div>
                    <div class="incident-main">
                        <div class="incident-desc">${escapeHtml(routerReportDowntimeLabel(report))}</div>
                        <div class="incident-actions">
                            ${ticketBadge}
                            ${canEditActions}
                            ${updatedAction}
                        </div>
                    </div>
                    <div class="incident-user">${escapeHtml(reportUserLabel(report))} · ${escapeHtml(formatReportDateTime(report.timestamp))}</div>
                </div>
            `;
        }).join('');

        const actionButtons = list.querySelectorAll('[data-action]');
        actionButtons.forEach(function (button) {
            button.addEventListener('click', async function (e) {
                if (e) {
                    e.stopPropagation();
                    if (typeof e.preventDefault === 'function') e.preventDefault();
                }

                const action = button.getAttribute('data-action');
                const id = parseInt(button.getAttribute('data-id'), 10);
                if (!Number.isFinite(id)) return;

                const currentReport = (window.tlState.reportsCache || []).find(function (r) { return r.id === id; });
                if (!currentReport) {
                    showToast('Report not found', 'warning');
                    return;
                }

                const canOwnerActions = canModifyReport(currentReport);

                if (action === 'delete' && !canOwnerActions) {
                    showToast('You can delete only your own reports', 'warning');
                    return;
                }

                try {
                    if (action === 'delete') {
                        const ok = await openConfirmModal('Do you want to delete this report? This action cannot be undone.');
                        if (!ok) return;
                        await deleteReport(id);
                        showToast('Report deleted', 'success');
                        await publishReportsUi(getDashboardRoot(htmlNode) || htmlNode, data);
                        return;
                    }

                    if (action === 'updated') {
                        if (!canOwnerActions) {
                            openReportView(currentReport);
                            return;
                        }
                        const commentsCount = countTotalComments(currentReport.comments);
                        if (commentsCount === 0) {
                            const nextText = await openEditUpdateModal('');
                            if (nextText === null) return;
                            const message = String(nextText).trim();
                            if (!message) {
                                showToast('Update cannot be empty', 'warning');
                                return;
                            }

                            const updatedReport = await addReportComment(
                                currentReport.id,
                                getReporterDisplayName(),
                                grafanaUserLogin,
                                message
                            );
                            if (!updatedReport) {
                                showToast('Report not found', 'warning');
                                return;
                            }

                            showToast('Update added', 'success');
                            await publishReportsUi(getDashboardRoot(htmlNode) || htmlNode, data);
                            openReportView(updatedReport);
                            return;
                        }

                        openReportView(currentReport);
                        return;
                    }
                } catch (err) {
                    console.error('[Timeline] Incident action failed:', err);
                    const msg = err && err.message ? String(err.message) : 'Action failed';
                    showToast(msg.length > 120 ? 'Action failed' : msg, 'error');
                }
            });
        });

    }

    // =====================================================================
    // INITIALIZATION
    // =====================================================================

    function initTimelineImpl(data, htmlNode) {
        htmlNode = ensureDomScope(htmlNode);
        toastRoot = htmlNode;
        setPanelData(data);
        applyRouterSeriesFromPanelData(data);

        const syncIdentity = resolveIdentity(data);
        if (syncIdentity) {
            grafanaDisplayName = normalizeUsername(syncIdentity.displayName) || 'Unknown User';
            grafanaUserLogin = normalizeUsername(syncIdentity.login);
            localStorage.setItem(STORAGE_KEY_REPORTER, grafanaDisplayName);
            if (grafanaUserLogin) {
                localStorage.setItem(STORAGE_KEY_REPORTER_LOGIN, grafanaUserLogin);
            }
        }

        resolveIdentityAsync().then(function (identity) {
            if (identity) {
                grafanaDisplayName = normalizeUsername(identity.displayName) || grafanaDisplayName;
                grafanaUserLogin = normalizeUsername(identity.login) || grafanaUserLogin;
                localStorage.setItem(STORAGE_KEY_REPORTER, grafanaDisplayName);
                if (grafanaUserLogin) {
                    localStorage.setItem(STORAGE_KEY_REPORTER_LOGIN, grafanaUserLogin);
                }
            }
        });

        setupTicketForm(htmlNode, data);

        const viewModal = htmlNode.getElementById('report-view-modal');
        const viewClose = htmlNode.getElementById('report-view-close');
        if (viewClose) viewClose.onclick = closeReportView;
        if (viewModal) {
            viewModal.onclick = function (e) {
                if (e.target === viewModal) closeReportView();
            };
        }

        const exportTimelineBtn = htmlNode.getElementById('menu-export-csv');
        const exportReportsBtn = htmlNode.getElementById('menu-export-reports-csv');

        if (exportTimelineBtn) {
            exportTimelineBtn.onclick = function () {
                exportTimelineCSV(data);
                showToast('Timeline CSV exported', 'success');
            };
        }

        if (exportReportsBtn) {
            exportReportsBtn.onclick = function () {
                exportReportsCSV();
                showToast('Reports CSV exported', 'success');
            };
        }

        const incidentSearch = htmlNode.getElementById('incident-search');

        if (incidentSearch) {
            incidentSearch.oninput = function () {
                incidentSearchQuery = String(this.value || '').trim().toLowerCase();
                renderIncidentReportsList(htmlNode, data);
            };
        }

        const timelineTooltip = getTimelineTooltipEl(htmlNode);
        if (timelineTooltip) {
            rememberTimelineTooltipHome(timelineTooltip);
            restoreTimelineTooltipToPanel(timelineTooltip);
            window.tlState.tooltipEl = timelineTooltip;
        }

        bindTimelineModeHandlers(htmlNode);
        bindTimelineHelpModal(htmlNode);
        updateTimelineChrome(htmlNode);
        setTimeout(function () { maybeShowTimelineHelpTour(htmlNode); }, 400);

        if (getTimelineMode() === 'devices') {
            Promise.all([
                syncDeviceIncidents(true, data),
                syncDeviceReportingLists(true, data)
            ]).then(function () {
                refreshAllViews(htmlNode);
            }).catch(function (err) {
                console.error('[Timeline] Initial device incidents load failed:', err);
                const wrapper = htmlNode.getElementById('timeline-wrapper');
                if (wrapper) {
                    wrapper.innerHTML = '<div class="timeline-loading">Could not load device incidents. Check /incidents-api proxy.</div>';
                }
            });
        } else {
            refreshAllViews(htmlNode);
        }

        (async function () {
            await syncReports(true);
            if (getTimelineMode() === 'stores') {
                refreshAllViews(htmlNode);
            }
        })();

        if (!window.__tlCleanupBound) {
            window.addEventListener('beforeunload', cleanupRuntimeTimers);
            window.__tlCleanupBound = true;
        }

        if (window.tlInterval) clearInterval(window.tlInterval);
        window.tlInterval = setInterval(async function () {
            if (document.visibilityState !== 'visible') return;
            const panelData = getPanelData();
            await syncReports(false);
            if (getTimelineMode() === 'devices') {
                try {
                    await Promise.all([
                        syncDeviceIncidents(false, panelData),
                        syncDeviceReportingLists(false, panelData)
                    ]);
                } catch (err) {
                    console.warn('[Timeline] Device incidents refresh failed:', err);
                }
            }
            refreshAllViews(htmlNode);
        }, 30000);
    }

export function initTimeline(data, htmlNode) {
    if (!htmlNode) {
        console.error('[Timeline] No htmlNode provided');
        return;
    }
    return _initTimeline(data, ensureDomScope(htmlNode));
}

export function destroyTimeline() {
    cleanupRuntimeTimers();
    if (window.tlInterval) {
        clearInterval(window.tlInterval);
        window.tlInterval = null;
    }
}

const _initTimeline = initTimelineImpl;
