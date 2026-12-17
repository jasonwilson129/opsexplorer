// ==UserScript==
// @name         Pulse Ops Explorer
// @namespace    dropx.pickups.explorer
// @version      2.8.3
// @description  Interactive shop, service center and parcel dashboard for Pulse
// @match        https://pulse.wearedropx.com/*
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const VERSION = '2.8.3';
    const ORIGIN = location.origin;
    const SETTINGS_KEY = 'pulseOpsExplorer.settings';
    const HISTORY_KEY = 'pulseOpsExplorer.history';
    const LOGIN = 'Pulse login needed. Log in to Pulse in this tab and try again.';

    // Running the script again (e.g. clicking the bookmarklet twice) just opens the dashboard.
    if (window.__pulseOpsExplorer) {
        window.__pulseOpsExplorer.open();
        return;
    }

    ////////////////////////////////////////////////////////////
    // SETTINGS AND HISTORY (remembered in this browser only)
    ////////////////////////////////////////////////////////////

    function readJson(key) {
        try { return JSON.parse(localStorage.getItem(key)) || {}; }
        catch (e) { return {}; }
    }

    function writeJson(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); }
        catch (e) { /* storage blocked: lasts for this session only */ }
    }

    const settings = Object.assign(
        { threshold: 5, delayMs: 800, columns: {}, parcelKey: '', outsideKey: '', ghostDays: 10, ghostField: '', ghostScanDays: 10 },
        readJson(SETTINGS_KEY)
    );

    function saveSettings() {
        writeJson(SETTINGS_KEY, settings);
    }

    ////////////////////////////////////////////////////////////
    // STATE
    ////////////////////////////////////////////////////////////

    const state = {
        win: null,
        doc: null,
        rawShops: [],
        shops: [],
        loadedAt: null,
        sc: 'ALL',
        tab: 'today',
        storeView: 'critical',
        q: '',
        sort: {},
        limit: {},
        openPicker: null,
        rollupBy: 'sc',
        parcelScope: 'critical',
        parcels: {},        // shopId -> { arrays, error, at }
        details: {},        // shopId -> last pickup details from the shop's PUDO points page
        tickets: null,      // { rows, error, at, source }
        ticketIndex: {},    // shopId -> [tickets]
        ticketsLoading: false,
        ticketView: 'open',
        routes: null,       // { rows, error, at, source }
        routesLoading: false,
        routeView: 'nodriver',
        job: null,          // one page-loading job at a time: { kind: 'parcels' | 'details', ... }
        lastJob: null,
        outside: null,      // { arrays, error, at }
        outsideSource: 'live',
        outsideLayout: 'grouped',
        outsideLoading: false,
        dqa: null,
        dqaName: '',
        shopsLoading: false,
        allShops: null      // { total, added, at } after "Load all shops"
    };

    ////////////////////////////////////////////////////////////
    // SMALL HELPERS
    ////////////////////////////////////////////////////////////

    const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const lc = v => String(v ?? '').toLowerCase();
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

    function fmtDateTime(d) {
        return new Intl.DateTimeFormat('en-US', {
            weekday: 'short', year: 'numeric', month: 'short',
            day: 'numeric', hour: 'numeric', minute: '2-digit'
        }).format(d);
    }

    function fmtTime(d) {
        return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(d);
    }

    function localDateKey(d) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    ////////////////////////////////////////////////////////////
    // DATE / ROUTE HELPERS
    ////////////////////////////////////////////////////////////

    function todayYYMMDD() {
        const now = new Date();
        return String(now.getFullYear()).slice(-2)
            + String(now.getMonth() + 1).padStart(2, '0')
            + String(now.getDate()).padStart(2, '0');
    }

    function routeDateOf(routeName) {
        const m = String(routeName || '').match(/^(\d{6})_/);
        return m ? m[1] : null;
    }

    function isStaleRoute(routeName) {
        const d = routeDateOf(routeName);
        return !d || d !== todayYYMMDD();
    }

    function routeAge(routeName) {
        if (!routeName) return { label: 'Missing', days: null };
        const d = routeDateOf(routeName);
        if (!d) return { label: 'Legacy', days: null };
        const routeDt = new Date(2000 + Number(d.slice(0, 2)), Number(d.slice(2, 4)) - 1, Number(d.slice(4, 6)));
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const days = Math.round((today - routeDt) / 86400000);
        if (days < 0) return { label: 'Future', days };
        return { label: plural(days, 'day'), days };
    }

    const LAST_PICKUP_RE = /last.*(pick.?up|collect)|(pick.?up|collect).*(last|latest|recent)/i;

    function fmtWhen(v) {
        const n = Number(v);
        const dt = Number.isFinite(n) && n > 1e11 ? new Date(n) : new Date(v);
        if (isNaN(dt)) return { text: String(v), ts: null };
        return {
            text: new Intl.DateTimeFormat('en-US', {
                month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
            }).format(dt),
            ts: dt.getTime()
        };
    }

    function lastPickupOf(shop, flat) {
        // 1) a Pulse field like lastPickupAt / lastSuccessfulPickup, if Pulse sends one
        const key = Object.keys(flat).find(k =>
            LAST_PICKUP_RE.test(k) && flat[k] != null && flat[k] !== '');
        if (key) return fmtWhen(flat[key]);

        // 2) fallback: the date of the last route, only if that route is marked completed
        const d = routeDateOf(shop.activeRouteName);
        if (d && /complet|done|finish/i.test(shop.activeRouteStatus || '')) {
            const dt = new Date(2000 + Number(d.slice(0, 2)), Number(d.slice(2, 4)) - 1, Number(d.slice(4, 6)));
            return {
                text: 'route completed ' + new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(dt),
                ts: dt.getTime()
            };
        }
        return { text: '', ts: null };
    }

    ////////////////////////////////////////////////////////////
    // READING PULSE PAGES
    // Pulse embeds its data in the page as Next.js "flight" chunks.
    // These helpers find every array of records in a page so the
    // dashboard can use shops, parcels or anything else Pulse sends.
    ////////////////////////////////////////////////////////////

    // Every Pulse request goes through this one queue: one request at a time,
    // with at least the "Wait between Pulse page loads" setting between them.
    let pulseQueue = Promise.resolve();
    let lastPulseHit = 0;

    function queued(work) {
        const run = pulseQueue.then(async () => {
            const wait = lastPulseHit + settings.delayMs - Date.now();
            if (wait > 0) await sleep(wait);
            try { return await work(); }
            finally { lastPulseHit = Date.now(); }
        });
        pulseQueue = run.catch(() => {});
        return run;
    }

    function getHtml(path) {
        return queued(() => fetchHtml(path));
    }

    // Some Pulse pages (like Routes) draw their data in the browser after the page
    // opens, so the downloaded HTML is empty. This opens the page in a hidden frame
    // inside the Pulse tab, waits for the content to appear, and returns the result.
    function renderedHtml(path, opts = {}) {
        return queued(async () => {
            const frame = document.createElement('iframe');
            Object.assign(frame.style, {
                position: 'fixed', left: '-10000px', top: '0',
                width: '1400px', height: '900px', border: '0', visibility: 'hidden'
            });
            frame.setAttribute('aria-hidden', 'true');
            frame.setAttribute('tabindex', '-1');
            frame.src = ORIGIN + path;
            document.body.appendChild(frame);
            const doc = () => { try { return frame.contentDocument; } catch (e) { return null; } };
            try {
                await new Promise((resolve, reject) => {
                    frame.onload = resolve;
                    setTimeout(() => reject(new Error('The Pulse page took too long to open.')), 30000);
                });
                const d = doc();
                if (!d || !d.body || d.location.href === 'about:blank') {
                    throw new Error('Pulse would not open that page in the background.');
                }
                if (/login|sign-?in|auth/i.test(d.location.pathname)) throw new Error(LOGIN);

                // wait until the content has appeared and stopped changing
                const settle = async maxMs => {
                    const end = Date.now() + maxMs;
                    let last = -1;
                    let same = 0;
                    while (Date.now() < end) {
                        const n = opts.count(doc());
                        if (n > 0 && n === last) { if (++same >= 2) return n; } else same = 0;
                        last = n;
                        await sleep(500);
                    }
                    return opts.count(doc());
                };
                await settle(opts.waitMs || 20000);
                if (opts.prepare) {
                    const changed = await opts.prepare(doc());
                    if (changed) { await sleep(600); await settle(10000); }
                }
                const html = doc().documentElement.outerHTML;
                if (opts.cleanup) { await opts.cleanup(doc()); await sleep(400); }
                return html;
            } finally {
                setTimeout(() => frame.remove(), 300);
            }
        });
    }

    async function fetchHtml(path, retry = true) {
        const res = await fetch(ORIGIN + path, {
            credentials: 'same-origin',
            headers: { Accept: 'text/html, application/json;q=0.9, */*;q=0.8' }
        });
        if ((res.status === 429 || res.status === 503) && retry) {
            await sleep(60000); // Pulse asked us to slow down: back off for a minute
            return fetchHtml(path, false);
        }
        if (res.status === 401 || res.status === 403 ||
            (res.redirected && /login|sign-?in|auth/i.test(res.url))) {
            throw new Error(LOGIN);
        }
        if (!res.ok) throw new Error(`Pulse returned ${res.status}`);
        return res.text();
    }

    function flightText(html) {
        const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
        let out = '';
        let m;
        while ((m = re.exec(html))) {
            try { out += JSON.parse('"' + m[1] + '"'); } catch (e) { /* skip bad chunk */ }
        }
        return out;
    }

    function sliceBalanced(text, start) {
        let depth = 0;
        let inStr = false;
        let esc = false;
        for (let i = start; i < text.length; i++) {
            const c = text[i];
            if (inStr) {
                if (esc) esc = false;
                else if (c === '\\') esc = true;
                else if (c === '"') inStr = false;
                continue;
            }
            if (c === '"') inStr = true;
            else if (c === '[' || c === '{') depth++;
            else if (c === ']' || c === '}') {
                depth--;
                if (depth === 0) return text.slice(start, i + 1);
            }
        }
        return null;
    }

    function findArrays(html) {
        const byKey = new Map();
        const sources = [
            flightText(html),
            html.replace(/\\"/g, '"').replace(/&quot;/g, '"')
        ];
        for (const text of sources) {
            if (!text) continue;
            const re = /"([A-Za-z0-9_$]+)":\s*\[\s*\{/g;
            let m;
            while ((m = re.exec(text))) {
                const start = m.index + m[0].indexOf('[');
                const raw = sliceBalanced(text, start);
                if (!raw) continue;
                let rows;
                try { rows = JSON.parse(raw); } catch (e) { continue; }
                if (!Array.isArray(rows) ||
                    !rows.every(r => r && typeof r === 'object' && !Array.isArray(r))) continue;
                const prev = byKey.get(m[1]);
                if (!prev || rows.length > prev.rows.length) byKey.set(m[1], { key: m[1], rows });
            }
            if (byKey.size) break;
        }
        return [...byKey.values()];
    }

    function bestArray(arrays, preferKey, hintRe, exclude) {
        const pool = (arrays || []).filter(a => !exclude.includes(a.key));
        if (preferKey) {
            const p = pool.find(a => a.key === preferKey);
            if (p) return p;
        }
        let best = null;
        let bestScore = -1;
        for (const a of pool) {
            // favour lists whose records have tracking/photo-style fields and many fields,
            // so a small nested list (like a parcel's photos) never wins over the parcels themselves
            const fieldNames = Object.keys(a.rows[0] || {});
            let score = a.rows.length + 10 * fieldNames.length;
            if (hintRe.test(a.key)) score += 200;
            if (hintRe.test(fieldNames.join(' '))) score += 500;
            if (score > bestScore) { best = a; bestScore = score; }
        }
        return best;
    }

    function flatten(obj, prefix = '', out = {}) {
        for (const [k, v] of Object.entries(obj || {})) {
            const key = prefix ? `${prefix}.${k}` : k;
            if (v && typeof v === 'object' && !Array.isArray(v)) {
                flatten(v, key, out);
            } else if (Array.isArray(v)) {
                if (v.every(x => x == null || typeof x !== 'object')) {
                    out[key] = v.join(', ');
                } else {
                    // arrays of objects: keep any links (e.g. photos), otherwise a count
                    const urls = [];
                    v.forEach(x => Object.values(x || {}).forEach(y => {
                        if (typeof y === 'string' && /^https?:\/\//i.test(y)) urls.push(y);
                    }));
                    out[key] = urls.length ? urls.join(', ') : plural(v.length, 'item');
                }
            } else {
                out[key] = v;
            }
        }
        return out;
    }

    function prefixed(obj, prefix) {
        const row = {};
        const flat = flatten(obj);
        for (const k in flat) row[prefix + k] = flat[k];
        return row;
    }

    ////////////////////////////////////////////////////////////
    // SHOPS
    ////////////////////////////////////////////////////////////

    async function loadShops(fromNetwork) {
        const onList = /^\/pudo-waiting\/?$/.test(location.pathname);
        let html;
        if (!fromNetwork && onList) html = document.documentElement.outerHTML;
        else html = await getHtml(onList ? location.pathname + location.search : '/pudo-waiting');

        const hit = findArrays(html).find(a => a.key === 'shops');
        if (!hit) {
            if (/\\?"shops\\?":\s*\[\s*\]/.test(html)) {
                state.rawShops = [];
            } else {
                throw new Error('Unable to locate shops data. Open the Pulse pudo-waiting page and try again.');
            }
        } else {
            state.rawShops = hit.rows;
        }
        state.loadedAt = new Date();
        state.allShops = null;
        deriveShops();
        saveSnapshot();
    }

    function dqaIndex() {
        const idx = {};
        const d = state.dqa;
        if (!d) return idx;
        const put = (r, extra) => {
            const id = String(r.store_id || '');
            if (!id) return;
            const cur = idx[id] || (idx[id] = {});
            if (r.ticket) cur.ticket = r.ticket;
            if (r.previous_route) cur.previous_route = r.previous_route;
            Object.assign(cur, extra);
        };
        []
            .concat(d.focus_stores || [], d.breaching_stores || [], d.about_to_breach || [])
            .forEach(r => put(r, {}));
        (d.churning_stores || []).forEach(r => put(r, { churning: true }));
        (d.new_stores || []).forEach(r => put(r, { isNew: true }));
        return idx;
    }

    function deriveShops() {
        const dqa = dqaIndex();
        state.shops = state.rawShops.map(s => {
            const raw = flatten(s);
            const waiting = num(s.waiting);
            const breached = num(s.breached);
            const warning = num(s.warning);
            const atRisk = breached + warning;
            const route = s.activeRouteName || '';
            // shops that came from "Load all shops" may not carry route data; never call those unrouted
            const routeKnown = s.activeRouteName !== undefined;
            const age = routeKnown ? routeAge(route) : { label: 'Not in data', days: null };
            const priority = atRisk >= settings.threshold;
            const unrouted = routeKnown && waiting > 0 && isStaleRoute(route);
            const id = String(s.pudoId ?? '');
            const d = dqa[id] || {};
            const pickup = lastPickupOf(s, raw);
            const ticket = d.ticket && lc(d.ticket.status) !== 'closed' ? d.ticket : null;

            const row = {
                shopId: id,
                store: s.name || '',
                sc: s.pickupFacility || 'Unknown',
                city: s.city || '',
                waiting,
                breached,
                warning,
                atRisk,
                dsp: String(s.activeRouteFleet || '').trim(),
                route,
                routeStatus: s.activeRouteStatus || '',
                routeAge: age.label,
                routeAgeDays: age.days,
                lastRoute: route || d.previous_route || '',
                lastPickup: pickup.text,
                lastPickupTs: pickup.ts,
                priority,
                unrouted,
                critical: priority && unrouted,
                ticket,
                dqaTicket: ticket ? [ticket.type, ticket.id, ticket.status].filter(Boolean).join(' ') : '',
                dqaChurning: !!d.churning,
                dqaNew: !!d.isNew,
                dqaPrevRoute: d.previous_route || '',
                oldestWd: oldestWdOf(s)
            };
            for (const k in raw) row['raw.' + k] = raw[k];
            return row;
        });
    }

    // Weekdays the shop's oldest waiting parcel has been there (Pulse's "Oldest" column).
    // null when Pulse didn't send it, so a shop is never wrongly skipped.
    function oldestWdOf(s) {
        let v = s.oldestWaitWd ?? s.oldestWd;
        if (v == null) {
            const k = Object.keys(s).find(x => /oldest/i.test(x) && s[x] != null && typeof s[x] !== 'object');
            if (k) v = s[k];
        }
        const n = parseFloat(v);
        return Number.isFinite(n) ? n : null;
    }

    function scList() {
        return [...new Set(state.shops.map(s => s.sc).filter(Boolean))].sort();
    }

    function filteredShops() {
        return state.sc === 'ALL' ? state.shops : state.shops.filter(s => s.sc === state.sc);
    }

    function shopById(id) {
        return state.shops.find(s => s.shopId === String(id));
    }

    ////////////////////////////////////////////////////////////
    // DAILY HISTORY (for the Trend tab)
    ////////////////////////////////////////////////////////////

    function saveSnapshot() {
        const history = readJson(HISTORY_KEY);
        const snap = {};
        const add = (key, r) => {
            const t = snap[key] || (snap[key] = { waiting: 0, atRisk: 0, critical: 0, unrouted: 0, priority: 0 });
            t.waiting += r.waiting;
            t.atRisk += r.atRisk;
            t.critical += r.critical ? 1 : 0;
            t.unrouted += r.unrouted ? 1 : 0;
            t.priority += r.priority ? 1 : 0;
        };
        state.shops.forEach(r => { add('ALL', r); add(r.sc, r); });
        history[localDateKey(new Date())] = snap;
        const keep = Object.keys(history).sort().slice(-30);
        const trimmed = {};
        keep.forEach(k => { trimmed[k] = history[k]; });
        writeJson(HISTORY_KEY, trimmed);
    }

    ////////////////////////////////////////////////////////////
    // PARCELS (one Pulse page per shop, loaded gently)
    ////////////////////////////////////////////////////////////

    const PARCEL_HINT = /track|barcode|parcel|package|shipment|awb|label/i;

    function parcelArrayFor(shopId) {
        const c = state.parcels[shopId];
        if (!c || !c.arrays) return null;
        return bestArray(c.arrays, settings.parcelKey, PARCEL_HINT, ['shops']);
    }

    function parcelCount(shopId) {
        const c = state.parcels[shopId];
        if (!c || c.error) return '';
        const a = parcelArrayFor(shopId);
        return a ? a.rows.length : 0;
    }

    function parcelScopeShops(scope) {
        const rows = filteredShops();
        if (scope === 'critical') return rows.filter(s => s.critical);
        if (scope === 'priority') return rows.filter(s => s.priority);
        if (scope === 'unrouted') return rows.filter(s => s.unrouted);
        return rows.filter(s => s.waiting > 0);
    }

    // Loads one Pulse page per shop, gently: parcels from /pudo-waiting/{id},
    // last-pickup details from /pudo-points/{id}. Only one job runs at a time.
    async function loadPages(kind, list, jumpTab) {
        list = list.filter(Boolean);
        if (!list.length) return;
        if (state.job) {
            state.win.alert('Pulse pages are already loading. Cancel that first, or wait for it to finish.');
            return;
        }
        if (jumpTab) {
            state.tab = jumpTab;
            if (list.length === 1 && kind === 'parcels') setSearch(list[0].shopId);
        }
        const job = state.job = { kind, cancel: false, done: 0, total: list.length, failed: 0, note: '' };
        render();

        for (const s of list) {
            if (job.cancel) break;
            const id = encodeURIComponent(s.shopId);
            try {
                if (kind === 'parcels') {
                    const html = await getHtml(`/pudo-waiting/${id}`);
                    state.parcels[s.shopId] = { arrays: findArrays(html), at: new Date() };
                } else {
                    const html = await getHtml(`/pudo-points/${id}`);
                    state.details[s.shopId] = Object.assign(parseShopPage(html), { at: new Date() });
                    if (state.details[s.shopId].error) job.failed++;
                }
            } catch (e) {
                const rec = { arrays: [], error: e.message, at: new Date() };
                if (kind === 'parcels') state.parcels[s.shopId] = rec;
                else state.details[s.shopId] = rec;
                job.failed++;
                if (e.message === LOGIN) { job.note = LOGIN; break; }
            }
            job.done++;
            renderSoon();
        }

        state.job = null;
        state.lastJob = job;
        render();
    }

    const loadParcelsFor = (list, jump) => loadPages('parcels', list, jump ? 'parcels' : null);
    const loadDetailsFor = list => loadPages('details', list, null);

    function etaText(count) {
        const secs = Math.ceil(count * (settings.delayMs + 700) / 1000);
        return secs > 90 ? `about ${Math.ceil(secs / 60)} min` : `about ${secs} sec`;
    }

    function jobProgress(kind) {
        const job = state.job && state.job.kind === kind ? state.job : null;
        const last = state.lastJob && state.lastJob.kind === kind ? state.lastJob : null;
        if (job) {
            return el('div', { style: 'margin-bottom:12px' },
                el('div', { class: 'sub', text: `Loading ${job.done} of ${job.total} shops…` }),
                el('div', { class: 'progress' }, el('div', { style: `width:${Math.round(100 * job.done / job.total)}%` })));
        }
        if (last) {
            return el('p', {
                class: 'sub',
                text: `Last load: ${last.done} of ${plural(last.total, 'shop')}${last.cancel ? ' (cancelled)' : ''}` +
                    `${last.failed ? `, ${last.failed} failed` : ''}. ${last.note}`
            });
        }
        return null;
    }

    ////////////////////////////////////////////////////////////
    // SHOP PAGE: MOST RECENT PICKUP, VISITS, OPENING HOURS
    // Reads the data Pulse embeds in the page first, then falls back
    // to the visible text ("Most recent pickup  Fri, 13 Nov 2026 10:20 ...").
    ////////////////////////////////////////////////////////////

    const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const DAY = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
    const DATE_LONG = new RegExp(DAY + '[a-z]*,?\\s+(\\d{1,2})\\s+([A-Za-z]{3,9})\\.?\\s+(\\d{4}),?\\s+(\\d{1,2}):(\\d{2})');
    const HOURS_PART = `${DAY}(?:\\s*[–-]\\s*${DAY})?\\s+(?:\\d{1,2}:\\d{2}\\s*[–-]\\s*\\d{1,2}:\\d{2}|closed)`;
    const HOURS_RE = new RegExp(`(${HOURS_PART}(?:\\s*[·,;]\\s*${HOURS_PART})*)`, 'i');
    const PICKUP_STATUS_RE = /\b(picking up|picked up|completed|complete|in progress|en route|failed|missed|scheduled|planned|cancelled|canceled|arrived|done)\b/gi;

    function textOf(html) {
        return html
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
            .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
            .replace(/&amp;/g, '&')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function flightStrings(flight) {
        const out = [];
        const re = /"((?:[^"\\]|\\.)*)"/g;
        let m;
        while ((m = re.exec(flight))) {
            try { out.push(JSON.parse('"' + m[1] + '"')); } catch (e) { /* skip */ }
        }
        return out.join(' ').replace(/\s+/g, ' ');
    }

    function textSources(html) {
        return [textOf(html), flightStrings(flightText(html))].filter(t => t && t.length > 20);
    }

    function findObjectByKey(text, keyRe) {
        const re = /"([A-Za-z0-9_]+)"\s*:\s*\{/g;
        let m;
        while ((m = re.exec(text))) {
            if (!keyRe.test(m[1])) continue;
            const raw = sliceBalanced(text, m.index + m[0].length - 1);
            if (!raw) continue;
            try { return JSON.parse(raw); } catch (e) { /* keep looking */ }
        }
        return null;
    }

    function findNumberByKey(text, keyRe) {
        const re = /"([A-Za-z0-9_]+)"\s*:\s*(\d+(?:\.\d+)?)/g;
        let m;
        while ((m = re.exec(text))) if (keyRe.test(m[1])) return Number(m[2]);
        return null;
    }

    function longDateTs(m) {
        const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
        if (mon == null) return null;
        return new Date(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5])).getTime();
    }

    function parseShopPage(html) {
        const out = {};
        const flight = flightText(html);

        // 1) embedded data, if Pulse sends a "most recent pickup" object
        const obj = flight && findObjectByKey(flight, /^(most)?_?(recent|last|latest)_?(successful)?_?pick_?up$|^lastVisit$/i);
        if (obj) {
            const f = flatten(obj);
            const keys = Object.keys(f);
            const pick = re => keys.find(k => re.test(k) && f[k] != null && f[k] !== '');
            const tk = pick(/(at|time|date|completed|started|timestamp)$/i);
            if (tk) out.ts = fmtWhen(f[tk]).ts;
            const ck = keys.find(k => /collected|parcel.?count|^count$/i.test(k) && Number.isFinite(Number(f[k])));
            if (ck) out.collected = num(f[ck]);
            const sk = pick(/status|state/i);
            if (sk) out.status = String(f[sk]);
            const rk = pick(/route/i);
            if (rk) out.route = String(f[rk]);
            const dk = pick(/fleet|dsp|carrier|partner/i);
            if (dk) out.dsp = String(f[dk]);
        }
        if (flight) {
            const visits = findNumberByKey(flight, /^(visits|visitCount|totalVisits|routeStops)$/i);
            if (visits != null) out.visits = visits;
            const failed = findNumberByKey(flight, /^(failed|failedVisits|failedCount|failures)$/i);
            if (failed != null) out.failed = failed;
            const okVisits = findNumberByKey(flight, /^(collectedVisits|successfulVisits|visitsCollected)$/i);
            if (okVisits != null) out.collectedVisits = okVisits;
        }

        // 2) visible text, for anything still missing
        for (const t of textSources(html)) {
            const i = t.search(/most recent pickup/i);
            if (i >= 0) {
                let sec = t.slice(i, i + 800);
                const end = sec.search(/\bvisits\s+[\d,]+/i);
                if (end > 0) sec = sec.slice(0, end);
                if (out.ts == null) {
                    const m = sec.match(DATE_LONG);
                    if (m) out.ts = longDateTs(m);
                }
                if (out.collected == null) {
                    const m = sec.match(/([\d,]+)\s+collected/i);
                    if (m) out.collected = num(m[1].replace(/,/g, ''));
                }
                if (!out.route) {
                    const m = sec.match(/(\d{6}_.+?_\d{3}(?::[A-Z0-9]+)?)/);
                    if (m) out.route = m[1];
                }
                if (!out.dsp) {
                    const m = sec.match(/·\s*[A-Z]{2,4}\s+-\s+([^·]+?)\s*(?:·|$)/);
                    if (m) out.dsp = m[1].trim();
                }
                if (!out.status) {
                    const all = [...sec.matchAll(PICKUP_STATUS_RE)];
                    if (all.length) out.status = all[all.length - 1][1];
                }
            }
            const grab = re => { const m = t.match(re); return m ? num(m[1].replace(/,/g, '')) : null; };
            if (out.visits == null) out.visits = grab(/\bvisits\s+([\d,]+)/i);
            if (out.collectedVisits == null) out.collectedVisits = grab(/\bcollected\s+([\d,]+)\s+visits that took/i);
            if (out.failed == null) out.failed = grab(/\bfailed\s+([\d,]+)/i);
            if (out.parcelsWindow == null) out.parcelsWindow = grab(/\bparcels\s+([\d,]+)\s+collected in this window/i);
            if (out.waitingNow == null) out.waitingNow = grab(/waiting now\s+([\d,]+)/i);
            if (!out.hours) {
                const m = t.match(HOURS_RE);
                if (m) out.hours = m[1].replace(/\s+/g, ' ');
            }
        }

        if (out.status) out.status = out.status.replace(/\b\w/g, c => c.toUpperCase()).replace(/\B\w+/g, w => w.toLowerCase());
        if (out.ts == null && out.collected == null && out.visits == null) {
            out.error = 'No pickup details found on the shop page';
        }
        return out;
    }

    function detailOf(shopId) {
        const d = state.details[shopId];
        return d && !d.error ? d : null;
    }

    function agoText(ts) {
        if (ts == null) return '';
        const h = (Date.now() - ts) / 36e5;
        if (h < 0) return 'upcoming';
        if (h < 1) return `${Math.max(1, Math.round(h * 60))} min ago`;
        if (h < 48) return `${Math.floor(h)} hr ago`;
        const d = Math.floor(h / 24);
        return `${d}d ${Math.floor(h - d * 24)}h ago`;
    }

    function lastPickupDisplay(r) {
        const d = detailOf(r.shopId);
        if (d && d.ts != null) {
            const t = fmtWhen(d.ts).text;
            return d.collected === 0 ? `${t} (nothing collected)` : t;
        }
        return r.lastPickup;
    }

    function lastPickupTs(r) {
        const d = detailOf(r.shopId);
        return d && d.ts != null ? d.ts : r.lastPickupTs;
    }

    function parcelRows() {
        const rows = [];
        for (const s of filteredShops()) {
            const a = parcelArrayFor(s.shopId);
            if (!a) continue;
            for (const p of a.rows) {
                rows.push(Object.assign({
                    shopId: s.shopId,
                    store: s.store,
                    sc: s.sc,
                    dsp: s.dsp,
                    route: s.route,
                    routeAge: s.routeAge
                }, prefixed(p, 'p.')));
            }
        }
        return rows;
    }

    ////////////////////////////////////////////////////////////
    // GHOST PARCELS: no status change in N weekdays (default 10)
    // Uses Pulse's own "Delay (wd)" value when the parcel data has it;
    // otherwise counts weekdays since the parcel's last status/event date.
    ////////////////////////////////////////////////////////////

    const DELAY_KEY_RE = /delay|working.?days|business.?days|(^|[._])wd($|[._])|days.?(since|without|idle|stuck)|idle/i;
    const CHANGE_KEY_RE = /(status|event|scan).*(at|date|time|changed|updated)|last.?(status|event|scan|update)|updated.?at|status.?since/i;
    const DAYS_VALUE_RE = /^\s*-?\d+(\.\d+)?\s*(wd|d|days?)?\s*$/i;

    function weekdaysSince(ts) {
        if (ts == null) return null;
        const day = new Date(ts);
        day.setHours(0, 0, 0, 0);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        let n = 0;
        for (const x = new Date(day); x < today && n < 2000; x.setDate(x.getDate() + 1)) {
            const wd = x.getDay();
            if (wd !== 0 && wd !== 6) n++;
        }
        return n;
    }

    function parcelFieldKeys(rows) {
        return [...new Set(rows.flatMap(r => Object.keys(r).filter(k => k.startsWith('p.'))))].sort();
    }

    function fieldKind(rows, key) {
        const vals = rows.map(r => r[key]).filter(v => v !== '' && v != null).slice(0, 50);
        if (!vals.length) return null;
        if (vals.every(v => DAYS_VALUE_RE.test(String(v)))) return 'days';
        if (vals.every(v => anyTime(v) != null)) return 'date';
        return null;
    }

    function ghostSource(rows) {
        const keys = parcelFieldKeys(rows);
        if (settings.ghostField && keys.includes(settings.ghostField)) {
            const kind = fieldKind(rows, settings.ghostField);
            if (kind) return { key: settings.ghostField, kind };
        }
        for (const k of keys.filter(x => DELAY_KEY_RE.test(x.slice(2)))) {
            if (fieldKind(rows, k) === 'days') return { key: k, kind: 'days' };
        }
        for (const k of keys.filter(x => CHANGE_KEY_RE.test(x.slice(2)))) {
            if (fieldKind(rows, k) === 'date') return { key: k, kind: 'date' };
        }
        return null;
    }

    function ghostInfo() {
        const all = parcelRows();
        const src = ghostSource(all);
        if (!src) return { rows: [], all, src: null };
        all.forEach(r => {
            const v = r[src.key];
            r.ghostDays = v === '' || v == null ? null
                : src.kind === 'days' ? parseFloat(v) : weekdaysSince(anyTime(v));
        });
        return { rows: all.filter(r => r.ghostDays != null && r.ghostDays >= settings.ghostDays), all, src };
    }

    function parcelKeysSeen() {
        const seen = new Map();
        Object.values(state.parcels).forEach(c => (c.arrays || []).forEach(a => {
            if (a.key !== 'shops') seen.set(a.key, (seen.get(a.key) || 0) + a.rows.length);
        }));
        return seen;
    }

    ////////////////////////////////////////////////////////////
    // LEFT OUTSIDE (live from Pulse, or from a DQA file)
    ////////////////////////////////////////////////////////////

    const OUTSIDE_HINT = /track|photo|image|pod|outside|parcel/i;

    async function loadOutside() {
        state.outsideLoading = true;
        render();
        try {
            const html = await getHtml('/shop-delivery-hours/pod/outside');
            state.outside = { arrays: findArrays(html), at: new Date() };
        } catch (e) {
            state.outside = { arrays: [], error: e.message, at: new Date() };
        }
        state.outsideLoading = false;
        state.outsideSource = 'live';
        render();
    }

    function outsideRows() {
        if (state.outsideSource === 'dqa' && state.dqa) {
            return (state.dqa.left_outside || []).map(r => prefixed(r, 'o.'));
        }
        if (!state.outside) return [];
        const a = bestArray(state.outside.arrays, settings.outsideKey, OUTSIDE_HINT, ['shops']);
        return a ? a.rows.map(r => prefixed(r, 'o.')) : [];
    }

    function outsideFields(cols) {
        const keys = Object.keys(cols);
        const find = re => keys.find(k => re.test(k.slice(2)));
        return {
            dsp: find(/^dsp$|dsp|fleet/i),
            driver: find(/driver/i),
            tracking: find(/track|barcode/i),
            route: find(/route/i),
            desc: find(/desc|note|comment|reason/i),
            sc: find(/service.?cent|facility/i),
            photos: keys.filter(k => /photo|image|img|picture|pod/i.test(k.slice(2)))
        };
    }

    function outsideScRows() {
        const rows = outsideRows();
        const f = outsideFields(withDynamic({}, rows, 'o.', ''));
        return state.sc !== 'ALL' && f.sc ? rows.filter(r => r[f.sc] === state.sc) : rows;
    }

    ////////////////////////////////////////////////////////////
    // ALL SHOPS
    // The pudo-waiting page only builds in the first 100 shops; its "All shops with a
    // backlog" table loads the rest as you scroll it. "Load all shops" opens that page
    // in a small window, scrolls the table to the end, keeps the shop data Pulse loads
    // along the way (no extra requests of its own), then closes the window.
    ////////////////////////////////////////////////////////////

    function normalizeShop(r) {
        const s = Object.assign({}, r);
        const keys = Object.keys(r);
        const find = re => keys.find(k => re.test(k) && r[k] != null && typeof r[k] !== 'object');
        if (s.pudoId == null) {
            const k = keys.find(x => /^US\d{4,}$/.test(String(r[x]))) || find(/pudo.?id|point.?code|shop.?id|^code$/i);
            if (k) s.pudoId = r[k];
        }
        if (s.name == null) { const k = find(/^name$|shop.?name|store.?name|point.?name/i); if (k) s.name = r[k]; }
        if (s.waiting == null) { const k = find(/^waiting$|waiting.?count|backlog|^parcels$/i); if (k) s.waiting = r[k]; }
        if (s.warning == null) { const k = find(/about.?to.?breach|warning|at.?risk/i); if (k) s.warning = r[k]; }
        if (s.breached == null) {
            const k = keys.find(x => /breach/i.test(x) && !/about|warn/i.test(x) && r[x] != null && typeof r[x] !== 'object');
            if (k) s.breached = r[k];
        }
        if (s.city == null) { const k = find(/^city$/i); if (k) s.city = r[k]; }
        if (s.pickupFacility == null) {
            const k = find(/pickup.?facility|facility.?code|^facility$|centre|center/i);
            if (k) s.pickupFacility = r[k];
        }
        return s;
    }

    function looksLikeShops(rows) {
        return rows.some(r => r.pudoId != null || Object.values(r).some(v => /^US\d{4,}$/.test(String(v)))) &&
            rows.some(r => Object.keys(r).some(k => /wait|backlog|breach|parcel|pending/i.test(k)));
    }

    function collectShopArrays(value, out, depth = 0) {
        if (depth > 10 || value == null || typeof value !== 'object') return;
        if (Array.isArray(value)) {
            const objs = value.filter(x => x && typeof x === 'object' && !Array.isArray(x));
            if (objs.length && objs.length === value.length && looksLikeShops(objs)) {
                objs.forEach(r => out.push(normalizeShop(r)));
                return;
            }
            value.forEach(v => collectShopArrays(v, out, depth + 1));
            return;
        }
        Object.values(value).forEach(v => collectShopArrays(v, out, depth + 1));
    }

    // Reads shop records from a response in any of the shapes Pulse might use:
    // plain JSON (a bare list or nested in an object), React server data (one JSON
    // value per line, written "id:value"), or data embedded in a page.
    function shopsFromText(text) {
        const out = [];
        const tryJson = s => { try { collectShopArrays(JSON.parse(s), out); return true; } catch (e) { return false; } };
        if (!tryJson(text.trim())) {
            text.split('\n').forEach(line => {
                const m = line.match(/^[0-9a-z]+:(.*)$/i);
                if (m) tryJson(m[1]);
            });
        }
        if (!out.length) {
            findArrays(text).forEach(a => {
                if (looksLikeShops(a.rows)) a.rows.forEach(r => out.push(normalizeShop(r)));
            });
        }
        return out;
    }

    function describeResponse(t) {
        const s = t.trim();
        const kind = s[0] === '[' ? 'JSON list' : s[0] === '{' ? 'JSON object'
            : /^[0-9a-z]+:/i.test(s) ? 'React server data' : /<(html|div|tr|table)\b/i.test(s) ? 'HTML' : 'text';
        return `${kind} (${Math.round(s.length / 1024)} KB)`;
    }

    // Backstop: read shops straight from the table rows on screen (name, PUDO ID,
    // waiting, about to breach, breaching, median wait, oldest). These rows carry no
    // route, DSP or service center.
    function shopsFromTable(box, knownIds) {
        const d = box.ownerDocument;
        const walker = d.createTreeWalker(box, d.defaultView.NodeFilter.SHOW_TEXT);
        const out = [];
        const seen = new Set();
        let node;
        while ((node = walker.nextNode())) {
            const id = (node.nodeValue || '').trim();
            if (!/^US\d{5,}$/.test(id) || seen.has(id) || knownIds.has(id)) continue;
            seen.add(id);
            // the row is the largest box around this ID that holds no other shop ID
            let row = node.parentElement;
            while (row.parentElement && row.parentElement !== box && backlogRowCount(row.parentElement) === 1) {
                row = row.parentElement;
            }
            const tokens = (row.innerText || row.textContent || '').split(/[\t\n]+/).map(x => x.trim()).filter(Boolean);
            const at = tokens.indexOf(id);
            const after = at >= 0 ? tokens.slice(at + 1) : [];
            const n = i => { const m = String(after[i] || '').replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? Number(m[0]) : null; };
            out.push({
                pudoId: id,
                name: tokens[0] && tokens[0] !== id ? tokens[0] : id,
                waiting: n(0),
                warning: n(1),
                breached: n(2),
                medianWaitWd: n(3),
                oldestWd: n(4),
                readFromTable: true
            });
        }
        return out;
    }

    // Keep a copy of every response the Pulse window receives while we scroll it.
    function captureResponses(w, sink) {
        const origFetch = w.fetch;
        w.fetch = function (...args) {
            const p = origFetch.apply(this, args);
            p.then(res => { res.clone().text().then(t => sink.push(t)).catch(() => {}); }).catch(() => {});
            return p;
        };
        const proto = w.XMLHttpRequest && w.XMLHttpRequest.prototype;
        if (proto) {
            const origSend = proto.send;
            proto.send = function (...args) {
                this.addEventListener('load', () => {
                    try { if (typeof this.responseText === 'string') sink.push(this.responseText); } catch (e) { /* binary */ }
                });
                return origSend.apply(this, args);
            };
        }
    }

    function backlogRowCount(node) {
        return node ? (node.textContent.match(/US\d{6}/g) || []).length : 0;
    }

    // the scrolling box that holds the most shop IDs is the backlog table
    function findBacklogScroller(d) {
        const view = d.defaultView;
        const boxes = [...d.querySelectorAll('*')].filter(e => {
            if (e.scrollHeight <= e.clientHeight + 20) return false;
            const oy = view.getComputedStyle(e).overflowY;
            return oy === 'auto' || oy === 'scroll';
        });
        boxes.sort((a, b) => backlogRowCount(b) - backlogRowCount(a));
        return boxes[0] && backlogRowCount(boxes[0]) ? boxes[0] : (d.scrollingElement || d.documentElement);
    }

    async function waitForWindow(w, pathRe, label) {
        const end = Date.now() + 30000;
        while (Date.now() < end) {
            if (w.closed) throw new Error(`The ${label} window was closed before it finished.`);
            try {
                if (/login|sign-?in|auth/i.test(w.location.pathname)) throw new Error(LOGIN);
                if (w.document.readyState === 'complete' && pathRe.test(w.location.pathname)) return;
            } catch (e) {
                if (e.message === LOGIN) throw e;
            }
            await sleep(400);
        }
        throw new Error(`The ${label} page did not open in time.`);
    }

    function readAllShopsWindow(w) {
        return queued(async () => {
            try {
                await waitForWindow(w, /^\/pudo-waiting\/?$/, 'shops');
                await sleep(1500);
                const d = w.document;
                const hit = findArrays(d.documentElement.outerHTML).find(a => a.key === 'shops');
                if (!hit) throw new Error('Could not read the shops list in the Pulse window.');

                const sink = [];
                captureResponses(w, sink);
                let box = findBacklogScroller(d);
                let rows = backlogRowCount(box);
                // Only new shops count as progress. Pulse also refreshes itself in the
                // background ("Updated 2m ago"), and those responses must not keep us waiting.
                const shopIds = new Set(hit.rows.map(s => String(s.pudoId)));
                let parsed = 0;
                let still = 0;
                const end = Date.now() + 180000;
                while (Date.now() < end && still < 10) {
                    if (w.closed) throw new Error('The shops window was closed before it finished.');
                    if (!box.isConnected) box = findBacklogScroller(d);
                    if (box === d.scrollingElement || box === d.documentElement) {
                        w.scrollTo(0, d.documentElement.scrollHeight);
                    } else {
                        box.scrollTop = box.scrollHeight;
                        box.dispatchEvent(new w.Event('scroll'));
                    }
                    await sleep(500);
                    const before = shopIds.size;
                    for (; parsed < sink.length; parsed++) {
                        shopsFromText(sink[parsed]).forEach(s => { if (s.pudoId != null) shopIds.add(String(s.pudoId)); });
                    }
                    const n = backlogRowCount(box);
                    if (n > rows || shopIds.size > before) {
                        rows = Math.max(rows, n);
                        still = 0;
                        await sleep(settings.delayMs); // pace Pulse's own "load more" requests
                    } else {
                        still++;
                    }
                }
                if (!box.isConnected) box = findBacklogScroller(d);
                const known = new Set(hit.rows.map(s => String(s.pudoId)));
                return {
                    base: hit.rows,
                    extra: sink.flatMap(shopsFromText),
                    table: shopsFromTable(box, known),
                    domRows: rows,
                    responses: sink.map(describeResponse)
                };
            } finally {
                try { w.close(); } catch (e) { /* already closed */ }
                if (state.win && !state.win.closed) state.win.focus();
            }
        });
    }

    // Must run straight from a click, or the browser blocks the window.
    function loadAllShopsNow() {
        const onList = /^\/pudo-waiting\/?$/.test(location.pathname);
        const path = onList ? location.pathname + location.search : '/pudo-waiting';
        const w = state.win.open(ORIGIN + path, 'pulseOpsShops', 'width=1100,height=800');
        if (!w) {
            state.win.alert('The browser blocked the shops window. Allow pop-ups for Pulse and try again.');
            return;
        }
        loadAllShops(w);
    }

    async function loadAllShops(w) {
        if (state.shopsLoading) { try { w.close(); } catch (e) { /* ignore */ } return; }
        state.shopsLoading = true;
        renderSoon();
        let failure = null;
        try {
            const { base, extra, table, domRows, responses } = await readAllShopsWindow(w);
            const byId = new Map();
            base.forEach(s => byId.set(String(s.pudoId), s));
            let added = 0;
            let fromTable = 0;
            extra.forEach(s => {
                const id = String(s.pudoId ?? '');
                if (id && !byId.has(id)) { byId.set(id, s); added++; }
            });
            // anything Pulse's responses didn't give us, take from the table rows
            table.forEach(s => {
                if (!byId.has(s.pudoId)) { byId.set(s.pudoId, s); added++; fromTable++; }
            });
            if (!added && domRows > base.length) {
                throw new Error(`The Pulse table loaded ${domRows} shops, but the dashboard couldn't read the extra ones. ` +
                    `Pulse sent: ${responses.length ? responses.join(', ') : 'no responses the dashboard could see'}. Tell whoever maintains this script.`);
            }
            state.rawShops = [...byId.values()];
            state.loadedAt = new Date();
            state.allShops = { total: state.rawShops.length, added, fromTable, at: state.loadedAt };
            settings.loadAllShops = true;
            saveSettings();
            deriveShops();
            saveSnapshot();
        } catch (e) {
            failure = e;
        }
        state.shopsLoading = false;
        render();
        if (failure) showError(failure);
    }

    ////////////////////////////////////////////////////////////
    // TICKETS (Pulse /tickets page)
    ////////////////////////////////////////////////////////////

    const TICKET_HOURS = 12; // response target, in clock hours from when the ticket was raised

    function parseShortDate(s) {
        // "4 Sept, 03:41" (no year) or "13 Nov 2026 10:20"
        const m = String(s || '').match(/(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s*(\d{4})?,?\s+(\d{1,2}):(\d{2})/);
        if (!m) return null;
        const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
        if (mon == null) return null;
        const now = new Date();
        const y = m[3] ? Number(m[3]) : now.getFullYear();
        let d = new Date(y, mon, Number(m[1]), Number(m[4]), Number(m[5]));
        if (!m[3] && d - now > 2 * 864e5) d = new Date(y - 1, mon, Number(m[1]), Number(m[4]), Number(m[5]));
        return d.getTime();
    }

    function anyTime(v) {
        if (v == null || v === '') return null;
        const iso = fmtWhen(v);
        if (iso.ts != null && /\d{4}-\d{2}-\d{2}|^\d{10,}$/.test(String(v))) return iso.ts;
        return parseShortDate(v);
    }

    function ticketsFromData(html) {
        const arrays = findArrays(html);
        const a = bestArray(arrays, '', /ticket|sla|raised|servicenow|case/i, ['shops']);
        if (!a) return [];
        const looksLikeTickets = a.rows.some(r => Object.values(flatten(r)).some(v => /^(CS|INC|RITM)\d{5,}$/.test(String(v))))
            || /ticket|case/i.test(a.key);
        if (!looksLikeTickets) return [];

        return a.rows.map(r => {
            const f = flatten(r);
            const keys = Object.keys(f);
            const k = re => keys.find(x => re.test(x) && f[x] != null && f[x] !== '');
            const val = re => { const x = k(re); return x ? f[x] : ''; };
            const numKey = keys.find(x => /^(CS|INC|RITM)\d{5,}$/.test(String(f[x])));
            const shopKey = keys.find(x => /^US\d{4,}$/.test(String(f[x])));
            const raisedRaw = val(/raised|created|opened|submitted/i);
            const t = {
                ticket: numKey ? f[numKey] : val(/^(number|ticket(number|id)?|case(number)?)$/i),
                shopId: shopKey ? f[shopKey] : String(val(/pudo|point.?code|shop.?id|store.?id/i) || ''),
                shopName: String(val(/shop.?name|store.?name|point.?name|^shop$|^name$/i) || ''),
                sc: String(val(/centre|center|facility/i) || ''),
                type: String(val(/type|category/i) || ''),
                raisedTs: anyTime(raisedRaw),
                status: String(val(/^status$|state$/i) || ''),
                with: String(val(/with|queue|group/i) || ''),
                assignee: String(val(/assign/i) || ''),
                sla: String(val(/sla/i) || ''),
                activityTs: anyTime(val(/activity|updated|modified/i))
            };
            for (const x of keys) t['t.' + x] = f[x];
            return t;
        });
    }

    function ticketsFromText(html) {
        for (const text of textSources(html)) {
            const hits = [...text.matchAll(/\b(CS\d{6,})\b/g)];
            if (!hits.length) continue;
            const rows = [];
            hits.forEach((h, i) => {
                const chunk = text.slice(h.index, i + 1 < hits.length ? hits[i + 1].index : h.index + 600);
                const shop = chunk.match(/\b(US\d{4,})\b/);
                if (!shop) return;
                const after = chunk.slice(shop.index + shop[0].length);
                const centre = after.match(/\b([A-Z]{2,4})\s*·\s*([A-Z][A-Za-z.' -]+?)\s+(?=[a-z]+_[a-z_]+)/);
                const type = after.match(/\b([a-z]+(?:_[a-z]+)+)\b/);
                const afterType = type ? after.slice(type.index + type[0].length) : after;
                const raised = afterType.match(/(\d{1,2}\s+[A-Za-z]{3,5}\.?,?\s+\d{1,2}:\d{2})/);
                const afterRaised = raised ? afterType.slice(raised.index + raised[0].length).replace(/^\s*·\s*\d+\s*[dhm]\b/, '') : afterType;
                const status = afterRaised.match(/\b(in progress|new|open|on hold|pending|assigned|awaiting [a-z]+|resolved|closed)\b/i);
                const withM = afterRaised.match(/\b(customer service|service cent(?:re|er)|operations|[A-Z][a-z]+ team)\b/i);
                const afterWith = withM ? afterRaised.slice(withM.index + withM[0].length) : afterRaised;
                const sla = afterWith.match(/\b(responded|not responded|awaiting response|needs response|no response|overdue|breached|at risk|due in [\dhm ]+|due)\b/i);
                const assignee = sla ? afterWith.slice(0, sla.index).trim() : '';
                const dates = [...afterWith.matchAll(/(\d{1,2}\s+[A-Za-z]{3,5}\.?,?\s+\d{1,2}:\d{2})/g)];
                rows.push({
                    ticket: h[1],
                    shopId: shop[1],
                    shopName: chunk.slice(h[0].length, shop.index).replace(/^[\s•·]+|[\s•·]+$/g, '').trim(),
                    sc: centre ? centre[1] : '',
                    type: type ? type[1] : '',
                    raisedTs: raised ? parseShortDate(raised[1]) : null,
                    status: status ? status[1] : '',
                    with: withM ? withM[1] : '',
                    assignee: /assign to me/i.test(assignee) ? 'Unassigned' : assignee,
                    sla: sla ? sla[1] : '',
                    activityTs: dates.length ? parseShortDate(dates[dates.length - 1][1]) : null
                });
            });
            if (rows.length) return rows;
        }
        return [];
    }

    function ticketClock(t) {
        const responded = /respond/i.test(t.sla) && !/not|await|need|no /i.test(t.sla);
        if (responded) return { text: 'Responded', left: 1e9, responded: true };
        if (t.raisedTs == null) return { text: t.sla || 'Unknown', left: 1e6, responded: false };
        const left = TICKET_HOURS - (Date.now() - t.raisedTs) / 36e5;
        return {
            text: left >= 0 ? `${left.toFixed(1)} h left` : `Overdue ${(-left).toFixed(1)} h`,
            left,
            responded: false
        };
    }

    function finishTicket(t) {
        const clock = ticketClock(t);
        const shop = shopById(t.shopId);
        return Object.assign(t, {
            store: t.shopName || (shop ? shop.store : ''),
            sc: t.sc || (shop ? shop.sc : ''),
            raised: t.raisedTs != null ? fmtWhen(t.raisedTs).text : '',
            ageHours: t.raisedTs != null ? Math.round((Date.now() - t.raisedTs) / 36e5) : null,
            activity: t.activityTs != null ? fmtWhen(t.activityTs).text : '',
            clock: clock.text,
            clockLeft: clock.left,
            responded: clock.responded
        });
    }

    async function loadTickets() {
        if (state.ticketsLoading) return;
        state.ticketsLoading = true;
        renderSoon();
        try {
            const html = await getHtml('/tickets');
            let rows = ticketsFromData(html);
            let source = 'data';
            if (!rows.length) { rows = ticketsFromText(html); source = 'text'; }
            state.tickets = { rows: rows.map(finishTicket), source, at: new Date(), error: rows.length ? null : 'No tickets found on the Tickets page' };
        } catch (e) {
            state.tickets = { rows: [], error: e.message, at: new Date() };
        }
        indexTickets();
        state.ticketsLoading = false;
        render();
    }

    function indexTickets() {
        state.ticketIndex = {};
        ((state.tickets && state.tickets.rows) || []).forEach(t => {
            if (/resolved|closed/i.test(t.status)) return;
            (state.ticketIndex[t.shopId] || (state.ticketIndex[t.shopId] = [])).push(t);
        });
    }

    function shopTickets(shopId) {
        return state.ticketIndex[shopId] || [];
    }

    function scTickets() {
        const rows = (state.tickets && state.tickets.rows) || [];
        return state.sc === 'ALL' ? rows : rows.filter(t => t.sc === state.sc);
    }


    ////////////////////////////////////////////////////////////
    // ROUTES (Pulse /routes page: today's pickup routes)
    // Reads the route data Pulse embeds in the page first, then falls
    // back to the route cards' text ("261208_CMH005_001 NEW CMH · DSP ...").
    ////////////////////////////////////////////////////////////

    const ROUTE_NAME_RE = /^\d{6}_/;
    const NO_DRIVER_RE = /^(|-|—|n\/?a|none|null|unassigned|no driver|not assigned|tbd)$/i;

    function countOf(v) {
        if (v == null || v === '') return null;
        const m = String(v).match(/-?\d[\d,]*/);
        return m ? Number(m[0].replace(/,/g, '')) : null;
    }

    function routesFromData(html) {
        const arrays = findArrays(html);
        const pool = arrays.filter(a => a.key !== 'shops' &&
            a.rows.some(r => Object.values(flatten(r)).some(v => ROUTE_NAME_RE.test(String(v)))));
        const a = bestArray(pool, '', /route|driver|fleet|stop/i, []);
        if (!a) return [];

        return a.rows.map(r => {
            const f = flatten(r);
            const keys = Object.keys(f);
            const has = x => f[x] != null && f[x] !== '';
            const k = re => keys.find(x => re.test(x) && has(x));
            const val = re => { const x = k(re); return x ? f[x] : ''; };
            const nameKey = keys.find(x => ROUTE_NAME_RE.test(String(f[x])));

            // driver: prefer a name field; ignore counts and ids
            const driverKeys = keys.filter(x => /driver|courier/i.test(x) && !/count|ids?$|phone|email|avatar|photo/i.test(x));
            const driverKey = driverKeys.find(x => /name/i.test(x) && has(x)) || driverKeys.find(has)
                || driverKeys.find(x => /name/i.test(x)) || driverKeys[0];
            const driver = driverKey ? String(f[driverKey]).trim() : '';

            const row = {
                route: nameKey ? String(f[nameKey]) : String(val(/^name$|route.?name|^route$/i)),
                dsp: String(val(/fleet.*name|dsp.*name|carrier.*name|partner.*name|^fleet$|^dsp$|^carrier$/i) || val(/fleet|dsp|carrier/i) || '').trim(),
                sc: String(val(/facility.*code|centre.*code|center.*code|^facility$|^centre$|^center$|pickup.?facility/i) || val(/facility|centre|center|depot|hub/i) || '').trim(),
                parcels: countOf(val(/(total|expected|planned).*parcel|parcel.*(total|expected|planned|count)|^parcels?$|^parcelcount$/i)),
                collected: countOf(val(/collected.*parcel|parcels?.*collected|^collected$/i)),
                shops: countOf(val(/(total|planned).*(shop|stop|point)|(shop|stop|point)s?.*(total|count)|^shops$|^stops$|^points$/i)),
                shopsDone: countOf(val(/(shop|stop|point)s?.*(collected|done|completed|visited)/i)),
                status: String(val(/^status$|state$|status$/i) || ''),
                driver,
                driverKey: driverKey || ''
            };
            for (const x of keys) row['r.' + x] = f[x];
            return row;
        });
    }

    function routesFromText(html) {
        for (const text of textSources(html)) {
            const hits = [...text.matchAll(/\b(\d{6}_[^\s_][^_·]*?_\d{3}(?::[A-Z0-9]+)?)(?![A-Za-z0-9])/g)];
            if (!hits.length) continue;
            const byRoute = new Map();
            hits.forEach((h, i) => {
                const chunk = text.slice(h.index + h[0].length, i + 1 < hits.length ? hits[i + 1].index : h.index + 500);
                const status = chunk.match(/\b(new|to be accepted|accepted|picking up|in progress|completed|complete|done|cancelled|canceled|failed)\b/i);
                const line = chunk.match(/\b([A-Z][A-Z0-9]{1,4})\s*·\s*([^·]+?)(?:\s*·\s*([^·]+?))?\s*(?=\d+\s*\/\s*\d+\s+shops|[\d,]+\s*\/\s*[\d,]+\s+parcels|$)/);
                const shops = chunk.match(/(\d+)\s*\/\s*(\d+)\s+shops/i);
                const parcels = chunk.match(/([\d,]+)\s*\/\s*([\d,]+)\s+parcels/i);
                const row = {
                    route: h[1],
                    dsp: line ? line[2].trim() : '',
                    sc: line ? line[1] : '',
                    parcels: parcels ? countOf(parcels[2]) : null,
                    collected: parcels ? countOf(parcels[1]) : null,
                    shops: shops ? Number(shops[2]) : null,
                    shopsDone: shops ? Number(shops[1]) : null,
                    status: status ? status[1].toUpperCase() : '',
                    driver: line && line[3] ? line[3].trim() : '',
                    driverKey: 'card text'
                };
                // the same route can appear twice (list card and map header): keep the card
                const prev = byRoute.get(row.route);
                if (!prev || (!prev.sc && row.sc)) byRoute.set(row.route, row);
            });
            const rows = [...byRoute.values()].filter(r => r.sc || r.shops != null);
            if (rows.length) return rows;
        }
        return [];
    }

    // Pulse draws the Routes page in the browser and won't open it in a hidden frame.
    // So routes are read one of three ways:
    //  1) the data link Pulse itself uses for routes, found and saved on an earlier read
    //     (fast, no window, works when the dashboard opens and on Refresh);
    //  2) the Routes page itself, if you launched the dashboard from it;
    //  3) a small Pulse window on the Routes page, opened when you click "Read routes".
    const ROUTES_DATE_TOKEN = '{today}';

    function routesApiUrl() {
        return settings.routesApi.split(ROUTES_DATE_TOKEN).join(localDateKey(new Date()));
    }

    function routeCardCount(d) {
        return d && d.body ? (d.body.textContent.match(/\d+\s*\/\s*\d+\s+shops/g) || []).length : 0;
    }

    async function settleCount(countFn, maxMs) {
        const end = Date.now() + maxMs;
        let last = -1;
        let same = 0;
        while (Date.now() < end) {
            const n = countFn();
            if (n > 0 && n === last) { if (++same >= 2) return n; } else same = 0;
            last = n;
            await sleep(500);
        }
        return countFn();
    }

    // Status chips hidden on the Routes page (e.g. PICKING UP) are switched on while
    // the dashboard reads it, so every route is counted, then switched back.
    function revealStatuses(d) {
        const hidden = [...d.querySelectorAll('button[aria-pressed="false"][title^="Show "]')];
        hidden.forEach(b => b.click());
        return hidden.map(b => b.title.replace(/^Show\s+/, ''));
    }

    function restoreStatuses(d, names) {
        names.forEach(name => {
            const b = [...d.querySelectorAll('button[title]')].find(x => x.title === 'Hide ' + name);
            if (b) b.click();
        });
    }

    async function findRoutesApi(w) {
        let urls = [];
        try {
            urls = w.performance.getEntriesByType('resource')
                .filter(e => /fetch|xmlhttprequest/i.test(e.initiatorType))
                .map(e => e.name)
                .filter(u => u.startsWith(ORIGIN) && !/_rsc=|\/_next\//.test(u));
        } catch (e) { return ''; }
        for (const u of [...new Set(urls)].slice(0, 8)) {
            try {
                await sleep(300);
                const res = await fetch(u, { credentials: 'same-origin', headers: { Accept: 'application/json, text/plain, */*' } });
                if (!res.ok) continue;
                if (routesFromData(await res.text()).length) {
                    return u.split(localDateKey(new Date())).join(ROUTES_DATE_TOKEN);
                }
            } catch (e) { /* try the next one */ }
        }
        return '';
    }

    function readRoutesWindow(w) {
        return queued(async () => {
            try {
                const end = Date.now() + 30000;
                let ready = false;
                while (Date.now() < end && !ready) {
                    if (w.closed) throw new Error('The Routes window was closed before it finished.');
                    try {
                        ready = w.document.readyState === 'complete' && /^\/routes\/?$/.test(w.location.pathname);
                        if (/login|sign-?in|auth/i.test(w.location.pathname)) throw new Error(LOGIN);
                    } catch (e) {
                        if (e.message === LOGIN) throw e;
                    }
                    if (!ready) await sleep(400);
                }
                if (!ready) throw new Error('The Routes page did not open in time.');

                await settleCount(() => routeCardCount(w.document), 20000);
                const revealed = revealStatuses(w.document);
                if (revealed.length) { await sleep(600); await settleCount(() => routeCardCount(w.document), 10000); }
                const html = w.document.documentElement.outerHTML;
                const api = await findRoutesApi(w);
                restoreStatuses(w.document, revealed);
                await sleep(400);
                return { html, api };
            } finally {
                try { w.close(); } catch (e) { /* already closed */ }
                if (state.win && !state.win.closed) state.win.focus();
            }
        });
    }

    function parseRoutes(html) {
        const rows = routesFromData(html);
        return rows.length ? rows : routesFromText(html);
    }

    function finishRoutes(rows, source) {
        rows.forEach(r => { r.noDriver = NO_DRIVER_RE.test(String(r.driver || '').trim()); });
        state.routes = { rows, source, at: new Date(), error: rows.length ? null : 'No routes found on the Routes page' };
    }

    // Opens the Routes page in a small window. Must run straight from a click,
    // or the browser blocks the window.
    function readRoutesNow() {
        const w = state.win.open(ORIGIN + '/routes', 'pulseOpsRoutes', 'width=1000,height=700');
        if (!w) {
            state.win.alert('The browser blocked the Routes window. Allow pop-ups for Pulse and try again.');
            return;
        }
        loadRoutes(w);
    }

    async function loadRoutes(popup) {
        if (state.routesLoading) { if (popup) popup.close(); return; }
        const onRoutesPage = /^\/routes\/?$/.test(location.pathname);
        if (!popup && !settings.routesApi && !onRoutesPage) return; // first time needs "Read routes"
        state.routesLoading = true;
        renderSoon();
        try {
            if (popup) {
                const { html, api } = await readRoutesWindow(popup);
                finishRoutes(parseRoutes(html), 'Routes window');
                if (api) { settings.routesApi = api; saveSettings(); }
            } else if (settings.routesApi) {
                const text = await getHtml(routesApiUrl().replace(ORIGIN, ''));
                const rows = routesFromData(text);
                if (!rows.length) {
                    settings.routesApi = '';
                    saveSettings();
                    throw new Error('The saved routes link stopped working. Click "Read routes" to find it again.');
                }
                finishRoutes(rows, 'routes data link');
            } else {
                const revealed = revealStatuses(document);
                if (revealed.length) { await sleep(600); await settleCount(() => routeCardCount(document), 10000); }
                const html = document.documentElement.outerHTML;
                restoreStatuses(document, revealed);
                finishRoutes(parseRoutes(html), 'this Routes page');
            }
        } catch (e) {
            state.routes = { rows: [], error: e.message, at: new Date() };
        }
        state.routesLoading = false;
        render();
    }

    function scRoutes() {
        const rows = (state.routes && state.routes.rows) || [];
        return state.sc === 'ALL' ? rows : rows.filter(r => r.sc === state.sc);
    }

    ////////////////////////////////////////////////////////////
    // COLUMNS
    ////////////////////////////////////////////////////////////

    const SHOP_COLS = {
        store:         { label: 'Store', type: 'shop' },
        shopId:        { label: 'Shop ID' },
        sc:            { label: 'SC' },
        city:          { label: 'City' },
        waiting:       { label: 'Waiting', type: 'num' },
        breached:      { label: 'Breaching', type: 'num' },
        warning:       { label: 'About to breach', type: 'num' },
        atRisk:        { label: 'At risk', type: 'num' },
        dsp:           { label: 'DSP' },
        route:         { label: 'Route', type: 'route' },
        routeStatus:   { label: 'Route status' },
        routeAge:      { label: 'Route age', sortVal: r => r.routeAgeDays },
        oldestWd:      { label: 'Oldest parcel (wd)', type: 'num' },
        lastRoute:     { label: 'Last route' },
        lastPickup:    { label: 'Last successful pickup', get: lastPickupDisplay, sortVal: lastPickupTs },
        sincePickup:   { label: 'Since last pickup', get: r => agoText(lastPickupTs(r)), sortVal: r => { const t = lastPickupTs(r); return t == null ? null : -t; } },
        openTickets:   { label: 'Open tickets', type: 'num', group: 'Tickets', get: r => shopTickets(r.shopId).length || '' },
        ticketTypes:   { label: 'Ticket types', group: 'Tickets', get: r => [...new Set(shopTickets(r.shopId).map(t => t.type))].join(', ') },
        lastCollected: { label: 'Last pickup collected', type: 'num', group: 'From shop page', get: r => { const d = detailOf(r.shopId); return d && d.collected != null ? d.collected : ''; } },
        pickupStatus:  { label: 'Last pickup status', group: 'From shop page', get: r => (detailOf(r.shopId) || {}).status || '' },
        pickupRoute:   { label: 'Last pickup route', group: 'From shop page', get: r => (detailOf(r.shopId) || {}).route || '' },
        pickupDsp:     { label: 'Last pickup DSP', group: 'From shop page', get: r => (detailOf(r.shopId) || {}).dsp || '' },
        visits:        { label: 'Visits', type: 'num', group: 'From shop page', get: r => { const d = detailOf(r.shopId); return d && d.visits != null ? d.visits : ''; } },
        failedVisits:  { label: 'Failed visits', type: 'num', group: 'From shop page', get: r => { const d = detailOf(r.shopId); return d && d.failed != null ? d.failed : ''; } },
        parcelsWindow: { label: 'Parcels collected (window)', type: 'num', group: 'From shop page', get: r => { const d = detailOf(r.shopId); return d && d.parcelsWindow != null ? d.parcelsWindow : ''; } },
        openingHours:  { label: 'Opening hours', group: 'From shop page', get: r => (detailOf(r.shopId) || {}).hours || '' },
        priority:      { label: 'Priority', type: 'bool' },
        unrouted:      { label: 'Unrouted', type: 'bool' },
        critical:      { label: 'Critical', type: 'bool' },
        parcelsLoaded: { label: 'Parcels loaded', type: 'num', get: r => parcelCount(r.shopId) },
        dqaTicket:     { label: 'Open ticket', type: 'ticket', group: 'From DQA file' },
        dqaChurning:   { label: 'Churning', type: 'bool', group: 'From DQA file' },
        dqaNew:        { label: 'New store', type: 'bool', group: 'From DQA file' },
        dqaPrevRoute:  { label: 'Previous route', group: 'From DQA file' }
    };

    function withDynamic(base, rows, prefix, group) {
        const cols = Object.assign({}, base);
        const keys = new Set();
        rows.forEach(r => Object.keys(r).forEach(k => { if (k.startsWith(prefix)) keys.add(k); }));
        [...keys].sort().forEach(k => {
            cols[k] = { label: k.slice(prefix.length), group };
        });
        return cols;
    }

    function shopCols() {
        return withDynamic(SHOP_COLS, state.shops, 'raw.', 'All Pulse shop fields');
    }

    function smartDefaults(cols, fixed, prefix, hintRe, count) {
        const dyn = Object.keys(cols).filter(k => k.startsWith(prefix));
        const hinted = dyn.filter(k => hintRe.test(k));
        const rest = dyn.filter(k => !hintRe.test(k));
        return fixed.concat(hinted, rest).slice(0, fixed.length + count);
    }

    ////////////////////////////////////////////////////////////
    // DOM HELPERS (build inside the dashboard window)
    ////////////////////////////////////////////////////////////

    function el(tag, props, ...kids) {
        const n = state.doc.createElement(tag);
        if (props) {
            for (const [k, v] of Object.entries(props)) {
                if (v == null || v === false) continue;
                if (k === 'class') n.className = v;
                else if (k === 'text') n.textContent = v;
                else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
                else n.setAttribute(k, v === true ? '' : v);
            }
        }
        for (const c of kids.flat(Infinity)) {
            if (c == null || c === false || c === '') continue;
            n.append(typeof c === 'object' && c.nodeType ? c : String(c));
        }
        return n;
    }

    const $ = id => state.doc.getElementById(id);

    const IMG_RE = /^https?:\/\/\S+\.(?:jpe?g|png|webp|gif|heic)(?:[?#]\S*)?$/i;
    const URL_RE = /^https?:\/\/\S+$/i;

    function photoList(v, key) {
        if (v == null || v === '') return [];
        const parts = String(v).split(/,\s*/);
        const looksPhoto = /photo|image|img|picture|pod/i.test(key || '');
        return parts.every(p => IMG_RE.test(p) || (looksPhoto && URL_RE.test(p))) ? parts : [];
    }

    function photosEl(urls, label) {
        return el('div', { class: 'photos' }, urls.map((u, i) =>
            el('a', { href: u, target: '_blank', rel: 'noopener', title: `Open original photo ${i + 1}` },
                el('img', { src: u, loading: 'lazy', alt: `Delivery photo ${i + 1} for ${label || 'parcel'}` }))));
    }

    function shopCell(r) {
        return el('span', { class: 'shopcell' },
            el('a', {
                class: 'shoplink', target: '_blank', rel: 'noopener',
                href: `${ORIGIN}/pudo-points/${encodeURIComponent(r.shopId)}`,
                text: r.store || r.shopId
            }),
            el('a', {
                class: 'iconlink', target: '_blank', rel: 'noopener',
                href: `${ORIGIN}/pudo-waiting/${encodeURIComponent(r.shopId)}`,
                title: 'Open waiting parcels in Pulse', text: '📦'
            }),
            el('button', {
                class: 'icon', title: 'Load this shop\'s parcels into the dashboard',
                onclick: () => loadParcelsFor([shopById(r.shopId)], true)
            }, '🔍'),
            el('button', {
                class: 'icon', title: 'Load this shop\'s most recent pickup from its Pulse page',
                onclick: () => loadDetailsFor([shopById(r.shopId)])
            }, '⏱'));
    }

    function routeCell(r) {
        const route = r.route;
        if (route && !isStaleRoute(route)) return el('span', { class: 'route', text: route });
        return el('span', null,
            el('span', { class: 'offroute', text: 'Not on route' }),
            el('span', { class: 'prev', text: route ? 'last: ' + route : 'no previous route' }));
    }

    function ticketCell(t) {
        if (!t) return '';
        return el('span', null,
            el('span', { class: 'pill ' + lc(t.type), text: t.type || 'ticket' }), ' ', t.id || '',
            t.status ? el('span', { class: 'prev', text: t.status }) : null);
    }

    function cell(r, key, col, v) {
        if (col.type === 'shop') return shopCell(r);
        if (col.type === 'route') return routeCell(r);
        if (col.type === 'ticket') return ticketCell(r.ticket);
        if (col.type === 'routelink') {
            return el('a', {
                class: 'shoplink', target: '_blank', rel: 'noopener',
                href: `${ORIGIN}/routes/${encodeURIComponent(v).replace(/%3A/gi, ':')}`,
                title: 'Open this route in Pulse', text: v
            });
        }
        if (col.type === 'bool') return v ? el('span', { class: 'flag', text: '✓' }) : '';
        if (v == null || v === '') return '';
        const photos = photoList(v, key);
        if (photos.length) return photosEl(photos);
        const s = String(v);
        if (URL_RE.test(s)) return el('a', { class: 'shoplink', href: s, target: '_blank', rel: 'noopener', text: 'Open link' });
        return s;
    }

    function cmp(a, b) {
        const ea = a === '' || a == null;
        const eb = b === '' || b == null;
        if (ea || eb) return ea === eb ? 0 : (ea ? -1 : 1);
        if (typeof a === 'boolean' || typeof b === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
        const na = Number(a);
        const nb = Number(b);
        if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
        return String(a).localeCompare(String(b), undefined, { numeric: true });
    }

    async function copyText(text, btn) {
        try {
            await state.win.navigator.clipboard.writeText(text);
        } catch (e) {
            const t = el('textarea', null, text);
            state.doc.body.append(t);
            t.select();
            state.doc.execCommand('copy');
            t.remove();
        }
        if (btn) {
            const old = btn.textContent;
            btn.textContent = 'Copied';
            setTimeout(() => { btn.textContent = old; }, 1200);
        }
    }

    function downloadCsv(filename, header, lines) {
        const esc = v => {
            const s = String(v ?? '');
            return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        // the leading \uFEFF tells Excel the file is UTF-8, so names with accents come through
        const csv = '\uFEFF' + [header].concat(lines).map(row => row.map(esc).join(',')).join('\r\n');
        const blob = new state.win.Blob([csv], { type: 'text/csv;charset=utf-8' });
        const url = state.win.URL.createObjectURL(blob);
        const a = el('a', { href: url, download: filename });
        state.doc.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => state.win.URL.revokeObjectURL(url), 5000);
    }

    function segmented(options, current, onPick, label) {
        return el('div', { class: 'seg', role: 'group', 'aria-label': label || null },
            options.map(([k, text]) => el('button', {
                'aria-pressed': String(current === k),
                onclick: () => onPick(k)
            }, text)));
    }

    ////////////////////////////////////////////////////////////
    // TABLE WITH COLUMN PICKER
    ////////////////////////////////////////////////////////////

    function picker(id, cols, vis, defaults) {
        const groups = {};
        Object.entries(cols).forEach(([k, c]) => {
            const g = c.group || 'Dashboard fields';
            (groups[g] || (groups[g] = [])).push(k);
        });
        const set = keys => {
            settings.columns[id] = keys;
            saveSettings();
            state.openPicker = id;
            render();
        };
        const move = (i, d) => {
            const v = vis.slice();
            [v[i], v[i + d]] = [v[i + d], v[i]];
            set(v);
        };

        return el('details', {
            class: 'picker',
            open: state.openPicker === id,
            ontoggle: e => {
                if (e.target.open) state.openPicker = id;
                else if (state.openPicker === id) state.openPicker = null;
            }
        },
            el('summary', { class: 'btn' }, `Columns (${vis.length})`),
            el('div', { class: 'pickerpanel' },
                el('div', { class: 'pickerbtns' },
                    el('button', { class: 'btn sm', onclick: () => set(defaults.slice()) }, 'Defaults'),
                    el('button', { class: 'btn sm', onclick: () => set(Object.keys(cols)) }, 'Show all'),
                    el('button', { class: 'btn sm', onclick: () => set(vis.slice(0, 1)) }, 'Clear'),
                    el('div', { class: 'spacer' }),
                    el('button', { class: 'btn sm', onclick: () => { state.openPicker = null; render(); } }, 'Close')),
                el('div', { class: 'pickercols' },
                    el('div', null,
                        el('h4', { text: 'Shown, in order' }),
                        vis.map((k, i) => el('div', { class: 'pickrow' },
                            el('span', { text: cols[k].label }),
                            el('button', { class: 'icon', title: 'Move left', disabled: i === 0, onclick: () => move(i, -1) }, '▲'),
                            el('button', { class: 'icon', title: 'Move right', disabled: i === vis.length - 1, onclick: () => move(i, 1) }, '▼'),
                            el('button', { class: 'icon', title: 'Hide', disabled: vis.length === 1, onclick: () => set(vis.filter(x => x !== k)) }, '✕')))),
                    el('div', null,
                        Object.entries(groups).map(([g, keys]) => [
                            el('h4', { text: g }),
                            keys.map(k => el('label', { class: 'pickcheck' },
                                el('input', {
                                    type: 'checkbox',
                                    checked: vis.includes(k),
                                    onchange: e => set(e.target.checked
                                        ? vis.concat(k)
                                        : (vis.length > 1 ? vis.filter(x => x !== k) : vis))
                                }),
                                cols[k].label))
                        ])))));
    }

    function dataTable(id, rows, cols, defaults, opts = {}) {
        let vis = (settings.columns[id] || defaults).filter(k => cols[k]);
        if (!vis.length) vis = defaults.filter(k => cols[k]);
        const val = (r, k) => (cols[k].get ? cols[k].get(r) : r[k]);
        const sv = (r, k) => (cols[k].sortVal ? cols[k].sortVal(r) : val(r, k));

        const q = lc(state.q).trim();
        const searchKeys = [...new Set(vis.concat(['shopId', 'store']))].filter(k => cols[k]);
        let shown = q ? rows.filter(r => searchKeys.some(k => lc(val(r, k)).includes(q))) : rows.slice();

        const so = state.sort[id] || opts.defaultSort;
        if (so && cols[so.key]) shown.sort((a, b) => cmp(sv(a, so.key), sv(b, so.key)) * so.dir);

        const limit = state.limit[id] || 500;
        const page = shown.slice(0, limit);

        const sortBy = k => {
            const cur = state.sort[id] || opts.defaultSort;
            state.sort[id] = cur && cur.key === k
                ? { key: k, dir: -cur.dir }
                : { key: k, dir: cols[k].type === 'num' ? -1 : 1 };
            render();
        };

        const plain = (r, k) => {
            const t = cols[k].type;
            const v = t === 'route' ? r.route : t === 'shop' ? r.store : t === 'ticket' ? r.dqaTicket : val(r, k);
            return v === true ? 'Yes' : v === false ? '' : String(v ?? '').replace(/[\t\n\r]+/g, ' ');
        };

        // exports always lead with Shop ID when the table has one, even if it's hidden on screen
        const exportKeys = cols.shopId && !vis.includes('shopId') ? ['shopId'].concat(vis) : vis;

        const tsv = () => [exportKeys.map(k => cols[k].label)]
            .concat(shown.map(r => exportKeys.map(k => plain(r, k))))
            .map(line => line.join('\t')).join('\n');

        const copyBtn = el('button', { class: 'btn', title: 'Copy the rows that match your filters (tab separated)' }, 'Copy rows');
        copyBtn.addEventListener('click', () => copyText(tsv(), copyBtn));

        const csvBtn = el('button', { class: 'btn', title: 'Download the rows that match your filters, with the columns shown' }, 'Export CSV');
        csvBtn.addEventListener('click', () => downloadCsv(
            `${opts.exportName || id}_${state.sc === 'ALL' ? 'all' : state.sc}_${localDateKey(new Date())}.csv`,
            exportKeys.map(k => cols[k].label),
            shown.map(r => exportKeys.map(k => plain(r, k)))));

        return el('div', null,
            el('div', { class: 'toolbar' },
                el('span', {
                    class: 'sub',
                    text: shown.length === rows.length
                        ? plural(rows.length, 'row')
                        : `${shown.length} of ${plural(rows.length, 'row')} match your search`
                }),
                el('div', { class: 'spacer' }),
                picker(id, cols, vis, defaults),
                copyBtn,
                csvBtn),
            shown.length
                ? el('div', { class: 'tablewrap' },
                    el('table', null,
                        el('thead', null, el('tr', null, vis.map(k => el('th', {
                            class: cols[k].type === 'num' ? 'num' : null,
                            title: 'Click to sort',
                            onclick: () => sortBy(k)
                        }, cols[k].label, so && so.key === k
                            ? el('span', { class: 'sortmark', text: so.dir > 0 ? ' ▲' : ' ▼' })
                            : el('span', { class: 'sorthint', text: ' ⇅' }))))),
                        el('tbody', null, page.map(r => el('tr', {
                            class: opts.rowClass ? opts.rowClass(r) : null,
                            onclick: opts.onRowClick ? () => opts.onRowClick(r) : null,
                            style: opts.onRowClick ? 'cursor:pointer' : null
                        }, vis.map(k => el('td', { class: cols[k].type === 'num' ? 'num' : null },
                            cell(r, k, cols[k], val(r, k)))))))))
                : el('div', { class: 'tablewrap' }, el('div', { class: 'empty', text: opts.empty || 'Nothing here for this filter.' })),
            shown.length > limit
                ? el('button', {
                    class: 'btn more',
                    onclick: () => { state.limit[id] = limit + 1000; render(); }
                }, `Show ${Math.min(1000, shown.length - limit)} more (${shown.length - limit} hidden)`)
                : null);
    }

    const shopRowClass = r => [
        r.critical ? 'crit' : (r.priority ? 'pri' : ''),
        r.ticket ? 'ticket' : ''
    ].filter(Boolean).join(' ') || null;

    const byRiskDesc = { key: 'atRisk', dir: -1 };

    ////////////////////////////////////////////////////////////
    // VIEWS
    ////////////////////////////////////////////////////////////

    function tabsList() {
        const tabs = [
            ['today', 'Today'],
            ['stores', 'Stores'],
            ['tickets', 'Tickets'],
            ['routes', 'Routes'],
            ['rollups', 'Rollups'],
            ['parcels', 'Parcels'],
            ['ghosts', 'Ghosts'],
            ['outside', 'Left outside'],
            ['message', 'DSP message'],
            ['trend', 'Trend']
        ];
        if (state.dqa && (state.dqa.watchlist || []).length) tabs.splice(tabs.length - 1, 0, ['watch', 'Watchlist']);
        return tabs;
    }

    function panel(title, small, ...body) {
        return el('section', { class: 'panel' },
            el('h2', null, title, small ? el('small', { text: small }) : null),
            body);
    }

    function goTo(tab, storeView) {
        return () => {
            state.tab = tab;
            if (storeView) state.storeView = storeView;
            state.openPicker = null;
            render();
            state.win.scrollTo({ top: 0 });
        };
    }

    function buildAlerts(rows) {
        const alerts = [];

        const open = scTickets().filter(t => !t.responded && !/resolved|closed/i.test(t.status));
        const overdue = open.filter(t => t.clockLeft < 0);
        if (overdue.length) {
            alerts.push({
                level: 'high',
                title: `${plural(overdue.length, 'ticket')} past the ${TICKET_HOURS}-hour response target`,
                detail: overdue.sort((a, b) => a.clockLeft - b.clockLeft).slice(0, 3)
                    .map(t => `${t.ticket} ${t.store} (${t.shopId}, ${t.type})`).join('; '),
                go: () => { state.ticketView = 'needs'; goTo('tickets')(); }
            });
        }
        const dueSoon = open.filter(t => t.clockLeft >= 0 && t.clockLeft <= 3);
        if (dueSoon.length) {
            alerts.push({
                level: 'high',
                title: `${plural(dueSoon.length, 'ticket')} due for a response within 3 hours`,
                detail: dueSoon.sort((a, b) => a.clockLeft - b.clockLeft).slice(0, 3)
                    .map(t => `${t.ticket} ${t.store} (${t.shopId}, ${t.clock})`).join('; '),
                go: () => { state.ticketView = 'needs'; goTo('tickets')(); }
            });
        }
        const notComing = rows.filter(r => (r.unrouted || r.priority) &&
            shopTickets(r.shopId).some(t => /driver_not_coming/i.test(t.type)));
        if (notComing.length) {
            alerts.push({
                level: 'high',
                title: `${plural(notComing.length, 'shop')} with a driver-not-coming ticket that are unrouted or at risk`,
                detail: notComing.sort((a, b) => b.atRisk - a.atRisk).slice(0, 3)
                    .map(r => `${r.store} (${r.shopId}, ${r.waiting} waiting${r.unrouted ? ', unrouted' : ''})`).join('; '),
                go: () => { state.ticketView = 'notcoming'; goTo('tickets')(); }
            });
        }

        const driverless = scRoutes().filter(x => x.noDriver && !/complet|done|cancel/i.test(x.status));
        if (driverless.length) {
            alerts.push({
                level: 'high',
                title: `${plural(driverless.length, 'route')} today with no driver assigned`,
                detail: driverless.slice().sort((a, b) => (b.parcels || 0) - (a.parcels || 0)).slice(0, 3)
                    .map(x => `${x.route} (${x.dsp || 'no DSP'}, ${x.parcels ?? '?'} parcels, ${x.shops ?? '?'} shops)`).join('; '),
                go: () => { state.routeView = 'nodriver'; goTo('routes')(); }
            });
        }

        const ghosts = Object.keys(state.parcels).length ? ghostInfo().rows : [];
        if (ghosts.length) {
            const shops = new Set(ghosts.map(g => g.shopId)).size;
            alerts.push({
                level: 'medium',
                title: `${plural(ghosts.length, 'ghost parcel')} (${settings.ghostDays}+ weekdays without a status change) at ${plural(shops, 'shop')}`,
                detail: 'Oldest: ' + ghosts.slice().sort((a, b) => b.ghostDays - a.ghostDays).slice(0, 3)
                    .map(g => `${g.store} (${g.shopId}, ${g.ghostDays} wd)`).join('; '),
                go: goTo('ghosts')
            });
        }

        const crit = rows.filter(r => r.critical).sort((a, b) => b.atRisk - a.atRisk);
        if (crit.length) {
            alerts.push({
                level: 'high',
                title: `${plural(crit.length, 'critical stop')} with no route today`,
                detail: 'Most at risk: ' + crit.slice(0, 3).map(r => `${r.store} (${r.shopId}, ${r.atRisk} at risk)`).join('; '),
                go: goTo('stores', 'critical')
            });
        }
        const unassigned = rows.filter(r => r.priority && !r.dsp);
        if (unassigned.length) {
            alerts.push({
                level: 'medium',
                title: `${plural(unassigned.length, 'priority stop')} with no DSP assigned`,
                detail: unassigned.slice(0, 3).map(r => `${r.store} (${r.shopId})`).join('; '),
                go: goTo('stores', 'priority')
            });
        }
        const old = rows.filter(r => r.unrouted && r.routeAgeDays != null && r.routeAgeDays >= 3);
        if (old.length) {
            alerts.push({
                level: 'medium',
                title: `${plural(old.length, 'unrouted shop')} last routed 3+ days ago`,
                detail: 'Oldest: ' + old.sort((a, b) => b.routeAgeDays - a.routeAgeDays).slice(0, 3)
                    .map(r => `${r.store} (${r.shopId}, ${r.routeAge})`).join('; '),
                go: goTo('stores', 'unrouted')
            });
        }
        const never = rows.filter(r => r.unrouted && !r.route);
        if (never.length) {
            alerts.push({
                level: 'medium',
                title: `${plural(never.length, 'shop')} with waiting parcels and no route on file`,
                detail: never.slice(0, 3).map(r => `${r.store} (${r.shopId}, ${r.waiting} waiting)`).join('; '),
                go: goTo('stores', 'unrouted')
            });
        }
        const ticketed = rows.filter(r => r.ticket && r.waiting > 0);
        if (ticketed.length) {
            alerts.push({
                level: 'low',
                title: `${plural(ticketed.length, 'shop')} with an open ticket still holding parcels`,
                detail: ticketed.slice(0, 3).map(r => `${r.store} (${r.shopId}, ${r.ticket.type || 'ticket'})`).join('; '),
                go: goTo('stores', 'all')
            });
        }
        if (state.dqa) {
            (state.dqa.alerts || [])
                .filter(a => state.sc === 'ALL' || !a.service_centre || a.service_centre === state.sc)
                .forEach(a => alerts.push({
                    level: a.level || 'low',
                    title: (a.title || 'Alert') + ' (DQA)',
                    detail: [a.detail, a.store_id && 'Store ' + a.store_id, a.route && 'Route ' + a.route,
                        a.escalate_via && 'Escalate via ' + a.escalate_via].filter(Boolean).join('. ')
                }));
        }
        const order = { high: 0, medium: 1, low: 2 };
        return alerts.sort((a, b) => (order[a.level] ?? 3) - (order[b.level] ?? 3));
    }

    function viewToday() {
        const rows = filteredShops();
        const sum = k => rows.reduce((t, r) => t + r[k], 0);
        const alerts = buildAlerts(rows);
        const loadedParcels = Object.keys(state.parcels).filter(id => parcelCount(id) !== '').length;

        const count = (value, label, cls, go) => el('button', { class: 'count' + (cls ? ' ' + cls : ''), onclick: go },
            el('b', { text: value }), el('span', { text: label }));

        const thresholdIn = el('input', { type: 'number', min: '1', value: String(settings.threshold), style: 'width:80px' });
        thresholdIn.addEventListener('change', () => {
            settings.threshold = Math.max(1, num(thresholdIn.value) || 5);
            saveSettings();
            deriveShops();
            render();
        });
        const delayIn = el('input', { type: 'number', min: '300', step: '100', value: String(settings.delayMs), style: 'width:90px' });
        delayIn.addEventListener('change', () => {
            settings.delayMs = Math.max(300, num(delayIn.value) || 800);
            saveSettings();
        });
        const allShopsIn = el('input', { type: 'checkbox', checked: !!settings.loadAllShops });
        allShopsIn.addEventListener('change', () => {
            settings.loadAllShops = allShopsIn.checked;
            saveSettings();
        });

        return el('div', null,
            el('div', { class: 'grid2' },
                panel('Needs attention', plural(alerts.length, 'alert'),
                    alerts.length
                        ? alerts.map(a => el('div', {
                            class: 'alert ' + a.level + (a.go ? ' link' : ''),
                            onclick: a.go || null
                        },
                            el('div', { class: 'bar' }),
                            el('div', null,
                                el('div', { class: 't', text: a.title }),
                                a.detail ? el('div', { class: 'd', text: a.detail }) : null)))
                        : el('div', { class: 'empty', text: 'Nothing needs attention right now.' })),
                panel('Today at a glance', state.sc === 'ALL' ? 'All service centers' : state.sc,
                    el('div', { class: 'counts' },
                        count(sum('waiting'), 'Parcels waiting', '', goTo('stores', 'all')),
                        count(sum('breached'), 'Breaching', 'breach', goTo('stores', 'priority')),
                        count(sum('warning'), 'About to breach', 'warn', goTo('stores', 'priority')),
                        count(rows.filter(r => r.critical).length, 'Critical stops', 'breach', goTo('stores', 'critical')),
                        count(rows.filter(r => r.priority).length, 'Priority stops', 'warn', goTo('stores', 'priority')),
                        count(rows.filter(r => r.unrouted).length, 'Unrouted stops', '', goTo('stores', 'unrouted')),
                        state.tickets
                            ? count(scTickets().filter(t => !t.responded && !/resolved|closed/i.test(t.status)).length,
                                'Tickets needing a response', 'breach', () => { state.ticketView = 'needs'; goTo('tickets')(); })
                            : null,
                        state.tickets
                            ? count(scTickets().filter(t => !/resolved|closed/i.test(t.status)).length,
                                'Open tickets', '', () => { state.ticketView = 'open'; goTo('tickets')(); })
                            : null,
                        state.routes && !state.routes.error
                            ? count(scRoutes().filter(x => x.noDriver).length, 'Routes with no driver', 'warn',
                                () => { state.routeView = 'nodriver'; goTo('routes')(); })
                            : null,
                        state.dqa ? count(rows.filter(r => r.dqaChurning).length, 'Churning stores', 'warn', goTo('stores', 'churning')) : null,
                        state.dqa ? count(rows.filter(r => r.dqaNew).length, 'New PUDO stores', 'new', goTo('stores', 'new')) : null,
                        count(loadedParcels, 'Shops with parcels loaded', '', goTo('parcels')),
                        loadedParcels ? count(ghostInfo().rows.length, 'Ghost parcels (scanned shops)', 'warn', goTo('ghosts')) : null,
                        count(outsideScRows().length, 'Left outside', '', goTo('outside'))))),
            el('div', { class: 'grid2', style: 'margin-top:16px' },
                panel('Settings', 'remembered in this browser',
                    el('div', { class: 'toolbar' },
                        el('label', null, 'Priority when at-risk parcels are at least ', thresholdIn)),
                    el('div', { class: 'toolbar' },
                        el('label', null, 'Wait between Pulse page loads (ms) ', delayIn)),
                    el('div', { class: 'toolbar' },
                        el('label', null, allShopsIn, ' Refresh loads every shop, not just the first 100 (opens a small Pulse window while it reads)'))),
                panel('Data loaded', null,
                    el('div', { class: 'sub' },
                        `Shops: ${state.shops.length}, as of ${state.loadedAt ? fmtTime(state.loadedAt) : 'n/a'}.`, el('br'),
                        `Parcels: loaded for ${plural(loadedParcels, 'shop')}.`, el('br'),
                        `Last-pickup details: loaded for ${plural(Object.keys(state.details).filter(id => detailOf(id)).length, 'shop')}.`, el('br'),
                        `Tickets: ${state.ticketsLoading ? 'loading…' : state.tickets ? (state.tickets.error ? 'failed (' + state.tickets.error + ')' : plural(state.tickets.rows.length, 'ticket') + ' at ' + fmtTime(state.tickets.at)) : 'not loaded'}.`, el('br'),
                        `Left outside: ${state.outside ? (state.outside.error ? 'failed (' + state.outside.error + ')' : 'loaded at ' + fmtTime(state.outside.at)) : 'not loaded'}.`, el('br'),
                        `DQA file: ${state.dqa ? state.dqaName + ' (' + (state.dqa.date || 'no date') + ')' : 'none'}.`, el('br'),
                        'Keep the Pulse tab open: this dashboard loads its data through it.'))));
    }

    function storeViews() {
        const rows = filteredShops();
        const views = {
            critical: {
                label: 'Critical',
                desc: 'Stops that have both at-risk (breaching or about to breach) volume and are unrouted for today.',
                rows: rows.filter(r => r.critical),
                defaults: ['store', 'shopId', 'atRisk', 'waiting', 'dsp', 'route', 'routeAge', 'lastPickup', 'openTickets'],
                tableId: 'critical'
            },
            priority: {
                label: 'Priority',
                desc: `All stops with ${settings.threshold} or more at-risk (breaching and/or about to breach) parcels. These are what are included in the DSP message.`,
                rows: rows.filter(r => r.priority),
                defaults: ['store', 'shopId', 'atRisk', 'waiting', 'dsp'],
                tableId: 'priority'
            },
            unrouted: {
                label: 'Unrouted',
                desc: 'Any shop that currently has waiting parcels, but is not assigned to a route that is running today.',
                rows: rows.filter(r => r.unrouted),
                defaults: ['store', 'shopId', 'atRisk', 'waiting', 'dsp', 'lastRoute', 'lastPickup', 'sincePickup', 'failedVisits', 'openTickets', 'routeAge'],
                tableId: 'unrouted'
            },
            all: {
                label: 'All shops',
                desc: 'Every shop Pulse shows you. Use Columns to add any field Pulse sends for a shop.',
                rows,
                defaults: ['store', 'shopId', 'sc', 'city', 'waiting', 'breached', 'warning'],
                tableId: 'allshops'
            }
        };
        if (state.dqa) {
            views.churning = {
                label: 'Churning',
                desc: 'Stores the DQA file lists as churning (being removed from routes).',
                rows: rows.filter(r => r.dqaChurning),
                defaults: ['store', 'shopId', 'sc', 'waiting', 'route', 'dqaTicket'],
                tableId: 'churning'
            };
            views.new = {
                label: 'New stores',
                desc: 'Stores the DQA file lists as newly added to the PUDO network.',
                rows: rows.filter(r => r.dqaNew),
                defaults: ['store', 'shopId', 'sc', 'waiting', 'route'],
                tableId: 'newstores'
            };
        }
        return views;
    }

    function viewStores() {
        const views = storeViews();
        if (!views[state.storeView]) state.storeView = 'critical';
        const v = views[state.storeView];
        const job = state.job && state.job.kind === 'details' ? state.job : null;
        return el('div', null,
            el('div', { class: 'toolbar' },
                segmented(Object.entries(views).map(([k, x]) => [k, `${x.label} (${x.rows.length})`]),
                    state.storeView, k => { state.storeView = k; state.openPicker = null; render(); }, 'Store list'),
                el('div', { class: 'spacer' }),
                job
                    ? el('button', { class: 'btn', onclick: () => { job.cancel = true; } }, 'Cancel loading')
                    : el('button', {
                        class: 'btn',
                        disabled: !v.rows.length || !!state.job,
                        title: 'Reads each shop\'s Pulse page for its most recent pickup, visits, failed visits and opening hours',
                        onclick: () => loadDetailsFor(v.rows)
                    }, `Load last pickups for these ${plural(v.rows.length, 'shop')} (${etaText(v.rows.length)})`)),
            jobProgress('details'),
            el('p', { class: 'sub', text: v.desc }),
            dataTable(v.tableId, v.rows, shopCols(), v.defaults, {
                rowClass: shopRowClass,
                defaultSort: state.storeView === 'all' ? null : byRiskDesc
            }));
    }

    function viewTickets() {
        const all = scTickets();
        const isOpen = t => !/resolved|closed/i.test(t.status);
        const views = {
            needs: ['Needs response', all.filter(t => isOpen(t) && !t.responded)],
            open: ['All open', all.filter(isOpen)],
            withsc: ['With service center', all.filter(t => isOpen(t) && /service cent/i.test(t.with))],
            notcoming: ['Driver not coming', all.filter(t => isOpen(t) && /driver_not_coming/i.test(t.type))],
            unassigned: ['Unassigned', all.filter(t => isOpen(t) && /^unassigned$|^$/i.test(t.assignee))]
        };
        if (!views[state.ticketView]) state.ticketView = 'open';
        const rows = views[state.ticketView][1];

        const cols = withDynamic({
            clock: { label: `Response (${TICKET_HOURS}h)`, sortVal: t => t.clockLeft },
            ticket: { label: 'Ticket' },
            store: { label: 'Shop', type: 'shop' },
            shopId: { label: 'Shop ID' },
            sc: { label: 'Centre' },
            type: { label: 'Type' },
            raised: { label: 'Raised', sortVal: t => t.raisedTs },
            ageHours: { label: 'Age (hrs)', type: 'num' },
            status: { label: 'Status' },
            with: { label: 'With' },
            assignee: { label: 'Assignee' },
            sla: { label: 'Pulse SLA' },
            activity: { label: 'Last activity', sortVal: t => t.activityTs },
            shopWaiting: { label: 'Shop waiting', type: 'num', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? s.waiting : ''; } },
            shopAtRisk: { label: 'Shop at risk', type: 'num', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? s.atRisk : ''; } },
            shopUnrouted: { label: 'Shop unrouted', type: 'bool', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? s.unrouted : false; } },
            shopDsp: { label: 'Shop DSP', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? s.dsp : ''; } },
            shopLastPickup: { label: 'Shop last pickup', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? lastPickupDisplay(s) : ''; }, sortVal: t => { const s = shopById(t.shopId); return s ? lastPickupTs(s) : null; } }
        }, rows, 't.', 'All Pulse ticket fields');
        const defaults = ['clock', 'ticket', 'store', 'shopId', 'sc', 'type', 'raised', 'with', 'assignee', 'shopWaiting', 'shopUnrouted'];

        const t = state.tickets;
        return el('div', null,
            el('div', { class: 'toolbar' },
                segmented(Object.entries(views).map(([k, [l, r]]) => [k, `${l} (${r.length})`]),
                    state.ticketView, k => { state.ticketView = k; render(); }, 'Ticket list'),
                el('div', { class: 'spacer' }),
                el('button', { class: 'btn', disabled: state.ticketsLoading, onclick: loadTickets },
                    state.ticketsLoading ? 'Loading…' : 'Reload tickets')),
            el('p', {
                class: 'sub',
                text: `The response clock counts ${TICKET_HOURS} clock hours from when the ticket was raised; tickets Pulse marks as Responded drop off it. ` +
                    (t && t.at ? `Loaded ${fmtTime(t.at)}.` : '')
            }),
            t && t.error ? el('div', { class: 'banner', text: 'Tickets: ' + t.error }) : null,
            !t
                ? el('div', { class: 'panel empty', text: state.ticketsLoading ? 'Loading tickets from Pulse…' : 'Tickets not loaded yet.' })
                : dataTable('tickets', rows, cols, defaults, {
                    defaultSort: { key: 'clock', dir: 1 },
                    rowClass: x => (x.responded ? null : x.clockLeft < 0 ? 'crit' : x.clockLeft <= 3 ? 'pri' : null),
                    empty: 'No tickets in this view.'
                }));
    }

    function viewRoutes() {
        const all = scRoutes();
        const views = {
            nodriver: ['No driver', all.filter(r => r.noDriver)],
            all: ['All routes', all]
        };
        if (!views[state.routeView]) state.routeView = 'nodriver';
        const rows = views[state.routeView][1];

        const cols = withDynamic({
            route: { label: 'Route', type: 'routelink' },
            dsp: { label: 'DSP' },
            sc: { label: 'SC' },
            parcels: { label: 'Parcels', type: 'num' },
            shops: { label: 'Shops', type: 'num' },
            status: { label: 'Status' },
            collected: { label: 'Parcels collected', type: 'num' },
            shopsDone: { label: 'Shops collected', type: 'num' },
            driver: { label: 'Driver' }
        }, rows, 'r.', 'All Pulse route fields');
        const defaults = ['route', 'dsp', 'sc', 'parcels', 'shops', 'status'];

        const r = state.routes;
        const withKey = r && r.rows.find(x => x.driverKey);
        const driverNote = r && r.rows.length
            ? (withKey
                ? `Driver read from "${withKey.driverKey}".`
                : 'No driver field was found in the route data, so every route shows as having no driver. Check All routes against Pulse.')
            : '';

        return el('div', null,
            el('div', { class: 'toolbar' },
                segmented(Object.entries(views).map(([k, [l, x]]) => [k, `${l} (${x.length})`]),
                    state.routeView, k => { state.routeView = k; render(); }, 'Route list'),
                el('div', { class: 'spacer' }),
                settings.routesApi
                    ? el('button', { class: 'btn', disabled: state.routesLoading, onclick: () => loadRoutes() },
                        state.routesLoading ? 'Loading…' : 'Reload routes')
                    : null,
                el('button', {
                    class: settings.routesApi ? 'btn' : 'btn primary',
                    disabled: state.routesLoading,
                    title: 'Opens the Pulse Routes page in a small window for a few seconds, reads it, then closes it',
                    onclick: readRoutesNow
                }, state.routesLoading ? 'Reading…' : 'Read routes')),
            el('p', {
                class: 'sub',
                text: 'Today\'s routes from the Pulse Routes page. No driver lists every route without a driver name attached. ' +
                    (r && r.at ? `Loaded ${fmtTime(r.at)} from the ${r.source || 'Routes page'}. ` : '') + driverNote +
                    (settings.routesApi ? ' Routes now load automatically through the data link the dashboard found.' : '')
            }),
            r && r.error ? el('div', { class: 'banner', text: 'Routes: ' + r.error }) : null,
            !r
                ? el('div', {
                    class: 'panel empty',
                    text: state.routesLoading
                        ? 'Reading routes from Pulse…'
                        : 'Click Read routes. A small Pulse window opens on the Routes page for a few seconds, then closes on its own.'
                })
                : dataTable(state.routeView === 'all' ? 'routesall' : 'routesnodriver', rows, cols, defaults, {
                    defaultSort: { key: 'parcels', dir: -1 },
                    exportName: state.routeView === 'all' ? 'routes' : 'routes_no_driver',
                    empty: state.routeView === 'all' ? 'No routes for this filter.' : 'Every route in this filter has a driver.'
                }));
    }

    const ROLLUPS = {
        sc: ['Service center', r => r.sc],
        dsp: ['DSP', r => r.dsp || 'CURRENTLY UNASSIGNED'],
        route: ['Route', r => r.route || 'No route'],
        city: ['City', r => r.city || 'Unknown'],
        routeStatus: ['Route status', r => r.routeStatus || 'None']
    };

    function viewRollups() {
        const [label, keyOf] = ROLLUPS[state.rollupBy];
        const groups = new Map();
        filteredShops().forEach(r => {
            const k = keyOf(r);
            if (!groups.has(k)) {
                groups.set(k, {
                    group: k, shops: 0, waiting: 0, breached: 0, warning: 0, atRisk: 0,
                    priority: 0, unrouted: 0, critical: 0, dspSet: new Set(), routeSet: new Set(), parcels: 0
                });
            }
            const g = groups.get(k);
            g.shops++;
            g.waiting += r.waiting;
            g.breached += r.breached;
            g.warning += r.warning;
            g.atRisk += r.atRisk;
            g.priority += r.priority ? 1 : 0;
            g.unrouted += r.unrouted ? 1 : 0;
            g.critical += r.critical ? 1 : 0;
            if (r.dsp) g.dspSet.add(r.dsp);
            if (r.route) g.routeSet.add(r.route);
            g.parcels += num(parcelCount(r.shopId));
        });
        const rows = [...groups.values()].map(g => Object.assign(g, { dsps: g.dspSet.size, routes: g.routeSet.size }));

        const cols = {
            group: { label },
            shops: { label: 'Shops', type: 'num' },
            waiting: { label: 'Waiting', type: 'num' },
            breached: { label: 'Breaching', type: 'num' },
            warning: { label: 'About to breach', type: 'num' },
            atRisk: { label: 'At risk', type: 'num' },
            priority: { label: 'Priority stops', type: 'num' },
            unrouted: { label: 'Unrouted stops', type: 'num' },
            critical: { label: 'Critical stops', type: 'num' },
            dsps: { label: 'DSPs', type: 'num' },
            routes: { label: 'Routes', type: 'num' },
            parcels: { label: 'Parcels loaded', type: 'num' }
        };
        const defaults = ['group', 'shops', 'waiting', 'atRisk', 'priority', 'unrouted', 'critical'];

        return el('div', null,
            el('div', { class: 'toolbar' },
                segmented(Object.entries(ROLLUPS).map(([k, [l]]) => [k, l]), state.rollupBy,
                    k => { state.rollupBy = k; render(); }, 'Group by')),
            el('p', { class: 'sub', text: 'Totals by group. Click a row to drill into its shops.' }),
            dataTable('rollups', rows, cols, defaults, {
                defaultSort: { key: 'waiting', dir: -1 },
                onRowClick: g => {
                    if (state.rollupBy === 'sc') state.sc = g.group;
                    else setSearch(g.group);
                    goTo('stores', 'all')();
                }
            }));
    }

    function viewParcels() {
        const scopes = {
            critical: 'Critical stops',
            priority: 'Priority stops',
            unrouted: 'Unrouted stops',
            waiting: 'All shops with waiting parcels'
        };
        const scopeShops = parcelScopeShops(state.parcelScope);
        const job = state.job && state.job.kind === 'parcels' ? state.job : null;

        const scopeSel = el('select', { 'aria-label': 'Which shops to load' }, Object.entries(scopes).map(([k, l]) =>
            el('option', { value: k, selected: state.parcelScope === k },
                `${l} (${parcelScopeShops(k).length})`)));
        scopeSel.addEventListener('change', () => { state.parcelScope = scopeSel.value; render(); });

        const eta = etaText(scopeShops.length);

        const rows = parcelRows();
        const cols = withDynamic({
            store: { label: 'Store', type: 'shop' },
            shopId: { label: 'Shop ID' },
            sc: { label: 'SC' },
            dsp: { label: 'DSP' },
            route: { label: 'Route', type: 'route' },
            routeAge: { label: 'Route age' }
        }, rows, 'p.', 'Pulse parcel fields');
        const defaults = smartDefaults(cols, ['shopId', 'store', 'sc'], 'p.',
            /track|barcode|status|created|date|breach|warn|age|days|recipient/i, 6);

        const keys = parcelKeysSeen();
        const keySel = el('select', { title: 'Which list on the shop page holds the parcels' },
            el('option', { value: '', selected: !settings.parcelKey }, 'Auto-detect'),
            [...keys.entries()].map(([k, n]) => el('option', { value: k, selected: settings.parcelKey === k }, `${k} (${n} rows)`)));
        keySel.addEventListener('change', () => {
            settings.parcelKey = keySel.value;
            delete settings.columns.parcels;
            saveSettings();
            render();
        });

        const failed = Object.entries(state.parcels).filter(([, c]) => c.error);

        return el('div', null,
            el('p', { class: 'sub', text: 'Parcel-level detail, loaded one shop page at a time so Pulse isn\'t overloaded. Pick which shops to load, or use 🔍 next to any store.' }),
            el('div', { class: 'toolbar' },
                scopeSel,
                job
                    ? el('button', { class: 'btn', onclick: () => { job.cancel = true; } }, 'Cancel')
                    : el('button', {
                        class: 'btn primary',
                        disabled: !scopeShops.length || !!state.job,
                        onclick: () => loadParcelsFor(scopeShops, false)
                    }, `Load parcels for ${plural(scopeShops.length, 'shop')} (${eta})`),
                el('button', {
                    class: 'btn',
                    disabled: !!state.job || !Object.keys(state.parcels).length,
                    onclick: () => { state.parcels = {}; state.lastJob = null; render(); }
                }, 'Clear loaded parcels'),
                keys.size ? el('label', { class: 'sub' }, 'Parcel list ', keySel) : null),
            jobProgress('parcels'),
            failed.length
                ? el('details', { class: 'sub', style: 'margin-bottom:12px' },
                    el('summary', null, `${plural(failed.length, 'shop')} could not be loaded`),
                    failed.map(([id, c]) => el('div', { text: `${id}: ${c.error}` })))
                : null,
            Object.keys(state.parcels).length && !keys.size && !job
                ? el('div', { class: 'banner', text: 'Shop pages loaded, but no parcel list was found in them. Pulse may load parcels a different way on that page; tell whoever maintains this script.' })
                : null,
            dataTable('parcels', rows, cols, defaults, {
                empty: Object.keys(state.parcels).length
                    ? 'No parcels match this filter.'
                    : 'No parcels loaded yet. Choose a set of shops above and click Load.'
            }));
    }

    function viewGhosts() {
        const info = ghostInfo();
        // Only shops whose oldest waiting parcel is at least "scanDays" old can hold a ghost
        // that old, so only those get scanned. Shops Pulse gave no oldest for are kept in.
        const scanDays = Math.max(0, num(settings.ghostScanDays));
        const waitingShops = parcelScopeShops('waiting');
        const inWindow = days => waitingShops.filter(s => s.oldestWd == null || s.oldestWd >= days);
        const scope = inWindow(scanDays);
        const unknownOldest = scope.filter(s => s.oldestWd == null).length;
        const notLoaded = scope.filter(s => !state.parcels[s.shopId]);
        const loadedCount = scope.length - notLoaded.length;
        const job = state.job && state.job.kind === 'parcels' ? state.job : null;

        // number box and slider stay in step; the count updates while you drag
        const maxDays = Math.max(30, Math.ceil(Math.max(0, ...waitingShops.map(s => s.oldestWd || 0))));
        const scanCount = el('span', { class: 'sub' });
        const showCount = days => {
            const n = inWindow(days).length;
            scanCount.textContent = `${plural(n, 'shop')} of ${waitingShops.length}`;
        };
        showCount(scanDays);
        const scanNum = el('input', { type: 'number', min: '0', max: String(maxDays), value: String(scanDays), style: 'width:70px', 'aria-label': 'Scan shops whose oldest parcel is at least this many weekdays old' });
        const scanRange = el('input', { type: 'range', min: '0', max: String(maxDays), step: '1', value: String(Math.min(scanDays, maxDays)), 'aria-label': 'Scan shops whose oldest parcel is at least this many weekdays old' });
        const setScan = v => {
            settings.ghostScanDays = Math.max(0, Math.round(num(v)));
            saveSettings();
            render();
        };
        scanRange.addEventListener('input', () => { scanNum.value = scanRange.value; showCount(num(scanRange.value)); });
        scanRange.addEventListener('change', () => setScan(scanRange.value));
        scanNum.addEventListener('input', () => { scanRange.value = scanNum.value; showCount(num(scanNum.value)); });
        scanNum.addEventListener('change', () => setScan(scanNum.value));

        const daysIn = el('input', { type: 'number', min: '1', value: String(settings.ghostDays), style: 'width:70px', 'aria-label': 'Weekdays without a status change' });
        daysIn.addEventListener('change', () => {
            settings.ghostDays = Math.max(1, num(daysIn.value) || 10);
            saveSettings();
            render();
        });

        const fieldSel = el('select', { title: 'Which parcel field gives the delay' },
            el('option', { value: '', selected: !settings.ghostField }, 'Auto-detect'),
            parcelFieldKeys(info.all).map(k => el('option', { value: k, selected: settings.ghostField === k }, k.slice(2))));
        fieldSel.addEventListener('change', () => {
            settings.ghostField = fieldSel.value;
            saveSettings();
            render();
        });

        const cols = withDynamic({
            ghostDays: { label: 'Delay (wd)', type: 'num' },
            store: { label: 'Store', type: 'shop' },
            shopId: { label: 'Shop ID' },
            sc: { label: 'SC' },
            dsp: { label: 'DSP' },
            route: { label: 'Route', type: 'route' }
        }, info.rows, 'p.', 'Pulse parcel fields');
        const pk = Object.keys(cols).filter(k => k.startsWith('p.'));
        const first = re => pk.find(k => re.test(k.slice(2)));
        const defaults = [...new Set([
            'ghostDays', 'shopId', 'store', 'sc', 'dsp',
            first(/track|barcode/i),
            first(/(^|\.)status$/i),
            info.src && info.src.kind === 'date' ? info.src.key : null,
            first(/created|received|dropped|arrived/i)
        ].filter(Boolean))];

        return el('div', null,
            el('p', {
                class: 'sub',
                text: `Parcels with no status change in ${settings.ghostDays} or more weekdays. ` +
                    'Ghosts come from parcel pages, so scan the shops first; the scan loads each shop\'s waiting-parcels page gently.'
            }),
            el('div', { class: 'toolbar' },
                el('label', { class: 'sub' }, 'Scan shops whose oldest parcel is at least ', scanNum, ' weekdays'),
                scanRange,
                scanCount),
            scanDays > settings.ghostDays
                ? el('p', { class: 'sub', text: `Heads up: shops whose oldest parcel is ${settings.ghostDays}–${scanDays - 1} weekdays old aren't being scanned, so ghosts in that range won't show.` })
                : null,
            el('div', { class: 'toolbar' },
                job
                    ? el('button', { class: 'btn', onclick: () => { job.cancel = true; } }, 'Cancel scan')
                    : el('button', {
                        class: 'btn primary',
                        disabled: !notLoaded.length || !!state.job,
                        onclick: () => loadParcelsFor(notLoaded, false)
                    }, notLoaded.length
                        ? `Scan ${plural(notLoaded.length, 'shop')} not loaded yet (${etaText(notLoaded.length)})`
                        : 'All shops scanned'),
                el('button', {
                    class: 'btn',
                    disabled: !scope.length || !!state.job,
                    onclick: () => loadParcelsFor(scope, false)
                }, `Rescan these ${plural(scope.length, 'shop')}`),
                el('label', { class: 'sub' }, 'Ghost after ', daysIn, ' weekdays'),
                el('label', { class: 'sub' }, 'Delay from ', fieldSel)),
            jobProgress('parcels'),
            el('p', {
                class: 'sub',
                text: `Parcels loaded for ${loadedCount} of the ${plural(scope.length, 'shop')} in the scan window` +
                    (state.sc === 'ALL' ? '' : ` in ${state.sc}`) +
                    ` (${waitingShops.length - scope.length} skipped: nothing there old enough to be a ghost` +
                    (unknownOldest ? `; ${unknownOldest} included because Pulse didn't give their oldest parcel` : '') + '). ' +
                    (info.src
                        ? `Delay taken from "${info.src.key.slice(2)}"` +
                          (info.src.kind === 'date' ? ' (weekdays counted from that date; holidays not excluded).' : '.')
                        : '')
            }),
            info.all.length && !info.src
                ? el('div', { class: 'banner', text: 'Couldn\'t find a delay or status-date field in the parcel data. Pick the right one under "Delay from".' })
                : null,
            dataTable('ghosts', info.rows, cols, defaults, {
                defaultSort: { key: 'ghostDays', dir: -1 },
                rowClass: r => (r.ghostDays >= settings.ghostDays * 2 ? 'crit' : 'pri'),
                empty: loadedCount
                    ? `No parcels at ${settings.ghostDays}+ weekdays in the shops scanned so far.`
                    : 'No shops scanned yet. Click Scan above.'
            }));
    }

    function outsideGrouped(rows, f) {
        const q = lc(state.q).trim();
        const shown = q ? rows.filter(r => Object.values(r).some(v => lc(v).includes(q))) : rows;
        const byDsp = new Map();
        for (const r of shown) {
            const k = (f.dsp && r[f.dsp]) || 'Unknown DSP';
            if (!byDsp.has(k)) byDsp.set(k, new Map());
            const dm = byDsp.get(k);
            const dk = (f.driver && r[f.driver]) || 'Unknown driver';
            if (!dm.has(dk)) dm.set(dk, []);
            dm.get(dk).push(r);
        }
        const total = m => { let n = 0; for (const v of m.values()) n += v.length; return n; };
        const dsps = [...byDsp.entries()].sort((a, b) => total(b[1]) - total(a[1]));

        if (!dsps.length) return el('div', { class: 'panel empty', text: 'No left-outside parcels for this filter.' });

        return el('div', null,
            el('p', { class: 'sub', text: `${plural(shown.length, 'parcel')} across ${plural(dsps.length, 'DSP')}` }),
            dsps.map(([dsp, drivers], i) => el('details', { class: 'dsp', open: i === 0 || !!q },
                el('summary', null, el('b', { text: dsp }), el('span', { text: `${plural(total(drivers), 'parcel')}, ${plural(drivers.size, 'driver')}` })),
                [...drivers.entries()].sort((a, b) => b[1].length - a[1].length).map(([drv, ps]) => [
                    el('div', { class: 'driverhead', text: `${drv} (${ps.length})` }),
                    ps.map(p => {
                        const photos = f.photos.flatMap(k => photoList(p[k], k));
                        const trk = (f.tracking && p[f.tracking]) || '(no tracking)';
                        return el('div', { class: 'parcel' },
                            el('div', { class: 'meta' },
                                el('div', { class: 'trk', text: trk }),
                                el('div', null,
                                    f.route && p[f.route] ? el('span', { class: 'route', text: p[f.route] }) : null, ' ',
                                    f.sc ? (p[f.sc] || '') : ''),
                                f.desc && p[f.desc] ? el('div', { class: 'desc', text: p[f.desc] }) : null),
                            photos.length ? photosEl(photos, trk) : el('div', { class: 'sub', text: 'No photo' }));
                    })
                ]))));
    }

    function viewOutside() {
        const hasDqa = !!(state.dqa && (state.dqa.left_outside || []).length);
        if (!hasDqa) state.outsideSource = 'live';
        const allRows = outsideRows();
        const cols = withDynamic({}, allRows, 'o.', 'Left outside fields');
        const f = outsideFields(cols);
        const rows = state.sc !== 'ALL' && f.sc ? allRows.filter(r => r[f.sc] === state.sc) : allRows;
        const defaults = smartDefaults(cols, [], 'o.',
            /track|driver|dsp|fleet|route|facility|centre|center|desc|photo|image/i, 8);

        let keySel = null;
        if (state.outsideSource === 'live' && state.outside && state.outside.arrays.length) {
            keySel = el('select', null,
                el('option', { value: '', selected: !settings.outsideKey }, 'Auto-detect'),
                state.outside.arrays.map(a => el('option', { value: a.key, selected: settings.outsideKey === a.key }, `${a.key} (${a.rows.length} rows)`)));
            keySel.addEventListener('change', () => {
                settings.outsideKey = keySel.value;
                delete settings.columns.outside;
                saveSettings();
                render();
            });
        }

        const loaded = state.outsideSource === 'dqa' || !!state.outside;

        return el('div', null,
            el('div', { class: 'toolbar' },
                el('button', { class: 'btn primary', disabled: state.outsideLoading, onclick: loadOutside },
                    state.outsideLoading ? 'Loading…' : (state.outside ? 'Reload from Pulse' : 'Load from Pulse')),
                hasDqa
                    ? segmented([['live', 'Live from Pulse'], ['dqa', 'DQA file']], state.outsideSource,
                        k => { state.outsideSource = k; render(); }, 'Source')
                    : null,
                segmented([['grouped', 'By DSP and driver'], ['table', 'Table']], state.outsideLayout,
                    k => { state.outsideLayout = k; render(); }, 'Layout'),
                keySel ? el('label', { class: 'sub' }, 'List ', keySel) : null),
            state.outside && state.outside.error && state.outsideSource === 'live'
                ? el('div', { class: 'banner', text: 'Could not load left outside: ' + state.outside.error })
                : null,
            !loaded
                ? el('div', { class: 'panel empty', text: 'Not loaded yet. Click Load from Pulse.' })
                : state.outsideLayout === 'grouped'
                    ? outsideGrouped(rows, f)
                    : dataTable('outside', rows, cols, defaults, { empty: 'No left-outside parcels for this filter.' }));
    }

    function viewWatch() {
        const rows = (state.dqa && state.dqa.watchlist || []).map(r => prefixed(r, 'w.'));
        const cols = withDynamic({}, rows, 'w.', 'Watchlist fields');
        const defaults = ['w.list', 'w.name', 'w.store_id', 'w.location', 'w.route', 'w.status', 'w.note'].filter(k => cols[k]);
        return el('div', null,
            el('p', { class: 'sub', text: `From ${state.dqaName}.` }),
            dataTable('watch', rows, cols, defaults.length ? defaults : Object.keys(cols).slice(0, 7)));
    }

    function dspMessage(rows) {
        const groups = {};
        rows.filter(r => r.priority).forEach(s => {
            const k = s.dsp || 'CURRENTLY UNASSIGNED';
            (groups[k] || (groups[k] = [])).push(s);
        });
        const order = Object.keys(groups).sort((a, b) => {
            if (a === 'CURRENTLY UNASSIGNED') return 1;
            if (b === 'CURRENTLY UNASSIGNED') return -1;
            return a.localeCompare(b);
        });
        let msg = 'TODAY\'S PRIORITY PICKUPS\n\n';
        order.forEach(dsp => {
            msg += `${dsp}\n\n`;
            groups[dsp].slice().sort((a, b) => b.waiting - a.waiting).forEach(s => {
                msg += `• ${s.store}\n${s.waiting} waiting\nRoute: ${s.route || 'CURRENTLY UNASSIGNED'}\n\n`;
            });
        });
        msg += '-----------------------\n\n'
            + 'All packages must be cleared from these stops, whether they scan or not.\n\n'
            + 'Only leave parcels addressed to that stop.';
        return msg;
    }

    function viewMessage() {
        const ta = el('textarea', { id: 'teams', 'aria-label': 'DSP message' });
        ta.value = dspMessage(filteredShops());
        const btn = el('button', { class: 'btn primary' }, 'Copy to clipboard');
        btn.addEventListener('click', () => copyText(ta.value, btn));
        return panel('DSP message',
            `Priority stops grouped by DSP${state.sc === 'ALL' ? '' : ', ' + state.sc}. You can edit before copying.`,
            el('div', { class: 'toolbar' }, btn),
            ta);
    }

    function barChart(series, bars, ariaLabel) {
        const W = 860, H = 240, P = { l: 44, r: 12, t: 16, b: 34 };
        const max = Math.max(1, ...series.flatMap(s => bars.map(b => s[b.k])));
        const slot = (W - P.l - P.r) / series.length;
        const bw = Math.min(24, slot / (bars.length + 1));
        const x = i => P.l + (i + 0.5) * slot;
        const y = v => H - P.b - v * (H - P.t - P.b) / max;
        const NS = 'http://www.w3.org/2000/svg';
        const s = (t, a) => { const n = state.doc.createElementNS(NS, t); for (const k in a) n.setAttribute(k, a[k]); return n; };
        const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': ariaLabel });
        for (let g = 0; g <= 4; g++) {
            const v = Math.round(max * g / 4);
            svg.append(s('line', { x1: P.l, x2: W - P.r, y1: y(v), y2: y(v), stroke: 'var(--line)' }));
            const t = s('text', { x: P.l - 6, y: y(v) + 4, 'text-anchor': 'end' });
            t.textContent = v;
            svg.append(t);
        }
        series.forEach((p, i) => {
            bars.forEach((b, j) => {
                const left = x(i) - (bars.length * (bw + 2)) / 2 + j * (bw + 2);
                const rect = s('rect', { x: left, y: y(p[b.k]), width: bw, height: H - P.b - y(p[b.k]), fill: b.color, rx: 2 });
                const title = state.doc.createElementNS(NS, 'title');
                title.textContent = `${p.dt}: ${p[b.k]} ${b.label.toLowerCase()}`;
                rect.append(title);
                svg.append(rect);
            });
            const t = s('text', { x: x(i), y: H - P.b + 16, 'text-anchor': 'middle' });
            t.textContent = p.dt.slice(5);
            svg.append(t);
        });
        return el('div', null, svg,
            el('p', { class: 'sub' }, bars.map(b => [el('span', { style: `color:${b.color};font-weight:600`, text: '■ ' + b.label }), '   '])));
    }

    function viewTrend() {
        const history = readJson(HISTORY_KEY);
        const series = Object.keys(history).sort().map(dt => {
            const snap = history[dt][state.sc] || { waiting: 0, atRisk: 0, critical: 0, unrouted: 0, priority: 0 };
            return Object.assign({ dt }, snap);
        });
        if (series.length < 2) {
            return el('div', { class: 'panel empty', text: 'The trend builds up as you open this dashboard each day (one snapshot per day, kept for 30 days in this browser). Check back after a second day.' });
        }
        const where = state.sc === 'ALL' ? 'All service centers' : state.sc;
        return el('div', null,
            panel('Parcels by day', where + ', latest snapshot each day',
                el('div', { class: 'trend' }, barChart(series, [
                    { k: 'waiting', label: 'Waiting', color: 'var(--route)' },
                    { k: 'atRisk', label: 'At risk', color: 'var(--breach)' }
                ], 'Waiting and at-risk parcels by day'))),
            el('div', { style: 'height:16px' }),
            panel('Stops by day', where,
                el('div', { class: 'trend' }, barChart(series, [
                    { k: 'unrouted', label: 'Unrouted', color: 'var(--warn)' },
                    { k: 'critical', label: 'Critical', color: 'var(--breach)' }
                ], 'Unrouted and critical stops by day'))));
    }

    ////////////////////////////////////////////////////////////
    // RENDER
    ////////////////////////////////////////////////////////////

    function setSearch(v) {
        state.q = v;
        const input = $('search');
        if (input) input.value = v;
    }

    function renderHeader() {
        const scs = scList();
        const parts = [
            `Version ${VERSION}`,
            `As of ${state.loadedAt ? fmtDateTime(state.loadedAt) : '…'}`,
            `Service Center${scs.length === 1 ? '' : 's'}: ${scs.join(' • ') || 'none'}`
        ];
        const n = state.shops.length;
        parts.push(state.shopsLoading
            ? 'Loading all shops…'
            : state.allShops
                ? `${n} shops (all loaded` + (state.allShops.fromTable
                    ? `; ${state.allShops.fromTable} read from the table, without route, DSP or SC)` : ')')
                : `${n} shops${n >= 100 ? ' (Pulse sends the first 100: use Load all shops for the rest)' : ''}`);
        if (state.dqa) parts.push(`DQA file: ${state.dqaName}`);
        const allBtn = $('allShopsBtn');
        if (allBtn) {
            allBtn.disabled = state.shopsLoading;
            allBtn.textContent = state.shopsLoading ? 'Loading shops…' : 'Load all shops';
        }
        $('sub').textContent = parts.join('. ');
    }

    function renderTabs() {
        const rows = filteredShops();
        const counts = {
            stores: rows.filter(r => r.critical).length,
            tickets: state.tickets ? scTickets().filter(t => !t.responded && !/resolved|closed/i.test(t.status)).length : null,
            routes: state.routes ? scRoutes().filter(r => r.noDriver).length : null,
            parcels: Object.keys(state.parcels).length ? parcelRows().length : null,
            ghosts: Object.keys(state.parcels).length ? ghostInfo().rows.length : null,
            outside: state.outside || (state.dqa && state.outsideSource === 'dqa') ? outsideScRows().length : null,
            watch: state.dqa ? (state.dqa.watchlist || []).length : null
        };
        const tabs = tabsList();
        if (!tabs.some(([id]) => id === state.tab)) state.tab = 'today';
        $('tabs').replaceChildren(...tabs.map(([id, label]) => el('button', {
            class: 'tab',
            role: 'tab',
            'aria-selected': String(state.tab === id),
            onclick: goTo(id)
        }, label, counts[id] != null ? el('span', { class: 'ct', text: counts[id] }) : null)));
    }

    function renderStrip() {
        const tile = (code, rows) => {
            const atRisk = rows.reduce((t, r) => t + r.atRisk, 0);
            const crit = rows.filter(r => r.critical).length;
            return el('button', {
                class: 'sc',
                'aria-pressed': String(state.sc === code),
                onclick: () => { state.sc = code; render(); }
            },
                el('div', { class: 'code', text: code === 'ALL' ? 'All' : code }),
                el('div', { class: 'nums' },
                    el('div', null, el('b', { text: rows.reduce((t, r) => t + r.waiting, 0) }), 'waiting'),
                    el('div', { class: atRisk ? 'warn' : null }, el('b', { text: atRisk }), 'at risk'),
                    el('div', { class: crit ? 'hot' : null }, el('b', { text: crit }), 'critical')));
        };
        const scs = scList();
        $('strip').replaceChildren(
            tile('ALL', state.shops),
            ...(scs.length > 1 ? scs.map(sc => tile(sc, state.shops.filter(s => s.sc === sc))) : []));
    }

    function renderView() {
        const views = {
            today: viewToday,
            stores: viewStores,
            tickets: viewTickets,
            routes: viewRoutes,
            rollups: viewRollups,
            parcels: viewParcels,
            ghosts: viewGhosts,
            outside: viewOutside,
            watch: viewWatch,
            message: viewMessage,
            trend: viewTrend
        };
        $('view').replaceChildren(views[state.tab]());
    }

    function render() {
        if (!state.doc || !state.win || state.win.closed) return;
        try {
            $('banner').replaceChildren();
            renderHeader();
            renderTabs();
            renderStrip();
            renderView();
        } catch (err) {
            showError(err);
        }
    }

    let renderTimer = null;
    function renderSoon() {
        if (renderTimer) return;
        renderTimer = setTimeout(() => { renderTimer = null; render(); }, 300);
    }

    function showError(err) {
        console.error(err);
        if (!state.doc) { alert(err.message); return; }
        const b = $('banner');
        if (b) b.replaceChildren(el('div', { class: 'banner', text: err.message }));
    }

    ////////////////////////////////////////////////////////////
    // DASHBOARD WINDOW (look and feel from the DQA dashboard)
    ////////////////////////////////////////////////////////////

    const CSS = `
:root{
  --bg:#E9EDF1; --panel:#FFFFFF; --ink:#16212B; --muted:#5B6874; --line:#D3DAE1;
  --route:#0E5C68; --route-soft:#DCEEF0;
  --breach:#B8322B; --breach-soft:#F7E1DF;
  --warn:#9A6A12; --warn-soft:#F6EBD3;
  --new:#4E43B5; --new-soft:#E6E3F7;
  --ok:#2E7D4F;
  --head:"Archivo", "Arial Narrow", system-ui, sans-serif;
  --body:"IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
  color-scheme: light;
}
@media (prefers-color-scheme: dark){
  :root{
    --bg:#121A21; --panel:#1A242D; --ink:#E4EAEF; --muted:#9AA8B4; --line:#2D3A45;
    --route:#5CC2CF; --route-soft:#173840;
    --breach:#F07A72; --breach-soft:#3D1E1C;
    --warn:#E3B45A; --warn-soft:#3A2E15;
    --new:#A99FF2; --new-soft:#2A2550;
    --ok:#6BC991;
    color-scheme: dark;
  }
}
*{box-sizing:border-box}
html,body{margin:0}
body{background:var(--bg);color:var(--ink);font:15px/1.5 var(--body);font-variant-numeric:tabular-nums}
button,select,input,textarea{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--route);outline-offset:2px}
.wrap{max-width:1440px;margin:0 auto;padding:20px 20px 60px}

header{display:flex;flex-wrap:wrap;gap:12px 20px;align-items:end;justify-content:space-between;margin-bottom:18px}
h1{font:800 28px/1.1 var(--head);margin:0;letter-spacing:-.01em}
.sub{color:var(--muted);font-size:14px;margin:4px 0 0}
p.sub{margin:0 0 12px}
.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.btn{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:7px 12px;cursor:pointer}
.btn:hover{border-color:var(--route)}
.btn:disabled{opacity:.5;cursor:default}
.btn.primary{background:var(--route);border-color:var(--route);color:#fff}
@media (prefers-color-scheme: dark){.btn.primary{color:#0b1a1d}}
.btn.sm{padding:4px 9px;font-size:13px}
.btn.more{margin-top:10px}
.icon{border:1px solid var(--line);background:var(--panel);border-radius:5px;padding:0 6px;cursor:pointer;font-size:12px;line-height:20px}
.icon:hover{border-color:var(--route)}
.icon:disabled{opacity:.4;cursor:default}
select,input[type=search],input[type=number]{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:7px 10px}
input[type=range]{accent-color:var(--route);width:180px}
.spacer{flex:1}

/* Service-center strip: the one bold element */
.strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:0;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden;margin-bottom:18px}
.sc{border:0;border-right:1px solid var(--line);border-bottom:1px solid var(--line);background:transparent;text-align:left;padding:14px 16px 12px;cursor:pointer;position:relative}
.sc:last-child{border-right:0}
.sc .code{font:800 26px/1 var(--head);letter-spacing:.02em}
.sc .nums{display:flex;gap:14px;margin-top:10px;font-size:13px;color:var(--muted)}
.sc .nums b{display:block;font:700 20px/1.1 var(--head);color:var(--ink)}
.sc .nums .warn b{color:var(--warn)}
.sc .nums .hot b{color:var(--breach)}
.sc[aria-pressed=true]{background:var(--route-soft)}
.sc[aria-pressed=true]::after{content:"";position:absolute;left:0;right:0;bottom:0;height:4px;background:var(--route)}

nav.tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);overflow-x:auto}
.tab{border:0;background:none;padding:9px 14px;cursor:pointer;color:var(--muted);border-bottom:3px solid transparent;white-space:nowrap}
.tab[aria-selected=true]{color:var(--ink);border-bottom-color:var(--route);font-weight:600}
.tab .ct{font-size:12px;margin-left:6px;color:var(--muted)}
.searchrow{display:flex;gap:8px;align-items:center;margin:12px 0 16px}
.searchrow input{flex:0 1 380px;min-width:220px}

.grid2{display:grid;grid-template-columns:1.4fr 1fr;gap:16px}
@media (max-width:900px){.grid2{grid-template-columns:1fr}}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:16px}
.panel h2{font:700 17px/1.2 var(--head);margin:0 0 12px}
.panel h2 small{font:400 13px var(--body);color:var(--muted);margin-left:8px}

.alert{display:grid;grid-template-columns:6px 1fr;gap:12px;padding:10px 0;border-top:1px solid var(--line)}
.alert:first-of-type{border-top:0}
.alert.link{cursor:pointer}
.alert.link:hover .t{color:var(--route)}
.alert .bar{border-radius:3px}
.alert.high .bar{background:var(--breach)} .alert.medium .bar{background:var(--warn)} .alert.low .bar{background:var(--muted)}
.alert .t{font-weight:600}
.alert .d{color:var(--muted);font-size:14px}

.counts{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}
.count{border:1px solid var(--line);border-radius:8px;padding:10px 12px;cursor:pointer;background:none;text-align:left}
.count:hover{border-color:var(--route)}
.count b{display:block;font:700 26px/1.1 var(--head)}
.count span{color:var(--muted);font-size:13px}
.count.breach b{color:var(--breach)} .count.warn b{color:var(--warn)} .count.new b{color:var(--new)}

.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
.seg{display:inline-flex;flex-wrap:wrap;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.seg button{border:0;background:var(--panel);padding:6px 12px;cursor:pointer;border-right:1px solid var(--line)}
.seg button:last-child{border-right:0}
.seg button[aria-pressed=true]{background:var(--route);color:#fff}
@media (prefers-color-scheme: dark){.seg button[aria-pressed=true]{color:#0b1a1d}}

.tablewrap{overflow:auto;max-height:72vh;background:var(--panel);border:1px solid var(--line);border-radius:10px}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:13px;position:sticky;top:0;z-index:1;background:var(--panel);white-space:nowrap;cursor:pointer;user-select:none}
th:hover{color:var(--ink)}
th .sorthint{opacity:.35;font-size:11px}
th:hover .sorthint{opacity:.8}
th .sortmark{color:var(--route)}
tbody tr:last-child td{border-bottom:0}
tr.crit td{background:var(--breach-soft)}
tr.pri td{background:var(--warn-soft)}
tr.ticket td:first-child{box-shadow:inset 4px 0 0 var(--breach)}
th.num,td.num{text-align:right}
.shopcell{display:inline-flex;gap:6px;align-items:center;min-width:240px}
.shopcell .shoplink{flex:1}
.shoplink{color:var(--route);font-weight:600;text-decoration:none}
.shoplink:hover{text-decoration:underline}
.iconlink{text-decoration:none;opacity:.75}
.iconlink:hover{opacity:1}
.route{display:inline-block;font-weight:600;color:var(--route);background:var(--route-soft);border-radius:4px;padding:1px 7px;white-space:nowrap}
.offroute{color:var(--warn);font-weight:600}
.prev{display:block;color:var(--muted);font-size:12px}
.flag{color:var(--route);font-weight:700}
.pill{display:inline-block;border-radius:4px;padding:1px 7px;font-size:12px;font-weight:600;background:var(--warn-soft);color:var(--warn)}
.pill.removal,.pill.closure{background:var(--breach);color:#fff}
.empty{padding:28px;text-align:center;color:var(--muted)}

details.dsp{background:var(--panel);border:1px solid var(--line);border-radius:10px;margin-bottom:10px}
details.dsp summary{cursor:pointer;padding:12px 16px;display:flex;gap:12px;align-items:baseline;list-style:none}
details.dsp summary::-webkit-details-marker{display:none}
details.dsp summary::before{content:"▸";color:var(--muted);transition:transform .15s}
details.dsp[open] summary::before{transform:rotate(90deg)}
details.dsp summary b{font:700 16px var(--head)}
details.dsp summary span{color:var(--muted);font-size:13px}
.parcel{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;padding:10px 16px;border-top:1px solid var(--line)}
.parcel .meta{font-size:14px}
.parcel .meta .trk{font-weight:600}
.parcel .meta .desc{color:var(--muted)}
.photos{display:flex;gap:6px;flex-wrap:wrap}
.parcel .photos{justify-content:flex-end}
.photos a{display:block;width:84px;height:84px;border-radius:6px;overflow:hidden;border:1px solid var(--line);background:var(--bg)}
td .photos a{width:56px;height:56px}
.photos img{width:100%;height:100%;object-fit:cover;display:block}
.driverhead{padding:8px 16px;font-weight:600;font-size:14px;background:var(--bg);border-top:1px solid var(--line)}

.trend svg{width:100%;height:auto;display:block}
.trend text{fill:var(--muted);font-size:11px;font-family:var(--body)}

.picker{position:relative}
.picker>summary{list-style:none}
.picker>summary::-webkit-details-marker{display:none}
.pickerpanel{position:absolute;right:0;top:calc(100% + 6px);z-index:50;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;width:min(680px,92vw);max-height:65vh;overflow:auto;box-shadow:0 12px 32px rgba(0,0,0,.18)}
.pickerbtns{display:flex;gap:6px;align-items:center}
.pickercols{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.pickerpanel h4{margin:12px 0 6px;color:var(--muted);font:600 12px var(--body);text-transform:uppercase;letter-spacing:.04em}
.pickrow{display:flex;gap:4px;align-items:center;padding:2px 0}
.pickrow span{flex:1}
.pickcheck{display:flex;gap:6px;align-items:center;padding:2px 0;cursor:pointer;word-break:break-all}

textarea{width:100%;height:360px;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px;font:14px/1.5 var(--body)}
.banner{margin:0 0 12px;padding:10px 14px;border-radius:8px;background:var(--breach-soft);border:1px solid var(--breach)}
.progress{height:6px;background:var(--line);border-radius:3px;overflow:hidden;margin-top:6px;max-width:420px}
.progress div{height:100%;background:var(--route);transition:width .3s}
@media (max-width:700px){.pickercols{grid-template-columns:1fr}.searchrow input{flex:1 1 auto}}
@media (prefers-reduced-motion: reduce){*{transition:none!important}}
`;

    function writeShell() {
        const d = state.doc;
        d.open();
        d.write(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pickups Dashboard v${VERSION}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@500;700;800&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>DropX Pickup Dashboard</h1>
      <div class="sub" id="sub">Loading Pulse data…</div>
    </div>
    <div class="controls">
      <button class="btn primary" id="refreshBtn" title="Reload shops and tickets from Pulse">Refresh</button>
      <button class="btn" id="allShopsBtn" title="Pulse sends only the first 100 shops. This opens the shops page in a small window, scrolls its backlog table to the end, and reads every shop.">Load all shops</button>
      <button class="btn" id="dqaBtn">Load DQA file</button>
      <input type="file" id="dqaFile" accept=".json,application/json" hidden>
    </div>
  </header>
  <div id="banner"></div>
  <div class="strip" id="strip" role="group" aria-label="Service center filter"></div>
  <nav class="tabs" id="tabs" role="tablist"></nav>
  <div class="searchrow">
    <input type="search" id="search" placeholder="Search store, shop ID, city, DSP, route..." aria-label="Search">
  </div>
  <main id="view"></main>
</div>
</body>
</html>`);
        d.close();

        const refreshBtn = $('refreshBtn');
        refreshBtn.addEventListener('click', async () => {
            if (settings.loadAllShops) {
                // the shops window has to open straight from the click
                loadAllShopsNow();
                loadTickets();
                loadRoutes();
                return;
            }
            refreshBtn.disabled = true;
            refreshBtn.textContent = 'Refreshing…';
            try { await loadShops(true); render(); loadTickets(); loadRoutes(); }
            catch (err) { showError(err); }
            refreshBtn.disabled = false;
            refreshBtn.textContent = 'Refresh';
        });

        $('allShopsBtn').addEventListener('click', loadAllShopsNow);
        $('dqaBtn').addEventListener('click', () => $('dqaFile').click());
        $('dqaFile').addEventListener('change', async e => {
            const f = e.target.files[0];
            if (!f) return;
            try {
                const obj = JSON.parse(await f.text());
                if (!String(obj.schema || '').startsWith('dqa')) throw new Error('That file is not a DQA data file (dqa_….json).');
                state.dqa = obj;
                state.dqaName = f.name;
                deriveShops();
                render();
            } catch (err) {
                showError(err);
            }
            e.target.value = '';
        });

        const search = $('search');
        search.addEventListener('input', () => {
            state.q = search.value;
            state.limit = {};
            renderView();
        });
    }

    function open() {
        if (state.win && !state.win.closed) {
            state.win.focus();
            return;
        }
        const w = window.open('', '_blank');
        if (!w) {
            alert('Pop-up blocked. Allow pop-ups for Pulse and try again.');
            return;
        }
        state.win = w;
        state.doc = w.document;
        state.q = '';
        writeShell();
        loadShops(false)
            .then(() => { render(); loadTickets(); loadRoutes(); })
            .catch(showError);
    }

    ////////////////////////////////////////////////////////////
    // BUTTON ON THE PULSE PAGE
    ////////////////////////////////////////////////////////////

    const btn = document.createElement('button');
    btn.textContent = '📊 Ops Explorer';
    Object.assign(btn.style, {
        position: 'fixed',
        top: '70px',
        right: '20px',
        zIndex: 999999,
        padding: '12px 18px',
        background: '#0E5C68',
        color: 'white',
        border: 'none',
        borderRadius: '8px',
        cursor: 'pointer',
        fontWeight: 'bold',
        fontSize: '14px',
        boxShadow: '0 4px 12px rgba(0,0,0,.25)'
    });
    btn.onclick = open;
    document.body.appendChild(btn);

    window.__pulseOpsExplorer = { open };

})();
