'use strict';
// FlowSphera web UI — talks to /api/* (see api.py). No build step.

// ===================== language =====================
// The code holds English only: T('English text'). Other languages are dictionaries web/i18n/<lang>.json
// ("English text": "translation"), loaded by index.html before this file; a text missing there stays English.
// {name} placeholders take their values from the second argument: T('Ignore {addr}?', {addr}).
// The same English text that needs different translations gets a context prefix: T('button::Sign in').
// The choice is kept in localStorage and in the ft_lang cookie (the API answers errors and events in it).
const LANG = window.FT_LANG || 'en', DICT = window.FT_DICT || {};
const CTX = /^[a-z]+::/;
const T = (en, a) => {
  const s = Object.hasOwn(DICT, en) ? DICT[en] : en.replace(CTX, '');
  return a ? s.replace(/\{(\w+)\}/g, (m, k) => Object.hasOwn(a, k) ? String(a[k]) : m) : s;
};
// a text with a number: English has one and other ('{n} day', '{n} days', the latter is the dictionary key); a dictionary
// gives the forms of its language by Intl.PluralRules ({"one": …, "few": …, "many": …, "other": …}) or one text for all
// (2.0.0) the version with its build: fixes published as builds of the same release (build 1 = the release)
const verText = (v, b) => v ? v + (b > 1 ? ' ' + T('build {n}', {n: b}) : '') : '';
const PLURAL = (() => { try { return new Intl.PluralRules(LANG); } catch (e) { return new Intl.PluralRules('en'); } })();
const Tn = (n, one, other, a) => {
  const t = Object.hasOwn(DICT, other) ? DICT[other] : n === 1 ? one : other;
  const s = typeof t === 'string' ? t : t[PLURAL.select(n)] ?? t.other ?? other;
  return s.replace(/\{(\w+)\}/g, (m, k) => k === 'n' ? String(n) : a && Object.hasOwn(a, k) ? String(a[k]) : m);
};
const LOC = DICT['@locale'] || 'en-GB';
document.documentElement.lang = LANG;
document.cookie = `ft_lang=${LANG}; path=/; max-age=31536000; SameSite=Lax`;
// the languages there are dictionaries for, by the server: [[code, own name], …]
const langs = () => META.langs || [['en', 'English']];
function setLang(l){ try { localStorage.setItem('ft-lang', l); } catch (e) {} document.cookie = `ft_lang=${l}; path=/; max-age=31536000; SameSite=Lax`; location.reload(); }
// texts of index.html in the chosen language (the HTML itself is English): data-t translates the element's text,
// data-t-attr the attributes it names
document.querySelectorAll('[data-t]').forEach(el => { el.textContent = T(el.textContent); });
document.querySelectorAll('[data-t-attr]').forEach(el => el.dataset.tAttr.split(' ').forEach(at => el.setAttribute(at, T(el.getAttribute(at)))));

// ===================== state, api =====================
const state = {view:'overview', range:'24h', filters:[], heroMode:'map', heroLive:true, metric:'flows', scale:'sqrt', flowLive:true, sel:null, sort:{col:'tot', dir:-1}, openFlow:null, ifDev:null, ifEdit:null, traffic:'internet'};
let META = {devices:[]}, ME = null;
const isAdmin = () => ME && ME.role === 'admin';
const isInternal = () => state.traffic === 'internal';
// a record whose packets went to int_ip: from the internet, or a server's answer to an inside client
const isBack = f => f.dir === 'down' || f.dir === 'internal_back';
const FILTER_KEYS = ['ip', 'net', 'dst', 'service', 'l7', 'country', 'city', 'port', 'site', 'device', 'asn', 'dir', 'proto', 'in_if', 'out_if', 'iface', 'dscp', 'app', 'user'];
const FILTER_LABEL = {site:T('site'), app:T('application'), user:T('user'), net:T('network'), iface:T('interface'), dscp:'DSCP', in_if:T('in via'), out_if:T('out via'), ip:T('host'), dst:T('ext. IP'), service:T('service'), l7:T('protocol'), country:T('country'), city:T('city'), port:T('port'), device:T('device'), asn:'ASN', dir:T('direction'), proto:'L4'};
let renderSeq = 0;

// widgets of one page often ask the same thing (Overview: the trend and the KPI sparklines, the map overlay and the
// top lists): an identical request still running or answered in the last 3 s is shared, not sent again
const API_SHARED = new Map();
// an interface's addresses: entered by hand, else read over SNMP, else what the records show (networks, NAT address)
const ifAddrs = i => (i.addrs || []).length ? i.addrs : (i.snmp_addrs || []).length ? i.snmp_addrs : (i.seen_addrs || []);
function api(path, params = {}, extraFilters = []){
  const qs = new URLSearchParams({...periodParams(), t:state.traffic, f:JSON.stringify([...state.filters, ...extraFilters]), ...params});
  const url = `api/${path}?${qs}`, now = Date.now();
  for (const [k, v] of API_SHARED) if (v.done && now - v.done > 3000) API_SHARED.delete(k);
  const hit = API_SHARED.get(url);
  if (hit) return hit.p;
  const e = {done:0}; e.p = apiFetch(url).then(b => { e.done = Date.now(); return b; }, err => { API_SHARED.delete(url); throw err; });
  API_SHARED.set(url, e);
  return e.p;
}
// the server tags the queries of a page with this browser tab and this view of the page: when the tab moves on to
// another page (or other filters), what the old one still runs is cancelled instead of holding up the new one
const TAB_ID = (() => { try { const v = sessionStorage.getItem('ft-tab') || Math.random().toString(36).slice(2, 12); sessionStorage.setItem('ft-tab', v); return v; } catch (e) { return Math.random().toString(36).slice(2, 12); } })();
let PAGE_ID = Math.random().toString(36).slice(2, 12), PAGE_AC = new AbortController();
// a request of a page that is gone never answers it: its widgets were replaced (maybe by ones with the same ids)
const NEVER = () => new Promise(() => {});
async function apiFetch(url){
  let r; const page = PAGE_ID; waitBegin(page);
  try { r = await fetch(url, {headers:{'X-FT-Tab':TAB_ID, 'X-FT-Page':PAGE_ID}, signal:PAGE_AC.signal}); }
  catch (e) { if (e.name === 'AbortError') return NEVER(); srvLost(); throw new Error(T('the server does not answer')); }
  finally { waitEnd(page); }
  if (r.status === 502) srvCheck();          // (2.12.7) «database error»: the status says whether the database is down
  if (r.status === 401) { showLogin(T('Session ended — sign in again')); throw new Error(T('login required')); }
  const body = await r.json().catch(() => ({}));
  if (r.status === 409) return NEVER();          // cancelled by the server: the page changed
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}
async function apiPost(path, body){
  API_SHARED.clear();                    // a change: answers shared before it are stale (the server clears its cache too)
  const r = await fetch(`api/${path}`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body || {})});
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== 'login') { showLogin(T('Session ended — sign in again')); throw new Error(T('login required')); }
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}
// single entry point for new filters: no duplicates; a positive filter replaces the previous positive
// filter of the same key (two would AND to nothing); exclusions stack; the opposite of a filter replaces it
// add=true (typed in the search box, 1.8.3): a positive filter joins the others of its key — any of them matches
// (device A or device B); a click on a chart or a table still replaces it
function putFilter(f, add){
  const k = f.k, v = String(f.v), neg = !!f.neg;
  if (!FILTER_KEYS.includes(k) || !v) return;
  state.filters = state.filters.filter(x => !(x.k === k && (x.v === v || (!add && !neg && !x.neg))));
  state.filters.push({k, v, neg});
  rememberFilter({k, v, neg});
}
// (2.12.6, forum #112) the filters used last (typed or clicked), newest first, offered in the empty search box
const RECENT_MAX = 8;
function recentFilters(){ try { const a = JSON.parse(localStorage.getItem('ft-recent-filters') || '[]');
  return Array.isArray(a) ? a.filter(f => f && FILTER_KEYS.includes(f.k) && f.v).slice(0, RECENT_MAX) : []; } catch (e) { return []; } }
function rememberFilter(f){ try { const a = recentFilters().filter(x => !(x.k === f.k && String(x.v) === f.v && !!x.neg === f.neg));
  localStorage.setItem('ft-recent-filters', JSON.stringify([{k:f.k, v:f.v, neg:f.neg}, ...a].slice(0, RECENT_MAX))); } catch (e) {} }
// (2.12.7, forum #112) saved filter sets: the user's own, kept on the server (users.json prefs) — the same in every browser;
// offered in the empty search box above the recent ones, a click puts the whole set in place of the filters in use
const SETS_MAX = 20;
const savedSets = () => { const a = ((ME && ME.prefs) || {}).filter_sets; return Array.isArray(a) ? a : []; };
const setLabel = st => st.f.map(f => f.k === 'device' ? `${f.neg ? '-' : ''}device:${devName(f.v)}` : filterText(f)).join(' ');
async function storeSets(list){ ME = await apiPost('me/prefs', {prefs:{filter_sets:list}}); }
function useSet(st){ state.filters = st.f.filter(f => FILTER_KEYS.includes(f.k) && f.v).map(f => ({k:f.k, v:String(f.v), neg:!!f.neg})); state.sel = null; render(); }
function openSets(){
  const cur = state.filters.map(f => ({k:f.k, v:String(f.v), neg:!!f.neg}));
  const md = openModal(T('Saved filters'), T('your own sets of filters, one click away in the search box'), `<form class="form" id="fsForm" novalidate style="padding:4px 2px">
    ${cur.length ? `<label>${T('Save the filters in use as')}<input id="fsName" maxlength="40" autocomplete="off" placeholder="${T('e.g. Office without backups')}"></label>
      <p class="note fsrow-cur" style="margin:0"><code>${setLabel({f:cur}).split(' ').map(x => `<span>${esc(x)}</span>`).join(' ')}</code></p>
      <div><button class="btn primary" type="submit">${T('Save')}</button></div>` : `<p class="note" style="margin:0">${T('Put filters in place first: then they can be saved here under a name.')}</p>`}
    <p class="err" id="fsErr" hidden></p><div id="fsList"></div></form>`);
  const draw = () => { const box = document.getElementById('fsList'); if (!box) return; const l = savedSets();
    box.innerHTML = l.length ? `<h4 style="margin:6px 0">${T('Saved')}</h4>` + l.map((st, i) => `<div class="fsrow"><b>${esc(st.n)}</b><code>${setLabel(st).split(' ').map(x => `<span>${esc(x)}</span>`).join(' ')}</code><button type="button" class="btn tiny" data-fsuse="${i}">${T('Apply')}</button><button type="button" class="btn tiny" data-fsdel="${i}">${T('Delete')}</button></div>`).join('') : ''; };
  draw();
  md.root.querySelector('#fsList').addEventListener('click', async e => { const u = e.target.closest('[data-fsuse]'), d = e.target.closest('[data-fsdel]');
    if (u) { const st = savedSets()[+u.dataset.fsuse]; md.close(); if (st) useSet(st); return; }
    if (d) { const l = savedSets().slice(); l.splice(+d.dataset.fsdel, 1); try { await storeSets(l); formErr('fsErr', ''); draw(); } catch (err) { formErr('fsErr', err.message); } } });
  document.getElementById('fsForm').addEventListener('submit', async e => { e.preventDefault(); const inp = document.getElementById('fsName'); if (!inp) return;
    const n = inp.value.trim(); if (!n) { formErr('fsErr', T('Give the set a name.')); inp.focus(); return; }
    const l = savedSets().filter(x => x.n !== n);       // the same name replaces the old set
    if (l.length >= SETS_MAX) { formErr('fsErr', T('At most {n} saved sets — delete one first.', {n:SETS_MAX})); return; }
    try { await storeSets([{n, f:cur}, ...l]); inp.value = ''; formErr('fsErr', ''); draw(); } catch (err) { formErr('fsErr', err.message); } });
  const inp = document.getElementById('fsName'); if (inp) inp.focus();
}
// a filter as it is typed in the search box (device by name, a named network with its spaces as typed)
const filterText = f => `${f.neg ? '-' : ''}${f.k}:${f.k === 'net' || f.k === 'site' ? netTyped(f.v) : f.v}`;     // device: by its address (qParse takes it)
function addFilter(k, v, neg){ putFilter({k, v, neg}); state.sel = null; render(); }
// (2.12.0, forum #54) a click on a city on the map filters by it — with its country, so Paris, France is not Paris, Texas;
// a place without a city name (only the country is known) filters by the country
function placeFilter(city, cc){ if (!city && !cc) return; if (city && cc) putFilter({k:'country', v:cc}); addFilter(city ? 'city' : 'country', city || cc); }

// ===================== formatting =====================
const fmtB = b => { b = +b || 0; const u = ['B','KB','MB','GB','TB']; let i = 0; while (b >= 1000 && i < 4) { b /= 1000; i++; } return (i >= 2 ? b.toFixed(b < 10 ? 2 : 1) : Math.round(b)) + ' ' + u[i]; };
const fmtR = bps => { bps = +bps || 0; const u = [T('bit/s'), T('kbit/s'), T('Mbit/s'), T('Gbit/s')]; let i = 0; while (bps >= 1000 && i < 3) { bps /= 1000; i++; } return bps.toFixed(bps < 10 && i > 0 ? 1 : 0) + ' ' + u[i]; };
const fmtN = n => { n = +n || 0; return n >= 1e6 ? (n / 1e6).toFixed(2) + ' M' : n >= 1e4 ? (n / 1e3).toFixed(1) + ' K' : Math.round(n).toLocaleString(LOC); };
// (2.4.2) the server's clock from an answer that carries it (api/devices): a PC whose clock is off showed «No data»
const srvNow = r => (r && r.now) || Date.now() / 1000;
const hhmm = t => new Date(t * 1000).toLocaleTimeString(LOC, {hour:'2-digit', minute:'2-digit'});
const hms = t => new Date(t * 1000).toLocaleTimeString(LOC, {hour:'2-digit', minute:'2-digit', second:'2-digit'});
const dmy = t => new Date(t * 1000).toLocaleDateString(LOC, {day:'numeric', month:'2-digit'});
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let regionNames; try { regionNames = new Intl.DisplayNames([LANG], {type:'region'}); } catch (e) { regionNames = null; }
const ccName = cc => { if (!cc) return '—'; try { return regionNames ? regionNames.of(cc) : cc; } catch (e) { return cc; } };
// (2.13.0, forum #139-141) an AS's traffic by country: «NL 99 % · IE 1 % +2», the full names in the tooltip
const asShare = v => v < 0.01 ? '<1 %' : `${Math.round(v * 100)} %`;
function asCountries(r){
  const cs = (r.countries || []).filter(([c]) => c);
  if (!cs.length) return r.country ? esc(r.country) : '';
  const more = (r.countries_more || 0) + (r.countries || []).length - cs.length;
  // (2.13.2, forum #147/#148) «+30 more», not a bare «+30» nobody could read
  const plus = more ? ' ' + Tn(more, '+{n} more country', '+{n} more countries') : '';
  const tip = cs.map(([c, v]) => `${ccName(c)} ${asShare(v)}`).join(', ') + plus;
  return `<span title="${esc(tip)}">${cs.map(([c, v]) => `${esc(c)} ${esc(asShare(v))}`).join(' · ')}${esc(plus)}</span>`;
}
const PAL = ['#2F7BFF','#FF4FA0','#FF9F43','#27D3F5','#8B5CFF','#2EE59D','#FFD166','#6E7FA6'];
const C = {down:'#27D3F5', up:'#FF9F43', int:'#8B5CFF', ext:'#2EE59D', other:'#6E7FA6', ink:'#EAF0FF', ink2:'#A9B7D9', ink3:'#6E7FA6', hair:'rgba(120,160,255,.12)'};
const hexA = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
const pct = (v, all) => all ? (100 * v / all).toFixed(1) + '%' : '—';
const tot = r => (+r.up || 0) + (+r.dn || 0);
const colorCache = new Map();
const keyColor = k => { if (!colorCache.has(k)) colorCache.set(k, PAL[colorCache.size % (PAL.length - 1)]); return colorCache.get(k); };
const isCustom = () => state.range === 'custom';
const periodParams = () => isCustom() ? {from:state.from, to:state.to} : {range:state.range};
const rangeSecs = () => isCustom() ? state.to - state.from : ({'15m':900, '1h':3600, '6h':21600, '24h':86400, '7d':604800, '30d':2592000})[state.range];
// '5 Oct, 14:05 – 14:20' or '4 Oct, 22:00 – 5 Oct, 01:00'
function periodText(t0, t1){
  const d = t => new Date(t * 1000).toLocaleDateString(LOC, {day:'numeric', month:'short'}), sameDay = d(t0) === d(t1 - 1);
  return `${d(t0)}, ${hhmm(t0)} – ${sameDay ? '' : d(t1) + ', '}${hhmm(t1)}`;
}
// a custom period (unix s); the preset it replaced comes back with the period chip's ×
function setPeriod(t0, t1){
  if (!isCustom()) state.prevRange = state.range;
  state.range = 'custom'; state.from = Math.floor(t0 / 60) * 60; state.to = Math.ceil(t1 / 60) * 60; state.sel = null; render();
}
const rangeLabel = () => isCustom() ? periodText(state.from, state.to) : ({'15m':T('inline::Last 15 minutes'), '1h':T('inline::Last hour'), '6h':T('inline::Last 6 hours'), '24h':T('inline::Last 24 hours'), '7d':T('inline::Last 7 days'), '30d':T('inline::Last 30 days')})[state.range];
// (2.4.0) a device is also found by an earlier address (its records from there are its own)
const devOf = ip => META.devices.find(d => d.ip === ip) || META.devices.find(d => (d.aliases || []).includes(ip));
const devName = ip => (devOf(ip) || {}).name || ip;
const ifLabel = (ip, idx) => { const d = devOf(ip) || {}, n = (d.if_names || {})[String(idx)] || (d.local_if === idx || (d.local_if == null && idx === 0) ? 'local' : '');   /* (2.12.2) index 0 = the device itself unless set otherwise */ return n ? `${n} (${idx})` : String(idx); };
const hostLabel = h => h.name ? `${esc(h.name)}` : esc(h.ip);

// ===================== lifecycle =====================
// cleanup scopes: the page has a root scope; widgets that re-mount on their own (hero, river) get a child scope
const rootScope = [];
let curScope = rootScope;
const onCleanup = fn => curScope.push(fn);
function runScope(list){ while (list.length) { try { list.pop()(); } catch (e) {} } }
function cleanup(){ runScope(rootScope); }
function childScope(){ const list = []; rootScope.push(() => runScope(list));
  return {run:fn => { const prev = curScope; curScope = list; try { return fn(); } finally { curScope = prev; } }, dispose:() => runScope(list)}; }
const setPressed = (id, val) => document.querySelectorAll(`#${id} button`).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === val)));
const scaleNote = () => '';   // the pressed toggle shows the scale; labels keep a constant length
const charts = [];
// (2.12.1) a page that reloads by itself (#view.quiet, see softRender) draws its charts without the entry animation:
// numbers change in place, nothing grows again each minute
const quietPage = () => document.getElementById('view').classList.contains('quiet');
function mkChart(el){ const was = echarts.getInstanceByDom(el); if (was) { was.dispose(); const i = charts.indexOf(was); if (i >= 0) charts.splice(i, 1); }
  const c = echarts.init(el, null, {renderer:'canvas'}); charts.push(c);
  if (quietPage()) { const so = c.setOption.bind(c); c.setOption = (o, ...r) => so(o && typeof o === 'object' ? {...o, animation:false} : o, ...r); }
  if (window.ResizeObserver) { const ro = new ResizeObserver(() => { if (!c.isDisposed()) c.resize(); }); ro.observe(el); onCleanup(() => ro.disconnect()); }
  // axis labels are measured with the web font; re-layout once it has loaded so nothing gets clipped
  if (document.fonts && document.fonts.status !== 'loaded') document.fonts.ready.then(() => { if (!c.isDisposed()) c.resize(); }); onCleanup(() => { c.dispose(); const i = charts.indexOf(c); if (i >= 0) charts.splice(i, 1); }); return c; }
window.addEventListener('resize', () => charts.forEach(c => c.resize()));
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
// paused while the tab is hidden; (2.12.2) a tick missed while hidden runs as soon as the tab is shown again, so a page
// that comes back to the front (another window was over it, another tab was chosen) never waits a whole period
function every(ms, fn){
  let missed = false;
  const t = setInterval(() => { if (document.hidden) missed = true; else fn(); }, ms);
  const vis = () => { if (!document.hidden && missed) { missed = false; fn(); } };
  document.addEventListener('visibilitychange', vis);
  onCleanup(() => { clearInterval(t); document.removeEventListener('visibilitychange', vis); }); }
// (2.12.1, #16) how often a page reloads by itself: each minute up to 24 hours, every 5 minutes for 7 and 30 days
const periodMs = () => rangeSecs() <= 86400 ? 60000 : 300000;
// a page part that reloads in place (pages with a live map): never a custom period, never while someone is busy on it;
// the page turns quiet (no entry animations) for the rest of its life
function pageEvery(fn){ if (!isCustom()) softEvery(periodMs(), () => { document.getElementById('view').classList.add('quiet'); fn(); }); }
// (2.12.2, #16 again) a reload that waits for someone busy on the page runs as soon as they stop (looked at every 5 s),
// not a whole period later; and only a real dialog, typing or a full-screen panel holds it for long: a held mouse
// button, selected text or an open fold hold it at most 1 minute (a selection left behind used to stop it for good)
function softEvery(ms, fn){
  let retry = 0, since = 0;
  const tick = () => {
    retry = 0;
    const b = softBusy();
    if (b === 'hard' || (b === 'soft' && (since = since || Date.now()) && Date.now() - since < 60000)) { retry = setTimeout(tick, 5000); return; }
    since = 0; fn();
  };
  every(ms, () => { if (!retry) tick(); });
  onCleanup(() => clearTimeout(retry)); }

// ===================== chart helpers =====================
// the axis spans the whole period even without data, so an empty chart still maps a drag to real times
const axisX = ts => ({type:'time', ...(ts && ts.length ? {min:ts[0] * 1000, max:ts[ts.length - 1] * 1000} : {}), axisLine:{lineStyle:{color:C.hair}}, axisTick:{show:false}, splitLine:{show:false},
  axisLabel:{color:C.ink3, fontFamily:'JetBrains Mono', fontSize:11, hideOverlap:true,
    // (1.16.1) a period of 1–4 days has ticks within a day: the date alone repeated itself (20/10, 20/10 …)
    formatter:v => rangeSecs() > 4 * 86400 ? dmy(v / 1000) : rangeSecs() > 86400 ? `${dmy(v / 1000)} ${hhmm(v / 1000)}` : hhmm(v / 1000)}});
// drag across a time chart to look at that stretch of time (custom period for every page)
function zoomable(c){
  const zr = c.getZr(), gridRect = () => c.getModel().getComponent('grid').coordinateSystem.getRect();
  let x0 = null, x1 = null, drawn = false;
  // remove the selection only if it was drawn: ECharts throws when asked to remove a graphic it does not have
  const clear = () => { x0 = x1 = null; if (drawn && !c.isDisposed()) c.setOption({graphic:[{id:'zoomSel', type:'rect', $action:'remove'}]}); drawn = false; };
  zr.on('mousedown', e => { if (e.event.button === 0 && c.containPixel('grid', [e.offsetX, e.offsetY])) { x0 = e.offsetX; x1 = null; } });
  zr.on('mousemove', e => {
    if (x0 == null) { zr.setCursorStyle(c.containPixel('grid', [e.offsetX, e.offsetY]) ? 'crosshair' : 'default'); return; }
    const g = gridRect(); x1 = Math.max(g.x, Math.min(g.x + g.width, e.offsetX)); if (Math.abs(x1 - x0) < 4) return;
    drawn = true; c.setOption({graphic:[{id:'zoomSel', type:'rect', silent:true, z:100, shape:{x:Math.min(x0, x1), y:g.y, width:Math.abs(x1 - x0), height:g.height},
      style:{fill:'rgba(47,123,255,.16)', stroke:'rgba(110,160,255,.75)', lineWidth:1}}]});
  });
  zr.on('mouseup', () => { if (x0 == null) return; const a = x0, b = x1; clear(); if (b == null || Math.abs(b - a) < 4) return;
    const t = [a, b].map(x => c.convertFromPixel({xAxisIndex:0}, x) / 1000).sort((u, v) => u - v);
    if (t[1] - t[0] >= 60) setTimeout(() => setPeriod(t[0], t[1])); });   // after ECharts finishes this event: render() disposes the chart
  zr.on('globalout', () => { if (x0 != null) clear(); });
  return c;
}
const axisY = fmt => ({type:'value', splitLine:{lineStyle:{color:C.hair}}, axisLabel:{color:C.ink3, fontFamily:'JetBrains Mono', fontSize:11, formatter:v => String(fmt(v)).replace(/\.0 /, ' ')}});
// (2.14.1, Yegor 16.12) appendTo body: a dashboard widget clips what is inside it (overflow hidden) and its neighbours lay over a
// donut's tooltip; on the page's own layer the tooltip is always whole and on top
const tipBase = () => ({appendTo:'body', backgroundColor:'rgba(10,20,46,.94)', borderColor:'rgba(130,175,255,.45)', textStyle:{color:C.ink, fontFamily:'Manrope', fontSize:12}, extraCssText:'border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.4)'});
// fill missing buckets with zeros so lines drop to 0 instead of interpolating across gaps
function grid(series){
  const step = series.step, to = series.to || Date.now() / 1000, end = Math.floor((series.from ? to - 1 : to) / step) * step, start = series.from || end - series.range;
  const ts = []; for (let t = Math.ceil(start / step) * step; t <= end; t += step) ts.push(t);
  return {ts, step};
}
function trendChart(el, series, compact){
  const {ts, step} = grid(series), m = new Map(series.rows.map(r => [r[0], r]));
  const area = c => ({color:new echarts.graphic.LinearGradient(0, 0, 0, 1, [{offset:0, color:hexA(c, .35)}, {offset:1, color:hexA(c, .02)}])});
  const c = mkChart(el);
  c.setOption({animation:false, grid:compact ? {left:12, right:8, top:8, bottom:4, containLabel:true} : {left:14, right:10, top:30, bottom:4, containLabel:true},
    legend:{show:!compact, top:0, right:0, icon:'roundRect', itemWidth:14, itemHeight:6, textStyle:{color:C.ink2, fontFamily:'Manrope'}},
    tooltip:{...tipBase(), trigger:'axis', valueFormatter:v => fmtR(v)}, xAxis:axisX(ts), yAxis:axisY(v => fmtR(v)),
    series:[
      {name:'↓ Download', type:'line', smooth:.35, showSymbol:false, lineStyle:{width:2, color:C.down, shadowBlur:12, shadowColor:C.down}, itemStyle:{color:C.down}, areaStyle:area(C.down), data:ts.map(t => [t * 1000, ((m.get(t) || [])[1] || 0) * 8 / step])},
      {name:'↑ Upload', type:'line', smooth:.35, showSymbol:false, lineStyle:{width:2, color:C.up, shadowBlur:12, shadowColor:C.up}, itemStyle:{color:C.up}, areaStyle:area(C.up), data:ts.map(t => [t * 1000, ((m.get(t) || [])[2] || 0) * 8 / step])}]});
  return compact ? c : zoomable(c);
}
// (2.0.0 build 4) Ingest over the period (forum #17): records/s per device stacked (exporter_stats, per minute),
// the busiest minute of each step dashed, the edition's limit once the traffic comes near it, red bands where it dropped records
function ingestChart(el, d){
  const {ts, step} = grid(d), keys = new Map(), peak = new Map(d.peak), drops = new Map(d.drops);
  for (const [t, k, r] of d.rows) { if (!keys.has(k)) keys.set(k, new Map()); keys.get(k).set(t, r); }
  const order = [...keys.keys()].sort((a, b) => devName(a).localeCompare(devName(b)));
  const top = Math.max(0, ...d.peak.map(x => x[1])), near = d.limit && top >= d.limit / 2;
  // small rates keep a decimal: whole numbers made a quiet network's axis read 2, 1, 1, 1, 0, 0 and its hints 0 rec/s
  const num = v => v > 0 && v < 10 ? (Math.round(v * 10) / 10).toLocaleString(LOC) : fmtN(v), rate = v => T('{n} rec/s', {n: num(v)});
  // a step without any row = the collector was not running (e.g. a power cut): a gap, not 0 rec/s
  const seen = new Set([...d.rows.map(r => r[0]), ...d.peak.map(r => r[0])]), at = (t, v) => [t * 1000, seen.has(t) ? v : null];
  const c = mkChart(el);
  c.setOption({animation:false, grid:{left:12, right:10, top:order.length > 1 ? 30 : 12, bottom:4, containLabel:true},
    legend:{show:order.length > 1, top:0, left:0, type:'scroll', icon:'roundRect', itemWidth:10, itemHeight:10, data:order.map(devName), textStyle:{color:C.ink2, fontFamily:'Manrope'}},
    tooltip:{...tipBase(), trigger:'axis', confine:true, order:'seriesDesc', formatter:ps => { const t = ps.length ? Math.round(ps[0].value[0] / 1000) : 0;
      const sum = ps.filter(x => x.seriesId !== '__peak').reduce((a, x) => a + (x.value[1] || 0), 0), n = drops.get(t);
      if (!seen.has(t)) return `<b>${esc(dMon(t) + ' ' + hhmm(t))}</b><br>${T('The collector was not running')}`;
      return `<b>${esc(dMon(t) + " " + hhmm(t))}</b><br>` + ps.map(x => `${x.marker}${esc(x.seriesName)}: <b>${rate(x.value[1] || 0)}</b>`).join('<br>')
        + (order.length > 1 ? `<br>${T('All devices')}: <b>${rate(sum)}</b>` : '')
        + (n ? `<br><span style="color:${RED}">${T('{n} records over the license limit were not stored', {n: fmtN(n)})}</span>` : ''); }},
    xAxis:axisX(ts), yAxis:{...axisY(num), max:near ? (v => Math.max(v.max, d.limit) * 1.08) : null},
    series:[...order.map(k => { const col = keyColor(k); return {name:devName(k), id:k, type:'line', stack:'a', smooth:.25, showSymbol:false,
        lineStyle:{width:1.4, color:col}, itemStyle:{color:col}, areaStyle:{opacity:.3}, data:ts.map(t => at(t, keys.get(k).get(t) || 0))}; }),
      {name:T('Busiest minute'), id:'__peak', type:'line', showSymbol:false, step:'middle', lineStyle:{width:1, type:'dashed', color:C.ink2}, itemStyle:{color:C.ink2},
        data:ts.map(t => at(t, peak.get(t) || 0)),
        markLine:near ? {silent:true, symbol:'none', label:{color:AMBER, fontFamily:'Manrope', formatter:T('limit {n}/s', {n: fmtN(d.limit)}), position:'insideEndTop'},
          lineStyle:{color:AMBER, type:'dashed', width:1.2}, data:[{yAxis:d.limit}]} : undefined,
        markArea:d.drops.length ? {silent:true, itemStyle:{color:hexA(RED, .22)}, data:d.drops.map(([t]) => [{xAxis:t * 1000}, {xAxis:(t + step) * 1000}])} : undefined}]});
  return zoomable(c);
}
function stackChart(el, series, label, onPick){
  const {ts, step} = grid(series), keys = new Map();
  for (const [t, k, b] of series.rows) { if (!keys.has(k)) keys.set(k, new Map()); keys.get(k).set(t, b); }
  const order = [...keys.keys()].sort((a, b) => (a === '__other') - (b === '__other'));
  const c = mkChart(el);
  c.setOption({animation:false, grid:{left:14, right:10, top:36, bottom:4, containLabel:true}, legend:{type:'scroll', top:0, left:0, right:0, icon:'roundRect', itemWidth:10, itemHeight:10, textStyle:{color:C.ink2, fontFamily:'Manrope'}, pageTextStyle:{color:C.ink3}, pageIconColor:C.ink2, pageIconInactiveColor:C.hair},
    tooltip:{...tipBase(), trigger:'axis', order:'valueDesc', valueFormatter:v => fmtR(v)}, xAxis:axisX(ts), yAxis:axisY(v => fmtR(v)),
    series:order.map(k => { const col = k === '__other' ? C.other : keyColor(k); return {name:k === '__other' ? T('Others') : label(k), id:k, type:'line', stack:'a', smooth:.25, showSymbol:false,
      lineStyle:{width:1.4, color:col}, itemStyle:{color:col}, areaStyle:{opacity:k === '__other' ? .2 : .35}, emphasis:{focus:'series'}, data:ts.map(t => [t * 1000, (keys.get(k).get(t) || 0) * 8 / step])}; })});
  // ECharts reports clicks on the line only; find the stacked band under the pointer instead (acted on after the event,
  // because the filter re-renders the page and disposes this chart)
  if (onPick) c.getZr().on('click', e => {
    if (c.isDisposed() || !c.containPixel('grid', [e.offsetX, e.offsetY]) || !ts.length) return;
    const [x, y] = c.convertFromPixel({gridIndex:0}, [e.offsetX, e.offsetY]);
    const i = Math.max(0, Math.min(ts.length - 1, Math.round((x / 1000 - ts[0]) / step)));
    let cum = 0;
    for (const k of order) { const v = (keys.get(k).get(ts[i]) || 0) * 8 / step;
      if (v > 0 && y >= cum && y <= cum + v) { if (k !== '__other') setTimeout(() => onPick(k)); return; } cum += v; }
  });
  zoomable(c);
}
function donut(el, rows, colorOf, center){
  const c = mkChart(el);
  const grow = !!el.closest('.wsettle') && !REDUCED.matches;      // (1.8.7) after a wait the ring fills round once
  c.setOption({animation:grow, animationType:'expansion', animationDuration:900, animationEasing:'cubicOut', tooltip:{...tipBase(), formatter:p => `${esc(p.name)}<br><b>${fmtB(p.value)}</b> · ${p.percent}%`},
    title:{text:center[0], subtext:center[1], left:'center', top:'38%', textStyle:{color:C.ink, fontFamily:'JetBrains Mono', fontSize:16, fontWeight:700}, subtextStyle:{color:C.ink2, fontFamily:'Manrope', fontSize:11.5}},
    series:[{type:'pie', radius:['66%', '86%'], padAngle:2, itemStyle:{borderRadius:5}, label:{show:false}, emphasis:{scale:true, scaleSize:4},
      data:rows.map(r => ({name:r.k, value:tot(r), itemStyle:{color:colorOf(r.k), shadowBlur:12, shadowColor:colorOf(r.k)}}))}]});
}
function sparkSvg(vals, color, w = 200, h = 26){
  if (vals.length < 2) vals = [0, ...vals, 0];
  const max = Math.max(...vals, 1), pts = vals.map((v, i) => `${(i / (vals.length - 1) * w).toFixed(1)},${(h - 2 - v / max * (h - 6)).toFixed(1)}`).join(' ');
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polyline points="0,${h} ${pts} ${w},${h}" fill="${hexA(color, .12)}" stroke="none"/><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>`;
}

// ===================== river: inside <-> outside exchange =====================
const metricFmt = v => state.metric === 'bytes' ? fmtB(v) : state.metric === 'packets' ? fmtN(v) + T(' pkt') : fmtN(v) + ' flows';
const RIVERS = new Set();   // kick() of every mounted river (scale toggles wake them up)
function createRiver(host, opts){
  const {onSelect, fetchData, refreshMs} = opts;
  // (1.8.9) compact in a panel, full-size cards when its panel is full screen; fitTop(H, compact): as many pairs as the
  // height holds — asked again (debounced) when the size changes the number
  let compact = opts.compact, top = null, refit = 0;
  host.innerHTML = '<canvas></canvas><div class="rtip" hidden></div>';
  const cv = host.querySelector('canvas'), tip = host.querySelector('.rtip'), ctx = cv.getContext('2d');
  let W = 0, H = 0, dpr = 1, raf = 0, hover = null, sticky = state.sel, data = null, first = true;
  const cur = new Map(), alphas = new Map(), pos = new Map(), flash = new Map(), lastT = new Map();
  let targets = new Map(), left = [], right = [], info = {L:new Map(), R:new Map()};
  // render on demand: frame() keeps scheduling itself only while something is still moving
  let moving = false;
  const ease = (m, k, target) => { const v = m.has(k) ? m.get(k) : target; let n = v + (target - v) * 0.1; if (Math.abs(target - n) < 0.003) n = target; else moving = true; m.set(k, n); return n; };
  const kick = () => { if (!raf) raf = requestAnimationFrame(frame); };
  async function load(){
    try { data = await fetchData(top); } catch (e) { host.querySelector('.rtip').hidden = true; return; }
    left = data.left.map(h => h.ip).concat(data.more_left ? ['__other'] : []);
    right = data.right.map(r => r.ip).concat(data.more_right ? ['__other'] : []);
    info = {L:new Map(data.left.map(h => [h.ip, h])), R:new Map(data.right.map(r => [r.ip, r]))};
    targets = new Map(data.links.map(x => [x.l + '|' + x.r, {dn:x.dn, up:x.up}]));
    for (const x of data.links) { const k = x.l + '|' + x.r; if (!first && x.t > (lastT.get(k) || 0)) flash.set(k, 1); lastT.set(k, x.t); }
    for (const k of targets.keys()) if (!cur.has(k)) cur.set(k, {dn:0, up:0});
    if (first || reduceMotion) { for (const [k, v] of targets) cur.set(k, {...v}); first = false; }
    if (opts.onData) opts.onData(data);
    kick();
  }
  if (!opts.fitTop) load();
  if (refreshMs) every(refreshMs, () => { if (top !== null || !opts.fitTop) load(); });
  function size(){ kick(); const r = host.getBoundingClientRect(); W = r.width; H = r.height; dpr = Math.min(2, devicePixelRatio || 1); cv.width = W * dpr; cv.height = H * dpr;
    compact = opts.compact && !host.closest('section.is-max');
    if (opts.fitTop && H > 0) { const want = opts.fitTop(H, compact);
      if (want !== top) { const firstFit = top === null; top = want; clearTimeout(refit); if (firstFit) load(); else refit = setTimeout(load, 300); } } }
  const ro = new ResizeObserver(size); ro.observe(host); size(); onCleanup(() => { ro.disconnect(); clearTimeout(refit); });
  const nodeLabel = (side, k) => {
    if (side === 'L') { if (k === '__other') return [isInternal() ? T('Other clients') : T('Other inside'), T('Remaining addresses')]; const h = info.L.get(k) || {ip:k}; return [h.name || k, h.name ? k : (h.private ? T('Inside') : T('Public (self)'))]; }
    if (k === '__other') return [isInternal() ? T('Other servers') : T('Other outside'), T('Remaining addresses')]; const r = info.R.get(k) || {};
    if (isInternal()) return [r.name || k, r.name ? k : T('Inside')];
    return [k, [r.service, r.city || ccName(r.country)].filter(Boolean).join(' · ')];
  };
  let bands = [], cards = [];
  function layout(){
    const headH = compact ? 22 : 30, gap = compact ? 6 : 8, n = Math.max(left.length, right.length, 1);
    const cardH = Math.max(28, Math.min(compact ? 40 : 50, (H - headH - gap * (n - 1)) / n));
    const cardW = Math.min(compact ? 160 : 210, Math.max(118, W * (compact ? 0.21 : 0.18)));
    const x0 = cardW + 6, x1 = W - cardW - 6, totS = new Map(), nodeReal = new Map(), MINW = 1.5;
    for (const [k, v] of cur) { const [l, r] = k.split('|'); const sq = Math.sqrt(Math.max(0, v.dn)) + Math.sqrt(Math.max(0, v.up)), real = v.dn + v.up;
      for (const key of ['L' + l, 'R' + r]) { totS.set(key, (totS.get(key) || 0) + sq); nodeReal.set(key, (nodeReal.get(key) || 0) + real); } }
    // widths blend smoothly between linear and sqrt when the user flips the scale (tooltips always show real values)
    const mix = ease(alphas, '__scale', state.scale === 'sqrt' ? 1 : 0);
    const scaleS = cardH * 0.8 / Math.max(1e-9, ...totS.values()), scaleL = cardH * 0.8 / Math.max(1e-9, ...nodeReal.values());
    const w = v => v <= 0 ? 0 : Math.max(MINW, mix * Math.sqrt(v) * scaleS + (1 - mix) * v * scaleL);
    // cards glide to their slot; new cards fade in from transparent
    const yOf = (side, k, i) => { const key = side + k, target = headH + i * (cardH + gap); if (!pos.has(key)) { pos.set(key, target); alphas.set('card' + key, 0); } const y = pos.get(key) + (target - pos.get(key)) * 0.12; pos.set(key, y); return y; };
    cards = [];
    left.forEach((k, i) => cards.push({side:'L', k, x:0, y:yOf('L', k, i), w:cardW, h:cardH, val:nodeReal.get('L' + k) || 0}));
    right.forEach((k, i) => cards.push({side:'R', k, x:W - cardW, y:yOf('R', k, i), w:cardW, h:cardH, val:nodeReal.get('R' + k) || 0}));
    const cy = new Map(cards.map(c => [c.side + c.k, c.y]));
    const li = new Map(left.map((k, i) => [k, i])), rix = new Map(right.map((k, i) => [k, i]));
    const links = [...cur.entries()].map(([k, v]) => { const [l, r] = k.split('|'); return {k, l, r, dn:v.dn, up:v.up, wu:w(v.up), wd:w(v.dn)}; }).filter(x => li.has(x.l) && rix.has(x.r) && x.wu + x.wd > 0.3);
    const stack = new Map(); for (const lk of links) { stack.set('L' + lk.l, (stack.get('L' + lk.l) || 0) + lk.wu + lk.wd); stack.set('R' + lk.r, (stack.get('R' + lk.r) || 0) + lk.wu + lk.wd); }
    const startY = (side, k) => cy.get(side + k) + cardH / 2 - (stack.get(side + k) || 0) / 2;
    const offL = new Map(), offR = new Map();
    for (const lk of [...links].sort((a, b) => li.get(a.l) - li.get(b.l) || rix.get(a.r) - rix.get(b.r))) { const y = offL.has(lk.l) ? offL.get(lk.l) : startY('L', lk.l); lk.ya = y; offL.set(lk.l, y + lk.wu + lk.wd); }
    for (const lk of [...links].sort((a, b) => rix.get(a.r) - rix.get(b.r) || li.get(a.l) - li.get(b.l))) { const y = offR.has(lk.r) ? offR.get(lk.r) : startY('R', lk.r); lk.yb = y; offR.set(lk.r, y + lk.wu + lk.wd); }
    bands = [];
    for (const lk of links) {
      const tu = lk.wu, td = lk.wd;
      if (tu > 0) bands.push({key:lk.k, l:lk.l, r:lk.r, dir:'up', ya:lk.ya, yb:lk.yb, t:tu, x0, x1});
      if (td > 0) bands.push({key:lk.k, l:lk.l, r:lk.r, dir:'dn', ya:lk.ya + tu, yb:lk.yb + tu, t:td, x0, x1});
    }
    return {headH};
  }
  function bandPath(b){ const p = new Path2D(), xm = (b.x0 + b.x1) / 2; p.moveTo(b.x0, b.ya); p.bezierCurveTo(xm, b.ya, xm, b.yb, b.x1, b.yb); p.lineTo(b.x1, b.yb + b.t); p.bezierCurveTo(xm, b.yb + b.t, xm, b.ya + b.t, b.x0, b.ya + b.t); p.closePath(); return p; }
  const related = b => { const f = sticky; if (!f) return true; if (f.type === 'band') return f.key === b.key; return f.side === 'L' ? b.l === f.k : b.r === f.k; };
  function roundRect(x, y, w, h, r){ ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
  function frame(){
    moving = false; raf = 0;
    const near = (a, b) => Math.abs(a - b) <= Math.max(1e-6, 0.002 * Math.abs(b));
    for (const [key, v] of cur) { const t = targets.get(key) || {dn:0, up:0};
      v.dn = near(v.dn, t.dn) ? t.dn : v.dn + (t.dn - v.dn) * 0.07; v.up = near(v.up, t.up) ? t.up : v.up + (t.up - v.up) * 0.07;
      if (v.dn !== t.dn || v.up !== t.up) moving = true;
      if (!targets.has(key) && v.dn + v.up < 1e-3) cur.delete(key); }
    for (const [k, v] of flash) { const n = v * 0.965; if (n < 0.01) flash.delete(k); else { flash.set(k, n); moving = true; } }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    if (!data) return;
    const L = layout();
    ctx.font = `600 ${compact ? 11.5 : 13}px Manrope, sans-serif`; ctx.fillStyle = C.ink2; ctx.textBaseline = 'middle';
    ctx.textAlign = 'left'; ctx.fillText(isInternal() ? T('Clients (who connects)') : T('Inside addresses'), 2, L.headH / 2 - 2); ctx.textAlign = 'right'; ctx.fillText(isInternal() ? T('Servers (connected to)') : T('Outside addresses'), W - 2, L.headH / 2 - 2);
    if (!left.length) { ctx.textAlign = 'center'; ctx.fillStyle = C.ink3; ctx.fillText(data.live ? T('No traffic under this filter in the last {min} min — Period shows the whole range', {min: Math.round(data.window / 60)}) : T('No traffic under this filter for the selected period'), W / 2, H / 2); return; }
    ctx.globalCompositeOperation = 'lighter';
    for (const b of bands) {
      const col = b.dir === 'up' ? C.up : C.down, fl = flash.get(b.key) || 0, a = ease(alphas, b.key + b.dir, related(b) ? 1 : 0.13) * (1 + 0.55 * fl);
      const g = ctx.createLinearGradient(b.x0, 0, b.x1, 0), s = b.dir === 'up' ? [.30, .48, .66] : [.66, .48, .30];
      g.addColorStop(0, hexA(col, Math.min(1, s[0] * a))); g.addColorStop(.5, hexA(col, Math.min(1, s[1] * a))); g.addColorStop(1, hexA(col, Math.min(1, s[2] * a)));
      b.path = bandPath(b); ctx.fillStyle = g; ctx.fill(b.path);
    }
    ctx.shadowBlur = 0; ctx.globalCompositeOperation = 'source-over';
    const f = sticky;
    for (const c of cards) {
      const isOther = c.k === '__other', col = isOther ? C.other : c.side === 'L' ? C.int : C.ext;
      const lit = !f || (f.type === 'card' ? (f.side === c.side && f.k === c.k) || bands.some(b => related(b) && (c.side === 'L' ? b.l === c.k : b.r === c.k)) : (c.side === 'L' ? f.l === c.k : f.r === c.k));
      ctx.globalAlpha = ease(alphas, 'card' + c.side + c.k, lit ? 1 : 0.45);
      roundRect(c.x + .5, c.y + .5, c.w - 1, c.h - 1, 10); ctx.fillStyle = 'rgba(14,26,58,.78)'; ctx.fill();
      ctx.strokeStyle = (hover && hover.type === 'card' && hover.side === c.side && hover.k === c.k) ? hexA(col, .9) : 'rgba(110,160,255,.28)'; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = col; roundRect(c.x + 6, c.y + 7, 4, c.h - 14, 2); ctx.fill();
      const [l1, l2] = nodeLabel(c.side, c.k), maxW = c.w - 34;
      const clip = (s, font) => { ctx.font = font; if (ctx.measureText(s).width <= maxW) return s; while (s.length > 2 && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1); return s + '…'; };
      const f1 = `600 ${compact ? 11.5 : 12.5}px "JetBrains Mono", monospace`, f2 = `500 ${compact ? 10.5 : 11.5}px Manrope, sans-serif`;
      ctx.textAlign = 'left'; ctx.fillStyle = C.ink;
      if (c.h >= 36) { ctx.fillText(clip(l1, f1), c.x + 18, c.y + c.h / 2 - 7); ctx.fillStyle = C.ink2; ctx.fillText(clip(compact ? metricFmt(c.val) : `${metricFmt(c.val)} · ${l2}`, f2), c.x + 18, c.y + c.h / 2 + 9); }
      else ctx.fillText(clip(l1, f1), c.x + 18, c.y + c.h / 2);
      ctx.fillStyle = C.ink3; ctx.font = '600 14px Manrope, sans-serif'; ctx.textAlign = 'right'; ctx.fillText('›', c.x + c.w - 10, c.y + c.h / 2);
      ctx.globalAlpha = 1;
    }
    if (moving) raf = requestAnimationFrame(frame);
  }
  kick();
  RIVERS.add(kick); onCleanup(() => { cancelAnimationFrame(raf); RIVERS.delete(kick); });
  function hit(e){
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    for (const c of cards) if (x >= c.x && x <= c.x + c.w && y >= c.y && y <= c.y + c.h) return {type:'card', side:c.side, k:c.k, x, y};
    for (let i = bands.length - 1; i >= 0; i--) { const b = bands[i]; if (b.path && ctx.isPointInPath(b.path, x * dpr, y * dpr)) return {type:'band', key:b.key, l:b.l, r:b.r, x, y}; }
    return null;
  }
  const winSecs = () => data ? data.window : rangeSecs();
  function showTip(h){
    if (!h) { tip.hidden = true; return; }
    let html;
    if (h.type === 'band') {
      const v = cur.get(h.key) || {dn:0, up:0}, [l1] = nodeLabel('L', h.l), [r1, r2] = nodeLabel('R', h.r);
      const rate = x => state.metric === 'bytes' ? ' · ' + fmtR(x * 8 / winSecs()) : '';
      html = `<b class="mono">${esc(l1)} ⇄ ${esc(r1)}</b><br><span style="color:${C.ink2}">${esc(r2)}</span><br><span style="color:${C.up}">↑ upload ${metricFmt(v.up)}${rate(v.up)}</span><br><span style="color:${C.down}">↓ download ${metricFmt(v.dn)}${rate(v.dn)}</span><br><span style="color:${C.ink3}">${T('Click to select')}</span>`;
    } else {
      const [a, b] = nodeLabel(h.side, h.k), c = cards.find(x => x.side === h.side && x.k === h.k);
      html = `<b class="mono">${esc(a)}</b><br><span style="color:${C.ink2}">${esc(b)}</span><br>${metricFmt(c ? c.val : 0)}<br><span style="color:${C.ink3}">${T('Click to highlight links · Shift+click to filter')}</span>`;
    }
    tip.innerHTML = html; tip.hidden = false;
    tip.style.left = Math.min(W - tip.offsetWidth - 4, Math.max(4, h.x + 14)) + 'px'; tip.style.top = Math.min(H - tip.offsetHeight - 4, Math.max(4, h.y + 14)) + 'px';
  }
  const same = (a, b) => a === b || (a && b && a.type === b.type && a.k === b.k && a.key === b.key && a.side === b.side);
  cv.addEventListener('mousemove', e => { const h = hit(e); if (!same(h, hover)) { hover = h; kick(); } else hover = h; cv.style.cursor = hover ? 'pointer' : 'default'; showTip(hover); });
  cv.addEventListener('mouseleave', () => { hover = null; showTip(null); kick(); });
  cv.addEventListener('click', e => {
    const h = hit(e);
    if (h && e.shiftKey && h.type === 'card' && h.k !== '__other') { addFilter(h.side === 'L' ? 'ip' : 'dst', h.k); return; }
    sticky = h && !(sticky && h.type === sticky.type && h.k === sticky.k && h.key === sticky.key) ? h : null;
    state.sel = sticky; if (onSelect) onSelect(sticky); kick();
  });
}

// ===================== maps =====================
// (2.13.0) a device in a site stands at the site's place (when the site has one), else at its own
const siteOfDev = ip => (META.sites || []).find(x => !x.default && x.devices.includes(ip) && x.lat != null);
const siteGeo = ip => { const st = siteOfDev(ip); if (st) return [st.lon, st.lat]; const d = META.devices.find(x => x.ip === ip); return d && d.lat != null ? [d.lon, d.lat] : null; };
const siteCity = ip => { const d = META.devices.find(x => x.ip === ip); return d ? (d.city || d.name) : ip; };
// lines on the globe and the live arcs: the biggest places only (the rows come sorted by volume) — more are neither
// readable nor drawable on a busy network; (2.12.4, forum #85) the flat map draws a line to every place it marks
// (≤300 rows), the small ones thin and faint, so a city is never a dot without its line
const MAP_LINES = 20;
// (2.13.0) the device-links layer of the Overview map: on unless switched off in this browser
const devLinksOn = () => { try { return localStorage.getItem('ft-devlinks') !== '0'; } catch (e) { return true; } };
function flatMap(el, geo, onConn, arcs = !isCustom()){
  if (!echarts.getMap('world')) { el.innerHTML = '<div class="empty">' + T('Failed to load world map outlines') + '</div>'; return; }
  const c = mkChart(el);
  let nameEn; try { nameEn = new Intl.DisplayNames(['en'], {type:'region'}); } catch (e) {}
  const EN_FIX = {'United States':'United States', 'Czechia':'Czech Rep.', 'Bosnia & Herzegovina':'Bosnia and Herz.', 'South Korea':'Korea', 'Dominican Republic':'Dominican Rep.'};
  let rmax = 1, ccOf = new Map();
  // everything that depends on the data: applied again when a live map refreshes
  const dataOpt = geo => {
    const rows = geo.rows; rmax = rows.length ? tot(rows[0]) : 1;
    const byCountry = new Map(); for (const r of rows) byCountry.set(r.country, (byCountry.get(r.country) || 0) + tot(r));
    const cmax = Math.max(1, ...byCountry.values());
    ccOf = new Map();       // (2.12.4, forum #81) the map's country name -> its code: a click on a country filters it
    const regions = [...byCountry].map(([cc, v]) => { let n = nameEn ? nameEn.of(cc) : cc; n = EN_FIX[n] || n; ccOf.set(n, cc); return {name:n, itemStyle:{areaColor:`rgba(47,123,255,${(0.18 + 0.42 * v / cmax).toFixed(2)})`}}; });
    const cities = new Map(); for (const r of rows) { const k = r.city + '|' + r.country; const g = cities.get(k) || {name:r.city || ccName(r.country), city:r.city, cc:r.country, lon:r.lo, lat:r.la, v:0}; g.v += tot(r); cities.set(k, g); }
    return {geo:{regions}, series:[
      {id:'agg', data:rows.map((r, k) => { const s = siteGeo(r.exporter); if (!s) return null; const f = tot(r) / rmax;
        return {coords:[s, [r.lo, r.la]], lineStyle:{width:k < MAP_LINES ? .7 + 3.3 * f : .9 + .5 * f, opacity:k < MAP_LINES ? .32 : .24, color:r.up > r.dn ? C.up : C.down}}; }).filter(Boolean)},   /* (2.12.6, forum #105) the small places' lines were .1 opaque and .4 px: invisible on a NOC screen, read as «traffic over» — now plainly seen, still under the top 20 */
      {id:'remotes', data:[...cities.values()].map(g => { const onSite = META.devices.some(d => d.lat != null && Math.abs(d.lat - g.lat) < 0.6 && Math.abs(d.lon - g.lon) < 0.9);
        return {name:g.name, full:`${g.name}, ${ccName(g.cc)}`, city:g.city, cc:g.cc, value:[g.lon, g.lat, g.v], v:g.v, label:onSite ? {show:false} : undefined}; })}]};
  };
  const sites = META.devices.filter(d => siteGeo(d.ip)).map(d => { const st = siteOfDev(d.ip);
    return st ? {name:st.name, full:`${st.name}${st.city ? ' · ' + st.city : ''}${st.country ? ', ' + ccName(st.country) : ''} · ${d.name}`, value:[st.lon, st.lat, 1]}
      : {name:d.city || d.name, full:`${d.city || ''}${d.country ? ', ' + ccName(d.country) : ''} · ${d.name}`, value:[d.lon, d.lat, 1]}; });
  const siteLbl = [...new Map(sites.map(x => [`${x.name}|${Math.round(x.value[0] * 2)}|${Math.round(x.value[1] * 2)}`, x])).values()];
  const lbl = (pos, size) => ({show:true, position:pos, distance:7, color:'#F2F6FF', fontFamily:'Manrope', fontWeight:700, fontSize:size, textBorderColor:'rgba(4,10,28,.95)', textBorderWidth:3.5, formatter:'{b}'});
  // the places of the site names: worked out once per layout (the first label asks), each name in turn takes the first
  // free place of eight round its point
  let SL = [];
  const meas = document.createElement('canvas').getContext('2d');
  const siteLabelAt = prm => {
    if (prm.dataIndex === 0 || !SL.length) {
      meas.font = '700 13px Manrope, sans-serif'; const taken = [], pts = siteLbl.map(x => c.convertToPixel('geo', [x.value[0], x.value[1]])), h = 18;
      // the sites with more devices take their places first (the head office keeps its name on the whole world)
      const nDev = n => sites.filter(y => y.name === n).length, order = siteLbl.map((x, i) => i).sort((i, j) => nDev(siteLbl[j].name) - nDev(siteLbl[i].name));
      SL = []; for (const i of order) SL[i] = (x => { const [px_, py] = pts[i], w = meas.measureText(x.name).width + 8;
        const cand = [[px_ + 10, py - h / 2], [px_ - 10 - w, py - h / 2], [px_ - w / 2, py - 14 - h], [px_ - w / 2, py + 12],
          [px_ + 8, py - 8 - h], [px_ + 8, py + 8], [px_ - 8 - w, py - 8 - h], [px_ - 8 - w, py + 8]];
        const free = ([x0, y0]) => !taken.some(r => x0 < r.x + r.w + 3 && x0 + w + 3 > r.x && y0 < r.y + r.h + 2 && y0 + h + 2 > r.y)
          && !pts.some(([qx, qy], j) => j !== i && qx > x0 - 12 && qx < x0 + w + 12 && qy > y0 - 12 && qy < y0 + h + 12);     // clear of the other marks' guards too
        const at = cand.find(free); if (!at) return null; taken.push({x:at[0], y:at[1], w, h}); return {x:at[0], y:at[1]}; })(siteLbl[i]);
    }
    const a = SL[prm.dataIndex];
    // placed: in the overlap check too, where its big invisible mark outranks every city name (that one gives way)
    return a ? {x:a.x + 4, y:a.y + 2, align:'left', verticalAlign:'top', hideOverlap:true} : {hideOverlap:true, fontSize:0};
  };
  c.setOption({animation:false, tooltip:{...tipBase(), trigger:'item', formatter:p => p.seriesType === 'lines' ? '' : p.componentType === 'geo' ? esc(p.name) : `${esc(p.data && p.data.full || p.name)}${p.data && p.data.v ? '<br><b>' + fmtB(p.data.v) + '</b>' : ''}${p.seriesId === 'remotes' ? '<br><span style="opacity:.7">' + T('Click: show only this place') + '</span>' : ''}`},
    geo:{map:'world', roam:true, zoom:1.25, center:[15, 35], scaleLimit:{min:1, max:60}, label:{show:false},     /* (2.12.4, forum #81) closer than 10×: devices across one city */
      // (2.12.4) a country's own tooltip: ECharts gives the geo regions the component's tooltip, not the chart's formatter
      tooltip:{formatter:p => esc(p.name) + (ccOf.has(p.name) ? '<br><span style="opacity:.7">' + T('Click: show only this country') + '</span>' : '')},
      itemStyle:{areaColor:'rgba(30,56,120,.38)', borderColor:'rgba(110,160,255,.38)', borderWidth:.5}, emphasis:{label:{show:false}, itemStyle:{areaColor:'rgba(47,123,255,.55)'}}},
    series:[
      {id:'agg', type:'lines', coordinateSystem:'geo', silent:true, zlevel:1, lineStyle:{curveness:.28}, data:[]},
      // (2.13.0, forum #81) the links between your devices' places, as Path analysis finds them
      {id:'devlinks', type:'lines', coordinateSystem:'geo', zlevel:2, lineStyle:{curveness:.12}, data:[],
        tooltip:{formatter:pt => { const x = pt.data && pt.data.x; if (!x) return ''; return `<b>${esc(x.a)} ⇄ ${esc(x.b)}</b><br>${fmtB(x.bytes)} · ${esc((LINK_STATE[x.state] || [x.state])[0])}`
          + `${x.links > 1 ? '<br>' + esc(Tn(x.links, '{n} link', '{n} links')) : ''}<br><span style="opacity:.7">${T('Click: open in Path analysis')}</span>`; }}},
      {id:'live', type:'lines', coordinateSystem:'geo', zlevel:2, silent:true, effect:{show:!reduceMotion, period:2.4, trailLength:0, symbol:'circle', symbolSize:5}, lineStyle:{width:1.4, opacity:.75, curveness:.28}, data:[]},
      {id:'remotes', type:'scatter', coordinateSystem:'geo', zlevel:3, symbolSize:d => 5 + 12 * Math.sqrt(d[2] / rmax), itemStyle:{color:C.ext, shadowBlur:12, shadowColor:C.ext},
        label:lbl('right', 12), labelLayout:{hideOverlap:true}, emphasis:{label:{show:true}}, data:[]},
      {id:'sites', type:'scatter', coordinateSystem:'geo', zlevel:4, symbolSize:12, itemStyle:{color:C.int, borderColor:'rgba(255,255,255,.85)', borderWidth:2, shadowBlur:10, shadowColor:C.int}, label:{show:false}, data:sites},
      // (2.12.2) Yegor's rule — no overlapping labels: one name per place (two devices in Kyiv = one «Kyiv»), carried by an
      // invisible 48 px mark so it outranks every city label in ECharts' overlap check (priority = the mark's area): a
      // city whose name would cross it is hidden (its name shows on hover), never drawn over it
      {id:'siteLbl', type:'scatter', coordinateSystem:'geo', zlevel:4, silent:true, symbolSize:48, itemStyle:{color:'rgba(0,0,0,0)'}, tooltip:{show:false},
        // (2.13.0, Yegor 03.12) two sites close together (Kyiv and Kharkiv zoomed in): each name finds its own place round
        // its point (right, left, above, below, the corners) clear of the other names and points — they used to hide each
        // other (Kyiv HQ was gone). Only when no place is left (the whole world, a dozen sites in one country) a name gives
        // way, never overlapping; city names still give way to them
        label:{...lbl('left', 13), distance:-11}, labelLayout:siteLabelAt, data:siteLbl},
      // …and a blank label over the device's own mark: a city name that would run under it is hidden as well
      {id:'siteGuard', type:'scatter', coordinateSystem:'geo', zlevel:4, silent:true, symbolSize:48, itemStyle:{color:'rgba(0,0,0,0)'}, tooltip:{show:false},
        label:{show:true, position:'inside', formatter:'\u2003', fontSize:16, color:'rgba(0,0,0,0)'}, labelLayout:{hideOverlap:true}, data:siteLbl},
    ]});
  // (2.12.5, forum #99) every setOption of the live arcs (once a second) and of the data (every 15 s) drops ECharts' hover
  // state, so a country under a still pointer lit up and went dark again; the country under the pointer is lit again after each
  let hoverCc = null;
  c.on('mouseover', e => { if (e.componentType === 'geo') hoverCc = e.name; });
  // (2.12.6) a highlight set by dispatchAction is not undone by ECharts' own hover-out: put it down when the pointer leaves
  const unlit = () => { if (hoverCc) c.dispatchAction({type:'downplay', geoIndex:0, name:hoverCc}); hoverCc = null; };
  c.on('mouseout', e => { if (e.componentType === 'geo' && hoverCc === e.name) unlit(); });
  c.on('globalout', unlit);
  const put = o => { c.setOption(o); if (hoverCc) c.dispatchAction({type:'highlight', geoIndex:0, name:hoverCc}); };
  c.setOption(dataOpt(geo));
  // (2.12.0) a city mark is a filter (its tooltip says so); the pointer shows it can be clicked
  c.on('click', e => { if (e.seriesId === 'devlinks' && e.data && e.data.x) { state.netPov = e.data.x.devices[0][0]; state.view = 'network'; render(); return; }
    if (e.seriesId === 'remotes' && e.data) placeFilter(e.data.city, e.data.cc);
    else if (e.componentType === 'geo' && ccOf.has(e.name)) placeFilter('', ccOf.get(e.name)); });     // (2.12.4, forum #81) a country
  // pin the top of the map (Greenland) to the top edge of the panel; the default layout centres it vertically.
  // (2.12.5, forum #100) on Overview the land also ends above the strip of top source / destination / service along the
  // bottom: the map keeps its size and moves up until Tierra del Fuego (-56°) is above the strip, giving away at most
  // the empty Arctic above 72° under the top edge (Yegor: a smaller map looks bad); only a panel too low even for that
  // makes the map smaller
  let roamed = false, mapZ = 1.25; c.on('georoam', () => { roamed = true; });
  const strip = () => { const o = el.parentElement && el.parentElement.querySelector('#heroOvl .overlay'); return o && o.offsetHeight ? o : null; };
  const y = (lo, la) => c.convertToPixel({geoIndex:0}, [lo, la])[1];
  const pinTop = () => { if (roamed || c.isDisposed() || !el.clientHeight) return;
    const o = strip(), bottom = o ? o.getBoundingClientRect().top - el.getBoundingClientRect().top - 6 : Infinity;
    let z = 1.25;
    for (let i = 0; i < 4; i++) {
      // (2.12.6) the zoom kept here, not read back by getOption() (a deep copy of every series, 4× a resize); a panel too
      // low for the whole land lowers scaleLimit.min with it — at min 1 ECharts cut z ≈ .8 back to 1, land under the strip
      if (Math.abs(z - mapZ) > .001) { mapZ = z; c.setOption({geo:{zoom:z, scaleLimit:{min:Math.min(1, z), max:60}}}); }
      const top = y(-40, 83.6), arctic = y(-40, 72), low = y(-68, -56);
      const dy = Math.min(Math.max(top - 6, low - bottom), arctic - 6);        // up for the strip, never past 72°
      if (Math.abs(dy) >= 1) c.setOption({geo:{center:c.convertFromPixel({geoIndex:0}, [el.clientWidth / 2, el.clientHeight / 2 + dy])}});
      const over = y(-68, -56) - bottom;
      if (over < 1) return;
      z *= (bottom - 6) / (y(-68, -56) - y(-40, 72));                           // too low a panel: smaller, from 72° down
    } };
  pinTop();
  if (window.ResizeObserver) { const ro = new ResizeObserver(() => requestAnimationFrame(pinTop)); ro.observe(el); onCleanup(() => ro.disconnect());
    // the strip comes after the map and may wrap to a second line: refit when it appears or changes height
    const host = el.parentElement && el.parentElement.querySelector('#heroOvl');
    if (host) { const mo = new MutationObserver(() => { const o = strip(); if (o) ro.observe(o); requestAnimationFrame(pinTop); });
      mo.observe(host, {childList:true}); onCleanup(() => mo.disconnect()); } }
  // live arcs: poll new flows, then release them gradually so bursts from the exporter become a steady stream
  // (2.12.1) released at the pace they come in (records per second, smoothed), not a quarter of the queue a tick: the
  // collector writes every 10 s, and a queue emptied in ~4 s left the map still for the next 6 s. A backlog beyond
  // ~12 s of arcs goes out faster; fractions carry over between ticks.
  let since = Math.floor(Date.now() / 1000) - 120, queue = [], live = [], rate = 0, lastIn = 0, carry = 0;
  const poll = async () => { try { const r = await api('live', {since}); since = r.upto || since; queue.push(...r.rows); if (queue.length > 120) queue = queue.slice(-120);
    if (r.rows.length) { const t = performance.now(), got = r.rows.length / (lastIn ? Math.max(4, (t - lastIn) / 1000) : 10); rate = rate ? .6 * rate + .4 * got : got; lastIn = t; } } catch (e) {} };
  const tickS = reduceMotion ? 3 : 1;
  const tick = () => {
    const now = performance.now(); live = live.filter(e => now - e.born < 4500);
    carry += rate * tickS + Math.max(0, queue.length - rate * 12) / 4;
    const n = Math.min(queue.length, Math.floor(carry), Math.max(0, MAP_LINES - live.length)); carry = queue.length > n ? Math.min(carry - n, MAP_LINES) : 0;
    for (const r of queue.splice(0, n)) {
      // a line needs the device's location (Settings → Devices); Live connections lists the flow without it too
      const s = siteGeo(r.exporter), up = r.dir === 'up';
      if (s && (s[0] !== r.lon || s[1] !== r.lat)) live.push({coords:up ? [s, [r.lon, r.lat]] : [[r.lon, r.lat], s], color:up ? C.up : C.down, born:now});
      if (onConn) onConn(r);
    }
    if (n || live.length !== lastLen) put({series:[{id:'live', data:live.map(e => ({coords:e.coords, lineStyle:{color:e.color}}))}]});
    lastLen = live.length;
  };
  let lastLen = -1;
  if (arcs && !isCustom()) { poll(); every(4000, poll); every(tickS * 1000, tick); }    // a past period: no live arcs
  // (2.13.0) the device links: asked with the page's period and traffic, again at most once a minute with the live map
  let linksAt = 0;
  const devLinks = async () => { if (!devLinksOn() || Date.now() - linksAt < 60000) return; linksAt = Date.now();
    let d; try { d = await api('sites/links', {...periodParams(), t:state.traffic, f:JSON.stringify(state.filters)}); } catch (e) { return; }
    if (c.isDisposed()) return; const big = Math.max(1, ...d.links.map(x => x.bytes));
    // (2.13.0, Yegor 03.12) each link's own bend (arcRoute, in this map's pixels: a pan or zoom keeps which lines cross):
    // round arcs that do not cross where another bend avoids it, clear of the other places' points
    let bend = d.links.map(() => .12);
    try { const L = d.links.map(x => ({a:c.convertToPixel('geo', x.a_ll), b:c.convertToPixel('geo', x.b_ll), ka:x.a, kb:x.b}));
      const order = d.links.map((x, i) => i).sort((i, j) => d.links[j].bytes - d.links[i].bytes), pins = L.flatMap(l => [[l.ka, l.a], [l.kb, l.b]]);
      const gs = arcRoute(order.map(i => L[i]), (j, g) => { const l = L[order[j]]; let cst = 0;
        for (let t = .1; t <= .9; t += .05) { const [x, y] = g.at(t); for (const [k, q] of pins) if (k !== l.ka && k !== l.kb && Math.hypot(q[0] - x, q[1] - y) < 14) cst += 40; } return cst; });
      order.forEach((i, j) => { bend[i] = -gs[j].k; }); } catch (e) { /* no geo yet: the default bend */ }
    c.setOption({series:[{id:'devlinks', data:d.links.map((x, i) => ({coords:[x.a_ll, x.b_ll], x, lineStyle:{curveness:bend[i], width:x.bytes ? 1.6 + 4.4 * Math.sqrt(x.bytes / big) : 1.2, opacity:.85,
      color:x.state === 'gap' ? RED : x.state === 'adjacent' || x.state === 'unobserved' ? 'rgba(160,180,220,.6)' : C.int, type:x.state === 'observed' || x.state === 'silent' ? 'solid' : 'dashed'}}))}]}); };
  devLinks();
  return geo => { if (!c.isDisposed()) { put(dataOpt(geo)); devLinks(); } };
}
const globeStill = () => { try { return localStorage.getItem('ft-globe-still') === '1'; } catch (e) { return false; } };
function globe(el, geo){
  if (!echarts.getMap('world') || !window['echarts-gl']) { el.innerHTML = '<div class="empty">' + T('3D mode is not available in this browser') + '</div>'; return; }
  try {
    const tex = echarts.init(document.createElement('canvas'), null, {width:2048, height:1024});
    tex.setOption({backgroundColor:'#071431', animation:false, geo:{map:'world', silent:true, left:0, top:0, right:0, bottom:0, boundingCoords:[[-180, 90], [180, -90]], itemStyle:{areaColor:'#123072', borderColor:'#4C93FF', borderWidth:1.2}}});
    const c = mkChart(el); onCleanup(() => tex.dispose());
    const arcs = geo => geo.rows.slice(0, MAP_LINES).map(r => { const s = siteGeo(r.exporter); if (!s) return null; const up = r.up > r.dn; return {coords:up ? [s, [r.lo, r.la]] : [[r.lo, r.la], s], lineStyle:{color:up ? C.up : C.down}}; }).filter(Boolean);
    const places = geo => { const m = new Map(); for (const r of geo.rows.slice(0, 10)) m.set(r.city, {name:r.city || ccName(r.country), city:r.city, cc:r.country, value:[r.lo, r.la, 0]}); return [...m.values()]; };
    const devs = [...new Map(META.devices.filter(d => d.lat != null).map(d => [d.city || d.name, {name:d.city || d.name, lon:d.lon, lat:d.lat}])).values()];   // one label per site
    c.setOption({globe:{baseTexture:tex, shading:'lambert', environment:'none', globeRadius:100, light:{ambient:{intensity:.55}, main:{intensity:1.1, alpha:30, beta:40}},
        atmosphere:{show:true, color:'#2F7BFF', glowPower:5, innerGlowPower:2}, viewControl:{autoRotate:!reduceMotion && !KIOSK.still && !globeStill(), autoRotateSpeed:4, autoRotateAfterStill:3, animation:false, distance:180, minDistance:60, maxDistance:260, alpha:45, beta:115}},
      series:[
        {id:'arcs', type:'lines3D', coordinateSystem:'globe', blendMode:'lighter', effect:{show:!reduceMotion, trailWidth:2.5, trailLength:.22, trailOpacity:1, constantSpeed:28}, lineStyle:{width:1.2, opacity:.35}, data:arcs(geo)},
        {type:'scatter3D', coordinateSystem:'globe', blendMode:'lighter', symbolSize:10, itemStyle:{color:C.int}, label:{show:false}, data:devs.map(d => ({name:d.name, value:[d.lon, d.lat, 0]}))},
        {id:'places', type:'scatter3D', coordinateSystem:'globe', blendMode:'lighter', symbolSize:7, itemStyle:{color:C.ext}, label:{show:false}, data:places(geo)},
      ]});
    // the wheel scrolls the page, not the globe (zooming it stopped the rotation); Ctrl/⌘ + wheel still zooms
    el.addEventListener('wheel', e => { if (!e.ctrlKey && !e.metaKey) e.stopPropagation(); }, {capture:true});
    // (2.12.4, forum #82) a click (not a drag) on the globe stops the turning for good, the next click starts it again;
    // remembered in this browser. A city name is a filter, not a click on the globe; a kiosk link with spin=0 stays still
    if (!reduceMotion && !KIOSK.still) {
      let down = null;
      el.addEventListener('pointerdown', e => { down = e.button === 0 && !e.target.closest('.gl-lbl') ? {x:e.clientX, y:e.clientY, t:Date.now()} : null; }, true);
      el.addEventListener('pointerup', e => { const d = down; down = null;
        if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5 || Date.now() - d.t > 500 || c.isDisposed()) return;
        const still = !globeStill(); try { localStorage.setItem('ft-globe-still', still ? '1' : ''); } catch (x) {}
        c.setOption({globe:{viewControl:{autoRotate:!still}}}); el.title = still ? T('Click: turn the globe again') : T('Click: stop the globe'); }, true);
      el.title = globeStill() ? T('Click: turn the globe again') : T('Click: stop the globe');
    }
    // city names: an HTML layer placed from the globe's camera every frame — only on the near side, fading towards the
    // rim, never cut by the globe's surface (labels drawn inside the 3D scene sank into it as it turned)
    if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
    const lay = el.appendChild(Object.assign(document.createElement('div'), {className:'globe-labels'}));
    let marks = [];
    const setMarks = list => { lay.innerHTML = list.map(m => m.dev ? `<span class="gl-lbl dev">${esc(m.name)}</span>`
        : `<button type="button" class="gl-lbl place" data-city="${esc(m.city || '')}" data-cc="${esc(m.cc || '')}" title="${T('Click: show only this place')}">${esc(m.name)}</button>`).join('');
      marks = list.map((m, k) => ({...m, el:lay.children[k], w:lay.children[k].offsetWidth, h:lay.children[k].offsetHeight})); };
    const markList = geo => [...devs.map(d => ({...d, dev:true})), ...places(geo).filter(p => !devs.some(d => d.name === p.name)).map(p => ({name:p.name, city:p.city, cc:p.cc, lon:p.value[0], lat:p.value[1]}))];
    setMarks(markList(geo));
    lay.addEventListener('click', e => { const b = e.target.closest('.gl-lbl.place'); if (b) placeFilter(b.dataset.city, b.dataset.cc); });     // (2.12.0)
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const g = !c.isDisposed() && c.getModel().getComponent('globe'), cs = g && g.coordinateSystem;
      if (!cs || !cs.viewGL || !cs.viewGL.camera) return;
      const cam = cs.viewGL.camera, vp = cs.viewGL.viewport, V = cam.viewMatrix.array, P = cam.projectionMatrix.array, w = cam.worldTransform.array;
      const R = cs.radius, cd = Math.hypot(w[12], w[13], w[14]) || 1, taken = [];
      // devices first, then places by traffic: a label that would cover one already placed waits until it is clear
      for (const m of marks) {
        const q = cs.dataToPoint([m.lon, m.lat, 0]);
        const face = (q[0] * w[12] + q[1] * w[13] + q[2] * w[14]) / (R * cd) - R / cd;     // > 0: in front of the horizon
        if (face <= 0) { m.el.style.opacity = '0'; m.el.style.pointerEvents = 'none'; continue; }
        const v = k => V[k] * q[0] + V[k + 4] * q[1] + V[k + 8] * q[2] + V[k + 12], vx = v(0), vy = v(1), vz = v(2), vw = v(3);
        const p = k => P[k] * vx + P[k + 4] * vy + P[k + 8] * vz + P[k + 12] * vw, cw = p(3);
        const sx = vp.x + (p(0) / cw * .5 + .5) * vp.width, sy = vp.y + (.5 - p(1) / cw * .5) * vp.height;
        const x0 = sx - m.w / 2, y0 = sy - 7 - m.h;
        if (taken.some(t => x0 < t[2] && x0 + m.w > t[0] && y0 < t[3] && y0 + m.h > t[1])) { m.el.style.opacity = '0'; m.el.style.pointerEvents = 'none'; continue; }
        taken.push([x0 - 2, y0 - 2, x0 + m.w + 2, y0 + m.h + 2]);
        m.el.style.opacity = String(Math.min(1, face / .15)); m.el.style.pointerEvents = '';
        m.el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, calc(-100% - 7px))`;
      }
    };
    raf = requestAnimationFrame(frame); onCleanup(() => cancelAnimationFrame(raf));
    return geo => { if (c.isDisposed()) return; c.setOption({series:[{id:'arcs', data:arcs(geo)}, {id:'places', data:places(geo)}]}); setMarks(markList(geo)); };
  } catch (e) { el.innerHTML = '<div class="empty">' + T('3D mode is not available: ') + esc(e.message) + '</div>'; }
}

// ===================== shared UI =====================
// (1.16.0) stacked classes
const QOS_ICON = 'M3 14h12M3 10h9M3 6h6M13 4l2 2-2 2';
// (1.15.0) bars of a period
const USAGE_ICON = 'M3 15V9M7 15V5M11 15V8M15 15V3M2 15.5h14';
// (1.13.0) a gauge
const CAP_ICON = 'M2.5 13.5a6.5 6.5 0 1 1 13 0M9 13.5l3.2-4.2M4.6 9.6l.9.6M13.4 9.6l-.9.6M9 7v1';
const SITE_ICON = 'M9 16s-5-4.6-5-8.5a5 5 0 0 1 10 0C14 11.4 9 16 9 16zM9 9.5a2 2 0 1 0 0-4a2 2 0 0 0 0 4z';
const NAV = [
  ['overview',T('Overview'),'M3 9.5L9 4l6 5.5V15H3z'], ['sites',T('Sites'),SITE_ICON,'sites'], ['flows',T('Flows'),'M2 6c4 0 5 6 9 6h5M2 12c4 0 5-6 9-6h5'], ['conversations',T('Conversations'),'M3 5h8l-2-2M15 13H7l2 2'], ['paths',T('Through device'),'M2 4h4M2 9h4M2 14h4M12 4h4M12 9h4M12 14h4M6 4c3 0 3 10 6 10M6 14c3 0 3-10 6-10M6 9h6'], ['network',T('Path analysis'),'M6.9 4a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0M1.9 14a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0M11.9 14a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0M7.57 6.86L5.43 11.14M10.43 6.86L12.57 11.14M7.2 14L10.8 14'], ['talkers',T('Top hosts'),'M4 6a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M2 15.5c0-2.8 2-4.5 4.5-4.5s4.5 1.7 4.5 4.5M11 7a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M12.6 11.2c.4-.1.9-.2 1.4-.2 1.9 0 3 1.5 3 4'],
  ['usage',T('Usage'),USAGE_ICON], ['apps',T('Services'),'M3 3h5v5H3zM10 3h5v5h-5zM3 10h5v5H3zM10 10h5v5h-5z'], ['applications',T('Applications'),'M4 2h10v14H4zM7 5h4M7 8h4M7 11h2','apps'], ['ports',T('Ports'),'M6 2v4M12 2v4M4 6h10v3a5 5 0 0 1-10 0zM9 14v3'], ['geo',T('Geolocation'),'M9 16.2s5.2-4.6 5.2-8.7A5.2 5.2 0 0 0 3.8 7.5c0 4.1 5.2 8.7 5.2 8.7zM7.2 7.4a1.8 1.8 0 1 0 3.6 0a1.8 1.8 0 1 0 -3.6 0'],
  ['capacity',T('page::Capacity'),CAP_ICON], ['qos',T('QoS'),QOS_ICON],
  ['threats',T('Events'),'M9 2l6 2.5V9c0 3.5-2.6 6-6 7-3.4-1-6-3.5-6-7V4.5z'],
  ['settings',T('Settings'),'M14.29 7.93L16.15 8.14L16.15 9.86L14.29 10.07L13.5 11.98L14.66 13.45L13.45 14.66L11.98 13.5L10.07 14.29L9.86 16.15L8.14 16.15L7.93 14.29L6.02 13.5L4.55 14.66L3.34 13.45L4.5 11.98L3.71 10.07L1.85 9.86L1.85 8.14L3.71 7.93L4.5 6.02L3.34 4.55L4.55 3.34L6.02 4.5L7.93 3.71L8.14 1.85L9.86 1.85L10.07 3.71L11.98 4.5L13.45 3.34L14.66 4.55L13.5 6.02zM6.7 9a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0 -4.6 0'],
];
const DEV_ICON = 'M2 5h14v6H2zM5 8h.01M8 8h.01M6 14h6', USER_ICON = 'M4 6.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0M2 15.5c0-2.8 2-4.5 4.5-4.5s4.5 1.7 4.5 4.5M12.5 5h4M14.5 3v4';
const navIcon = k => (NAV.find(n => n[0] === k) || [])[2];
const icon = (d, s = 18) => `<svg width="${s}" height="${s}" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const ICO = {edit:'M3 15l1-4 8-8 3 3-8 8-4 1zM11 4l3 3', pulse:'M2 9h3l2-5 3 10 2-5h4', nodes:'M6.9 4a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0M1.9 14a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0M11.9 14a2.1 2.1 0 1 0 4.2 0a2.1 2.1 0 1 0 -4.2 0M7.57 6.86L5.43 11.14M10.43 6.86L12.57 11.14', ip:'M3 5h12v6H3zM6 14h6M7 8h.01M10 8h.01', grid:navIcon('apps'), flow:navIcon('flows'),
  globe:'M9 2a7 7 0 1 0 0 14A7 7 0 0 0 9 2zM2 9h14M9 2c2.5 2.5 2.5 11.5 0 14M9 2c-2.5 2.5-2.5 11.5 0 14', chart:'M2 15l4-6 3 3 5-8 2 2', conv:'M3 5h8l-2-2M15 13H7l2 2', list:'M3 5h12M3 9h12M3 13h8',
  users:navIcon('talkers'), key:'M12 3a3 3 0 1 0 .01 0M9.9 8.1L3 15M5 13l2 2M7 11l2 2', shield:navIcon('threats'), dev:DEV_ICON, pie:'M9 2v7h7A7 7 0 1 1 9 2z', search:'M8 8m-5 0a5 5 0 1 0 10 0a5 5 0 1 0-10 0M12 12l4 4'};
// (2.12.1, forum #68) `mid` stands right after the title (a legend): when the controls on the right do not fit, they
// alone move to the next line and the legend stays on the title's line
const ph = (ic, title, sub, right = '', big = false, tools = '', mid = '') => `<div class="ph"><div class="ttl"><span class="ico">${icon(ICO[ic] || ic)}</span><div><h2${big ? ' class="big"' : ''}>${title}${tools}</h2>${sub ? `<span class="sub">${sub}</span>` : ''}</div></div>${mid}${right ? `<div class="right">${right}</div>` : ''}</div>`;
// (1.8.8) a panel of the Overview opens full screen: the browser's own (Esc leaves it), or, where a page cannot have
// it (iPhone), over the whole window; the charts and the map follow the size by themselves (ResizeObserver)
const MAX_IN = 'M2 6.5V2h4.5M11.5 2H16v4.5M16 11.5V16h-4.5M6.5 16H2v-4.5', MAX_OUT = 'M6.5 2v4.5H2M16 6.5h-4.5V2M11.5 16v-4.5H16M2 11.5h4.5V16';
const maxBtn = () => `<button type="button" class="maxbtn" data-max title="${T('Full screen')}" aria-label="${T('Full screen')}">${icon(MAX_IN, 14)}</button>`;
function maxMark(){ document.querySelectorAll('[data-max]').forEach(b => { const on = b.closest('section').classList.contains('is-max');
  const kl = b.parentNode.querySelector('[data-kiosklink]'); if (on && !kl && !KIOSK.on && kioskLink(b.closest('section'))) b.insertAdjacentHTML('afterend', `<button type="button" class="btn tiny kiosklink" data-kiosklink title="${T('A link that opens this panel full screen without the menu: for a wall screen that starts by itself')}">${T('Link for a screen')}</button>`); else if (!on && kl) kl.remove();
  b.innerHTML = icon(on ? MAX_OUT : MAX_IN, 14); b.title = on ? T('Leave full screen') : T('Full screen'); b.setAttribute('aria-label', b.title); b.setAttribute('aria-pressed', String(on)); }); }
function maxToggle(sec){
  if (sec.classList.contains('is-max')) { sec.classList.remove('is-max'); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); maxMark(); if (sec._reload) sec._reload(); return; }
  document.querySelectorAll('section.is-max').forEach(x => { x.classList.remove('is-max'); if (x._reload) x._reload(); });
  sec.classList.add('is-max'); maxMark(); if (sec._reload) sec._reload();      // (1.8.9) a list: more rows
  if (sec.requestFullscreen) sec.requestFullscreen().catch(() => {});      // refused: it stays over the window
}
document.addEventListener('click', e => { const b = e.target.closest('[data-max]'); if (b) maxToggle(b.closest('section'));
  const k = e.target.closest('[data-kiosklink]'); if (k) copyText(kioskLink(k.closest('section')), k); });
// (2.12.0) full screen lists: how many rows to ask for (0 = not full screen) and dropping the rows below the box's bottom
function fitLimit(id){ const el = document.getElementById(id); if (!el || !el.closest('section.is-max')) return 0;
  return Math.min(200, Math.max(20, Math.ceil(el.clientHeight / 26) + 2)); }
function fitRows(el){ if (!el || !el.closest('section.is-max')) return;
  const items = el.querySelectorAll('tbody tr, .blist > .brow'); if (!items.length) return;
  const bottom = el.getBoundingClientRect().bottom - (parseFloat(getComputedStyle(el).paddingBottom) || 0);
  items.forEach(r => { if (r.getBoundingClientRect().bottom > bottom + 0.5) r.remove(); }); }
// the window or the screen changes size while a panel is full screen (entering the browser's full screen, a rotated
// screen): the panel is loaded again for the new height
let fitTimer = 0;
window.addEventListener('resize', () => { clearTimeout(fitTimer); fitTimer = setTimeout(() => { const x = document.querySelector('section.is-max'); if (x && x._reload) x._reload(); }, 250); });
function maxLeave(){ const x = document.querySelector('section.is-max'); if (x) maxToggle(x); }
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) { document.querySelectorAll('section.is-max').forEach(x => { x.classList.remove('is-max'); if (x._reload) x._reload(); }); maxMark(); } });
document.addEventListener('keydown', e => { if (e.key !== 'Escape') return; const x = document.querySelector('section.is-max'); if (x) maxToggle(x); });
// (2.12.2, forum #78) an option may carry an icon: shown instead of the word only when its panel's title line is too
// narrow for the words (fitHead), so the buttons stay on the title line; the word stays as the tooltip and label
const seg = (id, opts, val) => `<div class="seg" id="${id}" role="group">${opts.map(([v, l, tip, ic]) => `<button data-v="${v}" aria-pressed="${v === val}"${tip || ic ? ` title="${tip || l}"` : ''}${ic ? ` aria-label="${l}"` : ''}>${ic ? `<span class="si">${icon(ic, 15)}</span><span class="sl">${l}</span>` : l}</button>`).join('')}</div>`;
// the first of these that keeps a panel's switches on its title line wins (forum #68: the legend on the title's line;
// #78: the switches too): words + legend inline → icons (words as tooltips) + legend inline → words + the legend on a
// line of its own under the title → icons + legend under it. Measured again on every resize
function fitHead(sec){
  const head = sec && sec.querySelector(':scope > .ph'); if (!head || !window.ResizeObserver) return;
  const wraps = () => { const r = head.querySelector(':scope > .right'), t = head.querySelector(':scope > .ttl'); return r && t && r.offsetTop > t.offsetTop + t.offsetHeight / 2; };
  const fit = () => { for (const c of [[], ['hicons'], ['hleg'], ['hicons', 'hleg']]) {
    sec.classList.remove('hicons', 'hleg'); sec.classList.add(...c); if (!wraps()) return; } };
  const ro = new ResizeObserver(fit); ro.observe(sec); onCleanup(() => ro.disconnect()); fit(); }
const flowLive = () => state.flowLive && !isCustom();
const heroLive = () => state.heroLive && !isCustom();
// a past period has no live window: the Live button stays visible but off
const lockLive = id => { if (!isCustom()) return; const b = document.querySelector(`#${id} button[data-v="live"]`); if (b) { b.disabled = true; b.title = T('Live shows the last minutes — choose a preset period to use it'); } };
const wireSeg = (id, fn) => document.querySelectorAll(`#${id} button`).forEach(b => b.onclick = () => fn(b.dataset.v));
const hostCell = (ip, name) => `<span class="idot int"></span><b class="mono">${esc(name || ip)}</b>${name ? ` <span class="nat">${esc(ip)}</span>` : ''}`;
// values stored in English (service / protocol names made by the collector) shown in the UI language
// names the server gives to groups of values
// (2.12.7, forum #124) under Internet a «Local network» record crossed a WAN interface to a PRIVATE address (VPN, the provider's own
// network, CGNAT) — named so; the stored value (and the service filter) stays 'Local network'
const dv = v => v === 'Local network' ? (state.traffic === 'internet' ? T('Private addresses via WAN') : T('Local network')) : v === 'Unknown' ? T('Unknown')
  : / other$/.test(String(v || '')) ? T('{name} other', {name: String(v).slice(0, -6)}) : v;
const svcBadge = name => { const c = keyColor(name); return `<span class="app-b"><i style="background:${hexA(c, .85)};box-shadow:0 0 8px ${hexA(c, .6)}">${esc((dv(name) || '?')[0])}</i>${esc(dv(name))}</span>`; };
// (2.13.0, forum #142) Ports → Typical service: when the outside addresses' owner has no service name, the port's own
// name (465 → SMTPS, 993 → IMAPS) instead of «Unknown» — it read as if the port itself were not recognised
const portSvc = r => (!r.service || r.service === 'Unknown') && r.l7 && !/ other$|\//.test(r.l7) ? r.l7 : r.service;
const fill = (id, html) => { const el = document.getElementById(id); if (el) { const was = el.classList.contains('wshow'); el.innerHTML = html; if (was) wSettle(el); } return el; };
// (1.8.7) the answer after a wait fills in as in the waiting mock-up: the rows settle one after another, the bars grow
// to their value, a ring fills round (donut()); once — a later refresh of the same box just replaces it
const W_SETTLE_ROWS = 'tbody tr, .blist > .brow, .pbars > span, .dl > button, .dl > span:not(.p):not(.t), .wleg > div, .rows > *';
function wSettle(el){
  el.classList.remove('wshow', 'wfade'); delete el.dataset.w;
  if (REDUCED.matches || quietPage()) return;
  el.querySelectorAll(W_SETTLE_ROWS).forEach((r, i) => r.style.setProperty('--wi', Math.min(i, 14)));
  el.querySelectorAll('.pbars > .vbar, .pbars > b').forEach(b => { const w = b.previousElementSibling && b.previousElementSibling.style.getPropertyValue('--wi'); if (w) b.style.setProperty('--wi', w); });
  el.classList.add('wsettle'); clearTimeout(el._ws); el._ws = setTimeout(() => el.classList.remove('wsettle'), 1800);
}
// ===================== waiting (1.8.5): what a page shows while the server reads the data =====================
// Tables "decode" (characters cycle until the answer), pie charts spin a ring with the share read, the big maps draw a
// sketch of what is coming (Through device: the device and its interfaces, lines growing; Path analysis: the devices
// and links assembling). A pill at the bottom says how far the database is (rows read of rows to read, from
// system.processes) and cancels. Nothing shows for the first 0.4 s; one 30 fps canvas at most; stops when hidden.
const WAIT = {n:0, since:0, page:null, prog:null, poll:0, tick:0, cancelled:false};
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');
const RING_IDS = new Set(['svcBox', 'protoBox', 'pBox', 'pL7', 'tDonut', 'evPie', 'qDonut']);
function waitBegin(page){ if (page !== PAGE_ID) return; if (!WAIT.n++) { WAIT.since = Date.now(); WAIT.page = page; WAIT.prog = null; WAIT.cancelled = false; } waitKick(); }
function waitEnd(page){ if (page !== WAIT.page) return; WAIT.n = Math.max(0, WAIT.n - 1); if (!WAIT.n) waitPill(); }
function waitReset(){ WAIT.n = 0; WAIT.page = PAGE_ID; WAIT.prog = null; WAIT.cancelled = false; waitPill(); }     // a new page: the old requests no longer count
function waitKick(){
  if (!WAIT.poll) WAIT.poll = setInterval(waitPoll, 700);
  if (!WAIT.tick) WAIT.tick = setInterval(waitTick, 90);
}
async function waitPoll(){
  if (!WAIT.n) { if (!document.querySelector('#view .loading, #view .wbig')) { clearInterval(WAIT.poll); WAIT.poll = 0; } return; }
  if (document.hidden || Date.now() - WAIT.since < 400) return;
  try { const r = await fetch('api/progress', {headers:{'X-FT-Tab':TAB_ID, 'X-FT-Page':PAGE_ID}}); if (r.ok) { const d = await r.json(); if (d.n) WAIT.prog = {...d, t:Date.now()}; } } catch (e) {}
  waitPill();
}
const fmtRows = n => n >= 1e6 ? T('{n} M', {n:(n / 1e6).toLocaleString(LOC, {maximumFractionDigits:1})}) : n.toLocaleString(LOC);
function waitText(){ const p = WAIT.prog; if (!p) return T('Reading the data…');
  if (p.total > p.rows && p.rows > 0) { const left = p.secs * (p.total - p.rows) / p.rows;
    return T('Read {a} of {b} records · {p}%', {a:fmtRows(p.rows), b:fmtRows(p.total), p:Math.floor(100 * p.rows / p.total)}) + (left >= 1 ? ' · ' + T('~{s} s left', {s:Math.ceil(left)}) : ''); }
  return T('Read {a} records · {s} s', {a:fmtRows(p.rows), s:Math.round(p.secs)}); }
const waitShare = () => { const p = WAIT.prog; return p && p.total ? Math.min(1, p.rows / p.total) : 0; };
// the pill: shown while something is read for more than 1.5 s
function waitPill(){
  let el = document.getElementById('waitPill');
  const on = WAIT.n > 0 && Date.now() - WAIT.since > 1500 && !WAIT.cancelled;
  if (WAIT.cancelled) return;                 // the pill says "Cancelled" until the next page
  if (!on) { if (el) el.hidden = true; return; }
  if (!el) { el = document.createElement('div'); el.id = 'waitPill'; el.className = 'glass waitpill'; el.setAttribute('role', 'status');
    el.innerHTML = '<span class="wpbar"><i></i></span><span class="wptxt"></span><button class="btn" type="button"></button>'; document.body.append(el);
    el.querySelector('button').onclick = waitCancel; }
  el.hidden = false; el.querySelector('.wpbar').hidden = false; el.querySelector('.wptxt').textContent = waitText();
  const btn = el.querySelector('button'); btn.textContent = T('Cancel'); btn.onclick = waitCancel;
  const sh = waitShare(); el.querySelector('.wpbar i').style.transform = `scaleX(${sh || 0.04})`; el.classList.toggle('indet', !sh);
}
async function waitCancel(){
  WAIT.cancelled = true;
  try { await fetch('api/cancel', {method:'POST', headers:{'Content-Type':'application/json', 'X-FT-Tab':TAB_ID, 'X-FT-Page':PAGE_ID}, body:'{}'}); } catch (e) {}
  PAGE_AC.abort(); PAGE_AC = new AbortController(); WAIT.n = 0;
  // the boxes say so in a word; the pill explains once and offers to ask again
  const msg = `<div class="empty wcancel">${T('Cancelled')}</div>`;
  document.querySelectorAll('#view .loading').forEach(el => { el.classList.remove('loading', 'wshow'); el.innerHTML = msg; });
  document.querySelectorAll('#view .wbig').forEach(el => { const h = el.parentElement; el.remove(); if (h) h.insertAdjacentHTML('beforeend', `<div class="wover">${msg}</div>`); });
  const el = document.getElementById('waitPill');
  if (el) { el.hidden = false; el.classList.remove('indet'); el.querySelector('.wpbar').hidden = true; el.querySelector('.wptxt').textContent = T('Cancelled. A shorter period or a filter makes it faster.');
    const b = el.querySelector('button'); b.textContent = T('Try again'); b.onclick = () => render(); }
}
// the small panels: a decoding table or a spinning ring, put into each empty .loading box
const W_AZ = 'ABCDEFGHKLMNPQRSTUVWXYZ';
const wScr = tpl => tpl.replace(/[0-9]/g, () => String(Math.floor(Math.random() * 10))).replace(/[A-Za-z]/g, () => W_AZ[Math.floor(Math.random() * W_AZ.length)]);
const W_ROWS = ['443|TCP·HTTPS|106 GB', '61000|UDP·QUIC|84.1 GB', '53|UDP·DNS|43.6 GB', '8443|TCP·MGMT|15.8 GB', '51820|UDP·WG|9.73 GB', '80|TCP·HTTP|8.38 GB'];
// (1.18.0) the waiting pictures of graphics: drawn in SVG, moved by CSS (still under prefers-reduced-motion)
const W_RND = (a, b) => a + Math.random() * (b - a);
function waitGfx(kind){
  const svg = (vb, body, ar = 'none') => `<svg class="wgfx wg-${kind}" viewBox="${vb}" preserveAspectRatio="${ar}" aria-hidden="true">${body}</svg>`;
  if (kind === 'line') {     // a time series being drawn over the axes, two lines, a soft area under the first
    const wave = (base, amp) => { let y = base, d = ''; for (let i = 0; i <= 24; i++) { y = Math.max(6, Math.min(36, y + W_RND(-amp, amp))); d += `${i ? 'L' : 'M'}${(i * 100 / 24).toFixed(1)} ${y.toFixed(1)}`; } return d; };
    const a = wave(24, 5), b = wave(30, 3);
    return svg('0 0 100 40', [8, 16, 24, 32].map(y => `<line class="wg-grid" x1="0" x2="100" y1="${y}" y2="${y}"/>`).join('')
      + `<g class="wg-reveal"><path class="wg-area" d="${a} L100 40 L0 40 Z"/><path class="wg-l1" d="${a}"/><path class="wg-l2" d="${b}"/></g><line class="wg-scan" x1="0" x2="0" y1="0" y2="40"/>`);
  }
  if (kind === 'bars') return `<div class="wgfx wg-bars" aria-hidden="true">${Array.from({length:24}, (_, i) => `<i style="--h:${W_RND(.2, .95).toFixed(2)};animation-delay:${(i * .06).toFixed(2)}s"></i>`).join('')}</div>`;
  if (kind === 'heat') return `<div class="wgfx wg-heat" aria-hidden="true">${Array.from({length:7 * 24}, () => `<i style="animation-delay:${W_RND(0, 2.4).toFixed(2)}s;--o:${W_RND(.15, .8).toFixed(2)}"></i>`).join('')}</div>`;
  if (kind === 'map') {      // places lighting up over a faint grid of latitudes
    const pts = [[22, 38], [27, 44], [48, 30], [51, 33], [55, 31], [57, 36], [62, 40], [74, 42], [80, 62], [30, 66], [86, 30], [44, 52]];
    return svg('0 0 100 60', [12, 24, 36, 48].map(y => `<line class="wg-grid" x1="0" x2="100" y1="${y}" y2="${y}"/>`).join('')
      + pts.map(([x, y], i) => `<circle class="wg-dot" cx="${x}" cy="${y}" r="1.2" style="animation-delay:${(i * .23).toFixed(2)}s"/>`).join(''), 'xMidYMid meet');
  }
  if (kind === 'flow') {     // our hosts → services → peers: bands run left to right, column after column
    const col = (x, n) => { const g = 380 / n; return Array.from({length:n}, (_, i) => ({x, y:10 + i * g, h:g * W_RND(.45, .8)})); };
    const L = col(150, 7), M = col(495, 5), R = col(840, 7);
    const band = (a, b, k, d) => { const y0 = a.y + a.h / 2, y1 = b.y + b.h / 2, x0 = a.x + 12, x1 = b.x, mx = (x0 + x1) / 2;
      return `<path class="wg-band" pathLength="1" d="M${x0} ${y0}C${mx} ${y0} ${mx} ${y1} ${x1} ${y1}" style="stroke:${PAL[k % 7]};stroke-width:${W_RND(4, 18).toFixed(0)}px;animation-delay:${d.toFixed(2)}s"/>`; };
    let bands = '';
    L.forEach((a, i) => { bands += band(a, M[i % 5], i % 5, i * .12); if (i < 3) bands += band(a, M[(i + 2) % 5], (i + 2) % 5, .2 + i * .12); });
    R.forEach((b, i) => { bands += band(M[i % 5], b, i % 5, .9 + i * .12); });
    const node = (n, cls) => n.map(p => `<rect class="wg-node ${cls}" x="${p.x}" y="${p.y}" width="12" height="${p.h.toFixed(0)}" rx="3"/>`).join('');
    return svg('0 0 1000 400', bands + node(L, 'int') + node(M, 'svc') + node(R, 'ext'), 'xMidYMid meet');
  }
  if (kind === 'chord') {    // arcs round the circle, chords drawn between them
    const cx = 500, cy = 200, r = 160, P = a => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    let arcs = '', chords = '', a0 = -Math.PI / 2;
    const segs = Array.from({length:12}, (_, i) => { const w = W_RND(.25, .55), s = [a0, a0 + w]; a0 += w + .06; return s; });
    segs.forEach(([s, e], i) => { const [x0, y0] = P(s), [x1, y1] = P(e); arcs += `<path class="wg-arc ${i < 6 ? 'ext' : 'int'}" d="M${x0.toFixed(1)} ${y0.toFixed(1)}A${r} ${r} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}"/>`; });
    // a host (left half) to an owner on the right at a mirrored height: the chord bends through the middle, not straight
    for (let i = 0; i < 9; i++) { const a = segs[6 + i % 6], b = segs[(17 - i - (i > 5 ? 2 : 0)) % 6], [x0, y0] = P((a[0] + a[1]) / 2), [x1, y1] = P((b[0] + b[1]) / 2);
      chords += `<path class="wg-band" pathLength="1" d="M${x0.toFixed(1)} ${y0.toFixed(1)}Q${cx} ${cy} ${x1.toFixed(1)} ${y1.toFixed(1)}" style="stroke:${PAL[i % 5]};stroke-width:${W_RND(4, 14).toFixed(0)}px;animation-delay:${(i * .18).toFixed(2)}s"/>`; }
    return svg('0 0 1000 400', chords + arcs, 'xMidYMid meet');
  }
  return '';
}
function waitFill(el){
  if (el.dataset.w || el.children.length) return;
  el.dataset.w = '1';
  if (RING_IDS.has(el.id)) { el.innerHTML = `<div class="wring" aria-hidden="true"><div class="wr"><b>0%</b></div><div class="wleg">${[0, 1, 2, 3, 4].map(i => `<div><i style="background:${PAL[i]}"></i><span data-s="PROTOCOL"></span><span data-s="00%"></span></div>`).join('')}</div></div>`; return; }
  // (1.18.0) Yegor's rule: the decoding rows are for TABLES only; a chart, a map or a graph waits with a picture of
  // its own kind, named by its box (data-wait = line | bars | heat | map | flow | chord)
  if (el.dataset.wait) { el.innerHTML = waitGfx(el.dataset.wait); return; }
  // a KPI tile: one number; any other box is a table to come (an empty box is low, so its height says nothing)
  if (el.classList.contains('kcard')) { el.innerHTML = `<div class="wdec wone" aria-hidden="true"><span class="wval" data-s="${['128.4 GB', '2 417', '96.1 Mbit/s', '35 812'][Math.floor(Math.random() * 4)]}"></span></div>`; return; }   // a KPI tile: one number
  const hgt = el.getBoundingClientRect().height, n = hgt > 200 ? Math.min(8, Math.floor(hgt / 30)) : 6;
  el.innerHTML = `<div class="wdec" aria-hidden="true"><i class="wscan"></i>${W_ROWS.concat(W_ROWS).slice(0, n).map((r, i) => { const [a, b, c] = r.split('|');
    return `<div class="wrow"><span data-s="${a}"></span><span class="tag" data-s="${b}"></span><span class="vb"><i style="transform:scaleX(${(0.9 - i * 0.12).toFixed(2)})"></i></span><span class="num" data-s="${c}"></span></div>`; }).join('')}</div>`;
}
function waitTick(){
  const boxes = document.querySelectorAll('#view .loading');
  if (!boxes.length && !document.querySelector('#view .wbig')) { clearInterval(WAIT.tick); WAIT.tick = 0; return; }
  if (document.hidden) return;
  const shown = Date.now() - WAIT.since > 400 || !WAIT.n;
  boxes.forEach(el => { waitFill(el); el.classList.toggle('wshow', shown); });
  if (REDUCED.matches) return;
  document.querySelectorAll('#view .loading [data-s]').forEach(x => { x.textContent = wScr(x.dataset.s); });
  document.querySelectorAll('#view .loading .vb i').forEach(x => { if (Math.random() < 0.1) x.style.transform = `scaleX(${(0.15 + Math.random() * 0.8).toFixed(2)})`; });
  const pc = Math.round(100 * waitShare()) + '%'; document.querySelectorAll('#view .wring .wr b').forEach(b => { b.textContent = pc; });
  waitPill();
}
// the big maps: a canvas sketch over the map box until its first answer; stop() takes it away
function waitBig(host, kind, sketch){
  const box = document.createElement('div'); box.className = 'wbig'; box.innerHTML = '<canvas aria-hidden="true"></canvas>'; host.append(box);
  const cv = box.querySelector('canvas'); let ctx = cv.getContext('2d'), W = 0, H = 0, DPR = 1, raf = 0, last = 0, t0 = performance.now(), S = null, alive = true;
  const C2 = {blue:'#4C93FF', down:C.down, up:C.up, int:C.int, ext:C.ext, ink2:'#A9B7D9'};
  const spr = {}; const sprite = col => { if (spr[col]) return spr[col]; const c = document.createElement('canvas'), n = 32; c.width = c.height = n; const g = c.getContext('2d');
    const gr = g.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2); gr.addColorStop(0, '#ffffff'); gr.addColorStop(0.18, col); gr.addColorStop(0.45, col + '55'); gr.addColorStop(1, col + '00');
    g.fillStyle = gr; g.fillRect(0, 0, n, n); return (spr[col] = c); };
  const glow = (x, y, r, col, a) => { ctx.globalAlpha = a; const d = r * 5; ctx.drawImage(sprite(col), x - d / 2, y - d / 2, d, d); };
  const bez = (p0, p1, p2, p3, t) => { const u = 1 - t; return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3; };
  const ease = t => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
  const part = (l, t) => { const mx = (l.x0 + l.x1) / 2, P = [[l.x0, l.y0], [mx, l.y0], [mx, l.y1], [l.x1, l.y1]], L = (a, b) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const p01 = L(P[0], P[1]), p12 = L(P[1], P[2]), p23 = L(P[2], P[3]), p012 = L(p01, p12), p123 = L(p12, p23), e = L(p012, p123);
    ctx.beginPath(); ctx.moveTo(l.x0, l.y0); ctx.bezierCurveTo(p01[0], p01[1], p012[0], p012[1], e[0], e[1]); ctx.stroke(); return e; };
  const along = (pts, t) => { const n = pts.length / 2 - 1, f = Math.min(n - 1e-6, t * n), i = Math.floor(f), u = f - i, x0 = pts[i * 2], y0 = pts[i * 2 + 1], x1 = pts[i * 2 + 2], y1 = pts[i * 2 + 3], mx = (x0 + x1) / 2;
    return [bez(x0, mx, mx, x1, u), bez(y0, y0, y1, y1, u)]; };
  function size(){ const r = box.getBoundingClientRect(); if (!r.width) return; DPR = Math.min(1.5, devicePixelRatio || 1); W = r.width; H = r.height;
    cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR); ctx.setTransform(DPR, 0, 0, DPR, 0, 0); S = sketch.layout(W, H); S.bg = null; S.lines.forEach(l => { l.t0 = 0; l.k = 0; }); S.t0 = performance.now(); }
  const ro = new ResizeObserver(() => { size(); go(); }); ro.observe(box);
  function frame(now){
    raf = 0; if (!alive || !S) return;
    if (now - last >= 32) { last = now;
      const T0 = now / 1000, dt = 1 / 30, P = Math.max(Math.min(1, (now - S.t0) / 9000), waitShare());     // the share read, or a slow clock when the server has no estimate
      let done = 0;
      S.lines.forEach(l => { if (!l.t0 && P >= l.at) l.t0 = T0; l.k = l.t0 ? (REDUCED.matches ? 1 : ease(Math.min(1, (T0 - l.t0) / 0.8))) : 0; if (l.k >= 1) done++; });
      if (!S.bg || S.bgKey !== done) { const c = S.bg || document.createElement('canvas'); c.width = cv.width; c.height = cv.height; const g = c.getContext('2d'); g.setTransform(DPR, 0, 0, DPR, 0, 0);
        const real = ctx; ctx = g; sketch.still(ctx, S, (l) => { ctx.globalAlpha = l.a; part(l, 1); }); ctx = real; S.bg = c; S.bgKey = done; }
      ctx.clearRect(0, 0, W, H); ctx.globalAlpha = 1; ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(S.bg, 0, 0); ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      ctx.lineWidth = 1.4; ctx.lineCap = 'round'; ctx.strokeStyle = C2.blue;
      S.lines.forEach(l => { if (!l.k || l.k >= 1) return; ctx.globalAlpha = l.a + 0.15; const e = part(l, l.k); ctx.globalCompositeOperation = 'lighter'; glow(e[0], e[1], 2.4, C2.blue, 0.9); ctx.globalCompositeOperation = 'source-over'; });
      // packets on finished routes
      const routes = S.routes.filter(r => r.lines.every(l => l.k >= 1));
      ctx.globalCompositeOperation = 'lighter';
      S.pk.forEach(q => { if (!q.r) { if (!routes.length) return; q.r = routes[Math.floor(Math.random() * routes.length)]; q.s = -Math.random() * 0.5; q.up = Math.random() < 0.55; }
        q.s += REDUCED.matches ? 0 : q.v * dt; if (q.s >= 1) { q.r = null; return; } if (q.s < 0) return;
        const pts = q.up ? q.r.pts : q.r.back, [x, y] = along(pts, q.s); glow(x, y, 2.3, q.up ? C2.up : C2.down, 0.95); });
      ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
    }
    if (!REDUCED.matches) go();       // reduced motion: one still picture
  }
  function go(){ if (alive && !raf && !document.hidden) raf = requestAnimationFrame(frame); }
  setTimeout(() => { if (alive) box.classList.add('wshow'); }, 400);
  const vis = () => go(); document.addEventListener('visibilitychange', vis);
  const stop = () => { if (!alive) return; alive = false; ro.disconnect(); document.removeEventListener('visibilitychange', vis); cancelAnimationFrame(raf);
    box.classList.add('wgone'); setTimeout(() => box.remove(), 350); };
  onCleanup(stop);
  return {stop};
}
// Through device: the device and its interfaces are known before the answer; the hosts are dots; lines grow host ->
// interface -> through the device -> interface -> address
function sketchDevice(dev, ifs){
  const named = [...ifs.values()].filter(i => i.role !== 'local').slice(0, 12);
  const wan = named.filter(i => i.role === 'wan'), lan = named.filter(i => i.role !== 'wan');
  const L = (lan.length ? lan : named.slice(0, Math.ceil(named.length / 2))).slice(0, 6), R = (wan.length ? wan : named.slice(L.length)).slice(0, 6);
  const nm = i => i.custom_name || i.name || `if ${i.index}`;
  return {
    layout(W, H){
      const bx = W * 0.36, bw = W * 0.28, by = H * 0.1, bh = H * 0.8;
      const ports = [...(L.length ? L : [{name:'LAN'}]).map((x, k, a) => ({n:nm(x), side:'L', x:bx, y:by + bh * (k + 1) / (a.length + 1)})),
        ...(R.length ? R : [{name:'WAN'}]).map((x, k, a) => ({n:nm(x), side:'R', x:bx + bw, y:by + bh * (k + 1) / (a.length + 1)}))];
      const nl = ports.filter(p => p.side === 'L'), nr = ports.filter(p => p.side === 'R');
      const hosts = (side, list) => Array.from({length:7}, (_, k) => ({x:side === 'L' ? W * 0.06 : W * 0.94, y:H * (0.1 + 0.8 * k / 6), p:list[Math.floor(k / 7 * list.length)]}));
      const hl = hosts('L', nl), hr = hosts('R', nr), lines = [];
      hl.forEach((h, k) => { h.line = {x0:h.x, y0:h.y, x1:h.p.x, y1:h.p.y, a:0.24, at:0.02 + k * 0.04}; lines.push(h.line); });
      const links = []; nl.forEach((a, k) => { const b = nr[k % nr.length]; links.push({a, b}); if (nr.length > 1 && k < 2) links.push({a, b:nr[(k + 1) % nr.length]}); });
      links.forEach((l, k) => { l.line = {x0:l.a.x, y0:l.a.y, x1:l.b.x, y1:l.b.y, a:0.45, at:0.3 + k * 0.05}; lines.push(l.line); });
      hr.forEach((h, k) => { h.line = {x0:h.p.x, y0:h.p.y, x1:h.x, y1:h.y, a:0.24, at:0.55 + k * 0.04}; lines.push(h.line); });
      const routes = [];
      links.forEach(l => hl.filter(h => h.p === l.a).forEach(a => hr.filter(h => h.p === l.b).forEach(b => { const pts = [a.x, a.y, l.a.x, l.a.y, l.b.x, l.b.y, b.x, b.y];
        routes.push({lines:[a.line, l.line, b.line], pts, back:[b.x, b.y, l.b.x, l.b.y, l.a.x, l.a.y, a.x, a.y]}); })));
      return {box:{bx, bw, by, bh}, ports, hosts:[...hl, ...hr], lines, routes, pk:Array.from({length:22}, () => ({r:null, s:0, v:0.18 + Math.random() * 0.14}))};
    },
    still(ctx, S, line){
      const B = S.box;
      ctx.globalAlpha = 0.9; ctx.fillStyle = '#0B1736'; ctx.strokeStyle = 'rgba(130,175,255,.45)'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.roundRect(B.bx, B.by, B.bw, B.bh, 14); ctx.fill(); ctx.stroke();
      ctx.globalAlpha = 0.8; ctx.fillStyle = '#A9B7D9'; ctx.font = '600 12.5px Manrope, sans-serif'; ctx.textAlign = 'center'; ctx.fillText(dev.name, B.bx + B.bw / 2, B.by + 22);
      ctx.lineWidth = 1.4; ctx.lineCap = 'round'; ctx.strokeStyle = '#4C93FF'; S.lines.forEach(l => { if (l.k >= 1) line(l); });
      S.hosts.forEach(h => { ctx.globalAlpha = 0.9; ctx.fillStyle = h.x < B.bx ? C.int : C.ext; ctx.beginPath(); ctx.arc(h.x, h.y, 3.5, 0, 6.2832); ctx.fill(); });
      S.ports.forEach(p => { ctx.globalAlpha = 1; ctx.fillStyle = '#081127'; ctx.strokeStyle = '#4C93FF'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, 6.2832); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#A9B7D9'; ctx.font = '11px "JetBrains Mono", monospace'; ctx.textAlign = p.side === 'L' ? 'left' : 'right'; ctx.fillText(p.n.length > 16 ? p.n.slice(0, 15) + '…' : p.n, p.x + (p.side === 'L' ? 9 : -9), p.y + 18); });
      ctx.globalAlpha = 1; ctx.textAlign = 'left'; ctx.lineCap = 'butt';
    }};
}
// Path analysis: the devices (known before the answer) in columns, the internet on the right; links assemble
function sketchGraph(devs){
  const list = devs.slice(0, 9);
  return {
    layout(W, H){
      const cols = list.length <= 3 ? [list] : [list.slice(0, Math.ceil(list.length / 3)), list.slice(Math.ceil(list.length / 3), Math.ceil(2 * list.length / 3)), list.slice(Math.ceil(2 * list.length / 3))];
      const nodes = [];
      cols.forEach((c, ci) => c.forEach((d, k) => nodes.push({name:d.name, c:ci, x:W * (0.12 + ci * (0.6 / Math.max(1, cols.length - 1 || 1))), y:H * ((k + 1) / (c.length + 1))})));
      const inet = {name:T('Internet'), c:cols.length, x:W * 0.9, y:H / 2, inet:true}; nodes.push(inet);
      const lines = [], routes = [];
      const link = (a, b, at) => { const l = {x0:a.x + (a.inet ? 0 : 50), y0:a.y, x1:b.x - (b.inet ? 30 : 50), y1:b.y, a:0.38, at}; lines.push(l); routes.push({lines:[l], pts:[l.x0, l.y0, l.x1, l.y1], back:[l.x1, l.y1, l.x0, l.y0]}); };
      let k = 0; const n = nodes.length;
      nodes.forEach(a => { const next = nodes.filter(b => b.c === a.c + 1); if (!next.length) return;
        next.forEach((b, j) => { if (j === nodes.indexOf(a) % next.length || Math.random() < 0.35 || b.inet) link(a, b, 0.05 + (k++) * 0.75 / Math.max(1, n * 1.4)); }); });
      if (!lines.length && nodes.length > 1) link(nodes[0], inet, 0.1);
      return {nodes, lines, routes, pk:Array.from({length:24}, () => ({r:null, s:0, v:0.3 + Math.random() * 0.2}))};
    },
    still(ctx, S, line){
      ctx.lineWidth = 1.4; ctx.lineCap = 'round'; ctx.strokeStyle = '#4C93FF'; S.lines.forEach(l => { if (l.k >= 1) line(l); });
      S.nodes.forEach(nd => { ctx.globalAlpha = 0.95; ctx.fillStyle = '#0B1736'; ctx.strokeStyle = nd.inet ? C.ext : '#4C93FF'; ctx.lineWidth = 1.5;
        const w = nd.inet ? 60 : 100, h = nd.inet ? 34 : 30; ctx.beginPath(); ctx.roundRect(nd.x - w / 2, nd.y - h / 2, w, h, nd.inet ? 17 : 8); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#A9B7D9'; ctx.font = '600 11.5px Manrope, sans-serif'; ctx.textAlign = 'center'; const t = nd.name.length > 14 ? nd.name.slice(0, 13) + '…' : nd.name; ctx.fillText(t, nd.x, nd.y + 4); });
      ctx.globalAlpha = 1; ctx.textAlign = 'left'; ctx.lineCap = 'butt';
    }};
}
const errBox = e => `<div class="err">${T('Failed to load: ')}${esc(e.message)}</div>`;
// (1.18.0) «All conversations →» in a panel's header (Overview, Flows): the page with the same period and filters
document.addEventListener('click', e => { if (e.target.closest('[data-to-conv]')) { state.view = 'conversations'; render(); } });
// (2.13.0) the Overview's Sites panel: all sites → the Sites page; a site → the Overview of that site
document.addEventListener('click', e => { if (e.target.closest('[data-to-sites]')) { state.view = 'sites'; render(); return; }
  // (2.14.1, Yegor 16.12: a bare red «54» beside a site said nothing) the site's events: «54 events», a click opens them for that site
  // (review) the number counts the site's events of the period alone: Events opens with that filter alone, so it shows the same number
  const ev = e.target.closest('[data-ovsiteev]'); if (ev) { state.filters = []; putFilter({k:'site', v:ev.dataset.ovsiteev, neg:false}); state.view = 'threats'; render(); return; }
  const b = e.target.closest('[data-ovsite]'); if (b) { state.filters = state.filters.filter(f => f.k !== 'site' && f.k !== 'device'); putFilter({k:'site', v:b.dataset.ovsite, neg:false}); render(); } });
// (2.14.1, review) the Sites panel's rows and their events link by keyboard too (a row is a div: a link inside a button is invalid)
document.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('[data-ovsite], [data-ovsiteev]')) { e.preventDefault(); e.target.click(); } });
function wireFilters(root){
  root.querySelectorAll('[data-f]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); addFilter(b.dataset.f, b.dataset.v, e.shiftKey); }));
  root.querySelectorAll('[data-host]').forEach(tr => tr.addEventListener('click', () => openHost(tr.dataset.host)));
}
// run an async section; ignore results if the user navigated away meanwhile
async function section(id, fn){
  const seq = renderSeq;
  try { const html = await fn(); if (seq === renderSeq && html != null) { const el = fill(id, html); if (el) { el.classList.remove('loading', 'wshow'); delete el.dataset.w; wireFilters(el); } } }
  catch (e) { if (seq === renderSeq) { const el = fill(id, errBox(e)); if (el) el.classList.remove('loading'); } }
}
const convRows = (rows, total) => rows.length ? '<div class="blist">' + rows.map(x => { const max = tot(rows[0]) || 1;
  return `<button class="brow" data-f="dst" data-v="${esc(x.ext_ip)}"><span class="n">${esc(x.name || x.int_ip)}<span class="arr">→</span>${esc(x.ext_ip)}</span><span class="t">${fmtB(tot(x))}</span><span class="p">${pct(tot(x), total)}</span>
    <span class="bar2" style="width:${(100 * tot(x) / max).toFixed(1)}%"><i class="u" style="width:${(100 * x.up / (tot(x) || 1)).toFixed(1)}%"></i><i class="d" style="flex:1"></i></span></button>`; }).join('') + '</div>'
  : `<div class="empty">${T('No traffic under this filter')}</div>`;

// ===================== views =====================
async function kpiCards(){
  const [s, ser] = await Promise.all([api('summary'), api('series')]);
  // trend vs the previous equal period; until enough history exists, say since when data is collected and when the comparison appears
  const since = s.oldest ? (Date.now() / 1000 - s.oldest > 86400 ? dmy(s.oldest) + ' ' : '') + hhmm(s.oldest) : '';
  const ready = s.oldest && !s.custom ? s.oldest + 2 * s.range : 0, readyTxt = ready ? new Date(ready * 1000).toLocaleString(LOC, {day:'numeric', month:'long', hour:'2-digit', minute:'2-digit'}) : '';
  const noPrev = `<span class="tr nodata" style="color:var(--ink3)" title="${T('Comparison with the previous equal period will appear once twice as much data is collected')}${readyTxt ? T(' — approx. ') + readyTxt : ''}">${since ? T('data since ') + since : T('no data')}</span>`;
  const trend = (a, b) => !s.has_prev || !b ? noPrev : `<span class="tr ${a < b ? 'dn' : ''}" title="${T('compared to the previous equal period')}">${a >= b ? '↑' : '↓'} ${Math.abs(100 * (a - b) / b).toFixed(1)}%</span>`;
  const vals = ser.rows.map(r => r[1] + r[2] + r[3]), fl = ser.rows.map(r => r[4]);
  const card = (ic, k, v, tr, sp, col) => `<div class="glass kcard s3"><span class="ico">${icon(ICO[ic], 22)}</span><span class="k">${k}</span><span></span><span class="v">${v}</span>${tr}${sparkSvg(sp, col)}</div>`;
  return card('pulse', T('Total traffic'), fmtB(s.bytes), trend(s.bytes, s.p_bytes), vals, C.down)
    + card('nodes', T('Flows processed'), fmtN(s.flows), trend(s.flows, s.p_flows), fl, C.ext)
    + card('ip', T('Unique IPs'), fmtN(s.ips), trend(s.ips, s.p_ips), fl.map(Math.sqrt), '#4C93FF')
    + card('grid', T('Top service'), esc(s.top_service || '—'), s.top_service ? `<span class="tr" style="color:var(--ink2)">${pct(s.top_service_bytes, s.bytes)}</span>` : '', vals.map(Math.sqrt), C.int);
}
let heroScope = null;
// as many pairs as the river's height holds (a card 40 / 50 px + the gap); the dashboards' graphs use it too
const riverFit = (h, cpt) => Math.max(3, Math.min(20, Math.floor((h - (cpt ? 22 : 30) + (cpt ? 6 : 8)) / (cpt ? 46 : 58))));
function mountHero(){
  if (heroScope) heroScope.dispose();
  heroScope = childScope();
  const g = state.heroMode === 'graph' || isInternal();     // no geography for inside <-> inside traffic
  const live = heroLive();
  // one Live / Period switch for Map, Graph and 3D: live = the last 2 minutes of data, period = the whole range
  const sub = live ? (g ? T('live · 2 min · updating…') : T('live · the last 2 min'))
    : (g ? rangeLabel() : T('the selected period'));
  const heroLegend = (isInternal() ? `<span class="legend mid"><span><i class="bar" style="background:${C.up}"></i>${T('client → server (what it sends)')}</span><span><i class="bar" style="background:${C.down}"></i>${T('server → client (the answer)')}</span></span>`
        : `<span class="legend mid" title="${T('One line per place: its colour is the bigger direction, its width the whole volume')}"><span><i class="bar" style="background:${C.down}"></i>${T('download')}</span><span><i class="bar" style="background:${C.up}"></i>${T('upload')}</span>${g ? '' : `<span><i style="background:${C.int}"></i>${T('inside')}</span><span><i style="background:${C.ext}"></i>${T('outside')}</span>`}</span>`);
  fill('heroSec', `${ph('flow', T('Network traffic'), `<span id="heroLbl" class="tnum">${sub}</span>`,
      (g ? seg('scaleSeg', [['sqrt', T('Compressed'), T('Width ∝ √volume — small flows stand out next to large ones')], ['lin', T('Linear'), T('Width proportional to volume')]], state.scale) : '')
      + seg('heroLiveSeg', [['live', T('Live'), T('The last 2 minutes of data, updated as it arrives'), ICO.pulse], ['period', T('toggle::Period'), T('The whole selected period'), ICO.chart]], live ? 'live' : 'period')
      + (isInternal() ? '' : seg('heroSeg', [['map', T('Map'), '', ICO.globe], ['graph', T('Graph'), '', ICO.flow], ['3d', '3D']], state.heroMode)), false, maxBtn(), heroLegend)}
    <div id="heroBody" class="${g ? 'river' : 'chart hero-h' + (state.heroMode === 'map' ? ' flatmap' : '')}"></div><div id="heroNote" class="heronote" hidden></div><div id="heroOvl"></div>`);
  // (2.13.0, forum #81) the links between your devices' places: a switch in the legend when there are two places or more
  const places = new Set(META.devices.map(d => (siteGeo(d.ip) || []).join(',')).filter(Boolean));
  if (!isInternal() && state.heroMode === 'map' && places.size > 1) {
    const lg = document.querySelector('#heroSec .legend.mid');
    if (lg) { lg.insertAdjacentHTML('beforeend', `<button type="button" class="lnk devlinks${devLinksOn() ? ' on' : ''}" id="devLinksBtn" aria-pressed="${devLinksOn()}" title="${T('Lines between the places of your devices, as Path analysis finds them: width = traffic, colour = state')}"><i class="bar" style="background:${C.int}"></i>${T('links of your devices')}</button>`);
      document.getElementById('devLinksBtn').onclick = e => { e.stopPropagation(); try { localStorage.setItem('ft-devlinks', devLinksOn() ? '0' : '1'); } catch (er) {} mountHero(); }; }
  }
  lockLive('heroLiveSeg'); maxMark(); heroScope.run(() => fitHead(document.getElementById('heroSec')));
  wireSeg('heroSeg', m => { if (m === state.heroMode) return; state.heroMode = m; mountHero(); });
  wireSeg('heroLiveSeg', m => { const l = m === 'live'; if (l === !!state.heroLive) return; state.heroLive = l; mountHero(); });
  wireSeg('scaleSeg', m => { state.scale = m; setPressed('scaleSeg', m); RIVERS.forEach(k => k()); });
  const hb = document.getElementById('heroBody'), myScope = heroScope;
  heroScope.run(() => {
    if (g) createRiver(hb, {compact:true, refreshMs:live ? 10000 : 0, fetchData:top => api('river', {top, live:live ? 1 : 0, win:120, metric:state.metric}),
      fitTop:riverFit,     // a card 40 / 50 px + the gap
      onData:() => fill('heroLbl', live ? `${T('live · 2 min · updated {time}', {time: hms(Math.floor(Date.now() / 1000))})}${scaleNote()}` : rangeLabel() + scaleNote())});
  });
  if (!g) {
    // an empty map or globe says so, like the graph: nothing under this filter in the window
    const note = geo => { const n = document.getElementById('heroNote'); if (!n || heroScope !== myScope) return; n.hidden = !!geo.rows.length;
      n.textContent = geo.live ? T('No traffic with a location under this filter in the last {min} min — “Period” shows the whole range', {min: Math.round(geo.window / 60)})
        : T('No traffic with a location under this filter for the selected period'); };
    const load = () => api('geo', {live:live ? 1 : 0, win:120});
    load().then(geo => { if (!hb.isConnected || heroScope !== myScope) return; note(geo);
      myScope.run(() => { const update = state.heroMode === 'map' ? flatMap(hb, geo, null, live) : globe(hb, geo);
        if (live && update) every(15000, () => load().then(d => { if (heroScope === myScope) { note(d); update(d); } }).catch(() => {})); }); }).catch(e => fill('heroBody', errBox(e)));
    section('heroOvl', async () => {
      const [h, d, s] = await Promise.all([api('top', {dim:'int_ip', limit:5}), api('top', {dim:'ext_ip', limit:1}), api('top', {dim:'service', limit:5})]);   // the same requests as the top lists beside it
      if (heroScope !== myScope) return null;
      const a = h.rows[0], b = d.rows[0], c = s.rows[0];
      // (2.12.2, forum #78) an address is never cut to «10.88.102.…»: its card keeps its width (the cards wrap instead)
      // an address is shown whole; a very long one (IPv6 over 28 characters) drops its city and bytes, which stay in the
      // card's tooltip, so the service next to it keeps its name (2.12.5, forum #100)
      const whole = x => /^[\d.]+$|^[\da-f:.]+$/i.test(x || '') ? ` class="whole${x.length > 28 ? ' long' : ''}"` : '';
      return `<div class="overlay"><div class="ovl">
        <div${whole(a && (a.name || a.k))}><span class="ico">${icon(ICO.users, 15)}</span><span>${T('Top source')}</span><b title="${esc(a ? a.name || a.k : '—')}">${esc(a ? a.name || a.k : '—')}</b><small>${a ? fmtB(tot(a)) : ''}</small></div>
        <div${whole(b && b.k)}><span class="ico">${icon(ICO.globe, 15)}</span><span>${T('Top destination')}</span><b title="${esc(b ? [b.k, b.city, fmtB(tot(b))].filter(Boolean).join(' · ') : '—')}">${esc(b ? b.k : '—')}</b><small>${b ? [b.city, fmtB(tot(b))].filter(Boolean).join(' · ') : ''}</small></div>
        <div><span class="ico">${icon(ICO.grid, 15)}</span><span>${T('Top service')}</span><b title="${esc(c ? dv(c.k) : '—')}">${esc(c ? dv(c.k) : '—')}</b><small>${c ? pct(tot(c), s.total) : ''}</small></div></div>
        ${!live ? '' : `<div class="livebadge" title="${T('new connections')}"><b>${T('Live')}</b></div>`}</div>`;
    });
  }
}
// (2.11.0, forum #60) the Overview's five panels are chosen: a click on a panel's title offers what it can show
// (a NOC screen wanted Countries instead of Top hosts — traffic to a country it does not expect). The choice is kept
// with the account (prefs.overview_panels) and in the address (ov=…), so a link for a wall screen carries it whoever
// signs in there; a kind already shown in another panel changes places with it
const OV_DEFAULT = ['services', 'hosts', 'trend', 'conv', 'recent'];
const OV_KINDS = () => ({
  services:{ic:'pie', t:T('Top services'), sub:T('by traffic volume'), box:'svcBox'},
  hosts:{ic:'users', t:T('Top hosts'), sub:T('inside addresses'), box:'hostBox'},
  countries:{ic:'globe', t:T('Countries'), sub:T('by destination address'), box:'ccBox'},
  asn:{ic:'nodes', t:T('Autonomous systems'), sub:T('who actually serves the traffic'), box:'asBox'},
  conv:{ic:'conv', t:T('Top conversations'), sub:isInternal() ? T('client → server') : T('inside → outside address'), box:'convBox', right:`<button class="lnk" data-to-conv>${T('All conversations →')}</button>`},
  recent:{ic:'list', t:T('Recent flows'), sub:T('new network activity'), box:'recentBox', right:`<button class="lnk" id="toFlows">${T('All')}</button>`},
  trend:{ic:'chart', t:T('Traffic trend'), sub:rangeLabel(), box:'cTrend', chart:true},
  // (2.13.0) with sites you made: each site on air or silent, its traffic and events (a NOC wall)
  ...((META.sites || []).some(x => x.id !== 'default') ? {sites:{ic:SITE_ICON, t:T('Sites'), sub:T('on air, traffic and events'), box:'siteBox', right:`<button class="lnk" data-to-sites>${T('All sites →')}</button>`}} : {})});
const ovOk = a => Array.isArray(a) && a.length === OV_DEFAULT.length && new Set(a).size === a.length && a.every(k => k in OV_KINDS());
function ovSlots(){ if (ovOk(state.ovPanels)) return state.ovPanels.slice();
  const p = ((ME && ME.prefs) || {}).overview_panels, a = p ? String(p).split(',') : null; return ovOk(a) ? a : OV_DEFAULT.slice(); }
const CARET = 'M5 7l4 4 4-4';
function ovMenu(btn){
  document.querySelectorAll('.ovmenu').forEach(m => m.remove());
  const i = +btn.dataset.ovslot, sl = ovSlots(), K = OV_KINDS(), r = btn.getBoundingClientRect();
  const m = document.createElement('div'); m.className = 'ovmenu glass'; m.setAttribute('role', 'menu');
  m.innerHTML = `<p class="nat">${T('Show in this panel')}</p>` + Object.entries(K).map(([k, d]) => { const at = sl.indexOf(k);
      return `<button type="button" role="menuitemradio" aria-checked="${at === i}" data-ovk="${k}">${icon(ICO[d.ic] || d.ic, 15)}<span>${esc(d.t)}</span>${at === i ? `<b>${T('shown')}</b>` : at >= 0 ? `<em>${T('swaps places')}</em>` : ''}</button>`; }).join('')
    + (sl.join() !== OV_DEFAULT.join() ? `<button type="button" class="ovreset" data-ovk="">${T('The usual panels')}</button>` : '');
  document.body.appendChild(m);
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + 'px'; m.style.top = Math.min(r.bottom + 6, innerHeight - m.offsetHeight - 8) + 'px';
  const close = () => { m.remove(); document.removeEventListener('pointerdown', out, true); document.removeEventListener('keydown', key); };
  const out = e => { if (!m.contains(e.target) && e.target !== btn) close(); }, key = e => { if (e.key === 'Escape') { close(); btn.focus(); } };
  document.addEventListener('pointerdown', out, true); document.addEventListener('keydown', key);
  (m.querySelector('[aria-checked="true"]') || m.querySelector('button')).focus();
  m.onclick = async e => { const b = e.target.closest('[data-ovk]'); if (!b) return; close();
    const k = b.dataset.ovk, next = k ? sl.slice() : OV_DEFAULT.slice();
    if (k) { const at = next.indexOf(k); if (at === i) return; if (at >= 0) next[at] = next[i]; next[i] = k; }
    state.ovPanels = next; render();
    try { ME = await apiPost('me/prefs', {prefs:{overview_panels:next.join(',')}}); } catch (err) {} };     // kept for the next visit; a failure keeps it for this page
}
document.addEventListener('click', e => { const b = e.target.closest('[data-ovslot]'); if (b) ovMenu(b); });
// (2.14.0) the Overview's panels as builders of their own: the dashboards draw the same widgets from them
function svcHtml(t, donutId){
    const rest = t.total - t.rows.reduce((s, r) => s + tot(r), 0);
    const rows = [...t.rows, ...(rest > 0 ? [{k:T('Others'), up:rest, dn:0}] : [])];
    setTimeout(() => { const el = document.getElementById(donutId); if (el) donut(el, rows, k => k === T('Others') ? C.other : keyColor(k), [fmtB(t.total), T('total traffic')]); });
    return `<div class="donut-wrap"><div class="chart donut" id="${donutId}"></div><div class="dl">${rows.map(r => `<i class="idot" style="background:${r.k === T('Others') ? C.other : keyColor(r.k)}"></i>${r.k === T('Others') ? `<span>${T('Others')}</span>` : `<button class="link" data-f="service" data-v="${esc(r.k)}">${esc(r.k)}</button>`}<span class="p">${pct(tot(r), t.total)}</span><span class="t">${fmtB(tot(r))}</span>`).join('')}</div></div>`;
}
function hostTable(t){
    return `<div class="tw"><table class="compact"><thead><tr><th>#</th><th>${T('Host')}</th><th class="num">${T('Traffic')}</th><th class="num">%</th><th></th></tr></thead><tbody>${t.rows.map((r, i) => `<tr class="click" data-host="${esc(r.k)}"><td class="mono">${i + 1}</td><td><div class="two-line"><b class="mono">${esc(r.name || r.k)}</b>${r.name ? `<span class="nat">${esc(r.k)}</span>` : ''}</div></td><td class="num mono">${fmtB(tot(r))}</td><td class="num mono">${pct(tot(r), t.total)}</td><td class="chev">›</td></tr>`).join('')}</tbody></table></div>`;
}
function asTable(t){
    return `<div class="tw"><table class="compact"><thead><tr><th>${T('Autonomous system')}</th><th class="num">${T('Traffic')}</th><th class="num">%</th></tr></thead><tbody>${t.rows.map(r => `<tr><td><div class="two-line">${r.k !== '0' ? `<button class="link ipl" data-f="asn" data-v="${esc(r.k)}">${esc(r.as_org || 'AS' + r.k)}</button><span class="nat">AS${esc(r.k)}${asCountries(r) ? ' · ' + asCountries(r) : ''}</span>` : `<b>${T('local addresses')}</b>`}</div></td><td class="num mono">${fmtB(tot(r))}</td><td class="num mono">${pct(tot(r), t.total)}</td></tr>`).join('')}</tbody></table></div>`;
}
function recentTable(t){ return `<div class="tw"><table class="compact"><thead><tr><th>${T('Time')}</th><th>${isInternal() ? T('Client → server · service') : T('Inside → outside · service')}</th><th class="num">${T('Volume')}</th></tr></thead><tbody>${t.rows.map(f => `<tr><td class="mono">${hms(f.t)}</td><td><div class="two-line"><span class="ipl">${esc(f.name || f.int_ip)} <span class="${isBack(f) ? 'd' : 'u'}">${isBack(f) ? '←' : '→'}</span> ${esc(f.ext_ip)}</span><span class="nat">${esc(dv(f.service))}${f.l7 ? ' · ' + esc(f.l7) : ''}</span></div></td><td class="num mono">${fmtB(f.bytes)}</td></tr>`).join('') || `<tr><td colspan="4"><div class="empty">${T('No records')}</div></td></tr>`}</tbody></table></div>`;
}
function sitesList(d, n){
    const sites = d.sites.filter(x => !x.default || x.devices.length).sort((a, b) => (+!!(b.devices.length && !b.online) - +!!(a.devices.length && !a.online)) || (b.up + b.down - a.up - a.down));
    const anyOn = sites.some(x => x.online > 0);        // nothing sends at all: the collector's matter (the banner), no site is «silent»
    const big = Math.max(1, ...sites.map(x => x.up + x.down)), dot = x => x.kind === 'nets' ? (x.quiet ? 'warn' : 'virt') : !x.devices.length || !anyOn ? 'off' : x.online === x.devices.length ? 'ok' : x.online ? 'warn' : 'crit';
    // (2.14.0, #23) a site by networks: its last traffic (it sends no flows, nothing is «on air»)
    const state = x => x.kind === 'nets' ? (x.quiet ? `<span style="color:${AMBER}">${T('quiet')}</span>` : x.last_how === 'unknown' ? T('last traffic unknown: detection is off') : x.last_how === 'pending' ? T('looking for its traffic…') : x.last_how === 'error' ? T('its traffic could not be read — see the collector log') : x.last ? (x.last_how === 'hour' ? T('traffic in the hour to {t}', {t:agoAt(x.last)}) : T('traffic {t}', {t:agoAt(x.last)})) : T('no traffic in a day'))
      : anyOn && x.devices.length && !x.online ? `<span style="color:${AMBER}">${T('silent')}</span>` : T('{on} of {n} on air', {on:x.online, n:x.devices.length});
    return `<div class="blist ovsites">${sites.slice(0, n).map(x => `<div role="button" tabindex="0" class="brow" data-ovsite="${esc(x.name)}"><span class="n"><span class="sdot ${dot(x)}"></span>${esc(x.name)}${x.events ? ` <span class="pill ${x.events_crit ? 'crit' : x.events_warn ? 'warn' : 'info'}" data-ovsiteev="${esc(x.name)}" role="link" tabindex="0" title="${T('Security events of its devices in the period.')}">${Tn(x.events, '{n} event', '{n} events')}</span>` : ''}</span>
      <span class="t"><span class="d">↓ ${fmtB(x.down)}</span> <span class="u">↑ ${fmtB(x.up)}</span></span><span class="p">${state(x)}</span>
      <span class="bar2" style="width:${(100 * (x.up + x.down) / big).toFixed(1)}%"><i class="d" style="width:${(100 * x.down / Math.max(1, x.up + x.down)).toFixed(1)}%"></i><i class="u" style="flex:1"></i></span></div>`).join('')}</div>`;
}
function vOverview(){
  // (2.14.0, Yegor 14.12) a user who changed the Overview sees it as their board (until «Restore the standard Overview»)
  if (bdOv()) { vBoards(); return; }
  const v = document.getElementById('view'), K = OV_KINDS(), sl = ovSlots();
  const pan = (k, i, cls = '') => { const d = K[k];
    const title = KIOSK.on ? d.t : `<button type="button" class="ovpick" data-ovslot="${i}" aria-haspopup="menu" title="${T('Choose what this panel shows')}">${d.t}${icon(CARET, 14)}</button>`;
    return `<section class="glass panel${cls}">${ph(d.ic, title, d.sub, d.right || '', false, maxBtn())}${d.chart ? `<div class="chart" id="${d.box}"></div>` : `<div id="${d.box}" class="loading"></div>`}</section>`; };
  // (2.14.0, Yegor 14.12) the Overview is the main board: the same page as ever, with a thin row of the boards above it
  const tabs = KIOSK.on ? '' : `<div class="bdtop ovtabs" style="grid-column:span 12"><div class="bdtabs" role="tablist"><button role="tab" aria-selected="true">${T('Overview')}</button>${bdMine().map(x => `<button role="tab" aria-selected="false" data-bd="${esc(x.id)}">${esc(x.name)}</button>`).join('')}
      <button class="bdadd" id="bdNew">+ ${T('New board')}</button></div><span class="sp"></span><button class="btn" id="bdOvEdit">${T('Change board')}</button></div>`;
  v.innerHTML = `<div class="grid">${tabs}<div id="kpis" class="s12 grid" style="grid-column:span 12"><div class="glass kcard s3 loading"></div><div class="glass kcard s3 loading"></div><div class="glass kcard s3 loading"></div><div class="glass kcard s3 loading"></div></div>
    <section class="glass panel s8 hero" id="heroSec"></section>
    <div class="col s4">${pan(sl[0], 0)}${pan(sl[1], 1)}</div>${pan(sl[2], 2, ' s4')}${pan(sl[3], 3, ' s4')}${pan(sl[4], 4, ' s4')}</div>`;
  const tf = document.getElementById('toFlows'); if (tf) tf.onclick = () => { state.view = 'flows'; render(); };
  v.querySelectorAll('.ovtabs [data-bd]').forEach(x => x.onclick = () => { state.view = 'boards'; state.board = x.dataset.bd; state.boardEdit = false; render(); });
  const nb = document.getElementById('bdNew'); if (nb) nb.onclick = async () => { if (await bdLoad()) bdNewBoard('std'); };
  // changing the Overview: it becomes the user's own board of the same widgets (the panels chosen here included)
  const oe = document.getElementById('bdOvEdit'); if (oe) oe.onclick = async () => { if (!await bdLoad()) return;
    if (bdList().length >= 20) { bdNote(T('At most 20 boards: delete one first.'), 'bad'); return; }
    if (await bdStore([...bdList(), {id:bdId(), name:T('Overview'), ov:true, items:ovBoardItems()}])) { state.boardEdit = true; render(); } };
  section('kpis', kpiCards);
  mountHero();
  // (1.8.9) full screen: the lists show more rows (a panel's _reload loads it again when it opens or closes)
  const big = id => { const el = document.getElementById(id); return !!(el && el.closest('section.is-max')); };
  // (2.12.0, forum #63 #64) a list opened full screen fills the screen's height: enough rows are asked for (fitLimit,
  // from the box's height) and the ones that do not fit are dropped after drawing (fitRows) — no scroll bar, no empty half
  const lim = (id, n) => fitLimit(id) || n;
  const loaders = {
  svcBox:() => section('svcBox', async () => svcHtml(await api('top', {dim:'service', limit:big('svcBox') ? 12 : 5}), 'cDonut')),
  hostBox:() => section('hostBox', async () => hostTable(await api('top', {dim:'int_ip', limit:lim('hostBox', 5)}))),
  convBox:() => section('convBox', async () => { const t = await api('top', {dim:'conv', limit:lim('convBox', 5)}); return convRows(t.rows, t.total); }),
  ccBox:() => section('ccBox', async () => ccList(await api('top', {dim:'country', limit:lim('ccBox', 5)}))),       // (2.11.0)
  asBox:() => section('asBox', async () => asTable(await api('top', {dim:'asn', limit:lim('asBox', 5)}))),
  siteBox:() => section('siteBox', async () => sitesList(await apiFetch(`api/sites/summary?${new URLSearchParams({...periodParams(), t:state.traffic, f:JSON.stringify(state.filters)})}`), lim('siteBox', 6))),
  cTrend:() => api('series').then(s => { const el = document.getElementById('cTrend'); if (el) trendChart(el, s); }).catch(e => fill('cTrend', errBox(e))),
  recentBox:() => section('recentBox', async () => recentTable(await api('flows', {limit:lim('recentBox', 7)})))
  };
  // (2.11.0) only the chosen panels are on the page
  Object.keys(loaders).forEach(id => { if (!document.getElementById(id)) delete loaders[id]; });
  Object.keys(loaders).forEach(id => { const f = loaders[id]; if (id !== 'cTrend') loaders[id] = () => Promise.resolve(f()).then(() => fitRows(document.getElementById(id))); });
  Object.values(loaders).forEach(f => f());
  Object.entries(loaders).forEach(([id, f]) => { const sec = document.getElementById(id).closest('section'); if (sec && id !== 'cTrend') sec._reload = f; });
  // (2.7.1, issue #10) the cards, the trend and the lists move on with the time as the map does: quietly (the new answer
  // replaces the old one, no waiting picture) once a minute, every 5 minutes over a 7- or 30-day range; paused while the
  // tab is hidden (every); a custom period is fixed and stays as it is
  if (!isCustom()) every(rangeSecs() <= 86400 ? 60000 : 300000, () => { section('kpis', kpiCards); Object.values(loaders).forEach(f => f()); });
}

// filters that describe a river selection (a host, an outside address, or a conversation band); none for «Others»
function selFilters(sel){
  if (!sel) return [];
  const isOther = k => k === '__other', out = [];
  if (sel.type === 'band') { if (!isOther(sel.l)) out.push({k:'ip', v:sel.l}); if (!isOther(sel.r)) out.push({k:'dst', v:sel.r}); }
  else if (!isOther(sel.k)) out.push({k:sel.side === 'L' ? 'ip' : 'dst', v:sel.k});
  return out;
}
async function inspectorHtml(sel){
  if (!sel) return `<p class="note" style="margin:0">${T('Hover a ribbon or node to see the volume. A click highlights its links and shows the details here; Shift+click on a node adds it to the filters.')}</p>`;
  const extra = selFilters(sel);
  let title, subtitle = '';
  const isOther = k => k === '__other';
  if (sel.type === 'band') { title = `${isOther(sel.l) ? T('Others') : sel.l} ⇄ ${isOther(sel.r) ? T('Others') : sel.r}`; subtitle = T('conversation'); }
  else if (sel.side === 'L') title = isOther(sel.k) ? T('Other inside') : sel.k;
  else title = isOther(sel.k) ? T('Other outside') : sel.k;
  if (!extra.length) return `<div class="insp"><div class="who"><b>${esc(title)}</b></div><p class="note" style="margin:0">${T('A collapsed group — pick a specific address.')}</p></div>`;
  const [s, svc, l7, ext] = await Promise.all([api('summary', {}, extra), api('top', {dim:'service', limit:4}, extra), api('top', {dim:'l7', limit:4}, extra), api('top', {dim:'ext_ip', limit:1}, extra)]);
  const e0 = ext.rows[0];
  if (sel.type !== 'band' && sel.side === 'R' && e0) subtitle = [e0.as_org && `AS${e0.asn} ${e0.as_org}`, [e0.city, ccName(e0.country)].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
  return `<div class="insp"><div class="who"><b>${esc(title)}</b><span>${esc(subtitle)}</span></div>
    <div class="dk"><div><span>↑ upload</span><b class="u">${fmtB(s.up)}</b></div><div><span>↓ download</span><b class="d">${fmtB(s.down)}</b></div><div><span>flows</span><b>${fmtN(s.flows)}</b></div></div>
    <div><h4 style="margin:0 0 6px;font-size:12.5px;color:var(--ink2)">${T('Services')}</h4><div class="tagrow">${svc.rows.map(g => `<span class="tag">${esc(dv(g.k))} · ${fmtB(tot(g))}</span>`).join('') || '—'}</div></div>
    <div><h4 style="margin:0 0 6px;font-size:12.5px;color:var(--ink2)">${T('Protocols')}</h4><div class="tagrow">${l7.rows.map(g => `<span class="tag mono">${esc(dv(g.k))}</span>`).join('') || '—'}</div></div>
    <div class="chart" id="cInsp" style="height:120px" data-extra="${esc(JSON.stringify(extra))}"></div></div>`;
}
function vFlows(){
  const v = document.getElementById('view');
  v.innerHTML = `<div class="grid">
    <section class="glass panel s9" id="flowRiverSec">${ph('flow', isInternal() ? T('Exchange between inside addresses') : T('Exchange between inside and outside addresses'), isInternal() ? T('who connects to whom: clients on the left, the servers they connect to on the right · colour = direction · width = volume (the compressed scale shows small flows too) · the biggest on each side, the rest in «Others»') : T('Colour = direction · width = volume (the compressed scale shows small flows too) · the biggest on each side, the rest in «Others»'),
      seg('metricSeg', [['bytes', T('Bytes')], ['packets', T('Packets')], ['flows', 'Flows']], state.metric) + seg('scaleSeg', [['sqrt', T('Compressed'), T('Width ∝ √volume — small flows stay visible next to big ones')], ['lin', T('Linear'), T('Width proportional to volume')]], state.scale) + seg('liveSeg', [['live', T('Live')], ['period', T('toggle::Period')]], flowLive() ? 'live' : 'period'), true, maxBtn())}
      <div class="legend" style="margin:-6px 0 10px">${isInternal() ? `<span><i class="bar" style="background:${C.up}"></i>${T('client → server (what it sends)')}</span><span><i class="bar" style="background:${C.down}"></i>${T('server → client (the answer)')}</span><span><i style="background:${C.int}"></i>${T('inside address')}</span>` : `<span><i class="bar" style="background:${C.down}"></i>${T('download (outside → inside)')}</span><span><i class="bar" style="background:${C.up}"></i>${T('upload (inside → outside)')}</span><span><i style="background:${C.int}"></i>${T('inside address')}</span><span><i style="background:${C.ext}"></i>${T('outside address')}</span>`}<span id="winLbl" class="mono" style="margin-left:auto"></span></div>
      <div class="river big" id="river"></div></section>
    <div class="col s3" id="flowSide">
      <section class="glass panel kcard" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO.pulse, 22)}</span><span class="k">${T('Total traffic')}</span><span class="v" id="kTot">—</span></section>
      <section class="glass panel kcard" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO.nodes, 22)}</span><span class="k">${T('Flow records')}</span><span class="v" id="kFl">—</span></section>
      <section class="glass panel">${ph('search', T('Inspector'), T('details of the selection'))}<div id="insp"></div></section>
      <section class="glass panel" id="ingSec">${ph('pulse', T('Ingest'), T('records/s from the devices'), '', false, maxBtn())}<div class="chart ing loading" id="cIng" data-wait="line"></div><div class="note" id="ingNote"></div></section>
    </div>
    <section class="glass panel s4">${ph('chart', T('Traffic volume'), 'download / upload')}<div class="chart" id="cVol"></div></section>
    <section class="glass panel s4">${ph('conv', T('Top conversations'), T('with the service'), `<button class="lnk" data-to-conv>${T('All conversations →')}</button>`)}<div id="convBox" class="loading"></div></section>
    <section class="glass panel s4">${ph('pie', T('Protocols'), T('L7 by port'))}<div id="protoBox" class="loading"></div></section>
    <section class="glass panel s12">${ph('list', T('Flow records'), T('raw records, one per session direction · click to expand'))}<div id="recBox" class="loading"></div></section></div>`;
  const showInsp = async sel => {
    const seq = renderSeq; let html; try { html = await inspectorHtml(sel); } catch (e) { html = errBox(e); }
    if (seq !== renderSeq) return; fill('insp', html);
    const el = document.getElementById('cInsp');
    if (el) api('series', {}, JSON.parse(el.dataset.extra)).then(s => { if (el.isConnected) trendChart(el, s, true); });
  };
  showInsp(state.sel);
  // a click on the river highlights the links and shows the details; Shift+click on a node adds a filter (createRiver)
  const onRiverSelect = sel => showInsp(sel);
  let riverScope = null;
  const winLbl = d => { const el = document.getElementById('winLbl'); if (el) el.textContent = (d.live && d.window_end ? T('2-min window to {end} · updated {time}', {end: hms(d.window_end), time: hms(Math.floor(Date.now() / 1000))}) : rangeLabel()) + scaleNote(); };
  let lastData = null;
  const mountRiver = () => {
    if (riverScope) riverScope.dispose();
    riverScope = childScope();
    riverScope.run(() => createRiver(document.getElementById('river'), {compact:false, refreshMs:flowLive() ? 10000 : isCustom() ? 0 : periodMs(), onSelect:onRiverSelect,
      // (2.0.0 build 4) the river grows with its row (a tall Inspector): as many pairs as fit, never fewer than the old 10
      fitTop:(h, cpt) => Math.max(10, Math.min(20, Math.floor((h - (cpt ? 22 : 30) + (cpt ? 6 : 8)) / (cpt ? 46 : 58)))),
      fetchData:top => api('river', {top:top || 10, live:flowLive() ? 1 : 0, win:120, metric:state.metric}), onData:d => { lastData = d; winLbl(d); }}));
  };
  mountRiver();
  wireSeg('scaleSeg', m => { state.scale = m; setPressed('scaleSeg', m); RIVERS.forEach(k => k()); if (lastData) winLbl(lastData); });
  wireSeg('metricSeg', m => { if (m === state.metric) return; state.metric = m; setPressed('metricSeg', m); mountRiver(); });
  lockLive('liveSeg');
  wireSeg('liveSeg', m => { const live = m === 'live'; if (live === state.flowLive) return; state.flowLive = live; setPressed('liveSeg', m); mountRiver(); });
  const heads = () => { api('summary').then(s => { fill('kTot', fmtB(s.bytes)); fill('kFl', fmtN(s.flows)); }).catch(() => {});
    api('series').then(s => { const el = document.getElementById('cVol'); if (el) trendChart(el, s); }).catch(e => fill('cVol', errBox(e))); };
  heads();
  const ingest = () => api('ingest').then(d => { const el = document.getElementById('cIng'); if (!el) return; el.classList.remove('loading'); delete el.dataset.wait;
    const c = echarts.getInstanceByDom(el); if (c) c.dispose(); ingestChart(el, d);
    const n = d.drops.reduce((a, x) => a + x[1], 0), top = Math.max(0, ...d.peak.map(x => x[1]));
    fill('ingNote', (top ? T('dashed: the busiest minute (top {n} rec/s) · drag to zoom', {n: top < 10 ? (Math.round(top * 10) / 10).toLocaleString(LOC) : fmtN(top)}) : T('No records from the devices in this period'))
      + (d.limit ? ' · ' + T('license limit {n}/s', {n: fmtN(d.limit)}) : '') + (n ? ` · <span style="color:${RED}">${T('{n} records over the limit not stored', {n: fmtN(n)})}</span>` : '')); })
    .catch(e => fill('cIng', errBox(e)));
  ingest(); if (!isCustom()) every(60000, ingest);
  document.getElementById('convBox').addEventListener('click', e => { const tr = e.target.closest('tr[data-conv]'); if (!tr) return;
    const [ip, dst] = tr.dataset.conv.split('|'); putFilter({k:'ip', v:ip, neg:false}); putFilter({k:'dst', v:dst, neg:false}); state.sel = null; render(); });
  const lists = () => {
    section('convBox', async () => { const t = await api('top', {dim:'conv', limit:6});
      return `<div class="tw"><table class="compact"><thead><tr><th>${isInternal() ? T('Client') : T('col::Inside')}</th><th>${isInternal() ? T('Server') : T('Outside')}</th><th>${T('Service')}</th><th class="num">${T('Volume')}</th></tr></thead><tbody>${t.rows.map(x => `<tr class="click" data-conv="${esc(x.int_ip)}|${esc(x.ext_ip)}" title="${T('Filter by this conversation')}"><td class="ipl">${esc(x.name || x.int_ip)}</td><td class="ipl">${esc(x.ext_ip)}</td><td>${svcBadge(x.service)}</td><td class="num mono">${isInternal() ? `<div class="two-line"><b>${fmtB(tot(x))}</b><span class="nat"><span class="u" title="${T('the client sent')}">↑ ${fmtB(x.up)}</span> <span class="d" title="${T('the server answered')}">↓ ${fmtB(x.dn)}</span></span></div>` : fmtB(tot(x))}</td></tr>`).join('')}</tbody></table></div>`; });
    section('protoBox', async () => { const t = await api('top', {dim:'l7', limit:6});
      setTimeout(() => { const el = document.getElementById('cProto'); if (el) donut(el, t.rows, k => PAL[t.rows.findIndex(r => r.k === k) % PAL.length], [String(t.rows.length), T('protocols')]); });
      return `<div class="donut-wrap"><div class="chart donut" id="cProto"></div><div class="dl">${t.rows.map((r, i) => `<i class="idot" style="background:${PAL[i]}"></i><button class="link" data-f="l7" data-v="${esc(r.k)}">${esc(dv(r.k))}</button><span class="p">${pct(tot(r), t.total)}</span><span class="t">${fmtB(tot(r))}</span>`).join('')}</div></div>`; });
    section('recBox', async () => { const t = await api('flows', {limit:60}); window.__recs = t.rows; return recTable(t.rows); });
  };
  lists();
  pageEvery(() => { heads(); lists(); });     // (2.12.1, #16) ingest has its own minute
}
// ===================== device map: hosts -> ports (dots on the device contour) -> lines inside -> ports -> hosts =====================
// Inside interfaces are dots on the left edge of the box, WAN interfaces dots on the right edge, the device
// itself is the core. Inside the box every path is a line whose width follows its volume: LAN -> internet
// crosses the box, LAN <-> LAN turns round in an arc and goes back to the left edge, traffic for the device
// itself ends in the core. Hosts sit outside the box, joined to the dot of their interface.
function createDevMap(host, opts){
  host.innerHTML = '<canvas></canvas><div class="rtip" hidden></div>';
  const cv = host.querySelector('canvas'), tip = host.querySelector('.rtip'), ctx = cv.getContext('2d');
  let W = 0, H = 0, dpr = 1, data = null, hover = null, shapes = [];
  const {ifs, dev} = opts;
  const roleOf = i => (ifs.get(i) || {}).role || (i === dev.config.local_if || (dev.config.local_if == null && i === 0) ? 'local' : 'lan');
  const nameOf = i => { const x = ifs.get(i); return x ? (x.custom_name || x.name) : (i === 0 ? 'local' : `if ${i}`); };
  const addrOf = i => { const x = ifs.get(i); return x ? (ifAddrs(x)[0] || '') : ''; };
  const fmtV = v => state.metric === 'bytes' ? fmtB(v) : fmtN(v);
  async function load(){ try { data = await opts.fetchData(); if (opts.onData) opts.onData(data); draw(); } catch (e) { host.innerHTML = errBox(e); } }
  function size(){ const r = host.getBoundingClientRect(); W = r.width; H = r.height; dpr = Math.min(2, devicePixelRatio || 1); cv.width = W * dpr; cv.height = H * dpr; draw(); }
  const ro = new ResizeObserver(size); ro.observe(host); onCleanup(() => ro.disconnect());
  load(); if (opts.refreshMs) every(opts.refreshMs, load);
  const rr = (x, y, w, h, r) => { const p = new Path2D(); p.moveTo(x + r, y); p.arcTo(x + w, y, x + w, y + h, r); p.arcTo(x + w, y + h, x, y + h, r); p.arcTo(x, y + h, x, y, r); p.arcTo(x, y, x + w, y, r); p.closePath(); return p; };
  const clip = (str, font, max) => { ctx.font = font; if (ctx.measureText(str).width <= max) return str; while (str.length > 2 && ctx.measureText(str + '…').width > max) str = str.slice(0, -1); return str + '…'; };
  function draw(){
    if (!W || !H) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H); shapes = [];
    if (!data) return;
    ctx.textBaseline = 'middle'; ctx.lineCap = 'round';
    const v = x => state.scale === 'lin' ? x : Math.sqrt(x);
    const paths = data.paths.filter(p => p.v > 0);
    if (!paths.length) { ctx.font = '600 13px Manrope, sans-serif'; ctx.fillStyle = C.ink3; ctx.textAlign = 'center'; ctx.fillText(data.live ? T('No traffic through this device under these filters in the last {min} min — Period shows the whole range', {min: Math.round(data.window / 60)}) : T('No traffic through this device for the selected filters'), W / 2, H / 2); return; }
    const sideOf = i => { const r = roleOf(i); return r === 'wan' ? 'R' : r === 'local' ? 'C' : 'L'; };
    const enter = new Map(), leave = new Map(), tot = new Map();
    paths.forEach(p => { enter.set(p.in_if, (enter.get(p.in_if) || 0) + p.v); leave.set(p.out_if, (leave.get(p.out_if) || 0) + p.v);
      for (const i of [p.in_if, p.out_if]) tot.set(i, (tot.get(i) || 0) + p.v); });
    const ports = {L:[], R:[]}; [...tot.keys()].sort((a, b) => tot.get(b) - tot.get(a)).forEach(i => { const sd = sideOf(i); if (sd !== 'C') ports[sd].push(i); });
    const cardW = Math.min(196, Math.max(124, W * .15)), gap = Math.max(56, W * .08);
    const bx0 = cardW + gap, bx1 = W - cardW - gap, by0 = 44, by1 = H - 10, bw = bx1 - bx0, bh = by1 - by0;
    // the box
    ctx.fillStyle = 'rgba(30,60,140,.14)'; ctx.fill(rr(bx0, by0, bw, bh, 22)); ctx.strokeStyle = 'rgba(110,160,255,.4)'; ctx.lineWidth = 1.3; ctx.stroke(rr(bx0, by0, bw, bh, 22));
    ctx.textAlign = 'center'; ctx.font = '700 14px Manrope, sans-serif'; ctx.fillStyle = C.ink; ctx.fillText(dev.name, (bx0 + bx1) / 2, 14);
    ctx.font = '500 11.5px Manrope, sans-serif'; ctx.fillStyle = C.ink3; ctx.fillText([dev.model, dev.ip].filter(Boolean).join(' · '), (bx0 + bx1) / 2, 31);
    // dots: evenly spread along each edge
    const dots = new Map();
    for (const side of ['L', 'R']) { const list = ports[side], n = list.length, step = bh / (n + 1);
      list.forEach((i, k) => dots.set(i, {i, side, x:side === 'L' ? bx0 : bx1, y:by0 + step * (k + 1)})); }
    const core = {x:(bx0 + bx1) / 2, y:by1 - Math.min(70, bh * .14), r:20};     // low, away from the port labels
    // line widths: 1.2 .. 10 px
    const vmax = Math.max(...paths.map(p => v(p.v)));
    const lw = x => 1.2 + 8.8 * v(x) / Math.max(1e-9, vmax);
    const colorOf = p => { if (state.ringColor === 'service') return keyColor((p.services || [])[0] || '?');
      const si = sideOf(p.in_if), so = sideOf(p.out_if); return si === 'C' || so === 'C' ? '#8A96B4' : si === 'L' && so === 'R' ? C.up : si === 'R' && so === 'L' ? C.down : si === 'L' ? C.int : C.ext; };
    // lines fan out a little next to the dot so parallel paths stay apart
    const fanIn = new Map(); paths.forEach(p => { for (const i of [p.in_if, p.out_if]) fanIn.set(i, (fanIn.get(i) || 0) + 1); });
    const fanUsed = new Map(), fan = i => { const n = fanIn.get(i) || 1, k = fanUsed.get(i) || 0; fanUsed.set(i, k + 1); const spread = Math.min(26, 5 * (n - 1)); return n === 1 ? 0 : -spread / 2 + spread * k / (n - 1); };
    const order = [...paths].sort((a, b) => b.v - a.v);
    const lines = [];
    for (const p of [...order].sort((a, b) => (dots.get(a.in_if)?.y ?? core.y) - (dots.get(b.in_if)?.y ?? core.y) || (dots.get(a.out_if)?.y ?? core.y) - (dots.get(b.out_if)?.y ?? core.y))) {
      const A = dots.get(p.in_if), B = dots.get(p.out_if), w = lw(p.v), path = new Path2D();
      if (A && B) {
        const ya = A.y + fan(A.i), yb = B.y + fan(B.i), xa = A.x + (A.side === 'L' ? 9 : -9), xb = B.x + (B.side === 'L' ? 9 : -9);
        path.moveTo(xa, ya);
        if (A.side === B.side) { const dirx = A.side === 'L' ? 1 : -1, depth = Math.min(bw * .4, 50 + Math.abs(yb - ya) * .6); path.bezierCurveTo(xa + dirx * depth, ya, xb + dirx * depth, yb, xb, yb); }
        else { const xm = (xa + xb) / 2; path.bezierCurveTo(xm, ya, xm, yb, xb, yb); }
      } else {
        const P = A || B; if (!P) continue; const yp = P.y + fan(P.i), xp = P.x + (P.side === 'L' ? 9 : -9);
        path.moveTo(xp, yp); path.bezierCurveTo((xp + core.x) / 2, yp, (xp + core.x) / 2, core.y, core.x + (P.side === 'L' ? -core.r : core.r), core.y);
      }
      lines.push({p, path, w, col:colorOf(p)});
    }
    const litPath = p => !hover || (hover.kind === 'path' ? hover.in_if === p.in_if && hover.out_if === p.out_if : hover.kind === 'port' ? hover.i === p.in_if || hover.i === p.out_if : hover.kind !== 'host' || hover.port === p.in_if || hover.port === p.out_if);
    for (const L of lines.sort((a, b) => b.w - a.w)) {
      const lit = litPath(L.p);
      ctx.strokeStyle = hexA(L.col, lit ? (hover ? .95 : .72) : .1); ctx.lineWidth = L.w; ctx.stroke(L.path);
      shapes.push({kind:'path', stroke:L.path, sw:Math.max(10, L.w + 6), in_if:L.p.in_if, out_if:L.p.out_if,
        tip:`<b>${esc(nameOf(L.p.in_if))} → ${esc(nameOf(L.p.out_if))}</b><br>${fmtV(L.p.v)} · ${T('hosts')}: ${L.p.hosts}${(L.p.services || []).length ? '<br>' + esc(L.p.services.map(dv).join(', ')) : ''}`});
    }
    // core
    if (paths.some(p => sideOf(p.in_if) === 'C' || sideOf(p.out_if) === 'C')) {
      const cp = new Path2D(); cp.arc(core.x, core.y, core.r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(12,22,52,.96)'; ctx.fill(cp); ctx.strokeStyle = '#8A96B4'; ctx.lineWidth = 1.4; ctx.stroke(cp);
      ctx.textAlign = 'center'; ctx.font = '600 10.5px Manrope, sans-serif'; ctx.fillStyle = C.ink2; ctx.fillText(T('device itself'), core.x, core.y + core.r + 11);
      const li = paths.find(p => sideOf(p.in_if) === 'C' || sideOf(p.out_if) === 'C'), idx = sideOf(li.in_if) === 'C' ? li.in_if : li.out_if;
      shapes.push({kind:'port', path:cp, i:idx, tip:`<b>${T('The device itself')}</b> (${idx})`});
    }
    // hosts outside, joined to their dot
    const hmax = Math.max(1e-9, ...[...data.inside, ...data.outside].map(h => v(h.v)));
    for (const side of ['L', 'R']) {
      const list = side === 'L' ? data.inside : data.outside, cards = [];
      for (const i of ports[side].slice().sort((a, b) => dots.get(a).y - dots.get(b).y)) {
        const own = list.filter(h => h.iface === i).sort((a, b) => b.v - a.v), shown = own.slice(0, side === 'L' ? 4 : 6);
        shown.forEach(h => cards.push({port:i, h, v:h.v}));
        const rest = Math.max(0, tot.get(i) - shown.reduce((a, h) => a + h.v, 0));
        if (own.length > shown.length && rest > tot.get(i) * .03) cards.push({port:i, other:true, v:rest});
      }
      if (!cards.length) continue;
      const n = cards.length, cg = 6, ch = Math.max(24, Math.min(44, (H - 12 - cg * (n - 1)) / n)), x = side === 'L' ? 0 : W - cardW;
      let y = Math.max(6, (H - n * ch - (n - 1) * cg) / 2);
      for (const c of cards) {
        const D = dots.get(c.port), w = 1.2 + 6.8 * v(c.v) / hmax, x0 = side === 'L' ? x + cardW : x, xd = D.x + (side === 'L' ? -9 : 9);
        const col = c.other ? C.other : side === 'L' ? C.int : C.ext, key = side + '|' + c.port + '|' + (c.other ? '*' : c.h.host);
        const path = new Path2D(); path.moveTo(x0, y + ch / 2); path.bezierCurveTo((x0 + xd) / 2, y + ch / 2, (x0 + xd) / 2, D.y, xd, D.y);
        const lit = !hover || (hover.kind === 'host' && hover.key === key) || (hover.kind === 'port' && hover.i === c.port) || (hover.kind === 'path' && (hover.in_if === c.port || hover.out_if === c.port));
        ctx.strokeStyle = hexA(col, lit ? .6 : .1); ctx.lineWidth = w; ctx.stroke(path);
        const box = rr(x + .5, y + .5, cardW - 1, ch - 1, 10);
        ctx.fillStyle = 'rgba(14,26,58,.82)'; ctx.fill(box); ctx.strokeStyle = hover && hover.key === key ? hexA(col, .9) : 'rgba(110,160,255,.28)'; ctx.lineWidth = 1; ctx.stroke(box);
        ctx.fillStyle = col; ctx.fill(rr(x + 6, y + 6, 4, ch - 12, 2));
        const l1 = c.other ? T('Others') : side === 'L' ? (c.h.name || c.h.host) : c.h.host;
        const l2 = c.other ? fmtV(c.v) : `${fmtV(c.v)} · ${side === 'L' ? (c.h.name ? c.h.host : nameOf(c.port)) : [dv(c.h.service), c.h.city || ccName(c.h.country)].filter(Boolean).join(' · ')}`;
        ctx.textAlign = 'left'; ctx.fillStyle = C.ink;
        if (ch >= 36) { ctx.fillText(clip(l1, '600 12px "JetBrains Mono", monospace', cardW - 26), x + 16, y + ch / 2 - 7); ctx.fillStyle = C.ink2; ctx.fillText(clip(l2, '500 11px Manrope, sans-serif', cardW - 26), x + 16, y + ch / 2 + 9); }
        else ctx.fillText(clip(l1, '600 11.5px "JetBrains Mono", monospace', cardW - 26), x + 16, y + ch / 2);
        if (!c.other) shapes.push({kind:'host', path:box, key, port:c.port, side, ip:c.h.host, tip:`<b>${esc(l1)}</b><br>${esc(c.h.host)} · ${esc(nameOf(c.port))}<br>↑ ${fmtV(c.h.up)} · ↓ ${fmtV(c.h.dn)}`});
        y += ch + cg;
      }
    }
    // dots and their labels (inside the box, next to the dot)
    for (const D of dots.values()) {
      const role = roleOf(D.i), col = role === 'wan' ? C.up : '#2F7BFF', on = hover && hover.kind === 'port' && hover.i === D.i;
      const dp = new Path2D(); dp.arc(D.x, D.y, on ? 9 : 7.5, 0, Math.PI * 2);
      ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = on ? 14 : 8; ctx.fill(dp); ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(8,16,40,.95)'; ctx.lineWidth = 2; ctx.stroke(dp);
      const l1 = nameOf(D.i), l2 = [addrOf(D.i), `↘ ${fmtV(enter.get(D.i) || 0)}  ↗ ${fmtV(leave.get(D.i) || 0)}`].filter(Boolean).join(' · ');
      ctx.font = '700 12px "JetBrains Mono", monospace'; const w1 = ctx.measureText(l1).width; ctx.font = '500 10.5px "JetBrains Mono", monospace'; const w2 = ctx.measureText(l2).width;
      const lwid = Math.max(w1, w2) + 14, lx = D.side === 'L' ? D.x + 16 : D.x - 16 - lwid, ly = D.y - 34;
      ctx.fillStyle = 'rgba(8,16,40,.88)'; ctx.fill(rr(lx, ly, lwid, 30, 8)); ctx.strokeStyle = hexA(col, on ? .9 : .45); ctx.lineWidth = 1; ctx.stroke(rr(lx, ly, lwid, 30, 8));
      ctx.textAlign = 'left'; ctx.font = '700 12px "JetBrains Mono", monospace'; ctx.fillStyle = C.ink; ctx.fillText(l1, lx + 7, ly + 9);
      ctx.font = '500 10.5px "JetBrains Mono", monospace'; ctx.fillStyle = C.ink2; ctx.fillText(l2, lx + 7, ly + 21);
      const hit = new Path2D(); hit.arc(D.x, D.y, 13, 0, Math.PI * 2); hit.addPath(rr(lx, ly, lwid, 30, 8));
      shapes.push({kind:'port', path:hit, i:D.i, tip:`<b>${esc(nameOf(D.i))}</b> (${D.i}) · ${role === 'wan' ? 'WAN' : 'LAN'}<br>${esc(addrOf(D.i))}<br>${T('enters the device')}: ${fmtV(enter.get(D.i) || 0)}<br>${T('leaves the device')}: ${fmtV(leave.get(D.i) || 0)}`});
    }
  }
  // shapes are in CSS pixels and the context is scaled by dpr, so test device pixels; lines are hit by a wide stroke
  const pick = e => { const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (let i = shapes.length - 1; i >= 0; i--) { const sh = shapes[i];
      if (sh.path && ctx.isPointInPath(sh.path, x * dpr, y * dpr)) return {s:sh, x, y};
      if (sh.stroke) { ctx.lineWidth = sh.sw; if (ctx.isPointInStroke(sh.stroke, x * dpr, y * dpr)) return {s:sh, x, y}; } }
    return null; };
  const same = (a, b) => a === b || (a && b && a.kind === b.kind && a.key === b.key && a.i === b.i && a.in_if === b.in_if && a.out_if === b.out_if);
  cv.addEventListener('mousemove', e => { const h = pick(e), n = h ? h.s : null;
    if (!same(n, hover)) { hover = n; draw(); }
    if (h) { tip.hidden = false; tip.innerHTML = h.s.tip; tip.style.left = Math.min(W - 240, h.x + 14) + 'px'; tip.style.top = (h.y + 14) + 'px'; cv.style.cursor = 'pointer'; } else { tip.hidden = true; cv.style.cursor = ''; } });
  cv.addEventListener('mouseleave', () => { hover = null; tip.hidden = true; draw(); });
  cv.addEventListener('click', e => { const h = pick(e); if (h && opts.onPick) opts.onPick(h.s); });
}
// ===================== through the device: input interface -> device -> output interface =====================
const ROLE_COLOR = {wan:'#FF9F43', local:'#6E7FA6'};
const IFPAL = ['#2F7BFF', '#27D3F5', '#8B5CFF', '#FF4FA0', '#2EE59D', '#FFD166', '#5AC8FA', '#F0508C'];
// the device this page shows: the global device filter, else the one picked here, else the busiest
function pathDevice(){
  const df = state.filters.find(f => f.k === 'device' && !f.neg);
  return df ? df.v : state.pathDev || (META.devices[0] || {}).ip;
}
// (1.12.0) the load of each interface of the device: average / 95th percentile / peak in and out, as Mbit/s and as a
// share of the capacity (own figures or the port's speed), with the busiest 5 minutes over the period as a small chart
const loadColor = pct => pct == null ? 'var(--ink3)' : pct >= 90 ? 'var(--crit)' : pct >= 70 ? 'var(--warn)' : 'var(--ok)';
async function ifLoadPanel(ip, seq){
  const put = (id, html) => { const el = fill(id, html); if (el) el.classList.remove('loading'); return el; };     // the box stops "loading"
  let d;
  try { d = await api('ifload', {device:ip}); } catch (e) { put('pLoad', `<p class="err">${esc(e.message)}</p>`); return; }
  if (seq !== renderSeq) return;
  if (!d.interfaces.length) { put('pLoad', `<div class="empty">${T('No interface traffic in this period')}</div>`); return; }
  const bar = (pct, rate) => `<div class="ldbar" title="${esc(fmtR(rate))}${pct == null ? '' : ' · ' + pct + '%'}"><i style="width:${Math.min(100, pct || 0)}%;background:${loadColor(pct)}"></i></div>`;
  const cell = (x, cap) => `<td class="ld"><div class="ldtop"><b class="mono" style="color:${loadColor(x.peak_pct)}">${x.peak_pct == null ? '—' : x.peak_pct + '%'}</b><span class="nat mono">${fmtR(x.peak)}</span></div>
    ${bar(x.peak_pct, x.peak)}<div class="nat mono ldsub">${T('avg')} ${fmtR(x.avg)}${x.avg_pct == null ? '' : ` (${x.avg_pct}%)`} · p95 ${fmtR(x.p95)}${x.p95_pct == null ? '' : ` (${x.p95_pct}%)`}</div></td>`;
  const spark = i => { const w = 220, h = 34, top = Math.max(i.cap_in * 1e6, i.cap_out * 1e6, ...i.series.map(r => Math.max(r[1], r[2])), 1);
    const line = (k, color) => `<polyline points="${i.series.map((r, n) => `${(n / Math.max(1, i.series.length - 1) * w).toFixed(1)},${(h - 2 - r[k] / top * (h - 4)).toFixed(1)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="1.3" vector-effect="non-scaling-stroke"/>`;
    const capY = c => (h - 2 - c * 1e6 / top * (h - 4)).toFixed(1);
    return `<svg class="ldspark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">${i.cap_in ? `<line x1="0" x2="${w}" y1="${capY(i.cap_in)}" y2="${capY(i.cap_in)}" stroke="var(--ink3)" stroke-dasharray="3 3" stroke-width="1" vector-effect="non-scaling-stroke"/>` : ''}${line(1, '#27D3F5')}${line(2, '#FF9F43')}</svg>`; };
  const capTxt = i => !i.cap_in && !i.cap_out ? `<span class="nat" title="${T('Unknown: set it in Settings → Devices → Interfaces')}">${T('unknown')}</span>`
    : `<span class="mono">${i.cap_in === i.cap_out ? fmtR(i.cap_in * 1e6) : `${fmtR(i.cap_in * 1e6)} ↓ / ${fmtR(i.cap_out * 1e6)} ↑`}</span><div class="nat">${i.cap_own ? T('your figures') : T('port speed')}</div>`;
  put('pLoad', `<div class="tw"><table class="compact ldtable"><thead><tr><th>${T('Interface')}</th><th>${T('Capacity')}</th><th>${T('In (peak)')}</th><th>${T('Out (peak)')}</th><th>${T('Over the period')} <span class="nat" style="font-weight:500"><span style="color:#27D3F5">— ${T('in')}</span> <span style="color:#FF9F43">— ${T('out')}</span></span></th></tr></thead><tbody>
    ${d.interfaces.map(i => `<tr><td><b>${esc(i.name || T('earlier sessions'))}</b> ${i.role === 'wan' ? '<span class="pill warn">WAN</span>' : ''}<div class="nat mono">${i.sessions ? esc(Tn(i.sessions, '{n} session', '{n} sessions')) : T('index {idx}', {idx:i.index})}</div></td><td>${capTxt(i)}</td>
      ${cell(i.in, i.cap_in)}${cell(i.out, i.cap_out)}<td>${spark(i)}</td></tr>`).join('')}</tbody></table></div>
    <p class="note">${T('In = traffic entering the device through the interface, out = leaving through it; every traffic type, whatever the selector at the top. 5-minute averages: a burst of seconds is smoothed. The capacity is the port speed unless you set your own (e.g. your ISP contract) in Settings → Devices → Interfaces.')}
    ${isAdmin() ? ` <button class="lnk" id="ldCaps">${T('Set capacities')} →</button>` : ''}</p>`);
  const b = document.getElementById('ldCaps');
  if (b) b.onclick = () => { state.view = 'settings'; state.setTab = 'devices'; state.ifDev = ip; render(); };
}
// ===================== (1.13.0) Capacity: how full each link is day by day and where it is heading =====================
// /api/capacity (every interface of every device over whole local days, the fullest first) and /api/capacity/iface
// (one link: weekday × hour, what drives it). Its own period (7 – 365 days, as far as the edition shows); every traffic
// type, whatever the selector and the filters at the top.
const CAP_IN = '#27D3F5', CAP_OUT = '#FF9F43';
const CAP_STATUS = () => ({over:[T('Over the limit'), 'crit'], full:[T('Near full'), 'crit'], soon:[T('Will fill'), 'warn'], watch:[T('Worth watching'), 'warn'], ok:[T('Fine'), 'ok'], unknown:[T('Capacity unknown'), '']});
const capTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; } };
const capApi = (path, params = {}) => apiFetch(`api/${path}?${new URLSearchParams({days:state.capDays || 30, tz:capTz(), f:JSON.stringify(state.filters), ...params})}`);
// (1.13.1) growth a month as shown: beyond ±100 % only "over" (a link that just started carrying traffic)
const capGrowth = g => Math.abs(g) > 100 ? (g > 0 ? T('over +100%') : T('over −100%')) : `${g > 0 ? '+' : ''}${g.toLocaleString(LOC, {maximumFractionDigits:1})}%`;
const dMon = t => new Date(t * 1000).toLocaleDateString(LOC, {day:'numeric', month:'short'});
const capDir = d => d === 'in' ? T('incoming traffic') : T('outgoing traffic');
const capOf = (x, d) => (d === 'in' ? x.cap_in : x.cap_out) * 1e6;
// "85 % around 12 Nov" / "not within 58 days" / "now"
function capWhen(fc, key, lastDay){
  if (!fc) return '';
  if (fc[key] === 0) return T('already');
  if (fc[key] == null) return fc.direction === 'up' && fc.busy_pct != null ? T('not within {n} days', {n:fc.horizon}) : '—';
  return dMon(lastDay + fc[key] * 86400 + 43200);          // midday: a DST change between does not move the date
}
// one sentence about a link, for the detail and the reports' spirit
function capSentence(x){
  const d = x.worst, s = x[d], fc = s.forecast, cap = capOf(x, d), who = `${esc(x.device_name)} · ${esc(x.name)}`;
  const sp = x.seen_pct && x.seen_pct[d], cov = sp == null ? '' : ' ' + (sp < 80 ? T('The flows see only {pct}% of what the interface counted: the rest is not exported (check the sampler on this interface).', {pct:sp})
    : sp > 125 ? T('The flows count {pct}% of what the interface counted: some traffic may be exported twice.', {pct:sp}) : T('The flows see {pct}% of what the interface counted.', {pct:sp}));
  if (!cap) return T('{who}: the capacity is unknown — set it (e.g. your ISP contract) in Settings → Devices → Interfaces to see shares and a forecast.', {who}) + cov;
  const ctr = x.source && x.source !== 'flows';      // (1.14.0) the interface's own counters: the peak is one minute
  const ba = {who, dir:capDir(d), p95:fmtR(s.p95), cap:fmtR(cap), pct:s.p95_pct, peak:fmtR(s.peak)};
  const base = ctr ? T('{who}, {dir}: the busy hours reach {p95} of {cap} (95th percentile, {pct}%), the busiest minute {peak} (the interface\'s own counters).', ba)
    : T('{who}, {dir}: the busy hours reach {p95} of {cap} (95th percentile, {pct}%), the busiest 5 minutes {peak}.', ba);
  if (!fc) return base + ' ' + T('A forecast needs {n} days of history.', {n:CAP.forecast_days}) + cov;
  if (fc.over_in === 0) return base + ' ' + T('Busy days already fill it — time for more capacity.') + cov;
  const g = Math.abs(fc.growth_pct_month).toLocaleString(LOC, {maximumFractionDigits:1});
  if (!fc.clear) return base + ' ' + T('The days differ too much for a trend; it shows once there is more history.') + cov;
  if (fc.direction === 'stable') return base + ' ' + T('The load is stable.') + cov;
  if (fc.direction === 'down') return base + ' ' + T('The load is falling, about {g}% a month.', {g}) + cov;
  const last = s.trend.last_day;
  return base + ' ' + (fc.full_in === 0 ? T('Growing about {g}% a month; already above {full}% on busy days, the limit around {over}.', {g, full:CAP.full_pct, over:capWhen(fc, 'over_in', last)})
    : fc.full_in != null ? T('Growing about {g}% a month: {full}% around {date}, the limit {over}.', {g, full:CAP.full_pct, date:capWhen(fc, 'full_in', last), over:fc.over_in != null ? T('around {date}', {date:capWhen(fc, 'over_in', last)}) : T('not within {n} days', {n:fc.horizon})})
    : T('Growing about {g}% a month; {full}% not within {n} days.', {g, full:CAP.full_pct, n:fc.horizon})) + cov;
}
let CAP = null;
function vCapacity(){
  const v = document.getElementById('view');
  const days = state.capDays || 30;
  // (1.13.2) visual first (Yegor's rule for every page): the cards, the chart of one link, when it is busy and what
  // drives it; the table of all links last — a row of it picks the link above
  v.innerHTML = `<div class="grid">
    <section class="glass panel s12 caphead">${ph(CAP_ICON, T('page::Capacity'), T('how full each link is on its busy days and where it is heading · all its traffic · whole days · the device and interface filters apply'), '<span id="capDaysBox"></span>', true)}</section>
    <div id="capKpi" style="display:contents"></div>
    <section class="glass panel s8" id="capDetailS">${ph('chart', `<span id="capDetT">${T('Trend and forecast')}</span>`, `<span id="capDetSub">${T('daily 95th percentile, the trend of the busy days and where it meets the capacity')}</span>`, '<span id="capPickBox"></span><span id="capDirBox"></span>')}<div id="capChart" class="loading" data-wait="line"></div><p class="capsay" id="capSay"></p></section>
    <section class="glass panel s4">${ph('pulse', T('When it is busy'), T('busiest 5 minutes of each hour, averaged over the weeks'))}<div id="capHeat" class="loading" data-wait="heat"></div></section>
    <section class="glass panel s6">${ph('users', T('Hosts on this link'), `<span id="capHalfH">${T('recent half of the period against the earlier one')}</span>`)}<div id="capHosts" class="loading"></div></section>
    <section class="glass panel s6">${ph('grid', T('Services on this link'), `<span id="capHalfS">${T('recent half of the period against the earlier one')}</span>`)}<div id="capSvcs" class="loading"></div></section>
    <section class="glass panel s12">${ph('list', T('All links'), T('the fullest first · click a row to see it above'))}<div id="capTable" class="loading"></div></section></div>`;
  const seq = renderSeq;
  const done = (id, html) => { const el = fill(id, html); if (el) el.classList.remove('loading'); return el; };
  (async () => {
    let d;
    try { d = await capApi('capacity'); } catch (e) { done('capTable', errBox(e)); return; }
    if (seq !== renderSeq) return;
    CAP = d;
    fill('capDaysBox', seg('capDays', [7, 30, 90, 180, 365].map(n => [String(n), T('{n} d', {n}), n > d.max_days ? T('Your edition shows {n} days', {n:d.max_days}) : '']), String(d.days)));
    document.querySelectorAll('#capDays button').forEach(b => { if (+b.dataset.v > d.max_days) b.disabled = true; });
    wireSeg('capDays', n => { if (+n === d.days || +n > d.max_days) return; state.capDays = +n; render(); });
    // (2.6.0) dynamic interfaces (a MikroTik VPN session each: <sstp-user>, a new index every time) are no links to plan:
    // they leave the cards and the picker and fold into one row per device, by the name their sessions share
    const every = d.interfaces, dyn = every.filter(x => x.dynamic), all = every.filter(x => !x.dynamic), st = CAP_STATUS();
    const skip = (d.unfiltered || []).map(k => FILTER_LABEL[k] || k), skipNote = skip.length ? `<p class="note evskip">${T('Not applied here')}: ${esc(skip.join(', '))}</p>` : '';
    if (!every.length) { done('capTable', skipNote + `<div class="empty">${state.filters.some(f => f.k === 'device' || f.k === 'iface') ? T('No link matches these filters') : T('No interface traffic in this period')}</div>`); ['capChart', 'capHeat', 'capHosts', 'capSvcs'].forEach(id => done(id, '')); return; }
    // the cards
    const kc = (ic, k, val, sub, col) => `<section class="glass panel kcard s3" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO[ic] || ic, 22)}</span><span class="k">${k}</span><span class="v"${col ? ` style="color:${col}"` : ''}>${val}</span><span class="nat" style="grid-column:2">${sub}</span></section>`;
    const near = all.filter(x => x.status === 'over' || x.status === 'full'), soon = all.filter(x => x.status === 'soon');
    const dated = all.map(x => ({x, fc:x[x.worst].forecast, last:(x[x.worst].trend || {}).last_day})).filter(o => o.fc && o.fc.full_in != null && o.fc.full_in > 0).sort((a, b) => a.fc.full_in - b.fc.full_in);
    const grow = all.filter(x => capOf(x, x.worst) && x[x.worst].forecast && x[x.worst].forecast.direction === 'up' && x[x.worst].forecast.clear).sort((a, b) => b[b.worst].forecast.growth_pct_month - a[a.worst].forecast.growth_pct_month);
    const known = all.filter(x => x.status !== 'unknown');
    const nm = x => `${esc(x.name)} <span class="nat">${esc(x.device_name)}</span>`;
    fill('capKpi', kc('shield', T('Near full'), String(near.length), near.length ? near.slice(0, 2).map(nm).join(', ') : T('no link at {pct}% on busy days', {pct:d.full_pct}), near.length ? 'var(--crit)' : 'var(--ok)')
      + kc('chart', T('Will fill'), dated.length ? capWhen(dated[0].fc, 'full_in', dated[0].last) : '—', dated.length ? T('{name} reaches {pct}% first', {name:nm(dated[0].x), pct:d.full_pct}) + (soon.length > 1 ? ` · ${Tn(soon.length - 1, '{n} more link', '{n} more links')}` : '') : T('no link reaches {pct}% within the forecast', {pct:d.full_pct}), dated.length ? 'var(--warn)' : '')
      + kc('pulse', T('Fastest growth'), grow.length ? capGrowth(grow[0][grow[0].worst].forecast.growth_pct_month) : '—', grow.length ? `${nm(grow[0])} · ${T('a month')}` : T('a forecast needs {n} days of history', {n:d.forecast_days}))
      + (() => {      // (1.14.0) with interface counters: how much of the links the flows see, the worst first
        const cov = all.flatMap(x => ['in', 'out'].filter(k => x.seen_pct && x.seen_pct[k] != null).map(k => ({x, k, v:x.seen_pct[k]}))).sort((a, b) => a.v - b.v);
        const cnt = all.filter(x => x.counters).length;
        if (!cov.length && cnt) return kc('ip', T('Flows see'), '…', T('{n} links with counters since {date}: the comparison shows after 3 hours', {n:cnt, date:dMon(Math.min(...all.filter(x => x.counters_since).map(x => x.counters_since)))}));
        if (!cov.length) return kc('ip', T('Links measured'), `${known.length} / ${all.length}`, known.length < all.length ? T('{n} without a known capacity', {n:all.length - known.length}) : T('every link has a capacity'));
        const w = cov[0], low = w.v < 80;
        return kc('ip', T('Flows see'), `${Math.round(w.v)}%`, low ? T('{name}, {dir}: the rest of its traffic is not exported', {name:nm(w.x), dir:capDir(w.k)}) : T('of what the interfaces counted, at least · {n} links by their own counters', {n:all.filter(x => x.source && x.source !== 'flows').length}), low ? 'var(--warn)' : 'var(--ok)'); })());
    // the table
    const bar = (pct, c) => `<div class="ldbar"><i style="width:${Math.min(100, pct || 0)}%;background:${loadColor(pct)}"></i></div>`;
    const dirCell = (x, k) => { const s = x[k]; return `<td class="ld"><div class="ldtop"><b class="mono" style="color:${loadColor(s.p95_pct)}">${s.p95_pct == null ? '—' : s.p95_pct + '%'}</b><span class="nat mono">${fmtR(s.p95)}</span></div>${bar(s.p95_pct)}<div class="nat mono ldsub">${T('peak')} ${fmtR(s.peak)}${s.peak_pct == null ? '' : ` (${s.peak_pct}%)`}</div></td>`; };
    const trendCell = x => { const fc = x[x.worst].forecast; if (!fc) return `<td><span class="nat" title="${T('A forecast needs {n} days of history.', {n:d.forecast_days})}">${T('collecting')}</span></td>`;
      if (!fc.clear) return `<td><b class="mono" style="color:var(--ink2)">≈</b><div class="nat" title="${T('The days differ too much for a trend; it shows once there is more history.')}">${T('unsteady')}</div></td>`;
      const a = fc.direction === 'up' ? '↗' : fc.direction === 'down' ? '↘' : '→', col = fc.direction === 'up' ? (capOf(x, x.worst) ? 'var(--warn)' : 'var(--ink2)') : fc.direction === 'down' ? 'var(--ok)' : 'var(--ink2)';
      return `<td><b class="mono" style="color:${col}">${a} ${capGrowth(fc.growth_pct_month)}</b><div class="nat">${T('a month')}</div></td>`; };
    const whenCell = x => { const s = x[x.worst], fc = s.forecast; if (!capOf(x, x.worst)) return '<td><span class="nat">—</span></td>';
      if (!fc) return `<td><span class="nat">—</span></td>`;
      const w = capWhen(fc, 'full_in', s.trend.last_day), hot = fc.full_in != null;
      return `<td><b class="mono" style="color:${fc.full_in === 0 ? 'var(--crit)' : hot ? 'var(--warn)' : 'var(--ink2)'}">${w}</b>${fc.over_in != null && fc.over_in > 0 ? `<div class="nat">${T('limit {date}', {date:capWhen(fc, 'over_in', s.trend.last_day)})}</div>` : ''}</td>`; };
    // (1.14.0) how much of what the interface counted the flows see (in / out): below 80 % the export misses traffic
    const seenCell = x => { const v = x.seen_pct; if (!v || (v.in == null && v.out == null)) return x.counters ? `<td><span class="nat" title="${T('After 3 hours of counters')}">${T('collecting')}</span></td>` : `<td><span class="nat" title="${T('Switch SNMP on for the device to compare the flows with the interface\'s counters')}">—</span></td>`;
      const one = (k, a) => v[k] == null ? '' : `<div class="mono" style="color:${v[k] < 80 ? 'var(--warn)' : v[k] > 125 ? 'var(--warn)' : 'var(--ink2)'}">${a} ${Math.round(v[k])}%</div>`;
      return `<td>${one('in', '↓')}${one('out', '↑')}</td>`; };
    const spark = x => { const w = 200, h = 34, rows = x.days, top = Math.max(capOf(x, 'in'), capOf(x, 'out'), ...rows.map(r => Math.max(r[1], r[2])), 1);
      const line = (k, color) => `<polyline points="${rows.map((r, n) => `${(n / Math.max(1, rows.length - 1) * w).toFixed(1)},${(h - 2 - r[k] / top * (h - 4)).toFixed(1)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="1.4" vector-effect="non-scaling-stroke"/>`;
      const cy = capOf(x, x.worst) ? (h - 2 - capOf(x, x.worst) / top * (h - 4)).toFixed(1) : null;
      return `<svg class="ldspark capspark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">${cy ? `<line x1="0" x2="${w}" y1="${cy}" y2="${cy}" stroke="var(--ink3)" stroke-dasharray="3 3" stroke-width="1" vector-effect="non-scaling-stroke"/>` : ''}${line(1, CAP_IN)}${line(2, CAP_OUT)}</svg>`; };
    const capTxt = x => !x.cap_in && !x.cap_out ? `<span class="nat">${T('unknown')}</span>` : `<span class="mono">${x.cap_in === x.cap_out ? fmtR(x.cap_in * 1e6) : `${fmtR(x.cap_in * 1e6)} ↓<br>${fmtR(x.cap_out * 1e6)} ↑`}</span><div class="nat">${x.cap_own ? T('your figures') : T('port speed')}</div>`;
    const key = x => `${x.device}|${x.index}`;
    if (!every.some(x => key(x) === state.capSel)) state.capSel = key(all[0] || every[0]);
    const groups = [...dyn.reduce((m, x) => { const g = m.get(x.device) || {dev:x.device, name:x.device_name, rows:[]}; g.rows.push(x); return m.set(x.device, g); }, new Map()).values()];
    const dynHtml = g => { const open = (state.capDynOpen || []).includes(g.dev), b = r => r.in.bytes + r.out.bytes;
      const by = [...g.rows.reduce((m, x) => { const e = m.get(x.dyn_name) || {name:x.dyn_name, rows:[]}; e.rows.push(x); return m.set(x.dyn_name, e); }, new Map()).values()]
        .map(e => ({...e, b:e.rows.reduce((a, r) => a + b(r), 0), inb:e.rows.reduce((a, r) => a + r.in.bytes, 0), outb:e.rows.reduce((a, r) => a + r.out.bytes, 0),
          peak:Math.max(...e.rows.map(r => Math.max(r.in.peak, r.out.peak))), last:Math.max(...e.rows.map(r => (r.days[r.days.length - 1] || [0])[0])),
          newest:e.rows.reduce((a, r) => ((r.days[r.days.length - 1] || [0])[0] >= ((a.days[a.days.length - 1] || [0])[0]) ? r : a))}))
        .sort((a, z) => (a.name === '') - (z.name === '') || z.b - a.b);
      const total = by.reduce((a, e) => a + e.b, 0);
      return `<tr class="capdyn" data-dev="${esc(g.dev)}" tabindex="0" aria-expanded="${open}"><td><span class="pill">${T('dynamic')}</span></td>
        <td colspan="20"><b><span class="dynarr">${open ? '▾' : '▸'}</span> ${T('Dynamic interfaces')}</b> <span class="nat">${esc(g.name)} · ${Tn(g.rows.length, '{n} session', '{n} sessions')} · ${Tn(by.filter(e => e.name).length, '{n} name', '{n} names')} · ${fmtB(total)}</span>
        <div class="nat">${T('A VPN or PPPoE session makes its own interface on the device, with a new number each time: they are no links to plan, so they are shown here by name.')}</div></td></tr>`
        + by.map(e => `<tr class="caprow capdynrow" data-g="${esc(g.dev)}" data-k="${esc(key(e.newest))}" tabindex="0" aria-selected="${key(e.newest) === state.capSel}"${open ? '' : ' hidden'}><td></td>
          <td><b class="mono">${esc(e.name || T('earlier sessions'))}</b><div class="nat">${e.name ? Tn(e.rows.length, '{n} session', '{n} sessions') : Tn(e.rows.length, '{n} session from before names were kept', '{n} sessions from before names were kept')} · ${T('last {date}', {date:dMon(e.last)})}</div></td>
          <td colspan="20"><span class="mono">↓ ${fmtB(e.inb)} · ↑ ${fmtB(e.outb)}</span> <span class="nat mono">${T('peak')} ${fmtR(e.peak)}</span></td></tr>`).join(''); };
    done('capTable', skipNote + `<div class="tw"><table class="compact ldtable captable"><thead><tr><th>${T('Status')}</th><th>${T('Interface')}</th><th>${T('Capacity')}</th><th>${T('In (95th percentile)')}</th><th>${T('Out (95th percentile)')}</th><th>${T('Trend')}</th><th>${T('Reaches {pct}%', {pct:d.full_pct})}</th><th title="${T('Bytes in the flows against the interface\'s own counters, the days both have')}">${T('Flows see')}</th><th>${T('Day by day')} <span class="nat" style="font-weight:500"><span style="color:${CAP_IN}">— ${T('in')}</span> <span style="color:${CAP_OUT}">— ${T('out')}</span></span></th></tr></thead><tbody>
      ${all.map(x => `<tr class="caprow" data-k="${esc(key(x))}" tabindex="0" aria-selected="${key(x) === state.capSel}"><td><span class="pill ${st[x.status][1]}">${st[x.status][0]}</span></td>
        <td><b>${esc(x.name)}</b> ${x.role === 'wan' ? '<span class="pill warn">WAN</span>' : ''}<div class="nat">${esc(x.device_name)}${x.counters ? ` · <span class="capsrc${x.source === 'flows' ? ' soon' : ''}" title="${x.source === 'flows' ? T('Counters read since {date}: the days take their figures once the counters cover most of the period; what the flows see shows after 3 hours.', {date:dMon(x.counters_since)}) : T('The interface\'s own counters: every octet, the busiest minute')}">${x.counters === 'snmp' ? T('SNMP counters') : T('sFlow counters')}${x.source === 'flows' && x.counters_since ? ' ' + T('since {date}', {date:dMon(x.counters_since)}) : ''}</span>` : ''}</div></td><td>${capTxt(x)}</td>${dirCell(x, 'in')}${dirCell(x, 'out')}${trendCell(x)}${whenCell(x)}${seenCell(x)}<td>${spark(x)}</td></tr>`).join('')}${groups.map(dynHtml).join('')}</tbody></table></div>
      <p class="note">${T('95th percentile = the load of the busy hours: only 5% of the 5-minute periods were busier. The trend compares days a whole number of weeks apart, so quiet weekends are no decline, and a forecast never reaches further than twice the history it rests on. In = entering the device through the interface, out = leaving through it.')}
      ${isAdmin() ? ` <button class="lnk" id="capCaps">${T('Set capacities')} →</button>` : ''}</p>`);
    const cb = document.getElementById('capCaps');
    if (cb) cb.onclick = () => { const x = all.find(y => key(y) === state.capSel) || all[0]; state.view = 'settings'; state.setTab = 'devices'; state.ifDev = x.device; render(); };
    const pickLink = (k, scroll) => { state.capSel = k; state.capDir = null;
      document.querySelectorAll('.caprow').forEach(o => o.setAttribute('aria-selected', String(o.dataset.k === k)));
      const ps = document.getElementById('capPick'); if (ps) ps.value = k;
      capDetail(every.find(x => key(x) === k), seq);
      if (scroll) { const el = document.getElementById('capDetailS'); if (el) el.scrollIntoView({behavior:'smooth', block:'start'}); } };
    document.querySelectorAll('.capdyn').forEach(r => { const flip = () => { const o = new Set(state.capDynOpen || []), op = !o.has(r.dataset.dev);   // (2.6.0) open / close a device's dynamic interfaces in place
        op ? o.add(r.dataset.dev) : o.delete(r.dataset.dev); state.capDynOpen = [...o]; r.setAttribute('aria-expanded', String(op)); r.querySelector('.dynarr').textContent = op ? '▾' : '▸';
        document.querySelectorAll('.capdynrow').forEach(x => { if (x.dataset.g === r.dataset.dev) x.hidden = !op; }); };
      r.onclick = flip; r.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } }; });
    document.querySelectorAll('.caprow').forEach(r => { r.onclick = () => pickLink(r.dataset.k, true);
      r.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickLink(r.dataset.k, true); } }; });
    fill('capPickBox', `<label class="sel glass" title="${T('Link')}">${icon(ICO.ip, 16)}<select id="capPick" aria-label="${T('Link')}">${all.map(x => `<option value="${esc(key(x))}"${key(x) === state.capSel ? ' selected' : ''}>${esc(x.name)} · ${esc(x.device_name)}</option>`).join('')}</select></label>`);
    document.getElementById('capPick').onchange = e => pickLink(e.target.value, false);
    pickLink(state.capSel, false);
  })();
}
// the trend chart: daily 95th percentile (dots) and peak (faint), the busy days' trend line carried on dashed into the
// future, the capacity and the "near full" line, and where they meet
function capChart(x, d){
  const s = x[d], cap = capOf(x, d), rows = x.days, k = d === 'in' ? 1 : 2, color = d === 'in' ? CAP_IN : CAP_OUT;
  const tr = s.trend, fc = s.forecast, today = CAP.today;
  const t0 = rows.length ? rows[0][0] : today, lastT = tr ? tr.last_day : rows.length ? rows[rows.length - 1][0] : today;
  const ahead = fc && cap ? Math.min(fc.horizon, Math.max(14, (fc.over_in != null ? fc.over_in : fc.full_in != null ? fc.full_in : 0) + 7)) : 0;
  const t1 = Math.max(today + 86400, lastT + ahead * 86400);      // (2.12.7) to the END of today: today's dot sat past the right edge
  const W = 900, H = 280, L = 86, R = 16, Tp = 14, B = 30;
  const busyAt = t => tr ? tr.busy + tr.slope * (t - lastT) / 86400 : 0;
  const top = Math.max(1, cap || 0, ...rows.map(r => r[k + 2]), tr ? busyAt(t1) : 0) * 1.08;
  const X = t => L + (t - t0) / Math.max(86400, t1 - t0) * (W - L - R), Y = v => Tp + (1 - v / top) * (H - Tp - B);
  const ticks = [...Array(5)].map((_, i) => top / 1.08 * i / 4);
  let g = ticks.map(v => `<line x1="${L}" x2="${W - R}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="cgrid"/><text x="${L - 8}" y="${(Y(v) + 4).toFixed(1)}" class="caxis" text-anchor="end">${esc(fmtR(v))}</text>`).join('');
  // (2.12.7, forum #126) a short history (a day or two) labels each day once, under its middle: the even split put the same date 3× on one spot
  const nDays = Math.round(Math.max(86400, t1 - t0) / 86400);
  if (nDays <= 7) for (let i = 0; i < nDays; i++) { const t = t0 + i * 86400 + 43200; g += `<text x="${X(t).toFixed(1)}" y="${H - 8}" class="caxis" text-anchor="middle">${esc(dMon(t))}</text>`; }
  else { const nT = Math.min(6, Math.max(2, Math.round(nDays / 7))); for (let i = 0; i <= nT; i++) { const t = t0 + (t1 - t0) * i / nT; g += `<text x="${X(t).toFixed(1)}" y="${H - 8}" class="caxis" text-anchor="${i === 0 ? 'start' : i === nT ? 'end' : 'middle'}">${esc(dMon(Math.min(t, t1 - 43200)))}</text>`; } }
  if (t1 > today + 86400) g += `<rect x="${X(today + 86400).toFixed(1)}" y="${Tp}" width="${(X(t1) - X(today + 86400)).toFixed(1)}" height="${H - Tp - B}" class="cfuture"/><text x="${(X(today + 86400) + 6).toFixed(1)}" y="${Tp + 14}" class="caxis">${T('forecast')}</text>`;
  if (cap) g += `<line x1="${L}" x2="${W - R}" y1="${Y(cap).toFixed(1)}" y2="${Y(cap).toFixed(1)}" class="ccap"/><text x="${L + 6}" y="${(Y(cap) - 6).toFixed(1)}" class="caxis ccapt">${T('capacity')} ${esc(fmtR(cap))}</text>`
    + `<line x1="${L}" x2="${W - R}" y1="${Y(cap * CAP.full_pct / 100).toFixed(1)}" y2="${Y(cap * CAP.full_pct / 100).toFixed(1)}" class="cfull"/><text x="${L + 6}" y="${(Y(cap * CAP.full_pct / 100) - 6).toFixed(1)}" class="caxis cfullt">${CAP.full_pct}%</text>`;
  g += `<polyline points="${rows.map(r => `${X(r[0] + 43200).toFixed(1)},${Y(r[k + 2]).toFixed(1)}`).join(' ')}" fill="none" stroke="${color}" stroke-opacity=".35" stroke-width="1.3"/>`;
  g += rows.map(r => `<circle cx="${X(r[0] + 43200).toFixed(1)}" cy="${Y(r[k]).toFixed(1)}" r="3.2" fill="${color}"${r[0] >= today ? ' fill-opacity=".45"' : ''}><title>${esc(dMon(r[0]))}: p95 ${esc(fmtR(r[k]))} · ${T('peak')} ${esc(fmtR(r[k + 2]))}</title></circle>`).join('');
  if (tr) {
    const a = t0 + 43200, b = lastT + 43200, clip = v => Math.max(0, Math.min(top, v));
    g += `<line x1="${X(a).toFixed(1)}" y1="${Y(clip(busyAt(a))).toFixed(1)}" x2="${X(b).toFixed(1)}" y2="${Y(clip(busyAt(b))).toFixed(1)}" class="ctrend"/>`;
    if (t1 > b) g += `<line x1="${X(b).toFixed(1)}" y1="${Y(clip(busyAt(b))).toFixed(1)}" x2="${X(t1).toFixed(1)}" y2="${Y(clip(busyAt(t1))).toFixed(1)}" class="ctrend cdash"/>`;
    for (const [key2, cls, lbl] of [['full_in', 'cfullt', `${CAP.full_pct}%`], ['over_in', 'ccapt', '100%']]) {
      const n = fc && fc[key2]; if (!n) continue;
      const t = lastT + n * 86400 + 43200; if (t > t1) continue;
      g += `<line x1="${X(t).toFixed(1)}" x2="${X(t).toFixed(1)}" y1="${Tp}" y2="${H - B}" class="cmark"/><circle cx="${X(t).toFixed(1)}" cy="${Y(busyAt(t)).toFixed(1)}" r="5" class="cmarkd"/>`
        + `<text x="${(X(t) - 6).toFixed(1)}" y="${(Y(busyAt(t)) - 10).toFixed(1)}" class="caxis ${cls}" text-anchor="end">${lbl} ≈ ${esc(dMon(t))}</text>`;
    }
  }
  return `<svg class="capchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${T('Trend and forecast')}">${g}</svg>
    <div class="legend caplegend"><span><i style="background:${color}"></i>${T('95th percentile of the day')}</span><span><i style="background:${color};opacity:.4"></i>${x.source && x.source !== 'flows' ? T('busiest minute of the day') : T('busiest 5 minutes of the day')}</span>${tr ? `<span><i class="lt"></i>${T('trend of the busy days')}</span>` : ''}${cap ? `<span><i class="lc"></i>${T('capacity')}</span>` : ''}</div>`;
}
async function capDetail(x, seq){
  if (!x) return;
  const d = state.capDir && x[state.capDir] ? state.capDir : x.worst;
  fill('capDetT', T('Trend and forecast'));
  fill('capDirBox', seg('capDir', [['in', T('In')], ['out', T('Out')]], d));
  wireSeg('capDir', v => { state.capDir = v; capDetail(x, seq); });
  const ch = fill('capChart', capChart(x, d)); if (ch) ch.classList.remove('loading');
  fill('capSay', capSentence({...x, worst:d}).replace(/\.\.( |$)/g, '.$1'));         // an abbreviation with a dot at the end of a sentence
  ['capHeat', 'capHosts', 'capSvcs'].forEach(id => { const el = document.getElementById(id); if (el) el.classList.add('loading'); });
  let r;
  try { r = await capApi('capacity/iface', {device:x.device, if:x.index}); } catch (e) { ['capHeat', 'capHosts', 'capSvcs'].forEach(id => { const el = fill(id, errBox(e)); if (el) el.classList.remove('loading'); }); return; }
  if (seq !== renderSeq || state.capSel !== `${x.device}|${x.index}`) return;
  // weekday × hour: share of the capacity when known, else of the busiest hour
  const grid = r.heat[d], cap = capOf(x, d), max = Math.max(1, ...grid.flat()), wd = WDAYS(), wds = [...Array(7)].map((_, i) => new Date(Date.UTC(2026, 0, 5 + i)).toLocaleDateString(LOC, {weekday:'short', timeZone:'UTC'}));
  // brightness against the busiest hour (the rhythm shows on a quiet link too), the colour by the share of the capacity
  const col = v => { const a = (.12 + .83 * v / max).toFixed(2), p = cap ? v / cap : 0;
    return v <= 0 ? 'rgba(120,160,255,.06)' : p >= CAP.full_pct / 100 ? `rgba(255,92,122,${a})` : p >= .7 ? `rgba(255,195,77,${a})` : `rgba(39,211,245,${a})`; };
  const heat = `<div class="capheat"><span></span>${[...Array(24)].map((_, h) => `<span class="hh">${h % 3 ? '' : h}</span>`).join('')}
    ${grid.map((row, w) => `<span class="wd">${esc(wds[w])}</span>${row.map((v, h) => `<i style="background:${col(v)}" title="${esc(wd[w])} ${String(h).padStart(2, '0')}:00 · ${esc(fmtR(v))}${cap ? ` · ${Math.round(100 * v / cap)}%` : ''}"></i>`).join('')}`).join('')}</div>
    <p class="note">${cap ? T('Brighter = busier; colour = share of the capacity: blue below 70%, amber above, red above {pct}%.', {pct:CAP.full_pct}) : T('Brighter = busier (the capacity is unknown).')} ${T('Direction: {dir}.', {dir:capDir(d)})}</p>`;
  const h = fill('capHeat', heat); if (h) h.classList.remove('loading');
  const half = `${dMon(r.from)} – ${dMon(r.mid)} → ${dMon(r.mid)} – ${dMon(r.to)}`;
  fill('capHalfH', half); fill('capHalfS', half);
  const list = (rows, kind) => { if (!rows.length) return `<div class="empty">${T('No traffic under this filter')}</div>`;
    const top = Math.max(...rows.map(o => o.recent + o.earlier), 1);
    return '<div class="blist">' + rows.map(o => { const ch = o.earlier ? Math.round(100 * (o.recent - o.earlier) / o.earlier) : null;
      return `<button class="brow" ${kind === 'hosts' ? 'data-host' : 'data-svc'}="${esc(o.k)}"><span class="n">${esc(o.name || o.k)}${o.name ? ` <span class="nat mono">${esc(o.k)}</span>` : ''}</span><span class="t">${fmtB(o.recent + o.earlier)}</span>
        <span class="p" style="color:${ch == null ? 'var(--warn)' : ch > 15 ? 'var(--warn)' : ch < -15 ? 'var(--ok)' : 'var(--ink2)'}">${ch == null ? T('new') : ch > 300 ? `×${Math.round(o.recent / o.earlier).toLocaleString(LOC)}` : `${ch > 0 ? '+' : ''}${ch}%`}</span>
        <span class="bar2" style="width:${(100 * (o.recent + o.earlier) / top).toFixed(1)}%"><i class="u" style="width:${(100 * o.earlier / ((o.recent + o.earlier) || 1)).toFixed(1)}%;background:rgba(120,160,255,.45)"></i><i class="d" style="flex:1;background:${d === 'in' ? CAP_IN : CAP_OUT}"></i></span></button>`; }).join('') + '</div>'
      + `<p class="note">${kind === 'hosts' ? T('Bar: the earlier half (grey) and the recent one (colour); the change is recent against earlier. Click a host for its details.') : T('Bar: the earlier half (grey) and the recent one (colour); the change is recent against earlier. Click a service to open it on the Services page.')}</p>`; };
  for (const [id, kind] of [['capHosts', 'hosts'], ['capSvcs', 'services']]) { const el = fill(id, list(r[kind], kind)); if (el) { el.classList.remove('loading'); wireFilters(el);
    el.querySelectorAll('[data-svc]').forEach(b => b.onclick = () => { putFilter({k:'service', v:b.dataset.svc, neg:false}); state.view = 'apps'; render(); }); } }
}
// ===================== (1.15.0) Usage: what each inside host downloaded and uploaded over a period =====================
// /api/usage — this month, last month or the last 7 – 365 days (as far as the edition keeps data), against the same
// length of time before it; visual first (Yegor's rule): cards, the days, who uses most and who changed, the table last.
const usageChange = (cur, prev) => prev ? Math.round(100 * (cur - prev) / prev) : null;
function usageDelta(cur, prev, big){        // ↑ 12% against the period before; new / — when there is nothing to compare with
  if (prev == null) return '';
  const ch = usageChange(cur, prev);
  if (ch == null) return cur ? `<span class="udelta up">${T('new')}</span>` : '';
  const col = Math.abs(ch) < 5 ? 'var(--ink2)' : ch > 0 ? 'var(--warn)' : 'var(--ok)';
  return `<span class="udelta${big ? ' big' : ''}" style="color:${col}">${ch > 0 ? '↑' : ch < 0 ? '↓' : '='} ${ch > 300 ? '×' + Math.round(cur / prev).toLocaleString(LOC) : Math.abs(ch) + '%'}</span>`;
}
// (2.13.0) Sites: every site at a glance — the cards and the map first, the table last (Yegor's rule); a click on a
// site opens the Overview narrowed to it (filter site:). The totals are its edge devices' (all of them when none is marked)
// (2.13.0, Yegor 01.12, mockup v4 made real) Sites: a NOC page. The map is full width and opens full screen; the lines
// between sites come from Path analysis' L3 topology (api/sites/graph, never address → site: client sites reuse private
// networks); download / upload are RELATIVE to a «Point of View» site (click a site, as in Path analysis), none = all
// sites alike (a mesh has no main site); a hub that carries traffic between two other sites shows it. Views as Path
// analysis: Classic (the Overview map's lines) · Lines (each direction its own arc), each user's own default. Then the pairs and the
// routes through a hub, what needs attention, a card per site and the table of every site.
// (2.13.0, Yegor 03.12) our lines between places are ARCS, never straight (as in Path analysis: our design everywhere), and
// they do not cross where another bend can avoid it. arcQuad = a quadratic arc a → b bent by k × the distance (k = 0 is a
// straight line); ECharts «lines» bend the same way with curveness = −k. arcRoute picks each line's bend: a clear
// round arc first (|k| near .22), then no crossing, no other line close by, and what the caller adds (site boxes, pins)
function arcQuad(a, b, k){
  const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2, dx = b[0] - a[0], dy = b[1] - a[1], c = [mx - dy * k, my + dx * k];
  const at = t => { const u = 1 - t; return [u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]]; };
  let L = 0, p = a; for (let t = .05; t <= 1.001; t += .05) { const q = at(t); L += Math.hypot(q[0] - p[0], q[1] - p[1]); p = q; }
  const off = (t, o) => { const [x, y] = at(t), dx_ = 2 * (1 - t) * (c[0] - a[0]) + 2 * t * (b[0] - c[0]), dy_ = 2 * (1 - t) * (c[1] - a[1]) + 2 * t * (b[1] - c[1]), n = Math.hypot(dx_, dy_) || 1;
    return [x - dy_ / n * o, y + dx_ / n * o]; };
  return {a, b, c, k, len:Math.max(1, L), at, off};
}
const ARC_K = [.22, -.22, .3, -.3, .15, -.15, .38, -.38, .46, -.46];
// lines: [{a:[x, y], b:[x, y], ka, kb}] (ka / kb: the ends' keys — lines meeting at a place may touch there), heaviest
// first; extra(i, g) → the caller's own cost of arc g for line i. → the arcs, in the order given
function arcRoute(lines, extra = () => 0, lens = false){
  // (03.12, Yegor) lens: a line is its two directions, each an arc on its own side (as the Geolocation map: one above,
  // one below) — the bend is then a size, not a side, and both arcs count for crossings
  const N = 18, R = 16, KS = lens ? [.2, .26, .14, .32, .1, .38] : ARC_K;
  const pts = g => { const r = []; for (let s = 0; s <= N; s++) r.push(g.at(s / N)); return r; };
  const segX = (p, q, r, s) => { const d = (q[0] - p[0]) * (s[1] - r[1]) - (q[1] - p[1]) * (s[0] - r[0]); if (!d) return false;
    const t = ((r[0] - p[0]) * (s[1] - r[1]) - (r[1] - p[1]) * (s[0] - r[0])) / d, u = ((r[0] - p[0]) * (q[1] - p[1]) - (r[1] - p[1]) * (q[0] - p[0])) / d; return t > 0 && t < 1 && u > 0 && u < 1; };
  const near = (q, ends) => ends.some(e => Math.hypot(q[0] - e[0], q[1] - e[1]) < R);
  const cost = (i, g, PP, laid) => { let c = (Math.abs(g.k) - (lens ? .2 : .22)) ** 2 * 160 + extra(i, g); const L = lines[i];
    for (const [j, o] of laid) { if (j === i) continue; const M = lines[j], shared = [];
      if (L.ka === M.ka || L.ka === M.kb) shared.push(L.a); if (L.kb === M.ka || L.kb === M.kb) shared.push(L.b);
      for (const P of PP) for (const Q of o.PP) {
        for (let s = 0; s < N; s++) { if (near(P[s], shared) && near(P[s + 1], shared)) continue;
          for (let t = 0; t < N; t++) { if (near(Q[t], shared) && near(Q[t + 1], shared)) continue; if (segX(P[s], P[s + 1], Q[t], Q[t + 1])) c += 600; } }
        for (let s = 2; s < N - 1; s += 2) for (let t = 2; t < N - 1; t += 2) { const d = Math.hypot(P[s][0] - Q[t][0], P[s][1] - Q[t][1]); if (d < 26) c += (26 - d) * .8; } } }
    return c; };
  const best = (i, laid) => { let b = null; for (const k of KS) { const g = arcQuad(lines[i].a, lines[i].b, k), PP = lens ? [pts(g), pts(arcQuad(lines[i].b, lines[i].a, k))] : [pts(g)], c = cost(i, g, PP, laid); if (!b || c < b.c) b = {g, PP, c}; } return b; };
  const out = new Map();
  lines.forEach((_, i) => { const b = best(i, out); out.set(i, {g:b.g, PP:b.PP}); });
  // then each line again against all the others (a later heavy line may have taken the room an earlier one needed)
  for (let round = 0; round < (lines.length <= 40 ? 2 : 0); round++) lines.forEach((_, i) => { const b = best(i, out); out.set(i, {g:b.g, PP:b.PP}); });
  return lines.map((_, i) => out.get(i).g);
}
const ST_EYE = 'M1.5 9S4.2 4 9 4s7.5 5 7.5 5-2.7 5-7.5 5S1.5 9 1.5 9zM9 11a2 2 0 1 0 0-4a2 2 0 0 0 0 4z',
  ST_HUB = 'M9 11a2 2 0 1 0 0-4a2 2 0 0 0 0 4zM3 4l4.5 3.6M15 4l-4.5 3.6M3 14l4.5-3.6M15 14l-4.5-3.6',
  ST_LINK = 'M7 11l4-4M6 8L4.5 9.5a2.5 2.5 0 0 0 3.5 3.5L9.5 11.5M12 10l1.5-1.5A2.5 2.5 0 0 0 10 5L8.5 6.5',
  ST_BELL = 'M4.5 12.5V8a4.5 4.5 0 0 1 9 0v4.5l1.5 1.5h-12zM7.5 15.5a1.5 1.5 0 0 0 3 0';
const LAMP_I = 'M9 2.2a5 5 0 0 0-3 9c.6.5.9 1.1.9 1.8h4.2c0-.7.3-1.3.9-1.8a5 5 0 0 0-3-9M7 15.2h4M7.6 17h2.8';
// (2.13.0, Yegor 03.12) two views: «Lines» (was «Two lanes») and Classic; the former «Lines» differed only in colour
const ST_VIEWS = () => [['classic', T('Classic')], ['lanes', T('Lines')]];
// (2.13.0, Yegor 03.12) the map view the user chose (wheel / drag): kept across the page's own refreshes — each refresh
// built the map again fitted to the sites, so a zoom went back after a minute; a new visit of the page fits again
let ST_GEO = null;
// (2.13.0, Yegor 03.12) a line's bend and a site box's place are worked out once and then KEPT — when the map is dragged or
// zoomed and at the page's own refresh (a line that changed shape read as «the traffic took another way»); a new visit
// works them out again. ST_BEND: «a|b» → k; ST_BOX: site → its box's offset from its point
let ST_BEND = new Map(), ST_BOX = new Map();
// (2.14.0) how long ago, in words (the same texts as the page of DNS names)
const agoAt = t => { const s = Math.floor(Date.now() / 1000) - t; return s < 3600 ? T('{n} min ago', {n:Math.max(1, Math.round(s / 60))}) : s < 86400 ? T('{n} h ago', {n:Math.round(s / 3600)}) : T('{n} d ago', {n:Math.round(s / 86400)}); };
function vSites(){
  const v = document.getElementById('view');
  // (2.13.0, Yegor 30.11) «Default» always exists, so the page is always there (a server before it: the Overview)
  if (!(META.sites || []).length) { state.view = 'overview'; render(); return; }
  if (!SOFT_BUSY) { ST_GEO = null; ST_BEND = new Map(); ST_BOX = new Map(); }
  v.innerHTML = `<div class="grid"><div id="stKpi" style="display:contents"><div class="glass kcard s3 loading"></div><div class="glass kcard s3 loading"></div><div class="glass kcard s3 loading"></div><div class="glass kcard s3 loading"></div></div>
    <section class="glass panel s8 st-map" id="stMapSec">${ph('globe', T('Sites on the map'), '', '<span id="stTools" class="st-tools"></span>', false, maxBtn())}
      <div class="st-mapbox loading" data-wait="map" id="stBox"><div id="stMap"></div><canvas id="stFx"></canvas><div id="stBoxes"></div>
        <div class="st-legend legend" id="stLegend"></div><div id="stStrip"></div><div class="st-povcard" id="stPovCard"></div><div class="st-hint nat" id="stHint"></div></div></section>
    <div class="s4 st-side"><section class="glass panel" id="stAttn" hidden>${ph(ST_BELL, T('Needs attention'), '<span id="stAttnSub"></span>')}<div id="stAttnBox"></div></section>
      <section class="glass panel st-pairs">${ph(ST_LINK, T('Between sites'), T('every pair and the routes carried through a hub · click a row to see it on the map'))}<div id="stPairs" class="loading"></div></section></div>
    <div id="stCards" class="s12 sitecards st-cards"></div>
    <section class="glass panel s12">${ph('list', T('All sites'), `<span id="stSub"></span>`)}<div id="stTable" class="loading"></div></section></div>`;
  // the column beside the map fits again when the page's width changes (the map's height stays)
  if (window.ResizeObserver) { const ro = new ResizeObserver(() => requestAnimationFrame(() => { if (D) fitSide(); })); ro.observe(document.getElementById('stMapSec')); onCleanup(() => ro.disconnect()); }
  const seq = renderSeq, qs = new URLSearchParams({...periodParams(), t:state.traffic, f:JSON.stringify(state.filters)});
  let D = null, by = {}, chart = null, fx = null, ctx = null, G = [], LS = [], parts = [], last = 0, acc = new Map(), RECTS = [], TAKEN = [], FIXED = [], raf = 0, TOP6 = new Set();
  let pov = state.stPov || null, sel = null, selT = null;
  const defView = () => { const v = ((ME && ME.prefs) || {}).sites_view; return v === 'classic' ? 'classic' : 'lanes'; };    // a saved «lines» = the Lines of now
  let VIEW = ['classic', 'lanes'].includes(state.stView) ? state.stView : defView();
  const rps = x => { const v = x.flows / D.secs; return v >= 10 ? fmtN(v) : v.toFixed(1); };    // (2.13.0) records/s of a site
  const mbit = b => b * 8 / D.secs / 1e6, M = x => x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
  const touches = (p, n) => p.a === n || p.b === n;
  const openSite = name => { state.filters = state.filters.filter(f => f.k !== 'site' && f.k !== 'device'); putFilter({k:'site', v:name, neg:false}); state.view = 'overview'; render(); };
  const place = x => x.city ? `${esc(x.city)}${x.country ? ', ' + esc(ccName(x.country)) : ''}` : x.country ? esc(ccName(x.country)) : '';
  // (03.12, a real 2.13 VM) a site is silent while others send: when no device at all sends, that is the collector or the
  // whole network (the banner at the top says so) — as the «Site went silent» event
  let anyOn = true;
  // (2.14.0, #23) a site by networks sends no NetFlow: quiet = nothing reached its networks for its own minutes (server side)
  const quiet = x => x.kind === 'nets' ? !!x.quiet : anyOn && x.devices.length && !x.online;
  const vtag = x => x.kind === 'nets' ? `<span class="st-tg virt" title="${T('A site by networks: it sends no flows of its own; its traffic is seen through the devices of your sites')}">${T('by networks')}</span>` : '';
  // (review round 3) a time known only from an hour's totals is said as such, never as an exact moment
  const lastTxt = x => x.last_how === 'unknown' ? T('last traffic unknown: detection is off') : x.last_how === 'pending' ? T('looking for its traffic…') : x.last_how === 'error' ? T('its traffic could not be read — see the collector log') : !x.last ? T('no traffic in a day')
    : x.last_how === 'hour' ? T('traffic in the hour to {t}', {t:agoAt(x.last)}) : T('traffic {t}', {t:agoAt(x.last)});
  const noSince = x => x.kind === 'nets' ? T('no traffic since {t}', {t:since(x)}) : T('no flows since {t}', {t:since(x)});
  const since = x => x.last ? evTime(new Date(x.last * 1000).toISOString().slice(0, 19).replace('T', ' ')) : T('over a day ago');
  // relative to the point of view: hops from it (Path analysis: hops from the internet); the nearer end sends «download»
  const hops = () => { const h = new Map(); if (!pov) return h; h.set(pov, 0); const q = [pov];
    while (q.length) { const c = q.shift(); for (const p of D.P) { const o = p.a === c ? p.b : p.b === c ? p.a : null; if (o && !h.has(o)) { h.set(o, h.get(c) + 1); q.push(o); } } } return h; };
  const rel = (p, H) => { const aNear = (H.get(p.a) ?? 99) <= (H.get(p.b) ?? 99); return {aNear, down:aNear ? p.ab : p.ba, up:aNear ? p.ba : p.ab}; };
  const povSum = n => { let d = 0, u = 0; for (const p of D.P) { if (p.a === n) { u += p.ab; d += p.ba; } else if (p.b === n) { u += p.ba; d += p.ab; } }
    return {d, u, carried:D.T.filter(t => t.hub === n).reduce((a, t) => a + t.bytes, 0)}; };
  (async () => {
    let s, g;
    try { [s, g] = await Promise.all([apiFetch(`api/sites/summary?${qs}`), apiFetch(`api/sites/graph?${qs}`)]); }
    catch (e) { ['stPairs', 'stAttnBox', 'stTable'].forEach(id => fill(id, errBox(e))); return; }
    if (seq !== renderSeq) return;
    // (2.13.0) an empty «Default» (every device is in a site of its own) is left out here; Settings → Devices shows it
    const sites = s.sites.filter(x => !x.default || x.devices.length || s.sites.length === 1);
    anyOn = sites.some(x => x.online > 0);
    const S = sites.filter(x => x.lat != null).map(x => ({...x, ll:[x.lon, x.lat]}));
    by = Object.fromEntries(S.map(x => [x.name, x]));
    const P = g.pairs.filter(p => by[p.a] && by[p.b]).map(p => ({...p, silent:['gap', 'silent'].includes(p.state) || quiet(by[p.a]) || quiet(by[p.b])}));
    D = {S, P, T:g.transit.filter(t => by[t.hub] && by[t.a] && by[t.b]), main:g.main, secs:g.secs, sites, s};
    if (pov && !by[pov]) pov = null;
    kpis(); tools(); pairs(); attention(); cards(); table(); map();
  })();

  function kpis(){
    const devs = D.sites.reduce((a, x) => a + x.devices.length, 0), q = D.sites.filter(quiet), carried = D.T.reduce((a, t) => a + t.bytes, 0);
    const kc = (ic, k, val, sub, warn) => `<section class="glass panel kcard s3" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO[ic] || ic, 22)}</span><span class="k">${k}</span><span class="v"${warn ? ' style="color:#FFB84D"' : ''}>${val}</span><span class="nat" style="grid-column:2">${sub}</span></section>`;
    fill('stKpi', kc(SITE_ICON, T('Sites'), D.sites.length, Tn(devs, '{n} device in them', '{n} devices in them') + (D.P.length > 1 ? ' · ' + (D.main ? T('main: {s}', {s:esc(D.main)}) : T('a mesh: no main site')) : ''))
      + kc('pulse', T('Sites on air'), `${anyOn ? D.sites.length - q.length : 0} / ${D.sites.length}`, !anyOn ? T('no device sends: see the note at the top') : q.length ? [q.filter(x => x.kind !== 'nets'), q.filter(x => x.kind === 'nets')].filter(g => g.length).map(g => esc(g.map(x => x.name).join(', ')) + ': ' + noSince(g[0])).join(' · ') : T('every site sends'), q.length || !anyOn)
      + kc(ST_LINK, T('Between sites'), fmtB(D.P.reduce((a, p) => a + p.ab + p.ba, 0)), `${Tn(D.P.length, '{n} site pair', '{n} site pairs')} · ${rangeLabel()}`)
      + kc(ST_HUB, T('Carried for other sites'), fmtB(carried), D.T.length ? `${esc([...new Set(D.T.map(t => t.hub))].join(', '))} · ${Tn(D.T.length, '{n} route through it', '{n} routes through them')}` : T('no site carries traffic for others')));
      }
  function tools(){
    const def = defView();
    fill('stTools', `<span class="nat">${T('Seen from')}</span><label class="sel glass st-pov">${icon(ST_EYE, 16)}<select id="stPov" aria-label="${T('Seen from')}"><option value="">${T('all sites alike')}</option>${D.S.map(x => `<option${x.name === pov ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <span class="nat">${T('View')}</span><div class="seg st-scale">${ST_VIEWS().map(([k, l]) => `<button type="button" data-sv="${k}" aria-pressed="${k === VIEW}"${k === def ? ` title="${T('Your default view')}"` : ''}>${k === def ? `<span class="lamp on" aria-hidden="true">${icon(LAMP_I, 13)}</span>` : ''}${l}</button>`).join('')}</div>
      <button type="button" class="btn lampbtn" id="stDef" ${VIEW === def ? 'disabled' : ''}><span class="lamp${VIEW === def ? ' on' : ''}" aria-hidden="true">${icon(LAMP_I, 14)}</span>${VIEW === def ? T('Your default view') : T('Make it my default')}</button>`);
    document.getElementById('stPov').onchange = e => setPov(e.target.value || null);
    document.querySelectorAll('[data-sv]').forEach(b => b.onclick = () => { VIEW = state.stView = b.dataset.sv; tools(); classic(); });
    document.getElementById('stDef').onclick = async () => { const b = document.getElementById('stDef'); b.disabled = true;
      try { ME = await apiPost('me/prefs', {prefs:{sites_view:VIEW}}); } catch (e) { b.disabled = false; alert(e.message); return; } tools(); };
  }
  function setPov(n){ pov = state.stPov = n; sel = selT = null; const s = document.getElementById('stPov'); if (s) s.value = n || ''; pairs(); povCard(); boxes(); legend(); classic(); }

  // between sites: with a point of view ↓/↑ as that site sees them (cyan / orange); without: both directions of the pair
  // in the «between sites» colour; the routes through a hub below
  function pairs(){
    const H = hops(), rows = D.P.map((p, i) => ({p, i})), mx = Math.max(1, ...D.P.map(p => p.ab + p.ba)), many = D.P.length > 12;
    const show = many ? rows.filter(r => !pov || touches(r.p, pov)).slice(0, 12) : rows;
    let html = !D.P.length ? `<div class="empty">${D.S.length < 2 ? T('One site on the map: lines between sites appear with a second site.') : T('No link between your sites was found: Path analysis finds them by a shared subnet (a tunnel), LLDP or a link set by hand.')}</div>`
      : '<div class="blist">' + show.map(({p, i}) => { const t = p.ab + p.ba, r = rel(p, H), mine = pov && touches(p, pov);
      const a = mine && p.b === pov ? p.b : p.a, b = a === p.a ? p.b : p.a, down = mine ? (p.a === pov ? p.ba : p.ab) : r.down, up = mine ? (p.a === pov ? p.ab : p.ba) : r.up;
      const vals = p.silent ? `<span style="color:${AMBER}">${T('silent')}</span>` : pov ? `<span class="d">↓${M(mbit(down))}</span> <span class="u">↑${M(mbit(up))}</span>` : `${M(mbit(t))} ${T('Mbit/s')}`;
      const bar = pov ? `<i class="d" style="width:${(100 * down / (t || 1)).toFixed(1)}%;background:${C.down}"></i><i class="u" style="flex:1;background:${C.up}"></i>`
        : `<i class="d" style="width:${(100 * p.ab / (t || 1)).toFixed(1)}%;background:${C.int}"></i><i class="u" style="flex:1;background:${hexA(C.int, .55)}"></i>`;
      return `<button type="button" class="brow ${i === sel ? 'on' : ''} ${pov && !mine ? 'far' : ''} ${p.silent ? 'silent' : ''}" data-i="${i}"><span class="n">${esc(a)}<span class="arr">⇄</span>${esc(b)}</span><span class="t">${fmtB(t)}</span><span class="p">${vals}</span>
        <span class="bar2" style="width:${(100 * t / mx).toFixed(1)}%">${p.silent ? `<i style="flex:1;background:${AMBER}"></i>` : bar}</span>
        ${i === sel ? `<span class="st-det">${p.tunnels && p.tunnels.length ? `<span>${p.tunnels.map(([d, n]) => T('through interface #{i} of {dev}', {i:n, dev:esc(devLabel(d))})).join(' · ')}</span>` : ''}<span>${p.links.map(l => `${esc(devLabel(l[0]))} <span class="mono">${esc(l[1])}</span> ⇄ ${esc(devLabel(l[3]))} <span class="mono">${esc(l[4])}</span>`).join(' · ')}</span><span>${esc(p.a)} → ${fmtB(p.ab)} · ${esc(p.b)} → ${fmtB(p.ba)} · ${T('average for the period')}</span>${p.services.length ? `<span>${p.services.map(([n]) => `<span class="tag">${esc(dv(n))}</span>`).join(' ')}</span>` : ''}</span>` : ''}</button>`; }).join('');
    if (D.T.length) html += `<div class="st-sub nat">${icon(ST_HUB, 14)} ${T('carried through a hub')}</div>` + D.T.map((t, j) => `<button type="button" class="brow ${selT === j ? 'on' : ''}" data-t="${j}"><span class="n">${esc(t.a)}<span class="arr">⇄</span>${esc(t.b)} <span class="tag">${T('via {s}', {s:esc(t.hub)})}</span></span><span class="t">${fmtB(t.bytes)}</span><span class="p">${M(mbit(t.bytes))} ${T('Mbit/s')}</span>
      <span class="bar2" style="width:${(100 * t.bytes / mx).toFixed(1)}%"><i style="flex:1;background:repeating-linear-gradient(90deg,${C.int} 0 6px,transparent 6px 9px)"></i></span></button>`).join('');
    const el = fill('stPairs', html + (D.P.length ? '</div>' : '')); if (!el) return; el.classList.remove('loading'); requestAnimationFrame(fitSide);
    el.querySelectorAll('[data-i]').forEach(r => r.onclick = () => { sel = +r.dataset.i === sel ? null : +r.dataset.i; selT = null; pairs(); boxes(); classic(); });
    el.querySelectorAll('[data-t]').forEach(r => r.onclick = () => { selT = +r.dataset.t === selT ? null : +r.dataset.t; sel = null; pairs(); boxes(); classic(); });
  }
  // (2.13.0, Yegor 03.12) the column beside the map never scrolls: it shows what fits — the smallest pairs give way first
  // (never the chosen one), then the routes through a hub; a «N more — show all» row opens the column to its full length,
  // «Show fewer» closes it again. Needs attention the same way (its first items stay)
  let sideOpen = false;
  function fitSide(){
    const side = document.querySelector('.st-side'); if (!side) return;
    side.classList.toggle('open', sideOpen);
    for (const [id, pick] of [['stAttnBox', b => [...b.querySelectorAll('.alert')].slice(1).reverse()],      // the first one always stays
                              ['stPairs', b => [...b.querySelectorAll('.brow[data-i]:not(.on):not(.silent)')].reverse().concat([...b.querySelectorAll('.brow[data-t]:not(.on)')].reverse(),
                                [...b.querySelectorAll('.brow.silent:not(.on)')].reverse())]]) {     // a silent pair gives way last
      const box = document.getElementById(id); if (!box || box.closest('[hidden]')) continue;
      box.querySelectorAll('.st-more').forEach(e => e.remove()); box.querySelectorAll('[data-fit]').forEach(e => { e.hidden = false; delete e.dataset.fit; });
      const list = box.querySelector('.blist, .alerts') || box, more = n => { let m = box.querySelector('.st-more');
        if (!m) { m = document.createElement('button'); m.type = 'button'; m.className = 'st-more'; m.onclick = () => { sideOpen = !sideOpen; fitSide(); }; list.appendChild(m); }
        m.textContent = n ? T('{n} more — show all', {n}) : T('Show fewer'); };
      if (sideOpen) { if (box.dataset.had) more(0); continue; }
      delete box.dataset.had;
      if (box.scrollHeight <= box.clientHeight + 1) continue;
      const rows = pick(box); let n = 0; more(1);
      for (const r of rows) { if (box.scrollHeight <= box.clientHeight + 1) break; r.hidden = true; r.dataset.fit = 1; n++; more(n); }
      box.dataset.had = 1;
      const sub = box.querySelector('.st-sub'); if (sub && !box.querySelector('.brow[data-t]:not([hidden])')) { sub.hidden = true; sub.dataset.fit = 1; }
    }
  }
  function attention(){
    const q = D.sites.filter(quiet), part = D.sites.filter(x => anyOn && !quiet(x) && x.online < x.devices.length), ev = D.sites.filter(x => x.events_crit || x.events_warn);
    const row = (sev, title, text, when, acts = '') => `<div class="alert ${sev}"><span class="sev">${sev === 'info' ? 'i' : '!'}</span><div class="body"><b>${title}</b><p>${text}</p></div><div class="meta"><span>${when}</span><span class="acts">${acts}</span></div></div>`;
    const items = q.filter(x => x.kind === 'nets').map(x => row('warn', T('{s} went quiet', {s:esc(x.name)}), T('No traffic to or from its networks since {t} — you asked to be told after {m} min. Check the tunnel or the link to it.', {t:since(x), m:x.quiet_min}), since(x), `<button class="btn" data-open="${esc(x.name)}">${T('Open site')}</button>`))
      .concat(q.filter(x => x.kind !== 'nets').map(x => row('crit', T('{s} went silent', {s:esc(x.name)}), Tn(x.devices.length, 'No flows from its device since {t}.', 'No flows from its {n} devices since {t}.', {t:since(x)}) + (D.P.some(p => touches(p, x.name) && ['gap', 'silent'].includes(p.state)) ? ' ' + T('The link to it is down too, not only the flow export.') : ''), since(x), `<button class="btn" data-open="${esc(x.name)}">${T('Open site')}</button>`)))
      .concat(part.map(x => row('warn', T('{s}: {n} of {all} devices silent', {s:esc(x.name), n:x.devices.length - x.online, all:x.devices.length}), T('Its other devices send; check the export of the silent ones in Settings → Devices.'), '', `<button class="btn" data-open="${esc(x.name)}">${T('Open site')}</button>`)))
      .concat(ev.map(x => row(x.events_crit ? 'crit' : 'warn', `${esc(x.name)}: ${Tn(x.events, '{n} event', '{n} events')}`, T('Security events of its devices in the period.'), rangeLabel(), `<button class="btn" data-evsite="${esc(x.name)}">${T('Events')}</button>`)))
      .concat(D.s.overlap ? [row('warn', Tn(D.s.overlap.n, '{n} inside address is in more than one site', '{n} inside addresses are in more than one site') + (D.s.overlap.more ? '+' : ''),
        T('Sites that reuse the same private networks: with all sites chosen, such an address is counted as one host. Choose a site at the top to see each apart.') + ' '
        + D.s.overlap.examples.map(([ip, ss]) => `<span class="mono">${esc(ip)}</span> — ${esc(ss.join(', '))}`).join(' · '), '')] : [])
      ;
    // (2.13.0, Yegor 03.12) beside the map, above «Between sites»: shown only when something needs attention (the routes
    // through a hub are no problem — «Between sites» and the KPI show them)
    const sec = document.getElementById('stAttn'); if (sec) sec.hidden = !items.length;
    fill('stAttnSub', Tn(items.length, '{n} item', '{n} items'));
    const el = fill('stAttnBox', `<div class="alerts">${items.join('')}</div>`); if (!el) return; requestAnimationFrame(fitSide);
    el.querySelectorAll('[data-open]').forEach(b => b.onclick = () => openSite(b.dataset.open));
    el.querySelectorAll('[data-evsite]').forEach(b => b.onclick = () => { state.filters = state.filters.filter(f => f.k !== 'site'); putFilter({k:'site', v:b.dataset.evsite, neg:false}); state.view = 'threats'; render(); });
  }
  function cards(){
    const dot = x => x.kind === 'nets' ? (x.quiet ? 'warn' : 'virt') : !x.devices.length || !anyOn ? 'off' : x.online === x.devices.length ? 'ok' : x.online ? 'warn' : 'crit';
    const card = x => `<button type="button" class="glass sitecard${x.kind === 'nets' ? ' virt' : ''}" data-open="${esc(x.name)}"><span class="sdot ${dot(x)}"></span>
      <span class="sc-name">${esc(x.name)}${vtag(x)}</span><span class="nat sc-place">${place(x) || '&nbsp;'}</span>
      <span class="sc-v"><b class="d">↓ ${fmtB(x.down)}</b><b class="u">↑ ${fmtB(x.up)}</b></span>
      ${sparkSvg(x.series.map(r => r[1]), C.down)}
      <span class="sc-meta">${quiet(x) ? `<span style="color:${AMBER}">${noSince(x)}</span>` : x.top_service ? `<span>${T('top')}: <b>${esc(dv(x.top_service))}</b></span>` : ''}<span>${x.kind === 'nets' ? (quiet(x) ? '' : esc(lastTxt(x))) : T('{on} of {n} on air', {on:x.online, n:x.devices.length})}</span><span class="mono">${rps(x)} ${T('records/s')}</span>${x.events ? `<span class="pill ${x.events_crit ? 'crit' : x.events_warn ? 'warn' : 'info'}">${Tn(x.events, '{n} event', '{n} events')}</span>` : ''}</span></button>`;
    const un = D.s.unassigned;
    fill('stCards', D.sites.map(card).join('') + (un ? `<div class="glass sitecard rest"><span class="sc-name">${T('Not in a site')}</span><span class="nat">${Tn(un.devices.length, '{n} device', '{n} devices')}: ${esc(un.devices.map(devLabel).join(', '))}</span></div>` : ''));
    document.querySelectorAll('#stCards [data-open]').forEach(b => b.onclick = () => openSite(b.dataset.open));
  }
  function table(){
    fill('stSub', Tn(D.sites.length, '{n} site', '{n} sites'));
    const t = document.getElementById('stTable'); if (!t) return; t.classList.remove('loading');
    t.innerHTML = `<div class="tw"><table><thead><tr><th>${T('Name')}</th><th>${T('Place')}</th><th>${T('Devices')}</th><th class="num">${T('On air')}</th><th class="num">${T('Downloaded')}</th><th class="num">${T('Uploaded')}</th><th class="num">${T('Records/s')}</th><th>${T('Top service')}</th><th class="num">${T('Events')}</th></tr></thead><tbody>
      ${D.sites.map(x => `<tr class="click" style="cursor:pointer" data-open="${esc(x.name)}"><td><b>${esc(x.name)}</b></td><td>${place(x) || '—'}</td><td>${x.kind === 'nets' ? `<span class="mono">${esc([...x.nets, ...x.ifaces.map(([d, i]) => `${devLabel(d)} #${i}`)].join(', '))}</span>` : x.devices.map(ip => `${x.edge.includes(ip) ? '★ ' : ''}${esc(devLabel(ip))}`).join(', ') || '—'}</td>
        <td class="num">${x.kind === 'nets' ? esc(lastTxt(x)) : `${x.online}/${x.devices.length}`}</td><td class="num mono">${fmtB(x.down)}</td><td class="num mono">${fmtB(x.up)}</td><td class="num mono">${rps(x)}</td><td>${x.top_service ? esc(dv(x.top_service)) : '—'}</td><td class="num">${x.events || '—'}</td></tr>`).join('')}</tbody></table></div>`;
    t.querySelectorAll('[data-open]').forEach(r => r.onclick = () => openSite(r.dataset.open));
  }
  function povCard(){
    const el = document.getElementById('stPovCard'); if (!el) return;
    if (!pov) { el.innerHTML = `<b>${T('All sites alike')}</b><span class="nat">${D.P.length > 1 ? (D.main ? T('{s} carries most of the traffic between sites: it is the main site.', {s:esc(D.main)}) : T('A mesh: no site carries most of the traffic.')) + ' ' : ''}${T('Click a site to look from it: its traffic turns into ↓ download and ↑ upload.')}</span>`; return; }
    const x = povSum(pov), np = D.P.filter(p => touches(p, pov)).length;
    el.innerHTML = `<b>${icon(ST_EYE, 14)} ${T('Seen from {s}', {s:esc(pov)})}</b><span><span class="d">↓ ${fmtB(x.d)}</span> · <span class="u">↑ ${fmtB(x.u)}</span> ${Tn(np, 'with {n} site', 'with {n} sites')}</span>${x.carried ? `<span>${icon(ST_HUB, 13)} ${T('carries {v} between other sites', {v:`<b>${fmtB(x.carried)}</b>`})}</span>` : ''}<button type="button" class="btn tiny" data-allsites>${T('All sites alike')}</button>`;
    el.querySelector('[data-allsites]').onclick = () => setPov(null);
  }
  // the panels over the map (legend, banner, the point-of-view card, the hint): no box and no speed under them. Again each
  // time the legend changes — «Seen from» makes it longer, and a speed went under it (03.12)
  function fixedRects(){
    if (!fx) return; const box = fx.parentNode.getBoundingClientRect();
    FIXED = [...fx.parentNode.querySelectorAll('.st-legend,.st-strip,.st-povcard,.st-hint')].filter(e => e.offsetWidth).map(e => { const b = e.getBoundingClientRect(); return {x:b.left - box.left - 6, y:b.top - box.top - 6, w:b.width + 12, h:b.height + 12}; });
  }
  function legend(){
    const el = document.getElementById('stLegend'); if (!el) return;
    el.innerHTML = pov ? `<span><i class="bar" style="background:${C.down}"></i>${T('download to {s}', {s:esc(pov)})}</span><span><i class="bar" style="background:${C.up}"></i>${T('upload from it')}</span>${D.T.length ? `<span><i class="bar dash" style="color:${C.int}"></i>${T('through a hub')}</span>` : ''}<span><i class="bar dash" style="color:${AMBER}"></i>${T('silent')}</span>`
      : `<span><i class="bar" style="background:${C.int}"></i>${T('between sites, both ways')}</span>${D.T.length ? `<span><i class="bar dash" style="color:${C.int}"></i>${T('through a hub')}</span>` : ''}<span><i class="bar dash" style="color:${AMBER}"></i>${T('silent')}</span>`;
    fill('stHint', pov ? T('click another site to look from it · click a line to see what goes over it') : T('click a site to look from it · click a line to see what goes over it'));
    const q = D.sites.filter(quiet);
    fill('stStrip', q.length ? `<div class="st-strip"><span class="sev">!</span><span>${`<b>${esc(q[0].name)}</b>`}: ${noSince(q[0])}${q.length > 1 ? ` · ${T('{n} more', {n:q.length - 1})}` : ''}</span><button type="button" class="btn tiny" data-attn>${T('Details')} ↓</button></div>` : '');
    const a = document.querySelector('[data-attn]'); if (a) a.onclick = () => document.getElementById('stAttn').scrollIntoView({behavior:'smooth'});
    fixedRects();
  }

  // ---------------- the map ----------------
  const SPR = {};
  const sprite = col => { if (SPR[col]) return SPR[col]; const c = document.createElement('canvas'), n = 32; c.width = c.height = n; const g = c.getContext('2d');
    const gr = g.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2); gr.addColorStop(0, '#ffffff'); gr.addColorStop(.2, col); gr.addColorStop(.5, col + '55'); gr.addColorStop(1, col + '00');
    g.fillStyle = gr; g.fillRect(0, 0, n, n); return (SPR[col] = c); };
  const px = ll => chart.convertToPixel('geo', ll);
  const quad = arcQuad;
  const LW = 3;            // two lanes: one per direction, 6 px apart
  const bkey = p => p.a < p.b ? p.a + '|' + p.b : p.b + '|' + p.a;
  // each pair: g = a → b and g2 = b → a, both bent the same way from their own start = one arc on each side (a lens)
  const pairGeom = (i, k) => { const p = D.P[i], a = px(by[p.a].ll), b = px(by[p.b].ll), s_ = p.a < p.b ? 1 : -1;
    return {i, p, g:arcQuad(a, b, k * s_), g2:arcQuad(b, a, k * s_)}; };
  function layout(route){   // route: work the bends out (arcRoute, lenses: no crossing, clear of boxes and points); else the kept ones
    if (!route && D.P.every(p => ST_BEND.has(bkey(p)))) { G = D.P.map((p, i) => pairGeom(i, ST_BEND.get(bkey(p)))); return; }
    const pins = D.S.map(x => ({n:x.name, p:px(x.ll)}));
    const hit = (x, y, own) => { let c = 0;
      for (const r of RECTS) if (!own.includes(r.n) && x > r.x - 6 && x < r.x + r.w + 6 && y > r.y - 6 && y < r.y + r.h + 6) c += 30;
      for (const q of pins) if (!own.includes(q.n) && Math.hypot(q.p[0] - x, q.p[1] - y) < 18) c += 40; return c; };
    const order = D.P.map((p, i) => i).sort((x, y) => (D.P[y].ab + D.P[y].ba) - (D.P[x].ab + D.P[x].ba));
    const ends = i => { const p = D.P[i], s_ = p.a < p.b; return s_ ? [p.a, p.b] : [p.b, p.a]; };   // a fixed order: the bend means the same side
    const gs = arcRoute(order.map(i => { const [x, y] = ends(i); return {a:px(by[x].ll), b:px(by[y].ll), ka:x, kb:y}; }),
      (j, g) => { const [x, y] = ends(order[j]), g2 = arcQuad(g.b, g.a, g.k); let c = 0;
        for (const gg of [g, g2]) for (let t = .04; t <= .96; t += .03) { const [qx, qy] = gg.at(t); c += hit(qx, qy, [x, y]); } return c; }, true);
    order.forEach((i, j) => ST_BEND.set(bkey(D.P[i]), gs[j].k));
    G = D.P.map((p, i) => pairGeom(i, ST_BEND.get(bkey(p))));
  }
  const compact = x => D.S.length > 10 && x.name !== pov && !quiet(x) && x.name !== D.main && !(sel != null && touches(D.P[sel], x.name)) && !(selT != null && [D.T[selT].a, D.T[selT].b, D.T[selT].hub].includes(x.name));
  function placeBoxes(W, H, mode){   // mode: 'fresh' = every box anew; 'move' = all kept (the map moves); else kept unless in the way
    const pts = [];
    for (const L of G) if (L) for (const g of [L.g, L.g2]) for (let t = .03; t <= .97; t += .03) pts.push(g.at(t));
    const pins = D.S.map(x => px(x.ll)), done = [];
    const costAt = (x, cx, cy, w, h, bx, by_) => { let cost = Math.hypot(bx + w / 2 - cx, by_ + h / 2 - cy) * .05;
      if (bx < 4 || by_ < 4 || bx + w > W - 4 || by_ + h > H - 4) cost += 1000;
      for (const [qx, qy] of pts) if (qx > bx - 6 && qx < bx + w + 6 && qy > by_ - 6 && qy < by_ + h + 6) cost += 60;     // (03.12) a box never lies on a line
      for (const q of pins) if (q[0] > bx - 7 && q[0] < bx + w + 7 && q[1] > by_ - 7 && q[1] < by_ + h + 7 && !(q[0] === cx && q[1] === cy)) cost += 200;
      for (const d of done) if (bx < d.x + d.w + 6 && bx + w + 6 > d.x && by_ < d.y + d.h + 6 && by_ + h + 6 > d.y) cost += 500;
      for (const r of FIXED) if (bx < r.x + r.w && bx + w > r.x && by_ < r.y + r.h && by_ + h > r.y) cost += 800;
      return cost; };
    for (const x of [...D.S].sort((a, b) => (compact(a) ? 1 : 0) - (compact(b) ? 1 : 0))) { const [cx, cy] = px(x.ll), [w, h] = x.sz || [120, 50], kept = ST_BOX.get(x.name);
      let at = null;
      if (kept && mode !== 'fresh') { const bx = cx + kept[0], by_ = cy + kept[1]; if (mode === 'move' || costAt(x, cx, cy, w, h, bx, by_) < 40) at = [bx, by_]; }
      if (!at) { const cand = [];
        for (const f of [1, 2.4, 4, 6]) { const gp = 10 * f; cand.push([cx + gp, cy - h / 2], [cx - w - gp, cy - h / 2], [cx - w / 2, cy - h - gp], [cx - w / 2, cy + gp], [cx + gp, cy - h - gp + 6], [cx + gp, cy + gp - 6], [cx - w - gp, cy - h - gp + 6], [cx - w - gp, cy + gp - 6]); }
        let best = null; for (const [bx, by_] of cand) { const c = costAt(x, cx, cy, w, h, bx, by_); if (!best || c < best.c) best = {bx, by_, c}; }
        at = [best.bx, best.by_]; ST_BOX.set(x.name, [at[0] - cx, at[1] - cy]); }
      x.bx = at[0]; x.by = at[1]; done.push({x:x.bx, y:x.by, w, h}); }
  }
  function geom(fast){
    if (!chart || chart.isDisposed()) return;
    const box = fx.parentNode.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
    fx.width = box.width * dpr; fx.height = box.height * dpr; fx.style.width = box.width + 'px'; fx.style.height = box.height + 'px'; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    fixedRects();
    boxes(true);
    document.querySelectorAll('.st-dev').forEach(e => { const b = e.getBoundingClientRect(); if (by[e.dataset.s]) by[e.dataset.s].sz = [b.width, b.height]; });
    const rects = () => { RECTS = D.S.map(x => ({n:x.name, x:x.bx, y:x.by, w:(x.sz || [0])[0], h:(x.sz || [0, 0])[1]})); };
    if (!D.P.every(p => ST_BEND.has(bkey(p))) || !D.S.every(x => ST_BOX.has(x.name))) {      // the first time on this visit
      RECTS = []; for (let pass = 0; pass < 3; pass++) { layout(true); placeBoxes(box.width, box.height, 'fresh'); rects(); }
    } else { layout(false); placeBoxes(box.width, box.height, fast === true ? 'move' : 'settle'); rects(); }
    LS = []; for (const L of G) if (L) for (const g of [L.g, L.g2]) for (let t = .02; t <= .98; t += .02) LS.push(g.at(t));     // where the lines are: no chip on them
    boxes();
    // (2.13.0, Yegor 03.12) a drag or a zoom lays the lines again on every move: the running points move onto the new lines
    // at the same speed on screen (before, every move dropped them all — the flows vanished while the map was dragged)
    parts = parts.map(q => { const segs = q.segs.map(s => ({...s, L:G[s.L.i]})); if (segs.some(s => !s.L)) return null;
      const was = q.segs.reduce((a, s) => a + s.L.g.len, 0), now = segs.reduce((a, s) => a + s.L.g.len, 0);
      return {...q, segs, v:q.v * was / Math.max(1e-9, now)}; }).filter(Boolean);
    classic();
  }
  function boxes(measure = false){
    const el = document.getElementById('stBoxes'); if (!el || !chart) return;
    const on = new Set(sel != null ? [D.P[sel].a, D.P[sel].b] : selT != null ? [D.T[selT].a, D.T[selT].b, D.T[selT].hub] : []);
    el.innerHTML = D.S.map(x => { const [cx, cy] = px(x.ll), c = compact(x), isPov = x.name === pov, q = quiet(x);
      return `<span class="st-pin${q ? ' quiet' : ''}${isPov ? ' pov' : ''}" style="left:${cx}px;top:${cy}px"></span><button type="button" class="st-dev ${c ? 'mini' : ''} ${on.has(x.name) ? 'on' : ''} ${isPov ? 'pov' : ''} ${x.kind === 'nets' ? 'virt' : ''}" data-s="${esc(x.name)}" title="${T('Click: look from this site')}" style="left:${measure || x.bx == null ? cx + 10 : x.bx}px;top:${measure || x.by == null ? cy - 10 : x.by}px">
        <span class="st-dn">${icon(isPov ? ST_EYE : SITE_ICON, 13)}${esc(x.name)}${c ? '' : vtag(x)}${x.name === D.main ? `<span class="st-tg">${T('main')}</span>` : ''}${D.T.some(t => t.hub === x.name) && !c ? `<span class="st-tg hub">${T('hub')}</span>` : ''}</span>${c ? '' : `<span class="st-ds">${place(x) || '&nbsp;'}</span><span class="st-dm">${x.kind === 'nets' ? (q ? `<b style="color:${AMBER}">${T('no traffic since {t}', {t:since(x)})}</b>` : esc(lastTxt(x))) : q ? `<b style="color:${AMBER}">${T('no flows since {t}', {t:since(x)})}</b>` : T('{on} of {n} on air', {on:x.online, n:x.devices.length})}</span>`}<i class="st-sd${x.kind === 'nets' ? ' virt' : ''}" style="background:${x.kind === 'nets' ? (q ? AMBER : 'transparent') : !anyOn ? C.ink3 : q ? RED : x.online < x.devices.length ? AMBER : '#3DDC97'}"></i></button>`; }).join('');
    el.querySelectorAll('.st-dev').forEach(b => b.onclick = () => setPov(b.dataset.s === pov ? null : b.dataset.s));
  }
  // Classic = the Overview map's lines (ECharts lines, one point each); the point runs at one of three speeds by Mbit/s
  function classic(){
    if (!chart || chart.isDisposed()) return;
    const on = VIEW === 'classic', H = hops(), mmax = Math.max(1e-9, ...D.P.filter(p => !p.silent).flatMap(p => [mbit(p.ab), mbit(p.ba)]));
    const focus = p => sel != null ? D.P[sel] === p : selT != null ? [[D.T[selT].a, D.T[selT].hub], [D.T[selT].hub, D.T[selT].b]].some(([x, y]) => touches(p, x) && touches(p, y)) : !pov || touches(p, pov);
    const tiers = [[], [], []];
    if (on) for (const L of G) { if (!L || L.p.silent) continue; const p = L.p, r = rel(p, H);
      for (const fwd of [true, false]) { const m = mbit(fwd ? p.ab : p.ba); if (!m) continue; const share = Math.sqrt(m / mmax), tier = share < .4 ? 0 : share < .75 ? 1 : 2;
        // (03.12) each direction its own arc (ECharts bends from its own start: the same curveness = the other side)
        const col = !pov ? C.int : (fwd === r.aNear ? C.down : C.up);
        tiers[tier].push({coords:fwd ? [by[p.a].ll, by[p.b].ll] : [by[p.b].ll, by[p.a].ll], lineStyle:{color:col, curveness:-L.g.k, opacity:focus(p) ? .75 : .18}}); } }
    const tr = on ? D.T.flatMap((t, j) => [[t.a, t.hub], [t.hub, t.b]].map(([x, y]) => { const L = G.find(q => q && touches(q.p, x) && touches(q.p, y)); if (!L) return null;
        const cv = -L.g.k;      // x → y rides the arc of its own direction
        return {coords:[by[x].ll, by[y].ll], lineStyle:{color:'#E6DCFF', type:'dashed', curveness:cv, opacity:selT === j || (pov && t.hub === pov) || (!pov && sel == null && selT == null) ? .7 : .12}}; }).filter(Boolean)) : [];
    chart.setOption({series:[0, 1, 2].map(i => ({id:'cl' + i, type:'lines', coordinateSystem:'geo', zlevel:2, silent:true, data:tiers[i],
        effect:{show:!reduceMotion, period:[4.2, 2.4, 1.1][i], trailLength:0, symbol:'circle', symbolSize:5}, lineStyle:{width:1.4, opacity:.75}}))
      .concat([{id:'clT', type:'lines', coordinateSystem:'geo', zlevel:2, silent:true, data:tr, effect:{show:!reduceMotion, period:3.2, trailLength:0, symbol:'circle', symbolSize:3.5, color:'#E6DCFF'}, lineStyle:{width:1}}])});
  }
  function chip(L, H){          // the speed on a line, on a dark chip where nothing else is
    const p = L.p, mine = pov && touches(p, pov), r = rel(p, H);
    let txt;
    if (p.silent) txt = [[T('silent'), AMBER]];
    else if (pov) { const d = mine ? (p.a === pov ? p.ba : p.ab) : r.down, u = mine ? (p.a === pov ? p.ab : p.ba) : r.up; txt = [[`↓ ${M(mbit(d))}`, C.down], [`↑ ${M(mbit(u))}`, C.up], [T('Mbit/s'), C.ink3]]; }
    else txt = [[`${M(mbit(p.ab))} ⇄ ${M(mbit(p.ba))}`, '#C9B8FF'], [T('Mbit/s'), C.ink3]];
    if (D.P.length > 12 && !p.silent && sel !== L.i && !(mine && TOP6.has(L.i))) return;     // many sites: the point of view's 6 busiest lines carry numbers
    ctx.font = '600 11px JetBrains Mono, monospace'; const ws = txt.map(([x]) => ctx.measureText(x).width), w = ws.reduce((a, b) => a + b, 0) + 6 * (txt.length - 1) + 12, h = 18;
    const ts = [.5]; for (let k = .04; k <= .3; k += .04) ts.push(.5 - k, .5 + k);
    let pos = null;
    // (2.13.0, Yegor 03.12) the speed sits on no line: first on the straight between the two sites (inside the lens of
    // the two arcs), then beyond the lens on either side; only if nothing is free, on its own arc as before
    const clear = rr => ![...RECTS, ...TAKEN, ...FIXED].some(q => rr.x < q.x + q.w + 3 && rr.x + w + 3 > q.x && rr.y < q.y + q.h + 3 && rr.y + h + 3 > q.y);
    const noLine = rr => !LS.some(([qx, qy]) => qx > rr.x - 3 && qx < rr.x + w + 3 && qy > rr.y - 3 && qy < rr.y + h + 3);
    const A = L.g.a, B = L.g.b, cl = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1, nx = -(B[1] - A[1]) / cl, ny = (B[0] - A[0]) / cl;
    search0: for (const t of ts) { const bul = Math.abs(L.g.k) * cl * 2 * t * (1 - t), cx = A[0] + (B[0] - A[0]) * t, cy = A[1] + (B[1] - A[1]) * t;
      for (const o of [0, bul + h, -(bul + h), bul + h * 2, -(bul + h * 2)]) { const rr = {x:cx + nx * o - w / 2, y:cy + ny * o - h / 2};
        if (clear(rr) && noLine(rr)) { pos = rr; break search0; } } }
    if (!pos) search: for (const off of [0, -13, 13]) for (const t of ts) { const [x, y] = L.g.at(t), [x2, y2] = L.g.at(Math.min(1, t + .01)), nl = Math.hypot(x2 - x, y2 - y) || 1;
      const rr = {x:x - (y2 - y) / nl * off - w / 2, y:y + (x2 - x) / nl * off - h / 2};
      if (clear(rr)) { pos = rr; break search; } }
    if (!pos) return; TAKEN.push({x:pos.x, y:pos.y, w, h});
    ctx.globalAlpha = pov && !mine && sel !== L.i ? .6 : 1; ctx.fillStyle = 'rgba(6,13,34,.88)'; ctx.beginPath(); ctx.roundRect(pos.x, pos.y, w, h, 6); ctx.fill();
    let x = pos.x + 6; txt.forEach(([s, col], k) => { ctx.fillStyle = col; ctx.fillText(s, x, pos.y + 13); x += ws[k] + 6; }); ctx.globalAlpha = 1;
  }
  function endLabel(pt, site, name, addr){
    ctx.font = '700 11px JetBrains Mono, monospace'; const w1 = ctx.measureText(name).width; ctx.font = '500 10px JetBrains Mono, monospace';
    const w = Math.max(w1, ctx.measureText(addr).width) + 10, h = addr ? 30 : 18, right = (site.bx ?? 0) > pt[0], below = (site.by ?? 0) + (site.sz || [0, 0])[1] / 2 < pt[1];
    const x = right ? pt[0] - 10 - w : pt[0] + 10, y = below ? pt[1] + 10 : pt[1] - 40;
    TAKEN.push({x, y, w, h}); ctx.globalAlpha = 1; ctx.fillStyle = 'rgba(6,13,34,.86)'; ctx.beginPath(); ctx.roundRect(x, y, w, h, 6); ctx.fill();
    ctx.font = '700 11px JetBrains Mono, monospace'; ctx.fillStyle = C.ink; ctx.fillText(name, x + 5, y + 12); if (addr) { ctx.font = '500 10px JetBrains Mono, monospace'; ctx.fillStyle = C.ink2; ctx.fillText(addr, x + 5, y + 24); }
  }
  function badge(x, y, text){    // the hub's own line: what it carries for the others
    ctx.font = '700 11px JetBrains Mono, monospace'; const w = ctx.measureText(text).width + 30, h = 20;
    const free = ([bx, by_]) => ![...RECTS, ...TAKEN, ...FIXED].some(q => bx < q.x + q.w + 3 && bx + w + 3 > q.x && by_ < q.y + q.h + 3 && by_ + h + 3 > q.y);
    const c = [[x - w / 2, y + 14], [x - w / 2, y - 34], [x - w - 14, y - 10], [x + 14, y - 10], [x - w / 2, y + 40], [x - w / 2, y - 60]].find(free) || [x - w / 2, y + 14];
    TAKEN.push({x:c[0], y:c[1], w, h}); ctx.fillStyle = 'rgba(6,13,34,.92)'; ctx.strokeStyle = 'rgba(139,92,255,.7)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.roundRect(c[0], c[1], w, h, 7); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#D9CCFF'; ctx.fillText('⇆ ' + text, c[0] + 9, c[1] + 14);
  }
  // Path analysis → Lines: per direction, √(Mbit/s ÷ busiest) sets how many points, how big and how fast
  function frame(now){
    raf = requestAnimationFrame(frame);
    if (!chart || chart.isDisposed() || !ctx) return;
    const dt = Math.min(.05, (now - (last || now)) / 1000); last = now;
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, fx.width, fx.height); ctx.restore();
    if (!G.length) return;
    const H = hops(), focus = L => sel != null ? sel === L.i : selT != null ? [[D.T[selT].a, D.T[selT].hub], [D.T[selT].hub, D.T[selT].b]].some(([x, y]) => touches(L.p, x) && touches(L.p, y)) : !pov || touches(L.p, pov);
    for (const L of G) { if (!L) continue; const {g, p} = L, dim = focus(L) ? 1 : .28;
      ctx.beginPath(); ctx.moveTo(g.a[0], g.a[1]); ctx.quadraticCurveTo(g.c[0], g.c[1], g.b[0], g.b[1]);
      if (p.silent) { ctx.moveTo(L.g2.a[0], L.g2.a[1]); ctx.quadraticCurveTo(L.g2.c[0], L.g2.c[1], L.g2.b[0], L.g2.b[1]);
        ctx.setLineDash([2, 6]); ctx.lineCap = 'round'; ctx.strokeStyle = AMBER; ctx.lineWidth = 1.6; ctx.globalAlpha = dim; ctx.stroke(); ctx.setLineDash([]); ctx.lineCap = 'butt'; }
      else if (VIEW === 'lanes') { const r = rel(p, H);     // (03.12) each direction its own arc: one above, one below
        for (const fwd of [true, false]) { const gd = fwd ? L.g : L.g2; ctx.beginPath(); ctx.moveTo(gd.a[0], gd.a[1]); ctx.quadraticCurveTo(gd.c[0], gd.c[1], gd.b[0], gd.b[1]);
          ctx.strokeStyle = !pov ? 'rgba(120,160,255,.55)' : (fwd === r.aNear ? 'rgba(39,211,245,.5)' : 'rgba(255,159,67,.5)'); ctx.lineWidth = sel === L.i ? 1.8 : 1.2; ctx.globalAlpha = dim; ctx.stroke(); } } }
    ctx.globalAlpha = 1;
    if (VIEW === 'classic' || reduceMotion) parts = [];
    else {
      const mmax = Math.max(1e-9, ...G.filter(Boolean).flatMap(L => L.p.silent ? [] : [mbit(L.p.ab), mbit(L.p.ba)])), slow = D.P.length > 12 ? .6 : 1;
      for (const L of G) { if (!L || L.p.silent) continue; const r = rel(L.p, H);
        for (const fwd of [true, false]) { const m = mbit(fwd ? L.p.ab : L.p.ba); if (!m) continue; const share = Math.min(1, Math.sqrt(m / mmax)), key = (fwd ? '>' : '<') + L.i;
          let a = (acc.get(key) ?? Math.random()) + Math.max(.25, 13 * share) * dt * slow;
          const col = !pov ? C.int : (fwd === r.aNear ? C.down : C.up);
          while (a >= 1) { a -= 1; parts.push({segs:[{L, fwd}], s:0, v:(60 + 80 * share) / L.g.len, col, size:1.5 + 1.3 * share}); }
          acc.set(key, a); } }
      // through a hub: a point that runs a → hub → b over both lines (small, violet)
      for (const [j, t] of D.T.entries()) { const key = 'T' + j, L1 = G.find(L => L && touches(L.p, t.a) && touches(L.p, t.hub)), L2 = G.find(L => L && touches(L.p, t.hub) && touches(L.p, t.b)); if (!L1 || !L2) continue;
        let a = (acc.get(key) ?? Math.random()) + 3 * dt;
        while (a >= 1) { a -= 1; const ab = Math.random() < .5;
          const s1 = ab ? {L:L1, fwd:L1.p.a === t.a} : {L:L2, fwd:L2.p.a === t.b}, s2 = ab ? {L:L2, fwd:L2.p.a === t.hub} : {L:L1, fwd:L1.p.a === t.hub};
          parts.push({segs:[s1, s2], s:0, v:70 / (L1.g.len + L2.g.len) * 2, col:'#E6DCFF', size:1.1, transit:j}); }
        acc.set(key, a); }
      ctx.globalCompositeOperation = 'lighter';
      for (let k = parts.length - 1; k >= 0; k--) { const q = parts[k]; q.s += q.v * dt * (q.segs.length > 1 ? .5 : 1); if (q.s >= 1) { parts.splice(k, 1); continue; }
        const n = q.segs.length, u = q.s * n, seg = q.segs[Math.min(n - 1, Math.floor(u))], f = u - Math.floor(u);
        const [x, y] = (seg.fwd ? seg.L.g : seg.L.g2).at(f);     // each direction on its own arc, from its own start
        const on = q.transit != null ? (selT === q.transit || (pov && D.T[q.transit].hub === pov) || (!pov && sel == null && selT == null)) : focus(seg.L);
        const a = (on ? 1 : .3) * .95 * Math.min(1, q.s * 6, (1 - q.s) * 6), d = q.size * 5;
        ctx.globalAlpha = a; ctx.drawImage(sprite(q.col), x - d / 2, y - d / 2, d, d); }
      ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
    }
    TAKEN = []; TOP6 = new Set(D.P.map((p, i) => ({p, i})).filter(x => pov && touches(x.p, pov)).sort((x, y) => (y.p.ab + y.p.ba) - (x.p.ab + x.p.ba)).slice(0, 6).map(x => x.i));
    const Sx = sel != null ? G[sel] : null;
    if (Sx && Sx.p.links[0]) { const l = Sx.p.links[0]; endLabel(Sx.g.a, by[Sx.p.a], l[1], (l[2] || '').split('/')[0]); endLabel(Sx.g.b, by[Sx.p.b], l[4], (l[5] || '').split('/')[0]); }
    if (selT != null) { const t = D.T[selT], [hx, hy] = px(by[t.hub].ll); badge(hx, hy, T('carries {v} {a} ⇄ {b}', {v:fmtB(t.bytes), a:t.a, b:t.b})); }
    else if (pov && D.T.some(t => t.hub === pov)) { const [hx, hy] = px(by[pov].ll); badge(hx, hy, T('carries {v} between other sites', {v:fmtB(povSum(pov).carried)})); }
    for (const L of G) if (L) chip(L, H);
  }
  function fit(){                // the sites fill the map: center and zoom from their extent
    const lo = D.S.map(x => x.ll[0]), la = D.S.map(x => x.ll[1]), el = document.getElementById('stMap'), W = el.clientWidth, Hh = el.clientHeight;
    chart.setOption({geo:{center:[(Math.min(...lo) + Math.max(...lo)) / 2, (Math.min(...la) + Math.max(...la)) / 2 - .4], zoom:1}});
    if (D.S.length < 2) { chart.setOption({geo:{zoom:8}}); return; }
    const a = px([Math.min(...lo), Math.max(...la)]), b = px([Math.max(...lo), Math.min(...la)]), k = Math.min((W - Math.min(380, W * .28)) / Math.max(1, b[0] - a[0]), (Hh - Math.min(190, Hh * .3)) / Math.max(1, b[1] - a[1]));     // (03.12) margins for the boxes as a share of a smaller map
    chart.setOption({geo:{zoom:Math.min(40, Math.max(1, k))}});
  }
  function map(){
    const box = document.getElementById('stBox'); if (!box) return; box.classList.remove('loading');
    if (!D.S.length) { box.innerHTML = `<div class="empty">${T('No site is on the map: give a site its City and Country in Settings → Devices → Sites.')}</div>`; legend(); return; }
    if (!echarts.getMap('world')) { box.innerHTML = '<div class="empty">' + T('Failed to load world map outlines') + '</div>'; return; }
    fx = document.getElementById('stFx'); ctx = fx.getContext('2d');
    chart = mkChart(document.getElementById('stMap'));
    chart.setOption({animation:false, backgroundColor:'transparent', geo:{map:'world', roam:true, center:[18, 50], zoom:4, scaleLimit:{min:1, max:60}, label:{show:false}, silent:true,
      itemStyle:{areaColor:'rgba(30,56,120,.38)', borderColor:'rgba(110,160,255,.38)', borderWidth:.5}}});
    legend(); povCard(); if (ST_GEO) chart.setOption({geo:ST_GEO}); else fit();
    let settle = 0;
    chart.on('georoam', () => { const g = chart.getOption().geo[0]; ST_GEO = {center:g.center, zoom:g.zoom}; requestAnimationFrame(() => geom(true));
      clearTimeout(settle); settle = setTimeout(() => geom(), 260); });
    onCleanup(() => clearTimeout(settle));
    // (03.12, Yegor) the wheel zooms the map only: the page under it stayed scrolling too. Over the site boxes, chips and
    // legend drawn on top of the map the wheel reached the page and never the map (zoomed in, a site's box is under the
    // pointer: no way back out) — it zooms the map there too, round the pointer, as ECharts does over the map itself
    box.addEventListener('wheel', e => { e.preventDefault();
      if (!chart || chart.isDisposed() || e.target.closest('#stMap') || !e.deltaY) return;
      const r = document.getElementById('stMap').getBoundingClientRect();
      chart.dispatchAction({type:'geoRoam', componentType:'geo', zoom:e.deltaY < 0 ? 1.1 : 1 / 1.1, originX:e.clientX - r.left, originY:e.clientY - r.top}); }, {passive:false});
    setTimeout(geom, 60); setTimeout(geom, 400);
    if (window.ResizeObserver) { const ro = new ResizeObserver(() => requestAnimationFrame(() => { if (chart && !chart.isDisposed()) { chart.resize(); if (!ST_GEO) fit(); geom(); } })); ro.observe(box); onCleanup(() => ro.disconnect()); }
    // the canvas lets the pointer through (drag and zoom the map); a click near a line picks it
    chart.getZr().on('click', e => { const x = e.offsetX, y = e.offsetY; let best = null, bd = 10;
      for (const L of G) if (L) for (let t = 0; t <= 1; t += .02) { const [a, b] = L.g.at(t), d = Math.hypot(a - x, b - y); if (d < bd) { bd = d; best = L.i; } }
      sel = best; selT = null; pairs(); boxes(); classic(); });
    raf = requestAnimationFrame(frame); onCleanup(() => cancelAnimationFrame(raf));
  }
}
function vUsage(){
  // (1.18.0) the shared period at the top, as on every page: no head panel and no period switch of its own (Yegor)
  const v = document.getElementById('view');
  v.innerHTML = `<div class="grid">
    <div id="uKpi" style="display:contents"></div>
    <section class="glass panel s8">${ph('chart', T('Over the period'), `<span id="uChartSub">${T('downloaded and uploaded')}</span>`)}<div id="uChart" class="loading" data-wait="bars" style="height:420px"></div><p class="note" id="uNote"></p></section>
    <section class="glass panel s4">${ph('users', T('Who uses most'), T('the 10 busiest hosts · click for details'))}<div id="uTop" class="loading"></div></section>
    <section class="glass panel s6">${ph('pulse', T('Biggest changes'), `<span id="uMovSub">${T('against the period before')}</span>`)}<div id="uMov" class="loading"></div></section>
    <section class="glass panel s6">${ph('grid', T('By network'), T('your named networks · Settings → Flow configuration'))}<div id="uNets" class="loading"></div></section>
    <section class="glass panel s12">${ph('list', T('All hosts'), `<span id="uAllSub"></span>`, `<a class="btn" id="uCsv" href="#" download>${T('Download CSV')}</a>`)}<div id="uTable" class="loading"></div></section></div>`;
  const seq = renderSeq, done = (id, html) => { const el = fill(id, html); if (el) el.classList.remove('loading'); return el; };
  (async () => {
    let d;
    const qs = {...periodParams(), tz:capTz(), t:state.traffic, f:JSON.stringify(state.filters)};
    try { d = await apiFetch(`api/usage?${new URLSearchParams(qs)}`); } catch (e) { done('uChart', errBox(e)); return; }
    if (seq !== renderSeq) return;
    if (d.error) { done('uChart', `<p class="err">${esc(d.error)}</p>`); return; }
    const tot = d.total, prev = d.prev, all = tot.up + tot.dn, hs = d.hosts;
    const dateR = (a, b) => `${new Date(a * 1000).toLocaleDateString(LOC, {day:'numeric', month:'short'})} – ${new Date((b - 1) * 1000).toLocaleDateString(LOC, {day:'numeric', month:'short', year:'numeric'})}`;
    // the cards
    const kc = (ic, k, val, sub, col) => `<section class="glass panel kcard s3" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO[ic] || ic, 22)}</span><span class="k">${k}</span><span class="v"${col ? ` style="color:${col}"` : ''}>${val}</span><span class="nat" style="grid-column:2">${sub}</span></section>`;
    const noPrev = d.since && d.since > d.prev_from ? T('no period before to compare with: data since {date}', {date:new Date(d.since * 1000).toLocaleDateString(LOC, {day:'numeric', month:'short'})}) : T('no period before to compare with: the edition keeps {n} days', {n:d.max_days});
    const vs = prev ? T('against {range}', {range:dateR(d.prev_from, d.prev_to)}) : noPrev;
    const top10 = hs.slice(0, 10).reduce((a, h) => a + h.up + h.dn, 0);
    fill('uKpi', kc('pulse', T('Downloaded'), `${fmtB(tot.dn)} ${usageDelta(tot.dn, prev && prev.dn, true)}`, vs, C.down)
      + kc('pulse', T('Uploaded'), `${fmtB(tot.up)} ${usageDelta(tot.up, prev && prev.up, true)}`, vs, C.up)
      + kc('users', T('Active hosts'), `${tot.hosts.toLocaleString(LOC)} ${usageDelta(tot.hosts, prev && prev.hosts, true)}`, dateR(d.from, d.to))
      + kc('pie', T('The 10 busiest'), all ? Math.round(100 * top10 / all) + '%' : '—', all ? T('of all traffic — {n} hosts in all', {n:tot.hosts.toLocaleString(LOC)}) : T('No traffic under this filter')));
    // day by day (month by month): stacked bars, bytes
    const el = done('uChart', '');
    if (el && d.series.length) {
      const c = mkChart(el), lab = t => d.bucket === 'hour' ? new Date(t * 1000).toLocaleTimeString(LOC, {hour:'2-digit', minute:'2-digit'}) : new Date(t * 1000).toLocaleDateString(LOC, d.bucket === 'day' ? {day:'numeric', month:'short'} : {month:'short', year:'numeric'});
      c.setOption({animation:false, grid:{left:14, right:10, top:30, bottom:4, containLabel:true},
        legend:{top:0, right:0, icon:'roundRect', itemWidth:14, itemHeight:6, textStyle:{color:C.ink2, fontFamily:'Manrope'}},
        tooltip:{...tipBase(), trigger:'axis', valueFormatter:v => fmtB(v)},
        xAxis:{type:'category', data:d.series.map(r => lab(r[0])), axisLine:{lineStyle:{color:C.hair}}, axisLabel:{color:C.ink3, fontFamily:'JetBrains Mono', fontSize:11}},
        yAxis:axisY(v => fmtB(v)),
        series:[{name:'↓ ' + T('Downloaded'), type:'bar', stack:'u', barMaxWidth:28, itemStyle:{color:C.down, borderRadius:[0, 0, 2, 2]}, data:d.series.map(r => r[2])},
                {name:'↑ ' + T('Uploaded'), type:'bar', stack:'u', barMaxWidth:28, itemStyle:{color:C.up, borderRadius:[3, 3, 0, 0]}, data:d.series.map(r => r[1])}]});
      fill('uChartSub', d.bucket === 'hour' ? T('downloaded and uploaded, hour by hour') : d.bucket === 'day' ? T('downloaded and uploaded, day by day') : T('downloaded and uploaded, month by month'));
    } else if (el) el.innerHTML = `<div class="empty">${T('No traffic under this filter')}</div>`;
    fill('uNote', d.cut ? T('The period starts {date}: older data is not kept by your edition ({n} days).', {date:new Date(d.from * 1000).toLocaleDateString(LOC), n:d.max_days}) : '');
    // who uses most: bars split in download / upload
    const bars = (rows, extra) => !rows.length ? `<div class="empty">${T('No traffic under this filter')}</div>` : '<div class="blist">' + rows.map(h => { const t = h.up + h.dn, mx = rows[0].up + rows[0].dn || 1;
      return `<button class="brow" data-host="${esc(h.k)}"><span class="n">${esc(h.name || h.k)}${h.name ? ` <span class="nat mono">${esc(h.k)}</span>` : ''}</span><span class="t">${fmtB(t)}</span><span class="p">${extra ? extra(h) : pct(t, all)}</span>
        <span class="bar2" style="width:${(100 * t / mx).toFixed(1)}%"><i class="d" style="width:${(100 * h.dn / (t || 1)).toFixed(1)}%;background:${C.down}"></i><i class="u" style="flex:1;background:${C.up}"></i></span></button>`; }).join('') + '</div>';
    const put = (id, html) => { const e = done(id, html); if (e) wireFilters(e); };
    put('uTop', bars(hs.slice(0, 10)));
    // biggest changes: the largest growth (and new hosts), then the largest drops
    if (!prev) { done('uMov', `<div class="empty">${noPrev}</div>`); }
    else {
      const ch = hs.map(h => ({...h, diff:(h.up + h.dn) - (h.prev_up + h.prev_dn)})).filter(h => Math.abs(h.diff) > 0);
      const grow = [...ch].sort((a, b) => b.diff - a.diff).filter(h => h.diff > 0).slice(0, 5), drop = [...ch].sort((a, b) => a.diff - b.diff).filter(h => h.diff < 0).slice(0, 3);
      fill('uMovSub', T('against {range}', {range:dateR(d.prev_from, d.prev_to)}));
      put('uMov', grow.length || drop.length ? bars([...grow, ...drop].sort((a, b) => (b.up + b.dn) - (a.up + a.dn)), h => usageDelta(h.up + h.dn, h.prev_up + h.prev_dn)) : `<div class="empty">${T('No changes worth showing')}</div>`);
    }
    // by named network
    const nets = new Map();
    for (const h of hs) { const k = h.net || ''; const e = nets.get(k) || {k, up:0, dn:0, n:0}; e.up += h.up; e.dn += h.dn; e.n++; nets.set(k, e); }
    const nl = [...nets.values()].filter(x => x.k).sort((a, b) => (b.up + b.dn) - (a.up + a.dn));
    done('uNets', !nl.length ? `<div class="empty">${T('Name your networks in Settings → Flow configuration to see the traffic of each one.')}</div>`
      : '<div class="blist">' + nl.map(x => `<button class="brow" data-f="net" data-v="${esc(x.k)}"><span class="n">${esc(x.k)} <span class="nat">${Tn(x.n, '{n} host', '{n} hosts')}</span></span><span class="t">${fmtB(x.up + x.dn)}</span><span class="p">${pct(x.up + x.dn, all)}</span>
          <span class="bar2" style="width:${(100 * (x.up + x.dn) / (nl[0].up + nl[0].dn || 1)).toFixed(1)}%"><i class="d" style="width:${(100 * x.dn / ((x.up + x.dn) || 1)).toFixed(1)}%;background:${C.down}"></i><i class="u" style="flex:1;background:${C.up}"></i></span></button>`).join('') + '</div>');
    wireFilters(document.getElementById('uNets'));
    // the table, last
    fill('uAllSub', d.more ? T('the {n} busiest of {all} · all of them: Download CSV', {n:hs.length.toLocaleString(LOC), all:tot.hosts.toLocaleString(LOC)}) : T('{n} hosts, the busiest first', {n:hs.length.toLocaleString(LOC)}));
    const csv = document.getElementById('uCsv');
    csv.href = `api/top?${new URLSearchParams({dim:'int_ip', limit:'all', format:'csv', from:d.from, to:d.to, t:state.traffic, f:JSON.stringify(state.filters)})}`;
    done('uTable', !hs.length ? `<div class="empty">${T('No traffic under this filter')}</div>` : `<div class="tw"><table class="compact utable"><thead><tr><th>${T('Host')}</th><th>${T('Network')}</th><th class="num">↓ ${T('Downloaded')}</th><th class="num">↑ ${T('Uploaded')}</th><th class="num">${T('Total')}</th><th class="num">${T('Share')}</th>${prev ? `<th class="num">${T('column::Change')}</th>` : ''}<th class="num">${T('Active days')}</th></tr></thead><tbody>
      ${hs.map(h => `<tr data-host="${esc(h.k)}"><td><b>${esc(h.name || h.k)}</b>${h.name ? `<div class="nat mono">${esc(h.k)}</div>` : ''}</td><td>${esc(h.net || '—')}</td><td class="num mono">${fmtB(h.dn)}</td><td class="num mono">${fmtB(h.up)}</td><td class="num mono"><b>${fmtB(h.up + h.dn)}</b></td><td class="num mono">${pct(h.up + h.dn, all)}</td>${prev ? `<td class="num mono">${usageDelta(h.up + h.dn, h.prev_up + h.prev_dn)}</td>` : ''}<td class="num mono">${h.days}</td></tr>`).join('')}</tbody></table></div>`);
    wireFilters(document.getElementById('uTable'));
  })();
}
// ===================== (1.16.0) QoS: the DSCP marking of the traffic =====================
// /api/qos under the period and the filters at the top — visual first: cards, the classes over time and their shares,
// the class mix of each interface, what the devices re-mark, the services of each class; the table of classes last.
// A class opens the other pages filtered by it (dscp:EF).
const DSCP_INFO = () => ({0:[T('Best effort'), '#6E7FA6'], 8:[T('Low-priority data'), '#4C5A7A'], 10:[T('High-throughput data'), '#2F7BFF'], 12:[T('High-throughput data'), '#2F7BFF'], 14:[T('High-throughput data'), '#2F7BFF'],
  16:[T('Network management'), '#5AC8FA'], 18:[T('Low-latency data'), '#27D3F5'], 20:[T('Low-latency data'), '#27D3F5'], 22:[T('Low-latency data'), '#27D3F5'],
  24:[T('Broadcast video / call signalling'), '#8B5CFF'], 26:[T('Multimedia streaming'), '#A879FF'], 28:[T('Multimedia streaming'), '#A879FF'], 30:[T('Multimedia streaming'), '#A879FF'],
  32:[T('Real-time interactive'), '#FF4FA0'], 34:[T('Video calls'), '#FFD166'], 36:[T('Video calls'), '#FFD166'], 38:[T('Video calls'), '#FFD166'],
  40:[T('Signalling'), '#FF9F43'], 44:[T('Voice (admitted)'), '#FF5C7A'], 46:[T('Voice'), '#FF5C7A'], 48:[T('Network control'), '#2EE59D'], 56:[T('Network control'), '#2EE59D'], 255:[T('Not reported by the device'), '#2A3550']});
const dscpName = (names, k) => names[String(k)] || ('DSCP ' + k);
const dscpInfo = k => DSCP_INFO()[k] || [T('Non-standard marking'), '#B0B8CC'];
const dscpLabel = (names, k) => k === 255 ? T('not reported') : dscpName(names, k);
function vQos(){
  const v = document.getElementById('view');
  v.innerHTML = `<div class="grid">
    <div id="qKpi" style="display:contents"></div>
    <section class="glass panel s8">${ph('chart', T('Classes over time'), T('traffic of each class'))}<div id="qChart" class="loading" data-wait="line" style="height:340px"></div></section>
    <section class="glass panel s4">${ph('pie', T('Share of each class'), T('of the traffic in the period'))}<div id="qDonut" class="loading" style="height:340px"></div></section>
    <section class="glass panel s6">${ph('ip', T('Interfaces'), T('the class mix of what enters each interface'))}<div id="qIfs" class="loading"></div></section>
    <section class="glass panel s6">${ph('pulse', T('Re-marked by the devices'), T('class on the way in → class on the way out'))}<div id="qRemark" class="loading"></div></section>
    <section class="glass panel s12">${ph('grid', T('Services in each class'), T('the 5 biggest of each'))}<div id="qSvc" class="loading"></div></section>
    <section class="glass panel s12">${ph('list', T('Classes'), T('click to filter every page by the class'))}<div id="qTable" class="loading"></div></section></div>`;
  const seq = renderSeq, done = (id, html) => { const el = fill(id, html); if (el) el.classList.remove('loading'); return el; };
  (async () => {
    let d;
    try { d = await api('qos'); } catch (e) { done('qChart', errBox(e)); return; }
    if (seq !== renderSeq) return;
    const N = d.names, cls = d.classes, all = cls.reduce((a, c) => a + c.bytes, 0);
    const known = cls.filter(c => c.k !== 255), kb = known.reduce((a, c) => a + c.bytes, 0), unk = all - kb;
    const marked = known.filter(c => c.k !== 0).reduce((a, c) => a + c.bytes, 0);
    const rt = known.filter(c => [46, 44, 40, 34, 36, 38, 32].includes(c.k)).reduce((a, c) => a + c.bytes, 0);
    const rem = d.remarked.reduce((a, r) => a + r.bytes, 0);
    const kc = (ic, k, val, sub, col) => `<section class="glass panel kcard s3" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO[ic] || ic, 22)}</span><span class="k">${k}</span><span class="v"${col ? ` style="color:${col}"` : ''}>${val}</span><span class="nat" style="grid-column:2">${sub}</span></section>`;
    fill('qKpi', kc('shield', T('Marked'), kb ? pct(marked, kb) : '—', kb ? T('of the traffic carries a class other than best effort') : T('No device reports the marking yet'), kb ? '' : 'var(--ink3)')
      + kc('pulse', T('Voice and video'), fmtB(rt), kb ? T('EF, signalling and video-call classes · {pct} of the marked traffic', {pct:pct(rt, marked || 1)}) : '—', rt ? '#FF5C7A' : '')
      + kc('conv', T('Re-marked'), d.both_known ? pct(rem, d.both_known) : '—', d.both_known ? T('of the traffic leaves a device in another class') : T('the devices do not report the class on the way out'), rem ? 'var(--warn)' : '')
      + kc('ip', T('Not reported'), all ? pct(unk, all) : '—', unk ? T('traffic of devices (or of times) without the marking in their export') : T('every device reports the marking'), unk ? 'var(--ink2)' : 'var(--ok)'));
    if (!all) { ['qChart', 'qDonut', 'qIfs', 'qRemark', 'qSvc', 'qTable'].forEach(id => done(id, `<div class="empty">${T('No traffic under this filter')}</div>`)); return; }
    // classes over time: stacked areas, the class colours
    const order = cls.map(c => c.k), ts = [...new Set(d.series.map(r => r[0]))].sort((a, b) => a - b), m = new Map(d.series.map(r => [r[0] + ':' + r[1], r[2]]));
    const ch = zoomable(mkChart(done('qChart', '')));     // (1.16.1) drag across it for that stretch of time, as on Ports / Services
    ch.setOption({animation:false, grid:{left:14, right:10, top:36, bottom:4, containLabel:true},
      legend:{top:0, left:0, icon:'roundRect', itemWidth:10, itemHeight:10, textStyle:{color:C.ink2, fontFamily:'Manrope'}, type:'scroll'},
      tooltip:{...tipBase(), trigger:'axis', order:'valueDesc', valueFormatter:v => fmtR(v)}, xAxis:axisX(ts), yAxis:axisY(v => fmtR(v)),
      series:order.map(k => ({name:dscpLabel(N, k), type:'line', stack:'q', smooth:.25, showSymbol:false, lineStyle:{width:1.2, color:dscpInfo(k)[1]},
        itemStyle:{color:dscpInfo(k)[1]}, areaStyle:{opacity:k === 255 ? .25 : .45}, data:ts.map(t => [t * 1000, (m.get(t + ':' + k) || 0) * 8 / d.step])}))});
    donut(done('qDonut', ''), cls.map(c => ({k:dscpLabel(N, c.k), up:c.bytes, dn:0})), k => dscpInfo(cls.find(c => dscpLabel(N, c.k) === k).k)[1], [kb ? pct(marked, kb) : '—', T('marked')]);
    // interfaces: one bar each, split by class
    const ifs = d.interfaces.slice(0, 12), top = Math.max(1, ...ifs.map(x => x.bytes));
    done('qIfs', !ifs.length ? `<div class="empty">${T('No traffic under this filter')}</div>` : '<div class="qifs">' + ifs.map(x => `<div class="qif"><div class="qifh"><b>${esc(x.name)}</b> <span class="nat">${esc(x.device_name)}</span><span class="mono nat">${fmtB(x.bytes)}</span></div>
      <div class="qbar" style="width:${(100 * x.bytes / top).toFixed(1)}%">${Object.entries(x.classes).sort((a, b) => b[1] - a[1]).map(([k, b]) => `<i style="width:${(100 * b / x.bytes).toFixed(2)}%;background:${dscpInfo(+k)[1]}" title="${esc(dscpLabel(N, +k))}: ${esc(fmtB(b))} · ${pct(b, x.bytes)}"></i>`).join('')}</div></div>`).join('') + '</div>');
    // re-marking
    done('qRemark', d.remarked.length ? `<div class="tw"><table class="compact"><thead><tr><th>${T('Device')}</th><th>${T('In')}</th><th></th><th>${T('Out')}</th><th class="num">${T('Traffic')}</th></tr></thead><tbody>
      ${d.remarked.map(r => `<tr><td>${esc(r.device_name)}</td><td><span class="dscp" style="--c:${dscpInfo(r.from)[1]}">${esc(dscpName(N, r.from))}</span></td><td>→</td><td><span class="dscp" style="--c:${dscpInfo(r.to)[1]}">${esc(dscpName(N, r.to))}</span></td><td class="num mono">${fmtB(r.bytes)}</td></tr>`).join('')}</tbody></table></div>`
      : `<div class="empty">${d.both_known ? T('No device changed the class of the traffic in this period.') : T('The devices do not report the class on the way out (FortiGate does), so re-marking cannot be seen.')}</div>`);
    // services of each class
    const byK = new Map(); for (const sv of d.services) { if (!byK.has(sv.k)) byK.set(sv.k, []); byK.get(sv.k).push(sv); }
    done('qSvc', '<div class="qsvc">' + cls.filter(c => byK.has(c.k)).slice(0, 8).map(c => `<div><h5><span class="dscp" style="--c:${dscpInfo(c.k)[1]}">${esc(dscpLabel(N, c.k))}</span> <span class="nat">${esc(dscpInfo(c.k)[0])}</span></h5>
      <div class="blist">${byK.get(c.k).map(sv => `<button class="brow" data-f="service" data-v="${esc(sv.service)}"><span class="n">${esc(sv.service)}</span><span class="t">${fmtB(sv.bytes)}</span><span class="p">${pct(sv.bytes, c.bytes)}</span>
        <span class="bar2" style="width:${(100 * sv.bytes / (byK.get(c.k)[0].bytes || 1)).toFixed(1)}%"><i class="d" style="flex:1;background:${dscpInfo(c.k)[1]}"></i></span></button>`).join('')}</div></div>`).join('') + '</div>');
    wireFilters(document.getElementById('qSvc'));
    // the classes, last
    done('qTable', `<div class="tw"><table class="compact"><thead><tr><th>${T('Class')}</th><th class="num">DSCP</th><th>${T('Meant for')}</th><th class="num">${T('Traffic')}</th><th class="num">${T('Share')}</th><th class="num">${T('Packets')}</th><th class="num">${T('Flows')}</th></tr></thead><tbody>
      ${cls.map(c => `<tr data-f="dscp" data-v="${c.k === 255 ? '255' : esc(dscpName(N, c.k))}" style="cursor:pointer"><td><span class="dscp" style="--c:${dscpInfo(c.k)[1]}">${esc(dscpLabel(N, c.k))}</span></td><td class="num mono">${c.k === 255 ? '—' : c.k}</td><td>${esc(dscpInfo(c.k)[0])}</td>
        <td class="num mono">${fmtB(c.bytes)}</td><td class="num mono">${pct(c.bytes, all)}</td><td class="num mono">${fmtN(c.packets)}</td><td class="num mono">${fmtN(c.flows)}</td></tr>`).join('')}</tbody></table></div>
      <p class="note">${T('DSCP is the class a sender or a device puts on each packet so the network can give it priority (voice before downloads). FortiGate reports the class on the way in and on the way out (re-marking shows); MikroTik on the way in. «Not reported»: traffic from before FlowSphera 1.16 or from devices that do not export it.')}</p>`);
    wireFilters(document.getElementById('qTable'));
  })();
}
function vPaths(){
  const v = document.getElementById('view'), live = !!state.pathsLive && !isCustom();
  v.innerHTML = `<div class="grid">
    <section class="glass panel s9">${ph('nodes', T('Traffic through the device'), T('input interface → device → output interface · width = volume · click a ribbon or an interface to filter'),
      `<span id="pDevSeg"></span>` + seg('pMetricSeg', [['bytes', T('Bytes')], ['packets', T('Packets')], ['flows', 'Flows']], state.metric) + seg('pColorSeg', [['dir', T('Direction')], ['service', T('Service')]], state.ringColor || 'dir') + seg('pScaleSeg', [['sqrt', T('Compressed'), T('Width ∝ √volume — small paths stay visible next to big ones')], ['lin', T('Linear')]], state.scale) + seg('pLiveSeg', [['live', T('Live')], ['period', T('toggle::Period')]], live ? 'live' : 'period'), true)}
      <div class="legend" id="pLegend" style="margin:-6px 0 10px"></div>
      <div class="river devmap" id="cPaths"></div>
      <p class="note">${T('Follows the traffic selector at the top: Internet, Internal or All traffic (everything that passed the device). Wi-Fi SSID (VAP) interfaces of FortiGate are not sampled: traffic between two SSIDs does not appear.')}</p></section>
    <div class="col s3">
      <div id="pKpi" class="col"></div>
      <section class="glass panel">${ph('search', T('Path'), T('the selected input → output'))}<div id="pInsp"></div></section>
    </div>
    <section class="glass panel s7 pwide">${ph('conv', T('Paths'), T('input → output interface · click to filter'))}<div id="pTable" class="loading"></div></section>
    <section class="glass panel s5 pwide">${ph('ip', T('Interfaces'), T('traffic entering and leaving each interface'))}<div id="pIfs" class="loading"></div></section>
    <section class="glass panel s12">${ph('pulse', T('Interface load'), T('all traffic through each interface against its capacity · 5-minute averages · the fullest first'))}<div id="pLoad" class="loading" data-wait="line"></div></section></div>`;
  wireSeg('pMetricSeg', m => { if (m === state.metric) return; state.metric = m; render(); });
  wireSeg('pColorSeg', m => { if (m === (state.ringColor || 'dir')) return; state.ringColor = m; render(); });
  wireSeg('pScaleSeg', m => { if (m === state.scale) return; state.scale = m; render(); });
  lockLive('pLiveSeg');
  wireSeg('pLiveSeg', m => { const l = m === 'live'; if (l === !!state.pathsLive) return; state.pathsLive = l; render(); });
  const seq = renderSeq;
  (async () => {
    const devs = (await api('devices')).devices; if (seq !== renderSeq) return;
    const df = state.filters.find(f => f.k === 'device' && !f.neg);
    if (!df && !devs.some(d => d.ip === state.pathDev)) state.pathDev = ([...devs].sort((a, b) => b.rps - a.rps)[0] || {}).ip;
    const ip = pathDevice(), dev = devs.find(d => d.ip === ip);
    // device switcher (only when the global device filter does not decide it)
    // device picker: a list (there may be many exporters); with a device filter set it changes that filter
    const opts = [...devs].sort((a, b) => a.name.localeCompare(b.name)).map(d => `<option value="${esc(d.ip)}"${d.ip === ip ? ' selected' : ''}>${esc(d.name)}${d.vendor ? ' · ' + esc(d.vendor) : ''} (${esc(d.ip)})</option>`).join('');
    fill('pDevSeg', `<label class="sel glass" title="${T('Device')}">${icon(ICO.dev, 16)}<select id="pDevSel" aria-label="${T('Device')}">${opts}</select></label>`);
    const ds = document.getElementById('pDevSel');
    if (ds) ds.onchange = () => { state.pathDev = ds.value;
      state.filters = state.filters.filter(f => !['in_if', 'out_if', 'iface'].includes(f.k));
      if (df) { state.filters = state.filters.filter(f => f.k !== 'device'); putFilter({k:'device', v:ds.value, neg:false}); }
      render(); };
    if (!dev) { fill('cPaths', `<div class="empty">${T('No device has sent data yet')}</div>`); const pl = fill('pLoad', ''); if (pl) pl.classList.remove('loading'); return; }
    ifLoadPanel(ip, seq);
    const ifs = new Map(dev.interfaces.map(i => [i.index, i]));
    // (2.14.1, Yegor 16.12) a VPN client's sessions (a new index each) come folded into one interface by name: the answer names it
    const addFolded = d => Object.entries((d && d.folded) || {}).forEach(([k, g]) => { const i = +k, x = ifs.get(i);
      ifs.set(i, {...(x || {index:i, role:'lan', addrs:[], seen_addrs:[]}), name:g.name || T('earlier sessions'), custom_name:x ? x.custom_name : '', snmp_name:g.name, sessions:g.sessions}); });     // '' = sessions nobody named
    const extra = df ? [] : [{k:'device', v:ip}];
    const load = () => api('paths', {t:state.traffic, metric:state.metric, live:live ? 1 : 0, win:120}, extra);
    const color = new Map();
    // a fixed colour per interface (role colour for WAN / the device itself, else by its place among the device's interfaces)
    const plain = [...ifs.values()].filter(i => !ROLE_COLOR[i.role]).map(i => i.index).sort((a, b) => a - b);
    const ifColor = idx => { if (!color.has(idx)) { const r = (ifs.get(idx) || {}).role; const pos = plain.indexOf(idx);
      color.set(idx, ROLE_COLOR[r] || IFPAL[(pos >= 0 ? pos : plain.length + color.size) % IFPAL.length]); } return color.get(idx); };
    const ifName = idx => { const i = ifs.get(idx); return i ? (i.custom_name || i.name) : (idx === 0 ? 'local' : `if ${idx}`); };
    // an address or network that identifies the interface: entered by hand, else what the flows show
    const ifAddr = idx => { const i = ifs.get(idx); return i ? (ifAddrs(i)[0] || '') : ''; };
    const ifNamed = idx => { const i = ifs.get(idx); return !!(i && (i.custom_name || i.snmp_name)) || idx === 0; };
    const ifRole = idx => { const r = (ifs.get(idx) || {}).role || 'lan'; return r === 'wan' ? 'WAN' : r === 'local' ? T('device itself') : r === 'mgmt' ? T('management') : 'LAN'; };
    const unit = state.metric === 'bytes' ? fmtB : fmtN;
    const draw = d => {
      addFolded(d);
      const rows = d.rows.filter(r => r.v > 0), total = rows.reduce((a, r) => a + r.v, 0);
      // (1.17.0) without traffic the tables stayed «loading» for ever: they say there is none and stop waiting
      if (!rows.length) {
        fill('pKpi', '');
        ['pTable', 'pIfs'].forEach(id => { const el = fill(id, `<div class="empty">${T('No traffic through this device for the selected filters')}</div>`); if (el) el.classList.remove('loading'); });
        return; }
      [...new Set(rows.flatMap(r => [r.in_if, r.out_if]))].sort((a, b) => a - b).forEach(ifColor);
      const ins = new Map(), outs = new Map();
      rows.forEach(r => { ins.set(r.in_if, (ins.get(r.in_if) || 0) + r.v); outs.set(r.out_if, (outs.get(r.out_if) || 0) + r.v); });
      if (state.ringColor === 'service') {
        const svcs = new Map(); rows.forEach(r => { const k = (r.services || [])[0]; if (k) svcs.set(k, (svcs.get(k) || 0) + r.v); });
        fill('pLegend', [...svcs].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => `<span><i class="bar" style="background:${keyColor(k)}"></i>${esc(dv(k))}</span>`).join('')
          + `<span class="nat">${T('colour = main service of the path')}</span>`);
      } else
      fill('pLegend', `<span><i style="background:${C.int}"></i>${T('inside hosts · inside interfaces')}</span><span><i class="bar" style="background:${C.up}"></i>${T('to the internet')}</span><span><i class="bar" style="background:${C.down}"></i>${T('from the internet')}</span><span><i class="bar" style="background:${C.int}"></i>${T('between inside networks (arc)')}</span><span><i class="bar" style="background:#6E7FA6"></i>${T('to / from the device itself')}</span><span style="margin-left:auto"><i style="background:${C.ext}"></i>${T('WAN · internet hosts')}</span>` + (d.live && d.window_end ? `<span class="mono">${T('2-min window to {end}', {end: hms(d.window_end)})}</span>` : `<span class="mono">${rangeLabel()}</span>`));
      // KPIs, tables
      const by = f => rows.reduce((a, r) => a + (f(r) ? r.b : 0), 0), totB = by(() => true);
      const isWan = i => (ifs.get(i) || {}).role === 'wan', isLocal = i => (ifs.get(i) || {}).role === 'local';
      const kc = (ic, k, val, sub) => `<section class="glass panel kcard" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO[ic], 22)}</span><span class="k">${k}</span><span class="v">${val}</span>${sub ? `<span class="nat" style="grid-column:2">${sub}</span>` : ''}</section>`;
      fill('pKpi', kc('pulse', T('Through the device'), fmtB(totB), `${rows.length} ${T('paths')}`)
        + kc('globe', T('Internet'), fmtB(by(r => isWan(r.in_if) || isWan(r.out_if))), `${pct(by(r => isWan(r.in_if) || isWan(r.out_if)), totB)}`)
        + kc('nodes', T('Between inside networks'), fmtB(by(r => !isWan(r.in_if) && !isWan(r.out_if) && !isLocal(r.in_if) && !isLocal(r.out_if))), '')
        + kc('dev', T('To / from the device itself'), fmtB(by(r => isLocal(r.in_if) || isLocal(r.out_if))), ''));
      const pill = i => `<span class="ifp"><span class="idot" style="background:${ifColor(i)};box-shadow:0 0 8px ${ifColor(i)}"></span><b class="mono ifn">${esc(ifName(i))}</b>${(ifs.get(i) || {}).sessions ? `<span class="nat ifsub">${esc(Tn(ifs.get(i).sessions, '{n} session', '{n} sessions'))}</span>` : ifNamed(i) ? ` <span class="nat">${i}</span>` : ''}</span>`;
      const max = rows.length ? rows[0].v : 1;
      const tb = fill('pTable', `<div class="tw"><table class="compact"><thead><tr><th>${T('Input')}</th><th></th><th>${T('Output')}</th><th style="width:26%">${T('Volume')}</th><th class="num">%</th><th class="num">Flows</th><th class="num">${T('Hosts')}</th><th>${T('Main services')}</th></tr></thead><tbody>
        ${rows.slice(0, 15).map(r => `<tr class="click" data-path="${r.in_if}|${r.out_if}"><td>${pill(r.in_if)}</td><td class="nat">→</td><td>${pill(r.out_if)}</td>
          <td><b class="mono num">${unit(r.v)}</b><div class="vbar"><i style="width:${(100 * r.v / max).toFixed(1)}%;background:linear-gradient(90deg,${ifColor(r.in_if)},${ifColor(r.out_if)})"></i></div></td>
          <td class="num mono">${pct(r.v, total)}</td><td class="num mono">${fmtN(r.fl)}</td><td class="num mono">${r.hosts}</td><td class="nat">${esc(r.services.map(dv).join(', '))}</td></tr>`).join('')}</tbody></table></div>`);
      if (tb) { tb.classList.remove('loading'); tb.querySelectorAll('tr[data-path]').forEach(tr => tr.onclick = () => { const [a, b] = tr.dataset.path.split('|');
        putFilter({k:'in_if', v:a, neg:false}); putFilter({k:'out_if', v:b, neg:false}); if (!df) putFilter({k:'device', v:ip, neg:false}); render(); }); }
      const allIf = [...new Set([...ins.keys(), ...outs.keys()])].sort((a, b) => (outs.get(b) || 0) + (ins.get(b) || 0) - (outs.get(a) || 0) - (ins.get(a) || 0));
      const ib = fill('pIfs', `<div class="tw"><table class="compact"><thead><tr><th>${T('Interface')}</th><th>${T('Role')}</th><th class="num">${T('Entering')}</th><th class="num">${T('Leaving')}</th><th>${T('Addresses')}</th></tr></thead><tbody>
        ${allIf.map(i => { const x = ifs.get(i) || {addrs:[], seen_addrs:[]};
          return `<tr><td>${pill(i)}</td><td><span class="tag">${ifRole(i)}</span></td><td class="num mono">${unit(ins.get(i) || 0)}</td><td class="num mono">${unit(outs.get(i) || 0)}</td><td class="nat mono">${esc(ifAddrs(x).slice(0, 2).join(', ') || '—')}</td></tr>`; }).join('')}</tbody></table></div>`);
      if (ib) ib.classList.remove('loading');
    };
    // inspector of the selected path (interface filters)
    const fi = state.filters.find(f => f.k === 'in_if' && !f.neg), fo = state.filters.find(f => f.k === 'out_if' && !f.neg);
    if (fi || fo) {
      const [hosts, svc, dst] = await Promise.all([api('top', {dim:'int_ip', limit:5, t:state.traffic}, extra), api('top', {dim:'service', limit:5, t:state.traffic}, extra), api('top', {dim:'ext_ip', limit:5, t:state.traffic}, extra)]);
      if (seq !== renderSeq) return;
      const list = (rows, name) => rows.map(r => `<div class="brow" style="cursor:default"><span class="n">${esc(name(r))}</span><span class="t">${fmtB(tot(r))}</span><span class="p"></span></div>`).join('') || '—';
      fill('pInsp', `<div class="insp"><div class="who"><b>${esc(fi ? ifName(+fi.v) : '*')} → ${esc(fo ? ifName(+fo.v) : '*')}</b><span>${esc(dev.name)}</span></div>
        <div><h4 style="margin:0 0 6px;font-size:12.5px;color:var(--ink2)">${T('Hosts')}</h4><div class="blist">${list(hosts.rows, r => r.name || r.k)}</div></div>
        <div><h4 style="margin:6px 0;font-size:12.5px;color:var(--ink2)">${T('Services')}</h4><div class="blist">${list(svc.rows, r => dv(r.k))}</div></div>
        <div><h4 style="margin:6px 0;font-size:12.5px;color:var(--ink2)">${T('Destinations')}</h4><div class="blist">${list(dst.rows, r => r.k)}</div></div></div>`);
    } else fill('pInsp', `<p class="note" style="margin:0">${T('Click a ribbon to see who and what uses that path. The path then filters every page.')}</p>`);
    const pickMap = sh => {
      if (sh.kind === 'path') { putFilter({k:'in_if', v:String(sh.in_if), neg:false}); putFilter({k:'out_if', v:String(sh.out_if), neg:false}); }
      else if (sh.kind === 'port') putFilter({k:'iface', v:String(sh.i), neg:false});
      else if (sh.kind === 'host') putFilter({k:sh.side === 'L' ? 'ip' : 'dst', v:sh.ip, neg:false});
      if (!df) putFilter({k:'device', v:ip, neg:false});
      render(); };
    const mapEl = document.getElementById('cPaths'); let wb = null;
    if (mapEl) createDevMap(mapEl, {ifs, dev, refreshMs:live ? 10000 : 0, onPick:pickMap, onData:d => { addFolded(d); if (wb) wb.stop(); },
      fetchData:() => api('devmap', {t:state.traffic, metric:state.metric, live:live ? 1 : 0, win:120, top:6}, extra)});
    if (mapEl && mapEl.querySelector('canvas')) wb = waitBig(mapEl, 'device', sketchDevice(dev, ifs));   // (1.8.5) a sketch until the first answer
    try { draw(await load()); } catch (e) { fill('pTable', errBox(e)); }
    if (live) every(10000, () => load().then(d => { if (seq === renderSeq) draw(d); }).catch(() => {}));
    else pageEvery(() => load().then(d => { if (seq === renderSeq) draw(d); }).catch(() => {}));     // (2.12.1, #16)
  })().catch(e => fill('cPaths', errBox(e)));
}
// ===================== path analysis: layer-3 neighbours of a device and the path of traffic across devices =====================
const LINK_STATE = {
  observed:[T('Observed'), T('traffic recorded by both ends')],
  gap:[T('Gap'), T('one end sends traffic towards the other and gets nothing back; the other end records nothing at all')],
  silent:[T('One end silent'), T('the link works (traffic comes back), but one end records nothing on its interface: NetFlow is probably off there')],
  unobserved:[T('No observation'), T('the other end sends no NetFlow')],
  one_sided:[T('One side'), T('the interface of the other end towards this one is not known')],
  adjacent:[T('No traffic'), T('neighbours by addressing, no traffic in the period')]};
const HOP_STATE = {observed:T('recorded'), gap:T('recorded nothing on that interface — gap'), not_seen:T('not seen here — another route?'), silent:T('its interface records nothing — NetFlow off?'), unobserved:T('sends no NetFlow'),
  internet:T('the internet'), branch:T('on another exit'), unplaced:T('recorded it, place on the path unknown')};
const RED = '#FF5C7A', AMBER = '#FFC34D';
// (1.9.2) why the two ends of a link do not agree, in words: a working network differs a lot (sampling, timing,
// asymmetric routes, tunnels, a big download one way); a gap is only real traffic towards a silent interface
function linkHints(l, nmOf, live){
  if (l.b === 'internet' || l.state === 'adjacent' || l.state === 'unobserved' || l.state === 'one_sided') return [];
  l = {...l, ...(l.all || {})};          // all the traffic, as the state was found (the selector narrows only the drawing)
  const out = [], A = nmOf(l.a), B = nmOf(l.b);
  if (l.state === 'silent') {
    const silentB = !(l.b_out + l.b_in), [S, Sif, R, back] = silentB ? [B, l.b_name, A, l.a_in] : [A, l.a_name, B, l.b_in];
    out.push(T('{s} records nothing on {iface}, but {r} received {bytes} from it: the link works.', {s:S, iface:`<span class="mono">${esc(Sif || '?')}</span>`, r:R, bytes:fmtB(back)}));
    out.push(T('NetFlow is probably off on that interface (FortiGate: set netflow-sampler both; tunnel interfaces need it too). Until then FlowSphera sees this link from one end only.'));
    return out;
  }
  if (l.state === 'gap') {
    const silentB = !(l.b_out + l.b_in), [S, Sif, R, sent] = silentB ? [B, l.b_name, A, l.a_out] : [A, l.a_name, B, l.b_out];
    out.push(T('{s} recorded nothing on {iface} — no packets either way — while {r} sent {bytes} towards it and got nothing back.', {s:S, iface:`<span class="mono">${esc(Sif || '?')}</span>`, r:R, bytes:fmtB(sent)}));
    out.push(T('Check that NetFlow is on for that interface (FortiGate: set netflow-sampler both), that its number matches in Settings → Devices, and that the link is up.'));
    if (live) out.push(T('Over 2 minutes a quiet end may not have reported its sessions yet: see the Period view.'));
    return out;
  }
  // (2.13.0, forum #130) an end whose interface leads to several devices (WireGuard with a peer per site): its counters
  // are the traffic of all of them — «ZN recorded 1 % of what ZL sent» compared ZL's whole wg interface with one peer
  const multi = [[A, l.a_name, l.a_peers], [B, l.b_name, l.b_peers]].filter(x => (x[2] || 1) > 1);
  const differ = [[l.a_out, l.b_in], [l.b_out, l.a_in]].some(([sent, got]) => sent >= 100e3 && got < sent * .9);
  if (multi.length) {
    if (!differ) return out;
    out.push(T('{ends}: one interface for several peers (as with WireGuard), its counters hold the traffic of all of them — so the two ends of this link are not compared; the totals per interface are in Through device.',
      {ends:multi.map(([d, iface, n]) => `${d} <span class="mono">${esc(iface || '?')}</span> (${n})`).join(', ')}));
    return out;
  }
  for (const [f, t, sent, got] of [[A, B, l.a_out, l.b_in], [B, A, l.b_out, l.a_in]])
    if (sent >= 100e3 && got < sent * .9) out.push(T('{t} recorded {p}% of what {f} sent towards it.', {t, f, p:Math.round(100 * got / sent)}));
  if (out.length) out.push(T('Usual in a working network: sampled exports, sessions reported at different times, traffic coming back another way, tunnels (the inner traffic is recorded on the tunnel interface), traffic to the device itself, policy drops.'));
  return out;
}
const hopHint = (h, prevName) => h.state === 'silent' ? T('{d} records nothing on its interface towards {p}, although the link works: NetFlow is probably off on that interface.', {d:esc(h.name), p:prevName})
  : h.state === 'not_seen' ? T('{d} carried other traffic on its interface towards {p}, but not this: it probably went another way (asymmetric routing, another exit) or through a tunnel.', {d:esc(h.name), p:prevName})
  : h.state === 'gap' ? T('{d} recorded nothing at all on its interface towards {p}: check that NetFlow is on for it.', {d:esc(h.name), p:prevName}) : '';
const devIcon = n => n.ip === 'internet' ? ICO.globe : DEV_ICON;
function createTopoMap(host, opts){
  host.innerHTML = '<div class="netin"><canvas></canvas><div class="rtip" hidden></div></div>';
  const box = host.firstChild, cv = box.querySelector('canvas'), tip = box.querySelector('.rtip'), main = cv.getContext('2d');
  let ctx = main;          // (1.9.0) the live views draw their still part into a hidden canvas (ctx), then move over it
  const mode = () => (opts.mode ? opts.mode() : 'classic'), thin = () => mode() !== 'classic';
  let W = 0, H = 0, dpr = 1, data = null, hover = null, shapes = [], centred = null, GAP = 184;
  const CW = 136, CH = 74;                // card size; GAP: room between columns for the interface labels
  const BASE0 = host.getBoundingClientRect().height || 560;     // the map grows taller than this when the cards need it
  // (1.9.2) full screen: the map is as tall as the panel gives it (drawn again for it, never stretched)
  const maxed = () => !!host.closest('section.is-max');
  let BASE = BASE0;
  // ribbon width by volume; one link end on a card side takes a slot: its label (name over address) above its ribbon
  const v = x => state.scale === 'lin' ? x : Math.sqrt(x), vol2 = l => Math.max(l.a_out, l.b_in) + Math.max(l.b_out, l.a_in);
  let vmax = 1; const lw = x => x > 0 && !thin() ? 2 + 14 * v(x) / vmax : 0, slot = l => 40 + lw(vol2(l)), WAN_PAD = 40;
  const CLW = 132, CLH = 36, UP = 84;     // (1.8.10) the internet as in the waiting sketch: a pill on top; UP: room under it for the WAN ribbons and their labels
  function size(){ BASE = maxed() ? Math.max(BASE0, Math.floor(host.parentElement.getBoundingClientRect().bottom - host.getBoundingClientRect().top - 22)) : BASE0;
    const r = host.getBoundingClientRect(); H = r.height; dpr = Math.min(2, devicePixelRatio || 1); draw(); }
  const ro = new ResizeObserver(size); ro.observe(host); onCleanup(() => ro.disconnect());
  const rr = (x, y, w, h, r) => { const p = new Path2D(); p.moveTo(x + r, y); p.arcTo(x + w, y, x + w, y + h, r); p.arcTo(x + w, y + h, x, y + h, r); p.arcTo(x, y + h, x, y, r); p.arcTo(x, y, x + w, y, r); p.closePath(); return p; };
  const clip = (str, font, max) => { ctx.font = font; str = String(str || ''); if (ctx.measureText(str).width <= max) return str; while (str.length > 2 && ctx.measureText(str + '…').width > max) str = str.slice(0, -1); return str + '…'; };
  const vol = l => l.a_out + l.a_in + l.b_out + l.b_in;
  // columns: the Point of View in the middle, the busiest neighbours to the right, the rest to the left; a device
  // further away keeps the side of the one it is reached through. One internet cloud above them all: every device's
  // WAN links go up into it.
  function layout(){
    const pov = data.pov, adj = new Map(), hop = new Map(data.nodes.map(n => [n.ip, n.hop]));
    data.links.forEach(l => { if (l.b === 'internet') return; for (const [a, b] of [[l.a, l.b], [l.b, l.a]]) { if (!adj.has(a)) adj.set(a, []); adj.get(a).push({n:b, l}); } });
    const col = new Map([[pov, 0]]), parent = new Map(), seen = new Set([pov]);
    let right = 0, left = 0;
    const first = (adj.get(pov) || []).sort((x, y) => vol(y.l) - vol(x.l));
    for (const x of first) { if (seen.has(x.n)) continue; seen.add(x.n); const s = right <= left ? 1 : -1; s > 0 ? right++ : left++; col.set(x.n, s); parent.set(x.n, pov); }
    let frontier = first.map(x => x.n);
    while (frontier.length) { const next = [];
      for (const p of frontier) for (const x of (adj.get(p) || []).sort((u, v) => vol(v.l) - vol(u.l))) if (!seen.has(x.n) && hop.has(x.n)) {
        seen.add(x.n); col.set(x.n, col.get(p) + Math.sign(col.get(p))); parent.set(x.n, p); next.push(x.n); }
      frontier = next; }
    const cols = [...new Set(col.values())].sort((a, b) => a - b), lo = cols[0], hi = cols[cols.length - 1];
    // the room between columns shrinks to 120 px before the map scrolls sideways
    const avail = host.clientWidth;
    GAP = hi === lo ? 184 : Math.max(120, Math.min(220, (avail - 28 - (hi - lo + 1) * CW) / (hi - lo)));
    W = Math.max(avail, (hi - lo + 1) * CW + (hi - lo) * GAP + 28, CLW + 28);
    const x0 = 14 + CW / 2, x1 = W - 14 - CW / 2, xs = c => hi === lo ? W / 2 : x0 + (x1 - x0) * (c - lo) / (hi - lo);
    const wan = data.links.filter(l => l.b === 'internet' && col.has(l.a)), hasWan = new Set(wan.map(l => l.a));
    const top = wan.length ? 12 + CLH + UP : 12;            // devices start under the cloud
    // a card is as tall as the slots of its busier side; a card with a WAN link keeps room above it for that label
    const sides = new Map(), sameCol = new Set();
    for (const l of data.links) { if (l.b === 'internet' || !col.has(l.a) || !col.has(l.b)) continue;
      if (col.get(l.a) === col.get(l.b)) { sameCol.add(col.get(l.a)); continue; }      // drawn down the column, no slot
      for (const [me, other] of [[l.a, l.b], [l.b, l.a]]) { const k = me + (col.get(other) > col.get(me) ? '>R' : '>L'); sides.set(k, (sides.get(k) || 0) + slot(l)); } }
    const hOf = n => Math.max(CH, ...['>L', '>R'].map(k => (sides.get(n + k) || 0) + 16)), padOf = n => hasWan.has(n) ? WAN_PAD : 0;
    const gOf = c => sameCol.has(c) ? 44 : 24;     // room for a link between two cards of one column and its state
    const colH = c => { const list = [...col.keys()].filter(n => col.get(n) === c); return list.reduce((s, n) => s + padOf(n) + hOf(n), 0) + gOf(c) * (list.length - 1); };
    H = Math.max(BASE, top + Math.max(...cols.map(colH)) + 12);
    const pos = new Map();
    // the middle column first, then outwards: each column ordered by its parents' height, then centred on them
    for (const c of [...cols].sort((a, b) => Math.abs(a) - Math.abs(b) || b - a)) {
      const list = [...col.keys()].filter(n => col.get(n) === c).sort((a, b) => ((pos.get(parent.get(a)) || {}).y || 0) - ((pos.get(parent.get(b)) || {}).y || 0));
      const room = H - top - 12, total = list.reduce((s, n) => s + padOf(n) + hOf(n), 0), gap = Math.min(56, Math.max(gOf(c), (room - total) / Math.max(1, list.length)));
      let y = top + Math.max(0, (room - total - gap * (list.length - 1)) / 2);
      const ys = list.map(n => { y += padOf(n); const m = y + hOf(n) / 2; y += hOf(n) + gap; return m; });
      if (c !== 0 && list.length) {
        const want = list.reduce((s, n) => s + ((pos.get(parent.get(n)) || {y:(top + H) / 2}).y), 0) / list.length, cur = ys.reduce((s, v) => s + v, 0) / ys.length;
        const f = list[0], e = list[list.length - 1];
        const d = Math.max(top + padOf(f) + hOf(f) / 2 - ys[0], Math.min(H - 12 - hOf(e) / 2 - ys[ys.length - 1], want - cur));
        ys.forEach((v, k) => ys[k] = v + d);
      }
      list.forEach((n, k) => pos.set(n, {x:xs(c), y:ys[k], w:CW, h:hOf(n), c}));
    }
    // the cloud over the devices that reach the internet
    const wx = wan.map(l => pos.get(l.a).x), cx = wx.length ? Math.max(14 + CLW / 2, Math.min(W - 14 - CLW / 2, (Math.min(...wx) + Math.max(...wx)) / 2)) : W / 2;
    return {pos, cloud:wan.length ? {x:cx, y:12 + CLH / 2, w:CLW, h:CLH} : null};
  }
  // the internet: a rounded pill, as in the waiting sketch (it was a big cloud)
  const cloudPath = ({x, y, w, h}) => rr(x - w / 2, y - h / 2, w, h, h / 2);
  // (1.9.0) shared by every view: names, tooltips
  const nmOf = d => esc(d === 'internet' ? T('Internet') : ((data && data.nodes.find(n => n.ip === d)) || {}).name || d);
  // (2.12.0) a link with none of the selected traffic (e.g. Internet over a link between two firewalls) still carries
  // other traffic: the tooltip says how much, so an empty-looking link is not taken for a broken one
  const linkVol = x => Math.max(x.a_out || 0, x.b_in || 0) + Math.max(x.b_out || 0, x.a_in || 0);
  const linkIdle = l => !linkVol(l) && l.all && linkVol(l.all) > 0 ? `<div class="nat">${T('None of the selected traffic over this link in the period; all its traffic: {v}', {v:fmtB(linkVol(l.all))})}</div>` : '';
  const linkTip = l => `<b>${nmOf(l.a)} ${esc(l.a_name)} ↔ ${nmOf(l.b)} ${esc(l.b_name)}</b>${l.net ? ` <span class="nat">${esc(l.net)}</span>` : ''}<div style="color:${l.state === 'observed' ? C.ext : l.state === 'adjacent' || l.state === 'one_sided' ? C.ink2 : RED}">${LINK_STATE[l.state][0]} — ${LINK_STATE[l.state][1]}</div>`
      + (l.b === 'internet' ? `<div>${T('to the internet')}: <b class="mono">${fmtB(l.a_out)}</b> · ${T('from it')}: <b class="mono">${fmtB(l.a_in)}</b></div>`
        : [[l.a, l.b, l.a_out, l.b_in], [l.b, l.a, l.b_out, l.a_in]].map(([f, t, s, g]) => `<div>${nmOf(f)} → ${nmOf(t)}: <b class="mono">${fmtB(s)}</b> ${T('sent')} · <b class="mono">${fmtB(g)}</b> ${T('received')}</div>`).join(''))
      + linkIdle(l) + linkHints(l, nmOf, !!(data && data.live)).map(x => `<div class="lhint">${x}</div>`).join('');
  const nodeTip = n => `<b>${nmOf(n.ip)}</b>${n.ip !== 'internet' ? ` <span class="nat">${esc(n.ip)}</span><div>${n.exporting ? T('sends NetFlow') : T('sent no NetFlow in this period')}</div>` : ''}${n.more ? `<div>${Tn(n.more, '{n} more neighbour beyond', '{n} more neighbours beyond')}</div>` : ''}${n.ip !== data.pov && n.ip !== 'internet' ? `<div class="nat">${T('Click: look from this device')}</div>` : ''}`;
  const inetTip = () => `<b>${T('Internet')}</b>` + data.links.filter(l => l.b === 'internet').map(l => `<div>${nmOf(l.a)} <span class="mono">${esc(l.a_name)}</span>: ↗ <b class="mono">${fmtB(l.a_out)}</b> · ↘ <b class="mono">${fmtB(l.a_in)}</b></div>`).join('');
  function drawClassic(){
    if (!H) return;
    if (!data) { W = host.clientWidth; return; }
    vmax = Math.max(1e-9, ...data.links.map(l => v(vol2(l))));
    const {pos, cloud} = data.nodes.length ? layout() : {pos:new Map(), cloud:null};
    if (!data.nodes.length) { W = host.clientWidth; H = BASE; }
    const hs = H > BASE || maxed() ? H + 'px' : '';
    if (host.style.height !== hs) host.style.height = hs;     // the ResizeObserver draws again at the new height
    box.style.width = W + 'px'; cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + 'px'; cv.style.height = H + 'px'; sizeBg();
    if (centred !== data.pov && pos.has(data.pov)) { centred = data.pov; host.scrollLeft = Math.max(0, pos.get(data.pov).x - host.clientWidth / 2); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H); shapes = [];
    ctx.textBaseline = 'middle'; ctx.lineCap = 'round';
    if (!data.nodes.length) { ctx.font = '600 13px Manrope, sans-serif'; ctx.fillStyle = C.ink3; ctx.textAlign = 'center'; ctx.fillText(T('No device has sent data yet'), W / 2, H / 2); return; }
    const node = new Map(data.nodes.map(n => [n.ip, n])), onPath = opts.pathSet ? opts.pathSet() : null;
    const nm = nmOf;
    // a ribbon of three strands (from the internet, to the internet, internal) along a path, as one end measured it
    const ribbon = (curve, l, w, horizontal) => {
      const dirs = l.a_dir.up + l.a_dir.down + l.a_dir.internal >= ((l.b_dir || {}).up || 0) + ((l.b_dir || {}).down || 0) + ((l.b_dir || {}).internal || 0) ? l.a_dir : l.b_dir;
      const parts = [[dirs.down || 0, C.down], [dirs.up || 0, C.up], [dirs.internal || 0, C.int]].filter(x => x[0] > 0), sum = parts.reduce((s, x) => s + x[0], 0) || 1;
      let off = -w / 2;
      for (const [val, colr] of parts) { const sw = Math.max(1.2, w * val / sum);
        ctx.strokeStyle = hexA(colr, hover && hover.l === l ? 1 : .82); ctx.lineWidth = sw; ctx.shadowColor = hexA(colr, .55); ctx.shadowBlur = 10; ctx.stroke(curve(off + sw / 2)); off += sw; }
      ctx.shadowBlur = 0;
    };
    const pill = (text, x, y, colr) => { ctx.font = '700 11px Manrope, sans-serif'; const tw = ctx.measureText(text).width + 14;
      ctx.fillStyle = 'rgba(8,16,40,.92)'; ctx.fill(rr(x - tw / 2, y - 9, tw, 18, 9)); ctx.strokeStyle = hexA(colr, .6); ctx.lineWidth = 1; ctx.stroke(rr(x - tw / 2, y - 9, tw, 18, 9));
      ctx.fillStyle = colr; ctx.textAlign = 'center'; ctx.fillText(text, x, y + .5); };
    const stateLook = l => l.state === 'adjacent' ? ['rgba(170,190,230,.55)', T('no traffic')] : l.state === 'silent' ? [AMBER, '◌ ' + LINK_STATE.silent[0]] : l.state === 'gap' || l.state === 'unobserved' ? [RED, '⨯ ' + LINK_STATE[l.state][0]] : null;
    const tipOf = linkTip;
    // (2.12.0) a link with none of the selected traffic: a thin quiet line, so the structure stays (the other views keep
    // it too); before, only its interface labels were left and the path looked broken
    const quiet = path => { ctx.strokeStyle = 'rgba(150,175,225,.5)'; ctx.lineWidth = 1.4; ctx.stroke(path); };
    // where each link meets a card: the links on one side of a card get a slot each down its height, ordered by the
    // far end; the ribbon leaves at the bottom of its slot, its label sits above it
    const ends = new Map(), anchor = new Map();
    for (const l of data.links) { const A = pos.get(l.a), B = pos.get(l.b); if (!A || !B) continue;
      if (A.c === B.c) continue;
      for (const [me, other, P, Q] of [[l.a, l.b, A, B], [l.b, l.a, B, A]]) { const k = me + (Q.c > P.c ? '>R' : '>L'); if (!ends.has(k)) ends.set(k, []); ends.get(k).push({l, me, y:Q.y}); } }
    for (const list of ends.values()) { list.sort((a, b) => a.y - b.y); const n = list.length;
      let y = -list.reduce((s, e) => s + slot(e.l), 0) / 2;
      list.forEach((e, k) => { const dy = n === 1 ? 0 : y + 34 + lw(vol2(e.l)) / 2; y += slot(e.l);
        anchor.set(e.l, {...anchor.get(e.l), [e.me === e.l.a ? 'a' : 'b']:{dy, first:k === 0, last:k === n - 1, n}}); }); }
    // the WAN ribbons: spread along the card top (several WANs) and along the cloud bottom (ordered by device)
    const up = new Map();
    if (cloud) {
      const wl = data.links.filter(l => l.b === 'internet' && pos.has(l.a)), per = new Map();
      wl.forEach(l => { if (!per.has(l.a)) per.set(l.a, []); per.get(l.a).push(l); });
      for (const list of per.values()) list.forEach((l, k) => up.set(l, {dx:list.length === 1 ? 0 : -24 + 48 * k / (list.length - 1)}));
      const order = [...wl].sort((a, b) => pos.get(a.a).x + up.get(a).dx - pos.get(b.a).x - up.get(b).dx), span = Math.min(cloud.w * .7, 22 * (order.length - 1));
      order.forEach((l, k) => { up.get(l).cx = cloud.x + (order.length === 1 ? 0 : -span / 2 + span * k / (order.length - 1)); });
    }
    const labels = [], pills = [], sameK = new Map();
    for (const l of data.links) {
      const A = pos.get(l.a), B = pos.get(l.b);
      const dim = onPath && !(onPath.has(l.a) && onPath.has(l.b));    // a WAN ribbon stays lit only on a path to / from the internet
      const w = lw(Math.max(l.a_out, l.b_in) + Math.max(l.b_out, l.a_in)), look = stateLook(l);
      ctx.globalAlpha = dim ? .15 : 1;
      if (l.b === 'internet') {
        // up from the top of the card into the cloud; the WAN interface (name over address) beside the ribbon
        const e = up.get(l); if (!A || !e) { ctx.globalAlpha = 1; continue; }
        const rw = Math.min(w, 14), xd = A.x + e.dx, yd = A.y - A.h / 2, xc = e.cx, yc = cloud.y + cloud.h / 2 - 1, ym = (yd + yc) / 2;
        const curve = off => { const p = new Path2D(); p.moveTo(xd + off, yd); p.bezierCurveTo(xd + off, ym, xc + off, ym, xc + off, yc); return p; };
        if (thin()) { thinLine(curve(0), l); geoms.set(l, mkGeo(cubicPts([xd, yd], [xd, ym], [xc, ym], [xc, yc]), false)); }
        if (w && l.state !== 'adjacent') ribbon(curve, l, rw, false);
        if (look) { ctx.setLineDash([5, 5]); ctx.strokeStyle = look[0]; ctx.lineWidth = 1.6; ctx.stroke(curve(w ? rw / 2 + 4 : 0)); ctx.setLineDash([]); }
        else if (!w && !thin()) quiet(curve(0));
        const inward = xc >= xd;                  // the label on the cloud's side of the ribbon: it stays inside the map
        labels.push({parts:[l.a_name, l.a_addr], x:inward ? xd + rw / 2 + 8 : xd - rw / 2 - 8, top:yd - 36, align:inward ? 'left' : 'right', room:GAP / 2 + CW / 2 - 12, dim});
        ctx.globalAlpha = 1;
        const hit = new Path2D(); hit.moveTo(xd, yd); hit.bezierCurveTo(xd, ym, xc, ym, xc, yc); shapes.push({stroke:hit, sw:Math.max(12, rw + 6), l, tip:tipOf(l)});
        continue;
      }
      if (!A || !B) { ctx.globalAlpha = 1; continue; }
      if (A.c === B.c) {
        // two devices of one column: from the bottom of the upper card to the top of the lower one, bowed outwards
        // when a card lies between them; the interfaces are in the tooltip and the table
        const U = A.y < B.y ? A : B, D = U === A ? B : A, k = (sameK.get(U.c) || 0); sameK.set(U.c, k + 1);
        const xu = U.x + U.w / 2 - 22 - 16 * (k % 3), yu = U.y + U.h / 2, yd2 = D.y - D.h / 2, rw = Math.min(w, 10);
        const out = (U.c < 0 ? -1 : 1) * ([...pos.values()].some(P => P.c === U.c && P.y > U.y && P.y < D.y) ? U.w / 2 + 40 : 0);
        const curve = off => { const p = new Path2D(); p.moveTo(xu + off, yu); p.bezierCurveTo(xu + off + out, yu + 30, xu + off + out, yd2 - 30, xu + off, yd2); return p; };
        if (thin()) { thinLine(curve(0), l); geoms.set(l, mkGeo(cubicPts([xu, yu], [xu + out, yu + 30], [xu + out, yd2 - 30], [xu, yd2]), U !== A)); }
        if (w && l.state !== 'adjacent') ribbon(curve, l, rw, false);
        if (look) { ctx.setLineDash([5, 5]); ctx.strokeStyle = look[0]; ctx.lineWidth = 1.6; ctx.stroke(curve(w ? rw / 2 + 4 : 0)); ctx.setLineDash([]); }
        else if (!w && !thin()) quiet(curve(0));
        if (look) pills.push([look[1], xu + out * .75, (yu + yd2) / 2, look[0], dim]);
        ctx.globalAlpha = 1;
        shapes.push({stroke:curve(0), sw:Math.max(12, rw + 6), l, tip:tipOf(l)});
        continue;
      }
      const L = A.x <= B.x ? A : B, R = L === A ? B : A, flip = L !== A, an = anchor.get(l) || {}, ea = (flip ? an.b : an.a) || {dy:0, n:1}, eb = (flip ? an.a : an.b) || {dy:0, n:1};
      const xa = L.x + L.w / 2, xb = R.x - R.w / 2, ya = L.y + ea.dy, yb = R.y + eb.dy, xm = (xa + xb) / 2;
      // (2.13.0, forum #130/#131) a card of a column between the two ends, at the height the ribbon passes: the ribbon
      // went straight through it and read as traffic through that device (a WireGuard full mesh drawn through site 1;
      // full screen, at another size, missed the card). Now it goes round under the cards in its way
      const lo = Math.min(ya, yb) - w / 2 - 6, hi = Math.max(ya, yb) + w / 2 + 6;
      const block = [...pos.entries()].filter(([ip, P]) => ip !== l.a && ip !== l.b && P.c > L.c && P.c < R.c && P.w && P.y - P.h / 2 < hi && P.y + P.h / 2 > lo).map(([, P]) => P);
      // under them; no room under (a full column): over them
      const below = block.length ? Math.max(...block.map(P => P.y + P.h / 2)) + 26 + w / 2 : 0;
      const yB = !block.length ? 0 : below <= H - 6 - w / 2 ? below : Math.min(...block.map(P => P.y - P.h / 2)) - 26 - w / 2;
      const xl = block.length ? Math.min(...block.map(P => P.x - P.w / 2)) - 14 : 0, xr = block.length ? Math.max(...block.map(P => P.x + P.w / 2)) + 14 : 0;
      const curve = off => { const p = new Path2D(); p.moveTo(xa, ya + off);
        if (!block.length) { p.bezierCurveTo(xm, ya + off, xm, yb + off, xb, yb + off); return p; }
        const m1 = (xa + xl) / 2, m2 = (xr + xb) / 2;
        p.bezierCurveTo(m1, ya + off, m1, yB + off, xl, yB + off); p.lineTo(xr, yB + off); p.bezierCurveTo(m2, yB + off, m2, yb + off, xb, yb + off); return p; };
      const pts = () => block.length ? [...cubicPts([xa, ya], [(xa + xl) / 2, ya], [(xa + xl) / 2, yB], [xl, yB]), ...cubicPts([xr, yB], [(xr + xb) / 2, yB], [(xr + xb) / 2, yb], [xb, yb])]
        : cubicPts([xa, ya], [xm, ya], [xm, yb], [xb, yb]);
      if (thin()) { thinLine(curve(0), l); geoms.set(l, mkGeo(pts(), flip)); }
      if (w && l.state !== 'adjacent') ribbon(curve, l, w, true);
      if (look) { ctx.setLineDash([5, 5]); ctx.strokeStyle = look[0]; ctx.lineWidth = 1.6; ctx.stroke(curve(w ? w / 2 + 4 : 0)); ctx.setLineDash([]); }
      else if (!w && !thin()) quiet(curve(0));
      // interface · address at each end, on the side the ribbon bends away from (two lines when one does not fit)
      const la = flip ? [l.b_name, l.b_addr] : [l.a_name, l.a_addr], lb = flip ? [l.a_name, l.a_addr] : [l.b_name, l.b_addr], room = (block.length ? Math.min(xl - xa, xb - xr) : (xb - xa) / 2) - (look ? 44 : 12);     // half the gap each (round cards: up to them): the state sits in the middle
      // several links on a card side: each label in its slot above its ribbon; a lone link: the side its ribbon bends away from
      const sideOf = (e, bendsUp) => e.n > 1 ? -1 : bendsUp ? 1 : -1;
      labels.push({parts:la, x:xa + 7, y:ya, align:'left', side:sideOf(ea, yb < ya - 2), w, room, dim});
      if (l.b !== 'internet') labels.push({parts:lb, x:xb - 7, y:yb, align:'right', side:eb.n > 1 ? sideOf(eb, false) : (ya > yb + 2 ? -1 : 1), w, room, dim});
      if (look) pills.push([look[1], xm, block.length ? yB : (ya + yb) / 2, look[0], dim]);
      ctx.globalAlpha = 1;
      shapes.push({stroke:curve(0), sw:Math.max(12, w + 6), l, tip:tipOf(l)});
    }
    // interface name over its address (as on Through device), on a dark plate
    const NAME_F = '700 11px JetBrains Mono, monospace', ADDR_F = '500 10px JetBrains Mono, monospace';
    for (const lb of labels) {
      const [name, addr] = lb.parts; if (!name && !addr) continue;
      const rows = [[clip(name || '', NAME_F, lb.room), NAME_F, C.ink], [clip(addr || '', ADDR_F, lb.room), ADDR_F, C.ink2]].filter(r => r[0]);
      const tw = Math.max(...rows.map(([t, f]) => { ctx.font = f; return ctx.measureText(t).width; })), th = 13 * rows.length;
      const top = lb.top != null ? lb.top : lb.side < 0 ? lb.y - lb.w / 2 - 6 - th : lb.y + lb.w / 2 + 6, x0 = lb.align === 'left' ? lb.x - 4 : lb.x - tw - 4;
      ctx.globalAlpha = lb.dim ? .2 : 1; ctx.fillStyle = 'rgba(9,18,44,.82)'; ctx.fill(rr(x0, top - 2, tw + 8, th + 4, 5));
      ctx.textAlign = lb.align; rows.forEach(([t, f, col], k) => { ctx.font = f; ctx.fillStyle = col; ctx.fillText(t, lb.x, top + 6.5 + 13 * k); }); ctx.globalAlpha = 1;
    }
    for (const [t, x, y, c, d] of pills) { ctx.globalAlpha = d ? .15 : 1; pill(t, x, y, c); }     // the link states over the labels
    ctx.globalAlpha = 1;
    if (cloud) {
      const cp = cloudPath(cloud), wl = data.links.filter(l => l.b === 'internet' && pos.has(l.a));
      const dim = onPath && !onPath.has('internet'), on = hover && hover.cloud;
      ctx.globalAlpha = dim ? .35 : 1;
      ctx.fillStyle = 'rgba(14,30,66,.97)'; ctx.fill(cp);
      ctx.strokeStyle = on ? 'rgba(46,229,157,.95)' : 'rgba(46,229,157,.6)'; ctx.lineWidth = 1.4; ctx.shadowColor = 'rgba(46,229,157,.45)'; ctx.shadowBlur = on ? 18 : 10; ctx.stroke(cp); ctx.shadowBlur = 0;
      ctx.font = '700 13px Manrope, sans-serif'; const tw = ctx.measureText(T('Internet')).width, gx = cloud.x - (tw + 24) / 2;      // the globe and the word, centred
      ctx.save(); ctx.translate(gx, cloud.y - 8); ctx.scale(.9, .9); ctx.strokeStyle = C.ext; ctx.lineWidth = 1.5; ctx.stroke(new Path2D(ICO.globe)); ctx.restore();
      ctx.textAlign = 'left'; ctx.fillStyle = C.ink; ctx.fillText(T('Internet'), gx + 24, cloud.y + .5);
      ctx.globalAlpha = 1;
      shapes.push({path:cp, cloud:true, tip:inetTip()}); void wl;
    }
    // device cards
    for (const n of data.nodes) {
      const p = pos.get(n.ip); if (!p) continue;
      const x = p.x - p.w / 2, y = p.y - p.h / 2, isPov = n.ip === data.pov, dim = onPath && !onPath.has(n.ip) && !(n.ip === 'internet' && onPath.has('internet')), card = rr(x, y, p.w, p.h, 14);
      ctx.globalAlpha = dim ? .35 : 1;
      ctx.fillStyle = isPov ? 'rgba(20,52,92,.96)' : 'rgba(14,26,60,.95)'; ctx.fill(card);
      ctx.strokeStyle = isPov ? '#27D3F5' : hover && hover.n === n ? 'rgba(150,190,255,.8)' : 'rgba(110,160,255,.35)'; ctx.lineWidth = isPov ? 2 : 1.2;
      if (isPov) { ctx.shadowColor = 'rgba(39,211,245,.6)'; ctx.shadowBlur = 16; } ctx.stroke(card); ctx.shadowBlur = 0;
      ctx.save(); ctx.translate(x + 11, y + 13); ctx.strokeStyle = n.ip === 'internet' ? C.ext : C.ink2; ctx.lineWidth = 1.5; ctx.stroke(new Path2D(devIcon(n))); ctx.restore();
      ctx.textAlign = 'left'; ctx.font = '700 13px Manrope, sans-serif'; ctx.fillStyle = C.ink; ctx.fillText(clip(n.ip === 'internet' ? T('Internet') : n.name || n.ip, ctx.font, p.w - 52), x + 36, y + 22);
      ctx.font = '500 11px Manrope, sans-serif'; ctx.fillStyle = C.ink3;
      ctx.fillText(clip(n.ip === 'internet' ? T('beyond the WAN') : [n.vendor, n.model].filter(Boolean).join(' ') || T('device'), ctx.font, p.w - 24), x + 12, y + 44);
      ctx.font = '600 11px JetBrains Mono, monospace'; ctx.fillStyle = C.ink2; if (n.ip !== 'internet') ctx.fillText(n.ip, x + 12, y + 60);
      if (n.ip !== 'internet') { ctx.beginPath(); ctx.arc(x + p.w - 13, y + 14, 4, 0, 7); ctx.fillStyle = n.exporting ? C.ext : C.ink3; ctx.fill(); }
      if (n.more) { const bx = x + p.w - 34, by = y + p.h - 22; ctx.fillStyle = 'rgba(47,123,255,.35)'; ctx.fill(rr(bx, by, 26, 16, 8)); ctx.font = '700 10.5px Manrope, sans-serif'; ctx.fillStyle = C.ink; ctx.textAlign = 'center'; ctx.fillText('+' + n.more, bx + 13, by + 8.5); }
      const k = onPath && opts.hopNo ? opts.hopNo(n.ip) : 0;
      if (k) { ctx.beginPath(); ctx.arc(x + 2, y + 2, 10, 0, 7); ctx.fillStyle = '#27D3F5'; ctx.fill(); ctx.font = '800 11px Manrope, sans-serif'; ctx.fillStyle = '#04102A'; ctx.textAlign = 'center'; ctx.fillText(k, x + 2, y + 2.5); }
      ctx.globalAlpha = 1;
      shapes.push({path:card, n, tip:nodeTip(n)});
    }
  }
  // ===================== (1.9.0) live views: Lines, Stars, Metro, River =====================
  // The still part (lines, devices, labels) is drawn once into a hidden canvas and copied each frame; over it the
  // traffic moves: light particles along each link in the direction it really goes, as many and as fast as its rate
  // (Mbit/s over the window: the last 2 min live, else the period's average), coloured by direction — from the
  // internet, to the internet, inside. 30 fps at most, nothing moves when the tab is hidden or motion is reduced.
  const geoms = new Map(), bands = new Map();
  let bgCv = null, parts = [], acc = new Map(), raf = 0, lastT = 0, dist = new Map(), placed = [];
  // (1.9.2) a link is known by its ends and interface, not by the object of one answer: a refresh (every 10 s live)
  // keeps the particles flying and eases the rates to the new values instead of starting over
  const lkey = l => l.a + '|' + l.b + '|' + (l.a_name || '');
  const geoByKey = new Map(), linkByKey = new Map(), eased = new Map(), phase = new Map();
  const sizeBg = () => { if (ctx !== main && bgCv) { bgCv.width = cv.width; bgCv.height = cv.height; } };
  const cubicPts = (p0, p1, p2, p3, n = 40) => Array.from({length:n + 1}, (_, i) => { const t = i / n, u = 1 - t;
    return [u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0], u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]]; });
  function mkGeo(pts, rev){
    const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const len = cum[cum.length - 1] || 1, path = new Path2D(); path.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) path.lineTo(pts[i][0], pts[i][1]);
    const at = t => { const d = Math.max(0, Math.min(1, t)) * len; let lo = 0, hi = cum.length - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] < d) lo = m; else hi = m; }
      const k = (d - cum[lo]) / ((cum[hi] - cum[lo]) || 1), a = pts[lo], b = pts[hi];
      return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, Math.atan2(b[1] - a[1], b[0] - a[0])]; };
    return {pts, len, path, at, rev};
  }
  // straight, 45°, straight, with rounded corners (Metro)
  function roundPoly(P, R = 16){
    const out = [P[0]];
    for (let i = 1; i < P.length - 1; i++) { const p = P[i], u = P[i - 1], w = P[i + 1], d1 = Math.hypot(p[0] - u[0], p[1] - u[1]), d2 = Math.hypot(w[0] - p[0], w[1] - p[1]);
      if (d1 < .5 || d2 < .5) continue; const r = Math.min(R, d1 / 2, d2 / 2);
      const s = [p[0] + (u[0] - p[0]) * r / d1, p[1] + (u[1] - p[1]) * r / d1], e = [p[0] + (w[0] - p[0]) * r / d2, p[1] + (w[1] - p[1]) * r / d2];
      out.push(s); for (let k = 1; k <= 8; k++) { const t = k / 8, q = 1 - t; out.push([q * q * s[0] + 2 * q * t * p[0] + t * t * e[0], q * q * s[1] + 2 * q * t * p[1] + t * t * e[1]]); } }
    out.push(P[P.length - 1]);
    const dense = [out[0]]; for (let i = 1; i < out.length; i++) { const a = out[i - 1], b = out[i], n = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 12));
      for (let k = 1; k <= n; k++) dense.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]); }
    return dense;
  }
  function octo(a, b, first){
    const dx = b[0] - a[0], dy = b[1] - a[1], ax = Math.abs(dx), ay = Math.abs(dy), sx = Math.sign(dx) || 1, sy = Math.sign(dy) || 1;
    const mid = (first || (ax >= ay ? 'h' : 'v')) === 'h' ? (ax >= ay ? [[a[0] + sx * (ax - ay) / 2, a[1]], [b[0] - sx * (ax - ay) / 2, b[1]]] : [[a[0], a[1]], [a[0], a[1]]])
      : (ay >= ax ? [[a[0], a[1] + sy * (ay - ax) / 2], [b[0], b[1] - sy * (ay - ax) / 2]] : [[a[0] + sx * (ax - ay) / 2, a[1]], [b[0] - sx * (ax - ay) / 2, b[1]]]);
    return roundPoly([a, ...mid, b]);
  }
  const thinLine = (p, l) => { if (l.state === 'adjacent') return; ctx.lineWidth = hover && hover.l === l ? 2 : 1.3;
    ctx.strokeStyle = l.b === 'internet' ? 'rgba(46,229,157,.55)' : 'rgba(120,160,255,.55)'; ctx.stroke(p); };
  const winSecs = () => Math.max(1, data.window || data.range || 120);
  const mbit = bytes => bytes * 8 / winSecs() / 1e6;
  const dirsOf = l => { const a = l.a_dir || {}, b = l.b_dir || {}; return (a.up || 0) + (a.down || 0) + (a.internal || 0) >= (b.up || 0) + (b.down || 0) + (b.internal || 0) ? a : b; };
  // hops from the internet (WAN links first): the end nearer to it sends the traffic that comes from the internet
  function hopsFromInternet(){
    const m = new Map([['internet', 0]]), q = ['internet'];
    while (q.length) { const c = q.shift(); for (const l of data.links) { const o = l.a === c ? l.b : l.b === c ? l.a : null; if (o && !m.has(o)) { m.set(o, m.get(c) + 1); q.push(o); } } }
    return m;
  }
  function colourPick(l, fwd){
    const d = dirsOf(l), nearA = (dist.get(l.a) ?? 99) <= (dist.get(l.b) ?? 99), inward = fwd ? nearA : !nearA;
    const w = inward ? [[d.down || 0, C.down], [d.internal || 0, C.int]] : [[d.up || 0, C.up], [d.internal || 0, C.int]];
    const sum = w[0][0] + w[1][0]; if (!sum) return l.b === 'internet' ? (fwd ? C.up : C.down) : '#4C93FF';
    let r = Math.random() * sum; for (const [x, c] of w) { if ((r -= x) <= 0) return c; } return w[1][1];
  }
  const SPR = {};
  const sprite = col => { if (SPR[col]) return SPR[col]; const c = document.createElement('canvas'), n = 32; c.width = c.height = n; const g = c.getContext('2d');
    const gr = g.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2); gr.addColorStop(0, '#ffffff'); gr.addColorStop(.2, col); gr.addColorStop(.5, col + '55'); gr.addColorStop(1, col + '00');
    g.fillStyle = gr; g.fillRect(0, 0, n, n); return (SPR[col] = c); };
  const dimOf = l => { const onPath = opts.pathSet ? opts.pathSet() : null; if (onPath && !(onPath.has(l.a) && onPath.has(l.b))) return .1;
    if (hover && hover.l) return hover.l === l ? 1 : .3; if (hover && hover.n) return l.a === hover.n.ip || l.b === hover.n.ip ? 1 : .3; return 1; };
  // (1.9.1) density and speed relative to the busiest link on the map (by the square root of the share): the busiest
  // one is always lively, the others in proportion — a small network or a long period's average looks alive too
  const dirMbit = (l, fwd) => mbit(fwd ? Math.max(l.a_out || 0, l.b_in || 0) : Math.max(l.b_out || 0, l.a_in || 0));
  // the rate a link shows: eased towards the latest answer (about 4 s to settle), never a jump
  const easeRate = (key, target, dt) => { const cur = eased.has(key) ? eased.get(key) : target, k = 1 - Math.exp(-dt / 1.5), v = cur + (target - cur) * k; eased.set(key, v); return v; };
  function spawn(dt){
    const top = {river:4, metro:9, stars:10}[mode()] || 13, speedK = mode() === 'stars' ? .75 : mode() === 'metro' ? .85 : 1;
    const rates = []; let mmax = 0;
    for (const [l, g] of geoms) for (const fwd of [true, false]) {
      const key = (fwd ? '>' : '<') + lkey(l), m = easeRate(key, l.state === 'adjacent' ? 0 : dirMbit(l, fwd), dt);
      rates.push([l, g, fwd, key, m]); mmax = Math.max(mmax, m); }
    mmax = easeRate('__max', mmax, dt);
    if (mmax <= 0) return;
    for (const [l, g, fwd, key, m] of rates) {
      if (m <= mmax * 1e-4) continue;
      const share = Math.min(1, Math.sqrt(m / mmax)); let a = (acc.get(key) ?? Math.random()) + Math.max(.25, top * share) * dt;
      while (a >= 1) { a -= 1; parts.push({k:lkey(l), l, g, fwd, s:0, v:(60 + 80 * share) * speedK / g.len, col:colourPick(l, fwd), size:1.5 + 1.3 * share}); }
      acc.set(key, a);
    }
    if (parts.length > 700) parts.splice(0, parts.length - 700);
  }
  // a strand's dash phase grows by its eased speed: a new speed changes the pace, not the place
  const phaseOf = (key, speed, dt) => { const sp = easeRate('~' + key, speed, dt), ph = (phase.get(key) || 0) + sp * dt; phase.set(key, ph % 1e6); return ph; };
  function paint(dt, t){
    main.setTransform(1, 0, 0, 1, 0, 0); main.clearRect(0, 0, cv.width, cv.height); if (bgCv) main.drawImage(bgCv, 0, 0); main.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (mode() === 'river') for (const [l, b] of bands) {          // the liquid: strands per direction, thin streaks flowing in them
      let off = -b.w / 2; const dim = dimOf(l);
      for (const [sw, col, dir, val] of b.strands) {
        main.save(); main.translate(0, off + sw / 2); main.globalAlpha = .26 * dim; main.lineWidth = sw * .92; main.strokeStyle = col; main.stroke(b.g.path);
        if (!REDUCED.matches) { main.globalAlpha = .85 * dim; main.lineWidth = Math.min(1.6, sw * .4); main.lineCap = 'round';
          for (const [kk, len, gap] of [[0, 14, 26], [1, 8, 34]]) { if (sw < 5 && kk) continue;
            main.save(); main.translate(0, sw * (kk ? .22 : -.18)); main.setLineDash([len, gap]); main.lineDashOffset = -(phaseOf(lkey(l) + col + kk, 38 + Math.sqrt(val) * 2.4, dt) + kk * 20) * dir; main.stroke(b.g.path); main.restore(); }
          main.setLineDash([]); main.lineCap = 'butt'; }
        main.restore(); off += sw; } }
    main.globalAlpha = 1;
    if (REDUCED.matches) return;
    main.globalCompositeOperation = 'lighter';
    for (let i = parts.length - 1; i >= 0; i--) { const p = parts[i]; p.s += p.v * dt;
      const g = geoByKey.get(p.k); if (g && g !== p.g) { p.v *= p.g.len / g.len; p.g = g; p.l = linkByKey.get(p.k); }      // a refresh: same link, new curve
      if (p.s >= 1 || !g) { parts.splice(i, 1); continue; }
      const u = p.fwd !== !!p.g.rev ? p.s : 1 - p.s, [x, y, ang] = p.g.at(u), a = dimOf(p.l) * .95 * Math.min(1, p.s * 6, (1 - p.s) * 6);
      if (mode() === 'metro') { main.save(); main.translate(x, y); main.rotate(ang); main.globalAlpha = a; main.fillStyle = p.col; main.fill(rr(-6, -2.2, 12, 4.4, 2.2)); main.restore(); }
      else if (mode() === 'stars') for (let k = 2; k >= 0; k--) { const [tx, ty] = k ? p.g.at(u + (p.fwd !== !!p.g.rev ? -1 : 1) * k * .014) : [x, y]; main.globalAlpha = a * (k ? .42 - k * .14 : 1); const d = p.size * (k ? 1 - k * .3 : 1) * 5; main.drawImage(sprite(p.col), tx - d / 2, ty - d / 2, d, d); }
      else { main.globalAlpha = a; const d = p.size * 5; main.drawImage(sprite(p.col), x - d / 2, y - d / 2, d, d); } }
    main.globalCompositeOperation = 'source-over'; main.globalAlpha = 1;
  }
  function tickLive(now){
    raf = 0; if (!cv.isConnected || mode() === 'classic' || document.hidden) return;
    if (now - lastT >= 32) { const dt = Math.min(.1, (now - lastT) / 1000); lastT = now; spawn(dt); paint(dt, now / 1000); }
    if (!REDUCED.matches) raf = requestAnimationFrame(tickLive);
  }
  const kickLive = () => { if (!raf && !REDUCED.matches) { lastT = performance.now(); raf = requestAnimationFrame(tickLive); } };
  const stopLive = () => { cancelAnimationFrame(raf); raf = 0; parts = []; };
  const onVis = () => { if (!document.hidden && mode() !== 'classic') kickLive(); };
  document.addEventListener('visibilitychange', onVis); onCleanup(() => { stopLive(); document.removeEventListener('visibilitychange', onVis); });

  // labels: an interface name over its address on a dark plate, put where it overlaps nothing drawn yet
  const reg = (x, y, w, h) => placed.push([x - 3, y - 3, w + 6, h + 6]);
  const free = (x, y, w, h) => x >= 2 && y >= 2 && x + w <= W - 2 && y + h <= H - 2 && !placed.some(([a, b, c, d]) => x < a + c && a < x + w && y < b + d && b < y + h);
  const NAME_FL = '700 11px JetBrains Mono, monospace', ADDR_FL = '500 10px JetBrains Mono, monospace';
  function endLabel(g, atStart, name, addr, gap, alpha){
    if (!name && !addr) return;
    ctx.font = NAME_FL; const w1 = ctx.measureText(name || '').width; ctx.font = ADDR_FL; const w2 = addr ? ctx.measureText(addr).width : 0;
    const bw = Math.max(w1, w2) + 10, bh = addr ? 30 : 17, dir = atStart === !g.rev ? 1 : -1;
    let best = null, room = false;
    outer: for (const extra of [0, 18]) for (const step of [.07, .14, .22, .3, .4, .5]) for (const flip of [1, -1]) {
      const t = atStart === !g.rev ? step : 1 - step, [x, y, ang] = g.at(t), tx = Math.cos(ang) * dir, ty = Math.sin(ang) * dir;
      let nx = -ty, ny = tx; if (ny > 0 || (Math.abs(ny) < .2 && nx < 0)) { nx = -nx; ny = -ny; } nx *= flip; ny *= flip;
      const gp = gap + extra, vertical = Math.abs(ty) > .85, cx = x + nx * (gp + (vertical ? 0 : bh / 2 - 6)), cy = y + ny * (gp + bh / 2 - 4);
      const x0 = vertical ? (nx >= 0 ? cx : cx - bw) : cx - bw / 2, c = {x0, y0:cy - bh / 2};
      if (free(c.x0, c.y0, bw, bh)) { best = c; room = true; break outer; } }
    if (!room) return;                // no free place near this end: the interface stays in the tooltip and the table
    reg(best.x0, best.y0, bw, bh);
    ctx.globalAlpha = alpha; ctx.fillStyle = 'rgba(6,13,34,.86)'; ctx.fill(rr(best.x0, best.y0, bw, bh, 6));
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.font = NAME_FL; ctx.fillStyle = C.ink; ctx.fillText(name || '', best.x0 + 5, addr ? best.y0 + 8 : best.y0 + bh / 2 + .5);
    if (addr) { ctx.font = ADDR_FL; ctx.fillStyle = C.ink2; ctx.fillText(addr, best.x0 + 5, best.y0 + 22); } ctx.globalAlpha = 1;
  }
  const linkAlpha = l => { const onPath = opts.pathSet ? opts.pathSet() : null; return onPath && !(onPath.has(l.a) && onPath.has(l.b)) ? .15 : 1; };
  const nodeAlpha = ip => { const onPath = opts.pathSet ? opts.pathSet() : null; return onPath && !onPath.has(ip) ? .3 : 1; };
  const devices = () => data.nodes.filter(n => n.ip !== 'internet');
  const nodeVol = ip => data.links.filter(l => l.a === ip || l.b === ip).reduce((s, l) => s + vol2(l), 0);
  // the canvas as tall as the view needs (never narrower than the panel)
  function sizeTo(w, h){ W = w; H = Math.max(BASE, h); const hs = H > BASE || maxed() ? H + 'px' : ''; if (host.style.height !== hs) host.style.height = hs;
    box.style.width = W + 'px'; cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + 'px'; cv.style.height = H + 'px'; sizeBg(); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    shapes = []; placed = []; ctx.textBaseline = 'middle'; ctx.lineCap = 'round'; }
  const stateDash = (p, l) => { if (l.state === 'adjacent') { ctx.setLineDash([4, 5]); ctx.strokeStyle = 'rgba(170,190,230,.55)'; ctx.lineWidth = 1.4; ctx.stroke(p); ctx.setLineDash([]); return true; }
    if (l.state === 'gap' || l.state === 'unobserved') { ctx.setLineDash([5, 5]); ctx.strokeStyle = RED; ctx.lineWidth = 1.6; ctx.stroke(p); ctx.setLineDash([]); return true; }
    if (l.state === 'silent') { ctx.setLineDash([2, 6]); ctx.lineCap = 'round'; ctx.strokeStyle = AMBER; ctx.lineWidth = 1.6; ctx.stroke(p); ctx.setLineDash([]); return false; } return false; };
  function inetPill(x, y, w, h){
    const p = rr(x - w / 2, y - h / 2, w, h, h / 2); ctx.globalAlpha = nodeAlpha('internet'); ctx.fillStyle = 'rgba(11,23,54,.97)'; ctx.fill(p);
    ctx.strokeStyle = hover && hover.cloud ? 'rgba(46,229,157,.95)' : 'rgba(46,229,157,.65)'; ctx.lineWidth = 1.6; ctx.stroke(p);
    ctx.font = '700 13px Manrope, sans-serif'; const tw = ctx.measureText(T('Internet')).width, gx = x - (tw + 24) / 2;
    ctx.save(); ctx.translate(gx, y - 8); ctx.scale(.9, .9); ctx.strokeStyle = C.ext; ctx.lineWidth = 1.5; ctx.stroke(new Path2D(ICO.globe)); ctx.restore();
    ctx.textAlign = 'left'; ctx.fillStyle = C.ink; ctx.fillText(T('Internet'), gx + 24, y + .5); ctx.globalAlpha = 1;
    reg(x - w / 2, y - h / 2, w, h); shapes.push({path:p, cloud:true, tip:inetTip()});
  }

  // ---- Metro: the classic places, stations, lines at 0 / 45 / 90 degrees
  function drawMetro(){
    if (!H || !data) return; vmax = Math.max(1e-9, ...data.links.map(l => v(vol2(l))));
    if (!devices().length) { sizeTo(host.clientWidth, BASE); return noDevices(); }
    const {pos, cloud} = layout(); sizeTo(W, H);
    const pt = ip => pos.get(ip), wan = data.links.filter(l => l.b === 'internet' && pos.has(l.a));
    const ix = cloud ? cloud.x : W / 2, iy = cloud ? cloud.y : 24, iw = 128;
    wan.sort((a, b) => pt(a.a).x - pt(b.a).x);
    const sameCol = new Map();
    for (const l of data.links) { const A = pt(l.a); if (!A) continue; let pts;
      if (l.b === 'internet') { const k = wan.indexOf(l), xs = ix + (wan.length === 1 ? 0 : -Math.min(iw * .7, 18 * (wan.length - 1)) / 2 + Math.min(iw * .7, 18 * (wan.length - 1)) * k / (wan.length - 1));
        pts = octo([A.x + (wan.filter(x => x.a === l.a).indexOf(l) - (wan.filter(x => x.a === l.a).length - 1) / 2) * 10, A.y], [xs, iy + 15], 'v'); }
      else { const B = pt(l.b); if (!B) continue;
        if (A.c === B.c) { const U = A.y < B.y ? A : B, D = U === A ? B : A, k = sameCol.get(U.c) || 0; sameCol.set(U.c, k + 1);
          const between = [...pos.values()].some(P => P.c === U.c && P.y > U.y && P.y < D.y), off = (U.c < 0 ? -1 : 1) * (between ? 48 + 12 * k : 0);
          pts = between ? roundPoly([[U.x, U.y], [U.x + off, U.y + Math.abs(off)], [U.x + off, D.y - Math.abs(off)], [D.x, D.y]]) : octo([U.x, U.y], [D.x, D.y], 'v');
          if (U !== A) pts.reverse(); }
        else pts = octo([A.x, A.y], [B.x, B.y], 'h'); }
      const g = mkGeo(pts, false); geoms.set(l, g);
      ctx.globalAlpha = linkAlpha(l); ctx.lineJoin = 'round';
      if (!stateDash(g.path, l)) { const on = hover && hover.l === l; ctx.lineWidth = 7; ctx.strokeStyle = on ? '#2F5FC0' : '#21386F'; ctx.stroke(g.path); ctx.lineWidth = 2; ctx.strokeStyle = l.b === 'internet' ? (on ? '#7DF2C4' : '#3FB98C') : (on ? '#9DB9FF' : '#5577C8'); ctx.stroke(g.path); }
      ctx.globalAlpha = 1; shapes.push({stroke:g.path, sw:12, l, tip:linkTip(l)}); }
    if (cloud) inetPill(ix, iy, iw, 30);
    // stations and their names, where no line runs
    for (const n of devices()) { const p = pt(n.ip); if (!p) continue; const pov = n.ip === data.pov, a = nodeAlpha(n.ip); ctx.globalAlpha = a;
      const sh = pov ? rr(p.x - 26, p.y - 12, 52, 24, 12) : (() => { const c = new Path2D(); c.arc(p.x, p.y, 9, 0, 6.2832); return c; })();
      ctx.fillStyle = '#EAF0FF'; ctx.fill(sh); ctx.lineWidth = pov ? 3.5 : 3; ctx.strokeStyle = pov ? '#27D3F5' : hover && hover.n === n ? '#9DB9FF' : '#3B5FB0'; ctx.stroke(sh);
      if (!n.exporting) { ctx.fillStyle = C.ink3; ctx.beginPath(); ctx.arc(p.x, p.y, 3, 0, 6.2832); ctx.fill(); }
      reg(p.x - 28, p.y - 14, 56, 28); shapes.push({path:sh, n, tip:nodeTip(n)});
      const t1 = n.name || n.ip, t2 = [n.model || n.vendor, n.ip].filter(Boolean).join(' · '), half = pov ? 26 : 9;
      ctx.font = '800 13.5px Manrope, sans-serif'; const w1 = ctx.measureText(t1).width; ctx.font = '500 11px Manrope, sans-serif'; const w2 = ctx.measureText(t2).width, w = Math.max(w1, w2), hh = 32;
      // below, left, right, above the station: the first place where nothing is drawn; [anchor x, top, align]
      const cands = [[p.x, p.y + 17, 'center'], [p.x - half - 10, p.y - hh / 2, 'right'], [p.x + half + 10, p.y - hh / 2, 'left'], [p.x, p.y - 17 - hh, 'center']];
      const box0 = ([x, y, al]) => [al === 'center' ? x - w / 2 : al === 'right' ? x - w : x, y];
      const pick0 = cands.find(c => { const [x0, y0] = box0(c); return free(x0, y0, w, hh); }) || cands[0], [bx, by] = box0(pick0); reg(bx, by, w, hh);
      ctx.textAlign = pick0[2]; ctx.font = '800 13.5px Manrope, sans-serif'; ctx.fillStyle = C.ink; ctx.fillText(t1, pick0[0], by + 8);
      ctx.font = '500 11px Manrope, sans-serif'; ctx.fillStyle = C.ink3; ctx.fillText(t2, pick0[0], by + 24);
      ctx.globalAlpha = 1; }
    for (const l of data.links) { const g = geoms.get(l); if (!g) continue; const a = linkAlpha(l) < 1 ? .18 : 1;
      endLabel(g, true, l.a_name, l.a_addr, 14, a); if (l.b !== 'internet') endLabel(g, false, l.b_name, l.b_addr, 14, a); }
  }

  // ---- Stars: the Point of View in the middle, neighbours on rings by hops, the internet above
  // (2.13.0, Yegor 03.12, after complaints incl. our QA) Stars rethought so that nothing crosses BY CONSTRUCTION: the internet
  // is a halo round the whole constellation, each device's own internet links go straight OUT from it to the halo (on
  // the line of its spoke: they cross nothing; the Point of View's go up through a gap kept for them); the neighbours
  // are ordered round the ring so that linked ones stand side by side (every order tried for up to 8, else swaps), a
  // link between two neighbours is an arc bowing INTO the ring; a farther device sits in the wedge of the one it is
  // reached through. Names and interface labels go only where no line runs (an interface with no free place stays in
  // the tooltip and the Links table)
  function drawStars(){
    if (!H || !data) return; vmax = Math.max(1e-9, ...data.links.map(l => v(vol2(l))));
    if (!devices().length) { sizeTo(host.clientWidth, BASE); return noDevices(); }
    const L0 = layout(), hop = new Map([[data.pov, 0]]), q = [data.pov];
    while (q.length) { const c = q.shift(); for (const l of data.links) { if (l.b === 'internet') continue; const o = l.a === c ? l.b : l.b === c ? l.a : null; if (o && !hop.has(o)) { hop.set(o, hop.get(c) + 1); q.push(o); } } }
    const maxHop = Math.max(1, ...[...hop.values()]); devices().forEach(n => { if (!hop.has(n.ip)) hop.set(n.ip, maxHop); });
    const w0 = host.clientWidth, hh = Math.max(BASE, Math.min(720 + 120 * (maxHop - 1), Math.round(w0 * .7))); sizeTo(w0, hh);     // a narrow panel: not taller than wide
    // room between the outer ring and the halo for a device's name and its internet link
    const HALO = 96, cx = W / 2, cy = H / 2 + 14, RX = Math.max(170, Math.min(W / 2 - 120 - HALO, (H / 2 - 50 - HALO) * 1.9)), RY = Math.max(130, H / 2 - 50 - HALO);
    const K = h => maxHop < 2 ? 1 : .52 + .48 * (h - 1) / (maxHop - 1), HX = RX + HALO, HY = RY + HALO * .85;
    const xy = (deg, kx, ky = kx) => { const a = deg * Math.PI / 180; return [cx + Math.cos(a) * RX * kx, cy + Math.sin(a) * RY * ky]; };
    const halo = deg => { const a = deg * Math.PI / 180; return [cx + Math.cos(a) * HX, cy + Math.sin(a) * HY]; };
    // the first ring: an order in which linked neighbours stand side by side
    const side = n => ((L0.pos.get(n.ip) || {}).c || 0), yOf = n => ((L0.pos.get(n.ip) || {}).y || 0);
    const ring1 = devices().filter(n => n.ip !== data.pov && hop.get(n.ip) === 1)
      .sort((a, b) => (side(b) > 0) - (side(a) > 0) || (side(a) > 0 ? yOf(a) - yOf(b) : yOf(b) - yOf(a)));
    const povWan = data.links.some(l => l.b === 'internet' && l.a === data.pov), N1 = ring1.length;
    const pairs1 = data.links.filter(l => hop.get(l.a) === 1 && hop.get(l.b) === 1 && l.a !== l.b).map(l => [l.a, l.b]);
    const cost = ord => { const at = new Map(ord.map((n, i) => [n.ip, i])), span = (i, j) => { const d = Math.abs(i - j); return povWan ? d : Math.min(d, N1 - d); };
      let c = 0; const iv = pairs1.map(([x, y]) => { const i = at.get(x), j = at.get(y); c += (span(i, j) - 1) * 10; return [Math.min(i, j), Math.max(i, j)]; });
      for (let u = 0; u < iv.length; u++) for (let w = u + 1; w < iv.length; w++) { const [a1, b1] = iv[u], [a2, b2] = iv[w]; if ((a1 < a2 && a2 < b1 && b1 < b2) || (a2 < a1 && a1 < b2 && b2 < b1)) c += 100; }
      return c; };
    let order = ring1;
    if (pairs1.length && N1 > 2) {
      if (N1 <= 8) { let best = cost(order); const perm = (arr, k) => { if (k === arr.length) { const c = cost(arr); if (c < best) { best = c; order = arr.slice(); } return; }
          for (let i = k; i < arr.length; i++) { [arr[k], arr[i]] = [arr[i], arr[k]]; perm(arr, k + 1); [arr[k], arr[i]] = [arr[i], arr[k]]; } };
        perm(ring1.slice(), 0); }
      else { let best = cost(order), moved = true; while (moved) { moved = false; for (let i = 0; i < N1; i++) for (let j = i + 1; j < N1; j++) { const o = order.slice(); [o[i], o[j]] = [o[j], o[i]]; const c = cost(o); if (c < best) { best = c; order = o; moved = true; } } } }
    }
    const GAP = povWan ? Math.max(46, 360 / (N1 + 1)) : 0, ang = new Map(), wedge = new Map(), P = new Map();
    order.forEach((n, i) => { const d = povWan ? -90 + GAP / 2 + (360 - GAP) * (i + .5) / N1 : -90 + 360 * (i + .5) / Math.max(1, N1); ang.set(n.ip, d); wedge.set(n.ip, (360 - GAP) / Math.max(1, N1)); });
    // farther rings: in the wedge of the device each is reached through (one alone sits off its parent's own spoke)
    for (let h = 2; h <= maxHop; h++) { const ring = devices().filter(n => n.ip !== data.pov && hop.get(n.ip) === h), by = new Map(), lone = [];
      ring.forEach(n => { const par = data.links.map(l => l.a === n.ip ? l.b : l.b === n.ip ? l.a : null).find(o => o && hop.get(o) === h - 1 && ang.has(o));
        if (par) { if (!by.has(par)) by.set(par, []); by.get(par).push(n); } else lone.push(n); });
      // both sides of the parent's own spoke in turn (+1, −1, +2, −2 …) and never ON it: its internet link goes out there
      for (const [par, kids] of by) { const wd = wedge.get(par), k = kids.length, step = Math.min(wd * .8 / (k + 1), 30);
        kids.forEach((n, i) => { ang.set(n.ip, ang.get(par) + (i % 2 ? -1 : 1) * Math.ceil((i + 1) / 2) * step); wedge.set(n.ip, step); }); }
      lone.forEach((n, i) => { ang.set(n.ip, -90 + 360 * (i + .5) / lone.length); wedge.set(n.ip, 360 / lone.length); }); }
    P.set(data.pov, {x:cx, y:cy, r:30});
    for (const n of devices()) if (n.ip !== data.pov) { const [x, y] = xy(ang.get(n.ip), K(hop.get(n.ip))); P.set(n.ip, {x, y, r:hop.get(n.ip) === 1 ? 22 : 18}); }
    // the sky, the rings, the halo
    ctx.strokeStyle = 'rgba(120,160,255,.07)'; ctx.lineWidth = 1;
    for (let h = 1; h <= maxHop; h++) { ctx.beginPath(); ctx.ellipse(cx, cy, RX * K(h), RY * K(h), 0, 0, 6.2832); ctx.stroke(); }
    let sd = 7; const rnd = () => (sd = (sd * 9301 + 49297) % 233280) / 233280;
    for (let i = 0; i < 110; i++) { ctx.globalAlpha = .1 + rnd() * .28; ctx.fillStyle = '#9fb8ff'; ctx.fillRect(rnd() * W, rnd() * H, 1.2, 1.2); } ctx.globalAlpha = 1;
    const haloPath = new Path2D(); haloPath.ellipse(cx, cy, HX, HY, 0, 0, 6.2832);
    if (data.links.some(l => l.b === 'internet')) {
      ctx.globalAlpha = nodeAlpha('internet'); ctx.lineWidth = 14; ctx.strokeStyle = 'rgba(46,229,157,.05)'; ctx.stroke(haloPath);
      ctx.lineWidth = 1.4; ctx.setLineDash([2, 7]); ctx.strokeStyle = hover && hover.cloud ? 'rgba(46,229,157,.85)' : 'rgba(46,229,157,.45)'; ctx.stroke(haloPath); ctx.setLineDash([]); ctx.globalAlpha = 1;
      shapes.push({stroke:haloPath, sw:14, cloud:true, tip:inetTip()}); }
    // every link's geometry
    const trim = (pts, A, B) => pts.filter(([x, y]) => (!A || Math.hypot(x - A.x, y - A.y) > A.r + 7) && (!B || Math.hypot(x - B.x, y - B.y) > B.r + 7));
    const wanBy = new Map(), wanK = new Map(); data.links.filter(l => l.b === 'internet').forEach(l => wanBy.set(l.a, (wanBy.get(l.a) || 0) + 1));
    const multi = new Map(), multiK = new Map(); data.links.filter(l => l.b !== 'internet').forEach(l => { const k = [l.a, l.b].sort().join('|'); multi.set(k, (multi.get(k) || 0) + 1); });
    for (const l of data.links) { const A = P.get(l.a); if (!A) continue; let pts;
      if (l.b === 'internet') {          // straight out to the halo, on the line of the device's own spoke (several: a fan)
        const n = wanBy.get(l.a), k = wanK.get(l.a) || 0; wanK.set(l.a, k + 1);
        const d0 = l.a === data.pov ? -90 : ang.get(l.a), fan = (k - (n - 1) / 2) * (l.a === data.pov ? Math.min(14, GAP / (n + 1)) : 5);
        const k0 = l.a === data.pov ? 0 : K(hop.get(l.a));
        pts = Array.from({length:31}, (_, i) => { const t = i / 30, d = d0 + fan * t, e = t * t * (3 - 2 * t); const a = d * Math.PI / 180;
          return [cx + Math.cos(a) * (RX * k0 + (HX - RX * k0) * e), cy + Math.sin(a) * (RY * k0 + (HY - RY * k0) * e)]; });
        pts = trim(pts, A, null);
      } else { const B = P.get(l.b); if (!B) continue; const key = [l.a, l.b].sort().join('|'), n = multi.get(key), k = multiK.get(key) || 0; multiK.set(key, k + 1);
        if (hop.get(l.a) === 1 && hop.get(l.b) === 1) {      // two neighbours: an arc bowing into the ring, the way round that keeps off the gap
          let d1 = ang.get(l.a), d2 = ang.get(l.b), dd = ((d2 - d1) % 360 + 540) % 360 - 180;
          if (povWan) { const mid = d1 + dd / 2, gapIn = Math.abs(((mid + 90) % 360 + 540) % 360 - 180) < Math.abs(dd) / 2; if (gapIn) dd = dd > 0 ? dd - 360 : dd + 360; }
          const steps = Math.round(Math.abs(dd) / (360 / Math.max(1, N1))), bow = Math.max(.5, .86 - .09 * (steps - 1)) - k * .05;
          pts = Array.from({length:41}, (_, i) => { const t = i / 40, f = 1 - (1 - bow) * Math.sin(Math.PI * t); return xy(d1 + dd * t, f); });
        } else {                                           // a spoke (several: a fan), or a link to a farther ring
          const bend = n > 1 ? (k - (n - 1) / 2) * .22 : .06, dx = B.x - A.x, dy = B.y - A.y, d = Math.hypot(dx, dy) || 1, nx = -dy / d * d * bend, ny = dx / d * d * bend;
          pts = cubicPts([A.x, A.y], [A.x + dx * .3 + nx, A.y + dy * .3 + ny], [B.x - dx * .3 + nx, B.y - dy * .3 + ny], [B.x, B.y]); }
        pts = trim(pts, A, B); }
      if (pts.length < 2) continue; geoms.set(l, mkGeo(pts, false)); }
    // where the lines and the nodes are: no name and no label there
    for (const g of geoms.values()) for (let t = 0; t <= 1; t += Math.min(.1, 8 / g.len)) { const [x, y] = g.at(t); reg(x - 2, y - 2, 4, 4); }
    if (data.links.some(l => l.b === 'internet')) for (let d = 0; d < 360; d += 2) { const [x, y] = halo(d); reg(x - 2, y - 2, 4, 4); }
    for (const p of P.values()) reg(p.x - p.r - 8, p.y - p.r - 8, 2 * p.r + 16, 2 * p.r + 16);
    // the links
    for (const l of data.links) { const g = geoms.get(l); if (!g) continue; ctx.globalAlpha = linkAlpha(l);
      if (!stateDash(g.path, l)) { ctx.lineWidth = hover && hover.l === l ? 1.8 : 1.1; ctx.strokeStyle = l.b === 'internet' ? 'rgba(46,229,157,.42)' : 'rgba(150,180,255,.36)'; ctx.setLineDash([1, 5]); ctx.stroke(g.path); ctx.setLineDash([]); }
      ctx.globalAlpha = 1; shapes.push({stroke:g.path, sw:12, l, tip:linkTip(l)}); }
    // «Internet» on the halo, at the top
    if (data.links.some(l => l.b === 'internet')) { ctx.font = '700 13px Manrope, sans-serif'; const tw = ctx.measureText(T('Internet')).width + 40; inetPill(cx, cy - HY, tw, 28); }
    // the devices: a circle with the share of the busiest device's traffic round it, the name where no line runs
    const top = Math.max(1, ...devices().map(n => nodeVol(n.ip)));
    for (const n of devices()) { const p = P.get(n.ip); if (!p) continue; const pov = n.ip === data.pov, share = nodeVol(n.ip) / top, c = new Path2D(); c.arc(p.x, p.y, p.r, 0, 6.2832);
      ctx.globalAlpha = nodeAlpha(n.ip); ctx.fillStyle = pov ? 'rgba(18,44,86,.97)' : 'rgba(9,20,48,.96)'; ctx.fill(c); ctx.lineWidth = pov ? 2 : 1.3;
      ctx.strokeStyle = pov ? '#27D3F5' : hover && hover.n === n ? 'rgba(170,200,255,.95)' : 'rgba(130,175,255,.6)'; ctx.stroke(c);
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(255,255,255,.07)'; ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 6, 0, 6.2832); ctx.stroke();
      const gr = ctx.createLinearGradient(p.x - p.r, p.y, p.x + p.r, p.y); gr.addColorStop(0, C.down); gr.addColorStop(1, '#4C93FF');
      ctx.strokeStyle = gr; ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 6, -Math.PI / 2, -Math.PI / 2 + share * 6.2832); ctx.stroke(); ctx.lineCap = 'round';
      ctx.font = '700 11px JetBrains Mono, monospace'; ctx.fillStyle = C.ink2; ctx.textAlign = 'center'; ctx.fillText(Math.round(share * 100) + '%', p.x, p.y + .5);
      const nm = n.name || n.ip, t2 = [n.model || n.vendor, n.ip].filter(Boolean).join(' · ');
      ctx.font = '700 13px Manrope, sans-serif'; const w1 = ctx.measureText(nm).width; ctx.font = '500 11px Manrope, sans-serif'; const w = Math.max(w1, ctx.measureText(t2).width) + 6, h = 34, gap = p.r + 15;      // clear of the node's own reserved ring
      const cand = [[p.x - w / 2, p.y + gap], [p.x - w / 2, p.y - gap - h], [p.x + gap, p.y - h / 2], [p.x - gap - w, p.y - h / 2],
        [p.x + gap - 4, p.y + gap - 8], [p.x - gap - w + 4, p.y + gap - 8], [p.x + gap - 4, p.y - gap - h + 8], [p.x - gap - w + 4, p.y - gap - h + 8]];
      const at = cand.find(([x, y]) => free(x, y, w, h)) || cand[0]; reg(at[0], at[1], w, h);
      ctx.textAlign = 'center'; ctx.font = '700 13px Manrope, sans-serif'; ctx.fillStyle = C.ink; ctx.fillText(nm, at[0] + w / 2, at[1] + 9); ctx.font = '500 11px Manrope, sans-serif'; ctx.fillStyle = C.ink3; ctx.fillText(t2, at[0] + w / 2, at[1] + 25);
      if (!n.exporting) { ctx.fillStyle = C.ink3; ctx.beginPath(); ctx.arc(p.x + p.r * .7, p.y - p.r * .7, 3.5, 0, 6.2832); ctx.fill(); }
      ctx.globalAlpha = 1; shapes.push({path:c, n, tip:nodeTip(n)}); }
    for (const l of data.links) { const g = geoms.get(l); if (!g) continue; const a = linkAlpha(l) < 1 ? .18 : 1;
      endLabel(g, true, l.a_name, l.a_addr, 12, a); if (l.b !== 'internet') endLabel(g, false, l.b_name, l.b_addr, 12, a); }
  }

  // ---- River: columns by hops from the internet, bands as wide as their traffic, strands flowing by direction
  function drawRiver(){
    if (!H || !data) return; bands.clear();
    if (!devices().length) { sizeTo(host.clientWidth, BASE); return noDevices(); }
    dist = hopsFromInternet(); const L0 = layout();
    const ids = ['internet', ...devices().map(n => n.ip)], maxD = Math.max(1, ...devices().map(n => dist.get(n.ip) ?? 0));
    const depth = ip => ip === 'internet' ? 0 : (dist.get(ip) ?? maxD + 1), D = Math.max(...ids.map(depth));
    const vmaxR = Math.max(1, ...data.links.map(vol2)), bw = l => 2 + 30 * Math.sqrt(vol2(l) / vmaxR);
    const left = (l, ip) => (l.a === ip ? depth(l.b) : depth(l.a)) < depth(ip);       // the link enters ip from the internet's side
    const sideH = (ip, lft) => { const ls = data.links.filter(l => (l.a === ip || l.b === ip) && left(l, ip) === lft); return ls.reduce((s, l) => s + bw(l), 0) + 4 * Math.max(0, ls.length - 1); };
    const hOf = ip => Math.max(26, sideH(ip, true), sideH(ip, false));
    const cols = []; ids.forEach(ip => { (cols[depth(ip)] = cols[depth(ip)] || []).push(ip); });
    const w0 = host.clientWidth, pad = 30, nameRoom = 120, colX = c => pad + 6 + (w0 - 2 * pad - 12 - nameRoom) * c / Math.max(1, D);
    const yOf = new Map(), gapY = 46;
    const tall = Math.max(...cols.filter(Boolean).map(c => c.reduce((s, ip) => s + hOf(ip), 0) + gapY * (c.length - 1)));
    sizeTo(w0, tall + 120);
    cols.forEach((c, k) => { if (!c) return;
      c.sort((x, y) => { const up = ip => { const ls = data.links.filter(l => (l.a === ip || l.b === ip) && left(l, ip)); return ls.length ? ls.reduce((s, l) => s + (yOf.get(l.a === ip ? l.b : l.a) || 0), 0) / ls.length : ((L0.pos.get(ip) || {}).y || 0); }; return up(x) - up(y); });
      const total = c.reduce((s, ip) => s + hOf(ip), 0) + gapY * (c.length - 1); let y = (H - total) / 2 + 20;
      c.forEach(ip => { yOf.set(ip, y + hOf(ip) / 2); y += hOf(ip) + gapY; }); void k; });
    const X = ip => colX(depth(ip)), off = new Map();
    for (const ip of ids) for (const lft of [true, false]) {
      const ls = data.links.filter(l => (l.a === ip || l.b === ip) && left(l, ip) === lft).sort((p, q) => yOf.get(p.a === ip ? p.b : p.a) - yOf.get(q.a === ip ? q.b : q.a));
      let y = yOf.get(ip) - sideH(ip, lft) / 2; for (const l of ls) { off.set(l.a + l.b + l.a_name + (l.a === ip ? 'A' : 'B'), y + bw(l) / 2); y += bw(l) + 4; } }
    for (const l of data.links) {
      const inA = depth(l.a) <= depth(l.b), U = inA ? l.a : l.b, V = inA ? l.b : l.a, same = depth(l.a) === depth(l.b);
      const yu = off.get(l.a + l.b + l.a_name + (U === l.a ? 'A' : 'B')), yv = off.get(l.a + l.b + l.a_name + (V === l.a ? 'A' : 'B')), xu = X(U) + 6, xv = same ? X(V) + 6 : X(V) - 6;
      const pts = same ? cubicPts([xu, yu], [xu + 90, yu], [xv + 90, yv], [xv, yv], 60) : cubicPts([xu, yu], [(xu + xv) / 2, yu], [(xu + xv) / 2, yv], [xv, yv], 60);
      const g = mkGeo(pts, U !== l.a), w = bw(l); geoms.set(l, g);
      ctx.globalAlpha = linkAlpha(l); ctx.lineWidth = w; ctx.strokeStyle = hover && hover.l === l ? 'rgba(76,147,255,.3)' : 'rgba(76,147,255,.14)'; ctx.stroke(g.path); stateDash(g.path, l); ctx.globalAlpha = 1;
      // strands: from the internet (towards V), to it (towards U), inside (the busier way), their widths by share
      const d = dirsOf(l), tsum = (d.down || 0) + (d.up || 0) + (d.internal || 0) || 1, ab = Math.max(l.a_out || 0, l.b_in || 0) >= Math.max(l.b_out || 0, l.a_in || 0);
      const mb = mbit(vol2(l));
      bands.set(l, {g, w, strands:[[w * (d.down || 0) / tsum, C.down, 1], [w * (d.up || 0) / tsum, C.up, -1], [w * (d.internal || 0) / tsum, C.int, (ab === (U === l.a)) ? 1 : -1]].filter(x => x[0] > .4).map(x => [Math.max(1, x[0]), x[1], x[2], mb])});
      shapes.push({stroke:g.path, sw:Math.max(10, w + 4), l, tip:linkTip(l)}); }
    for (const ip of ids) { const x = X(ip), y = yOf.get(ip), h = hOf(ip), isI = ip === 'internet', n = data.nodes.find(z => z.ip === ip) || {ip};
      const p = rr(x - 6, y - h / 2, 12, h, 5), gr = ctx.createLinearGradient(x, y - h / 2, x, y + h / 2);
      gr.addColorStop(0, isI ? '#2EE59D' : ip === data.pov ? '#27D3F5' : '#4C93FF'); gr.addColorStop(1, isI ? '#1aa97a' : ip === data.pov ? '#1aa7d6' : '#2F7BFF');
      ctx.globalAlpha = nodeAlpha(ip); ctx.fillStyle = gr; ctx.fill(p); if (hover && (hover.n === n || (isI && hover.cloud))) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2; ctx.stroke(p); }
      const last = depth(ip) === D && D > 0, t1 = isI ? T('Internet') : n.name || ip, t2 = isI ? '' : [n.model || n.vendor, n.ip].filter(Boolean).join(' · ');
      ctx.textAlign = last ? 'right' : 'left'; ctx.font = '700 13px Manrope, sans-serif'; ctx.fillStyle = C.ink; const tx = last ? x + 4 : x - 4;
      ctx.fillText(t1, tx, y - h / 2 - (t2 ? 26 : 12)); if (t2) { ctx.font = '500 10.5px Manrope, sans-serif'; ctx.fillStyle = C.ink3; ctx.fillText(t2, tx, y - h / 2 - 11); }
      ctx.font = '700 13px Manrope, sans-serif'; const tw = Math.max(ctx.measureText(t1).width, t2 ? ctx.measureText(t2).width * .85 : 0);
      reg(last ? tx - tw : tx, y - h / 2 - 36, tw, 32); reg(x - 8, y - h / 2, 16, h); ctx.globalAlpha = 1;
      shapes.push(isI ? {path:p, cloud:true, tip:inetTip()} : {path:p, n, tip:nodeTip(n)}); }
    for (const l of data.links) { const b = bands.get(l); if (!b) continue; const a = linkAlpha(l) < 1 ? .18 : 1, gap = b.w / 2 + 8;
      endLabel(b.g, true, l.a_name, l.a_addr, gap, a); if (l.b !== 'internet') endLabel(b.g, false, l.b_name, l.b_addr, gap, a); }
  }
  function noDevices(){ ctx.font = '600 13px Manrope, sans-serif'; ctx.fillStyle = C.ink3; ctx.textAlign = 'center'; ctx.fillText(T('No device has sent data yet'), W / 2, H / 2); }

  function draw(){
    const m = mode(); geoms.clear(); bands.clear();
    if (m !== 'classic') { if (!bgCv) bgCv = document.createElement('canvas'); ctx = bgCv.getContext('2d'); }
    try { if (data) dist = hopsFromInternet(); (m === 'metro' ? drawMetro : m === 'stars' ? drawStars : m === 'river' ? drawRiver : drawClassic)(); }
    finally { ctx = main; }
    geoByKey.clear(); linkByKey.clear(); for (const [l, g] of geoms) { geoByKey.set(lkey(l), g); linkByKey.set(lkey(l), l); }
    if (m !== 'classic' && data) { if (m !== 'river') bands.clear(); main.setTransform(dpr, 0, 0, dpr, 0, 0); paint(0, performance.now() / 1000); kickLive(); }
    else stopLive();
  }
  const pick = e => { const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    for (let i = shapes.length - 1; i >= 0; i--) { const sh = shapes[i];
      if (sh.path && ctx.isPointInPath(sh.path, x * dpr, y * dpr)) return {s:sh, x, y};
      if (sh.stroke) { ctx.lineWidth = sh.sw; if (ctx.isPointInStroke(sh.stroke, x * dpr, y * dpr)) return {s:sh, x, y}; } }
    return null; };
  cv.addEventListener('mousemove', e => { const h = pick(e), s = h ? h.s : null;
    if (s !== hover) { hover = s; draw(); }
    if (h) { tip.hidden = false; tip.innerHTML = s.tip; tip.style.left = Math.max(0, Math.min(W - tip.offsetWidth - 4, h.x + 14)) + 'px'; tip.style.top = Math.min(H - tip.offsetHeight - 4, h.y + 14) + 'px'; cv.style.cursor = s.n ? 'pointer' : 'default'; } else { tip.hidden = true; cv.style.cursor = ''; } });
  cv.addEventListener('mouseleave', () => { hover = null; tip.hidden = true; draw(); });
  cv.addEventListener('click', e => { const h = pick(e); if (h && h.s.n && opts.onNode) opts.onNode(h.s.n); });
  return {set:d => { data = d; draw(); }, redraw:draw, resize:() => { host.style.height = ''; requestAnimationFrame(size); }};
}
function vNetwork(){
  const v = document.getElementById('view'), live = !!state.netLive && !isCustom(), depth = state.netDepth || 1;
  v.innerHTML = `<div class="grid">
    <section class="glass panel s9" id="netSec">${ph('nodes', T('Path analysis'), T('layer-3 neighbours of the Point of View · width = volume · click a device to look from it'),
      `<span id="nPovSeg"></span>` + seg('nDepthSeg', [['1', '1'], ['2', '2'], ['3', '3']].map(([k, l]) => [k, l, Tn(+k, 'Neighbours up to {n} hop away', 'Neighbours up to {n} hops away')]), String(depth))
      + seg('nScaleSeg', [['sqrt', T('Compressed'), T('Width ∝ √volume — small links stay visible next to big ones')], ['lin', T('Linear')]], state.scale)
      + seg('nLiveSeg', [['live', T('Live')], ['period', T('toggle::Period')]], live ? 'live' : 'period'), false, maxBtn())}
      <div class="netviews" id="netViews" role="group" aria-label="${T('Map view')}"></div>
      <div class="legend" style="margin:-6px 0 10px"><span><i class="bar" style="background:${C.down}"></i>${T('from the internet')}</span><span><i class="bar" style="background:${C.up}"></i>${T('to the internet')}</span><span><i class="bar" style="background:${C.int}"></i>${T('internal')}</span><span><i class="bar dash" style="border-color:${RED}"></i>${T('no observation / gap')}</span><span><i class="bar dash" style="border-color:#AABEE6"></i>${T('L3 adjacency, no traffic')}</span></div>
      <div class="river netmap" id="cNet"></div>
      <p class="note">${T('Devices are neighbours when LLDP shows them at each other’s ports (SNMP on), when a link is set by hand, when their interfaces share a subnet (Settings → Devices → Interfaces) or when one records the other’s addresses on an interface. The volumes on the links follow the selector at the top (Internet, Internal or All traffic); neighbours, gaps and the path search always use all traffic, and the device filter does not apply — choose the Point of View instead.')}</p></section>
    <div class="col s3">
      <div id="nKpi" class="col"></div>
      <section class="glass panel">${ph('search', T('Path'), T('the hops from a source to a destination'))}
        <form class="form trace" id="nTrace" autocomplete="off"><label>${T('Source')}<input id="nSrc" class="mono" placeholder="10.20.0.21 ${T('or')} 10.20.0.0/24" value="${esc(state.netSrc || '')}"></label>
          <label>${T('Destination')}<input id="nDst" class="mono" placeholder="8.8.8.8 ${T('or')} 0.0.0.0/0" value="${esc(state.netDst || '')}"></label>
          <div class="acts"><button type="button" class="btn" id="nSwap" title="${T('Swap: the reply direction')}">⇄</button><button class="btn primary" id="nGo">${T('Trace')}</button>${state.netPath ? `<button type="button" class="btn" id="nClear">${T('Clear')}</button>` : ''}</div></form>
        <div id="nPath"></div></section>
    </div>
    <section class="glass panel s12">${ph('conv', T('Links'), T('what each end of a link sent and the other received'))}<div id="nLinks" class="loading"></div></section></div>`;
  wireSeg('nDepthSeg', m => { if (+m === depth) return; state.netDepth = +m; render(); });
  wireSeg('nScaleSeg', m => { if (m === state.scale) return; state.scale = m; render(); });
  lockLive('nLiveSeg');
  wireSeg('nLiveSeg', m => { const l = m === 'live'; if (l === !!state.netLive) return; state.netLive = l; render(); });
  const seq = renderSeq, P = () => ({t:state.traffic, live:live ? 1 : 0, win:120});
  let topo = null, path = null;
  const hopIndex = () => { const m = new Map(); if (path) path.hops.forEach((h, k) => { if (!m.has(h.device) && h.state !== 'unplaced' && h.state !== 'branch') m.set(h.device, k + 1); }); return m; };
  // (1.9.0) the map view: each user's own default (the lamp), switched here for now
  const NET_VIEWS = () => [['classic', T('Classic')], ['lines', T('Lines')], ['stars', T('Stars')], ['metro', T('Metro')], ['river', T('River')]];
  const defView = () => ((ME && ME.prefs) || {}).path_view || 'classic', curView = () => state.netView || defView();
  const LAMP = 'M9 2.2a5 5 0 0 0-3 9c.6.5.9 1.1.9 1.8h4.2c0-.7.3-1.3.9-1.8a5 5 0 0 0-3-9M7 15.2h4M7.6 17h2.8';
  const drawViews = () => { const box = document.getElementById('netViews'); if (!box) return; const cur = curView(), def = defView();
    box.innerHTML = `<span class="nat">${T('View')}</span><div class="seg">${NET_VIEWS().map(([k, l]) => `<button type="button" data-nv="${k}" aria-pressed="${k === cur}"${k === def ? ` title="${T('Your default view')}"` : ''}>${k === def ? `<span class="lamp on" aria-hidden="true">${icon(LAMP, 13)}</span>` : ''}${l}</button>`).join('')}</div>
      <button type="button" class="btn lampbtn" id="nvDef" ${cur === def ? 'disabled' : ''}><span class="lamp${cur === def ? ' on' : ''}" aria-hidden="true">${icon(LAMP, 14)}</span>${cur === def ? T('Your default view') : T('Make it my default')}</button>`;
    box.querySelectorAll('[data-nv]').forEach(b => b.onclick = () => { if (b.dataset.nv === curView()) return; state.netView = b.dataset.nv; drawViews(); map.redraw(); });
    document.getElementById('nvDef').onclick = async () => { const b = document.getElementById('nvDef'); b.disabled = true;
      try { ME = await apiPost('me/prefs', {prefs:{path_view:curView()}}); } catch (e) { b.disabled = false; alert(e.message); return; } drawViews(); }; };
  const map = createTopoMap(document.getElementById('cNet'), {mode:curView, onNode:n => { if (n.ip === 'internet' || n.ip === state.netPov) return; state.netPov = n.ip; if (n.more) state.netDepth = Math.max(depth, 1); render(); },
    pathSet:() => path && path.hops.length ? new Set(path.hops.filter(h => h.state !== 'unplaced').map(h => h.device)) : null, hopNo:ip => hopIndex().get(ip)});
  drawViews();
  document.getElementById('netSec')._reload = () => map.resize();       // (1.9.2) full screen and back: drawn again at the new size
  let wb = waitBig(document.getElementById('cNet'), 'graph', sketchGraph((META.devices || []).slice().sort((a, b) => a.name.localeCompare(b.name))));   // (1.8.5) a sketch until the first answer
  const nm = ip => ip === 'internet' ? T('Internet') : ((topo && topo.devices.find(d => d.ip === ip)) || {}).name || ip;
  const drawSide = () => {
    const ls = topo.links, cnt = s => ls.filter(l => l.state === s).length;
    const kc = (ic, k, val, sub, col) => `<section class="glass panel kcard" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO[ic], 22)}</span><span class="k">${k}</span><span class="v"${col ? ` style="color:${col}"` : ''}>${val}</span>${sub ? `<span class="nat" style="grid-column:2">${sub}</span>` : ''}</section>`;
    const pv = topo.devices.find(d => d.ip === topo.pov);
    fill('nKpi', kc('dev', T('Point of View'), esc(pv ? pv.name : '—'), pv ? Tn(pv.neighbours, '{n} L3 neighbour', '{n} L3 neighbours') : '')
      + kc('nodes', T('Links shown'), ls.length, `${cnt('observed')} ${T('observed')}`)
      + kc('shield', T('Gaps · not observed'), `${cnt('gap')} · ${cnt('unobserved')}`, T('links to check'), cnt('gap') + cnt('unobserved') ? RED : ''));
    const row = (d, name, addr, seen) => `<b>${esc(nm(d))}</b> <span class="mono">${esc(name)}</span>${addr ? ` <span class="nat mono"${seen ? ` title="${T('seen in the records of 24 h (the interface has no address from the settings or SNMP)')}"` : ''}>${esc(addr)}</span>` : ''}`;
    const sr = (sent, got, inet) => inet ? `<b class="mono">${fmtB(sent)}</b>` : `<b class="mono">${fmtB(sent)}</b> <span class="nat">/ ${fmtB(got)}</span>`;
    const tb = fill('nLinks', ls.length ? `<div class="tw"><table class="compact"><thead><tr><th>${T('End A')}</th><th></th><th>${T('End B')}</th><th>${T('State')}</th><th class="num">${T('A → B sent / received')}</th><th class="num">${T('B → A sent / received')}</th><th>${T('Found by')}</th></tr></thead><tbody>
      ${ls.map(l => { const inet = l.b === 'internet', bad = l.state === 'gap' || l.state === 'unobserved';
        return `<tr><td>${row(l.a, l.a_name, l.a_addr, l.a_seen)}</td><td class="nat">↔</td><td>${inet ? `<b>${T('Internet')}</b>` : row(l.b, l.b_name, l.b_addr, l.b_seen)}</td>
          <td><span class="tag" title="${esc(LINK_STATE[l.state][1])}"${bad ? ` style="color:${RED};border-color:${hexA(RED, .5)}"` : l.state === 'silent' ? ` style="color:${AMBER};border-color:${hexA(AMBER, .5)}"` : ''}>${LINK_STATE[l.state][0]}</span>${(h => h.length ? `<details class="lhints"><summary>${l.state === 'gap' || l.state === 'silent' ? T('what to check') : T('why the ends differ')}</summary>${h.map(x => `<p>${x}</p>`).join('')}</details>` : '')(linkHints(l, d => esc(nm(d)), !!topo.live))}</td>
          <td class="num">${sr(l.a_out, l.b_in, inet)}</td><td class="num">${inet ? `<b class="mono">${fmtB(l.a_in)}</b>` : sr(l.b_out, l.a_in)}</td>
          <td class="nat">${l.evidence === 'subnet' ? T('subnet') + ' ' + esc(l.net) : l.evidence === 'wan' ? T('WAN interface') : l.evidence === 'lldp' ? T('LLDP neighbours') : l.evidence === 'manual' ? T('set by hand') : T('addresses in the records')}</td></tr>`; }).join('')}</tbody></table></div>`
      : `<div class="empty">${T('This device has no neighbours among the devices yet: in Settings → Devices → Interfaces set the interface addresses or the device at the other end, turn SNMP on (LLDP neighbours), or wait for traffic between the devices.')}</div>`);
    if (tb) tb.classList.remove('loading');
  };
  const drawPath = () => {
    if (!path) { fill('nPath', `<p class="note" style="margin:8px 0 0">${T('Enter an address or a network on each side. Each device on the way shows the interfaces the traffic used; a device whose interface on the way recorded nothing at all marks a gap.')}</p>`); return; }
    const hs = path.hops, real = hs.filter(h => !['internet', 'unplaced', 'branch'].includes(h.state)), obs = real.filter(h => h.state === 'observed').length, gaps = real.filter(h => h.state === 'gap' || h.state === 'unobserved').length;
    if (!hs.length) { fill('nPath', `<div class="empty">${T('No device recorded traffic from this source to this destination in the period.')}</div>`); return; }
    const total = Math.max(0, ...hs.map(h => h.bytes));
    const el = fill('nPath', `<div class="pstats"><div><span>${T('Hops')}</span><b>${real.length}</b></div><div><span>${T('Observed')}</span><b>${obs} / ${real.length}</b></div><div><span>${T('Gaps')}</span><b${gaps ? ` style="color:${RED}"` : ''}>${gaps}${gaps ? ' ⚠' : ''}</b></div><div><span>${T('Traffic')}</span><b>${fmtB(total)}</b></div></div>
      <ol class="hops">${hs.map((h, k) => { const bad = h.state === 'gap' || h.state === 'unobserved', warn = h.state === 'not_seen' || h.state === 'silent', hint = hopHint(h, esc(nm((hs[k - 1] || hs[k + 1] || {}).device || '')));
        return `<li class="hop ${h.state}" data-dev="${esc(h.device)}"><span class="no">${h.state === 'unplaced' ? '?' : h.state === 'branch' ? '↳' : k + 1}</span><div><b>${esc(h.state === 'internet' ? T('Internet') : h.name)}</b>
          ${h.state === 'observed' || h.state === 'unplaced' || h.state === 'branch' ? `<div class="mono">${esc(h.in_name)} → ${esc(h.out_name)}</div><div class="nat">${fmtB(h.bytes)} · ${fmtN(h.convs)} ${T('conversations')}${h.share < 1 ? ` · ${Math.round(100 * h.share)}% ${T('of the busiest hop')}` : ''}</div>
            <div class="vbar"><i style="width:${(100 * h.share).toFixed(1)}%;background:linear-gradient(90deg,${hexA(C.down, .6)},${C.down})"></i></div>` : ''}
          ${h.nat && h.nat.length ? `<div class="nat">NAT → <span class="mono">${esc(h.nat.join(', '))}</span></div>` : ''}
          ${(h.other_exits || []).map(e => `<div class="nat">${T('also leaves via')} <span class="mono">${esc(e.out_name)}</span>${e.next ? ` → ${esc(nm(e.next))}` : ''}: ${fmtB(e.bytes)}</div>`).join('')}
          <div class="st"${bad ? ` style="color:${RED}"` : warn ? ` style="color:${AMBER}"` : ''}>${HOP_STATE[h.state]}${h.state === 'branch' ? ` ${T('of hop')} ${h.via_hop + 1}` : ''}</div>${hint ? `<div class="nat lhint">${hint}</div>` : ''}</div></li>`; }).join('')}</ol>
      <p class="note" style="margin:6px 0 0">${path.complete ? T('Every device on the way recorded the traffic.') : T('The path is not seen whole: see the marked hops.')}</p>`);
    if (el) el.querySelectorAll('li[data-dev]').forEach(li => li.onclick = () => { const d = li.dataset.dev; if (d === 'internet' || d === state.netPov) return; state.netPov = d; render(); });
  };
  const load = () => api('topology', {...P(), pov:state.netPov || '', depth});
  const show = d => { if (seq !== renderSeq) return; topo = d; state.netPov = d.pov;
    const opts = d.devices.slice().sort((a, b) => a.name.localeCompare(b.name)).map(x => `<option value="${esc(x.ip)}"${x.ip === d.pov ? ' selected' : ''}${!x.neighbours ? ' disabled' : ''}>${esc(x.name)} (${esc(x.ip)})${!x.neighbours ? ' — ' + T('no L3 neighbours') : ''}</option>`).join('');
    fill('nPovSeg', `<label class="sel glass" title="${T('Point of View')}">${icon(ICO.dev, 16)}<select id="nPovSel" aria-label="${T('Point of View')}">${opts}</select></label>`);
    const ps = document.getElementById('nPovSel'); if (ps) ps.onchange = () => { state.netPov = ps.value; render(); };
    if (wb) { wb.stop(); wb = null; } map.set(d); drawSide(); };
  const trace = async () => {
    const s = document.getElementById('nSrc').value.trim(), t = document.getElementById('nDst').value.trim();
    state.netSrc = s; state.netDst = t;
    if (!s || !t) { path = null; state.netPath = false; drawPath(); map.redraw(); return; }
    fill('nPath', '<div class="loading" style="min-height:60px"></div>');
    try { path = await api('path', {...P(), src:s, dst:t}); if (seq !== renderSeq) return; state.netPath = true; drawPath(); map.redraw(); }
    catch (e) { if (seq === renderSeq) fill('nPath', errBox(e)); }
  };
  document.getElementById('nTrace').onsubmit = e => { e.preventDefault(); trace(); };
  document.getElementById('nSwap').onclick = () => { const a = document.getElementById('nSrc'), b = document.getElementById('nDst'); [a.value, b.value] = [b.value, a.value]; if (state.netPath) trace(); };
  const cl = document.getElementById('nClear'); if (cl) cl.onclick = () => { state.netSrc = state.netDst = ''; state.netPath = false; render(); };
  drawPath();
  load().then(d => { show(d); if (state.netPath && state.netSrc && state.netDst) trace(); }).catch(e => { if (wb) { wb.stop(); wb = null; } if (seq === renderSeq) { fill('cNet', errBox(e)); fill('nLinks', ''); } });
  if (live) every(10000, () => load().then(show).catch(() => {}));
  else pageEvery(() => load().then(show).catch(() => {}));     // (2.12.1, #16)
}
// the top hosts as CSV: [header, rows]; inside traffic adds how many inside hosts each one connected to / was connected from
function hostsCsv(rows, secs){
  const head = ['rank', 'ip', 'name', 'bytes', 'upload', 'download', 'percent', 'flows', 'avg_bps', ...(isInternal() ? ['connects_to', 'connected_from'] : [])];
  return [head, rows.map((r, i) => [i + 1, r.k, r.name || '', tot(r), r.up, r.dn, (100 * tot(r) / (window.__tTotal || 1)).toFixed(2), r.fl, Math.round(tot(r) * 8 / secs),
    ...(isInternal() ? [r.calls || 0, r.callers || 0] : [])])];
}
function recTable(rows){
  return `<div class="tw"><table><thead><tr><th>${T('Time')}</th><th>${T('Exporter')}</th><th>${T('Inside address')}</th><th></th><th>${T('Outside address')}</th><th>${T('Protocol')}</th><th>${T('Service')}</th><th>${T('Country')}</th><th class="num">${T('Bytes')}</th><th class="num">${T('Packets')}</th><th class="num">${T('Dur.')}</th></tr></thead><tbody>
    ${rows.map((f, i) => `<tr class="click" data-rec="${i}"><td class="mono">${hms(f.t)}</td><td class="ipl">${esc(devName(f.exporter))}</td>
      <td class="ipl"><button class="link" data-f="ip" data-v="${esc(f.int_ip)}">${esc(f.name || f.int_ip)}</button> <span class="nat">:${f.int_port}</span></td><td class="${isBack(f) ? 'd' : 'u'}">${isBack(f) ? '←' : f.dir === 'transit' ? '↔' : '→'}</td>
      <td class="ipl"><button class="link" data-f="dst" data-v="${esc(f.ext_ip)}">${esc(f.ext_ip)}</button> <span class="nat">:${f.ext_port}</span></td><td><span class="tag">${esc(dv(f.l7))}</span>${f.app ? ` <button class="link" data-f="app" data-v="${esc(f.app)}" title="${T('application named by the firewall')}">${esc(f.app)}</button>` : ''}</td><td>${svcBadge(f.service)}</td>
      <td>${f.country ? `<button class="link" data-f="country" data-v="${esc(f.country)}">${esc(f.country)}</button>` : '—'}</td><td class="num mono">${fmtB(f.bytes)}</td><td class="num mono">${fmtN(f.packets)}</td><td class="num mono">${Math.max(0, f.t - f.t0).toFixed(0)} ${T('s')}</td></tr>
      ${state.openFlow === i ? `<tr class="detail"><td colspan="11"><div class="kv"><div><span>${T('Host')}</span><b>${esc(f.name || '—')} · ${esc(f.int_ip)}</b></div><div><span>${T('NAT (after translation)')}</span><b>${f.nat_ip ? esc(f.nat_ip) + ':' + f.nat_port : '—'}</b></div>${f.app || f.user_name ? `<div><span>${T('Application · user (from the firewall)')}</span><b>${esc(f.app || '—')} · ${esc(f.user_name || '—')}</b></div>` : ''}
        <div><span>ASN</span><b>${f.asn ? 'AS' + f.asn + ' ' + esc(f.as_org) : '—'}</b></div><div><span>${T('City')}</span><b>${esc([f.city, ccName(f.country)].filter(Boolean).join(', ') || '—')}</b></div>
        <div><span>${T('Interfaces')}</span><b>${esc(ifLabel(f.exporter, f.in_if))} → ${esc(ifLabel(f.exporter, f.out_if))}</b></div><div><span>DSCP</span><b>${f.dscp == null || f.dscp === 255 ? T('not reported') : esc(DSCP_NAME(f.dscp)) + (f.dscp_out != null && f.dscp_out !== 255 && f.dscp_out !== f.dscp ? ' → ' + esc(DSCP_NAME(f.dscp_out)) + ' ' + T('(re-marked)') : '')}</b></div><div><span>${T('Sampling')}</span><b>${f.sampling > 1 ? '1:' + f.sampling + T(' (volume scaled up)') : T('1:1 (not sampled)')}</b></div><div><span>L4</span><b>${({1:'ICMP', 6:'TCP', 17:'UDP', 50:'ESP', 47:'GRE'})[f.proto] || f.proto}</b></div></div></td></tr>` : ''}`).join('') || `<tr><td colspan="11"><div class="empty">${T('No records for this filter')}</div></td></tr>`}
    </tbody></table></div>`;
}
document.addEventListener('click', e => { const tr = e.target.closest && e.target.closest('tr[data-rec]'); if (!tr || e.target.closest('[data-f]')) return; const i = +tr.dataset.rec; state.openFlow = state.openFlow === i ? null : i; const box = document.getElementById('recBox'); if (box && window.__recs) { box.innerHTML = recTable(window.__recs); wireFilters(box); } });

const HOSTPAL = ['#27D3F5', '#FF4FA0', '#2F7BFF', '#5AC8FA', '#FFB547', '#F0508C', '#2EE59D', '#A06BFF', '#4C7DFF', '#8A96B4'];
const L4 = {1:'ICMP', 6:'TCP', 17:'UDP', 47:'GRE', 50:'ESP', 51:'AH', 58:'ICMPv6', 132:'SCTP'};
function downloadCsv(name, header, rows){
  const q = v => { const t = String(v ?? ''); return /[",\n;]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const blob = new Blob(['﻿' + [header, ...rows].map(r => r.map(q).join(',')).join('\n')], {type:'text/csv;charset=utf-8'});
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
// (1.8.7) the user's named networks: the label of a group ('' = addresses in none of them) and its networks in short
const netLabel = k => k || T('no network');
// (2.6.0) a row of the networks: named (its networks), found from a device interface's address, or a guessed /24
const netsText = r => { const nets = r.nets || [];
  return !r.k ? T('addresses in none of these networks') : r.auto === 'iface' ? T('{iface} · {device} · found from the device', {iface: r.iface, device: r.device})
    : r.auto === 'guess' ? T('a /24 guessed from the addresses') : nets.length > 2 ? `${nets.slice(0, 2).join(', ')} +${nets.length - 2}` : nets.join(', '); };
function netsCsv(rows, secs){
  return [['rank', 'network', 'networks', 'hosts', 'bytes', 'upload', 'download', 'percent', 'flows', 'avg_bps'],
    rows.map((r, i) => [i + 1, netLabel(r.k), (r.nets || []).join(' '), r.hosts || 0, tot(r), r.up, r.dn, (100 * tot(r) / (window.__tTotal || 1)).toFixed(2), r.fl, Math.round(tot(r) * 8 / secs)])];
}
function vTalkers(){
  const v = document.getElementById('view');
  // Hosts | Networks (1.8.7): the same panels, grouped by inside host or by the user's named network
  const byNet = state.talkersBy === 'net', fk = byNet ? 'net' : 'ip', dim = byNet ? 'net' : 'int_ip';
  // (1.18.0) the trend first, the table under it: graphics on top on every page (Yegor)
  v.innerHTML = `<div class="grid">
    <div id="tKpi" class="s12 grid" style="grid-column:span 12"><div class="glass kcard s3 loading"></div><div class="glass kcard s3 loading"></div><div class="glass kcard s3 loading"></div><div class="glass kcard s3 loading"></div></div>
    <div class="col s8 fillcol">
      <section class="glass panel">${ph('chart', byNet ? T('Top networks trend') : T('Top hosts trend'), T('top 5 and the rest'),
        seg('tBySeg', [['ip', T('Hosts')], ['net', T('Networks'), T('Grouped by your named networks, else by the networks of the devices\' interfaces')]], fk))}<div class="chart" id="cTop5"></div></section>
      <section class="glass panel grow">${ph('users', byNet ? T('Top networks') : T('Top hosts'), byNet ? T('by total volume · click a row to add the network to the filters') : T('by total volume · click a row to add the host to the filters'),
        '<button class="lnk" id="tMore"></button>')}<div id="tBox" class="loading"></div></section>
    </div>
    <div class="col s4">
      <section class="glass panel">${ph('pie', byNet ? T('Top networks traffic') : T('Top hosts traffic'), T('share of the total volume'))}<div id="tDonut" class="loading"></div></section>
      <section class="glass panel">${ph('grid', T('By service'), T('share of traffic · click to filter'))}<div id="tSvc" class="loading"></div></section>
      <section class="glass panel">${ph('globe', T('Where the traffic goes'), T('destination countries'))}<div id="tGeo" class="loading" data-wait="map"></div></section>
      <section class="glass panel">${ph('search', T('Quick actions'), '<span id="qaFor">—</span>')}<div class="qa" id="qa"></div></section>
    </div>
    <section class="glass panel s12">${ph('list', byNet ? T('Top networks in detail') : T('Top hosts in detail'), T('main service and protocol of each · click to filter'), `<button class="lnk" id="toFlows2">${T('Flows →')}</button>`)}<div id="tDetail" class="loading"></div></section></div>`;
  document.getElementById('toFlows2').onclick = () => { state.view = 'flows'; render(); };
  wireSeg('tBySeg', x => { if (x === fk) return; state.talkersBy = x === 'net' ? 'net' : null; render(); });
  const limit = state.talkersAll ? 50 : 10, secs = rangeSecs();
  fill('tMore', state.talkersAll ? T('Show top 10') : T('Show top 50'));
  document.getElementById('tMore').onclick = () => { state.talkersAll = !state.talkersAll; render(); };
  const colorOf = new Map();
  let selected = null, topRows = [];
  const csvName = `flowsphera-top-${byNet ? 'networks' : 'hosts'}-${isCustom() ? state.from + '-' + state.to : state.range}.csv`;
  const withF = (view, extra) => () => { putFilter({k:fk, v:selected.k, neg:false}); if (extra) extra(); state.view = view; render(); };
  const drawQa = () => {
    const h = selected; fill('qaFor', h ? T('for {name}', {name: esc(byNet ? h.k : h.name || h.k)}) : T('no data'));
    const acts = !h ? [] : [
      ['flow', T('Flow details'), T('the Flows page with a filter'), withF('flows')],
      byNet ? ['users', T('Hosts of the network'), T('its top hosts'), withF('talkers', () => { state.talkersBy = null; })] : ['users', T('Host card'), T('services, protocols, destinations'), () => openHost(h.k)],
      ...(!byNet && isAdmin() ? [['edit', h.own ? T('Edit name') : T('Name this host'), T('its own name and a comment'), () => openHost(h.k, true)]] : []),
      ['globe', T('Geolocation'), byNet ? T('connection map of this network') : T('connection map of this host'), withF('geo')],
      ['list', T('Export CSV'), byNet ? T('the top networks table') : T('the top hosts table'), () => downloadCsv(csvName, ...(byNet ? netsCsv : hostsCsv)(topRows, secs))]];
    const box = fill('qa', acts.map(([ic, t, sub], i) => `<button class="qa-btn" data-qa="${i}"><span class="ico">${icon(ICO[ic], 18)}</span><span><b>${t}</b><small>${sub}</small></span></button>`).join(''));
    if (box) box.querySelectorAll('[data-qa]').forEach(b => b.onclick = acts[+b.dataset.qa][3]);
  };
  section('tKpi', async () => {
    const [s, ser, t] = await Promise.all([api('summary'), api('series'), api('top', {dim, limit:byNet ? 2 : 1})]);
    const trend = (a, b) => !s.has_prev || !b ? `<span class="tr nodata" style="color:var(--ink3)">${T('data since {time}', {time: hhmm(s.oldest)})}</span>` : `<span class="tr ${a < b ? 'dn' : ''}">${a >= b ? '↑' : '↓'} ${Math.abs(100 * (a - b) / b).toFixed(1)}%</span>`;
    const vals = ser.rows.map(r => r[1] + r[2] + r[3]), fl = ser.rows.map(r => r[4]), top = byNet ? t.rows.find(r => r.k) : t.rows[0];
    const card = (ic, k, v, tr, sp, col, sub) => `<div class="glass kcard s3"><span class="ico">${icon(ICO[ic], 22)}</span><span class="k">${k}</span><span></span><span class="v">${v}</span>${tr}${sub ? `<span class="s" style="grid-column:2/-1;font-size:12.5px;color:var(--ink2)">${sub}</span>` : ''}${sp ? sparkSvg(sp, col) : ''}</div>`;
    return card('pulse', T('Total traffic'), fmtB(s.bytes), trend(s.bytes, s.p_bytes), vals, C.down)
      + (byNet ? card('ip', T('Top network (by volume)'), esc(top ? top.k : '—'), '', null, '', top ? `${esc(netsText(top))} · ${fmtB(tot(top))} (${pct(tot(top), t.total)})` : '')
        : card('ip', T('Top host (by volume)'), esc(top ? top.name || top.k : '—'), '', null, '', top ? `${esc(top.name ? top.k + ' · ' : '')}${fmtB(tot(top))} (${pct(tot(top), t.total)})` : ''))
      + card('users', T('Unique hosts'), fmtN(s.hosts), trend(s.hosts, s.p_hosts), fl.map(Math.sqrt), C.int)
      + card('nodes', T('Total flows'), fmtN(s.flows), trend(s.flows, s.p_flows), fl, C.ext);
  });
  Promise.all([api('top', {dim, limit}), api('series', {by:dim, top:Math.min(limit, 20)})]).then(([t, ser]) => {
    topRows = t.rows; window.__tTotal = t.total;
    t.rows.forEach((r, i) => colorOf.set(r.k, byNet && !r.k ? C.other : HOSTPAL[i % HOSTPAL.length]));
    const fip = (state.filters.find(f => f.k === fk && !f.neg) || {}).v;
    selected = t.rows.find(r => r.k === fip) || t.rows.find(r => r.k) || null; drawQa();
    const sp = new Map(); for (const [ts, k, b] of ser.rows) { if (!sp.has(k)) sp.set(k, new Map()); sp.get(k).set(ts, b); }
    const {ts} = grid(ser), max = t.rows.length ? tot(t.rows[0]) : 1, conn = isInternal() && !byNet, cols = 8 + (conn || byNet ? 1 : 0);
    const label = r => byNet ? netLabel(r.k) : r.name || r.k;
    const who = (r, c) => byNet
      ? `<div class="hcell"><span class="hbar" style="background:${c};box-shadow:0 0 8px ${c}"></span><span class="htxt"><b>${esc(netLabel(r.k))}</b><span class="nat mono" title="${esc((r.nets || []).join(', '))}">${esc(netsText(r))}</span></span></div>`
      : `<div class="hcell"><span class="hbar" style="background:${c};box-shadow:0 0 8px ${c}"></span><span class="htxt"><b class="mono">${esc(r.k)}</b><span class="nat">${esc(r.name || (r.k.startsWith('10.') || r.k.startsWith('192.168.') || r.k.startsWith('172.') ? T('no name') : T('public address')))}</span></span></div>`;
    const pick = r => !byNet || r.k ? ` data-pick="${esc(r.k)}" title="${T('Add to filters')}"` : '';
    const box = fill('tBox', `<div class="tw"><table class="talkers"><thead><tr><th>#</th><th>${byNet ? T('Network') : T('Host / IP')}</th><th style="width:26%">${T('Volume')}</th>${conn ? `<th class="num" title="${T('→ inside hosts it connected to · ← inside hosts that connected to it')}">${T('Connections')}</th>` : byNet ? `<th class="num">${T('Hosts')}</th>` : ''}<th class="num">%</th><th class="num">Flows</th><th class="num">${T('Avg rate')}</th><th>${T('Trend')}</th><th></th></tr></thead><tbody>
      ${t.rows.map((r, i) => { const c = colorOf.get(r.k);
        return `<tr class="${pick(r) ? 'click' : ''}${r.k === fip ? ' is-picked' : ''}"${pick(r)}><td class="mono">${i + 1}</td><td>${who(r, c)}</td>
          <td><b class="mono">${fmtB(tot(r))}</b><div class="vbar"><i style="width:${(100 * tot(r) / max).toFixed(1)}%;background:linear-gradient(90deg,${hexA(c, .55)},${c});box-shadow:0 0 8px ${hexA(c, .6)}"></i></div>${isInternal() ? `<span class="nat mono"><span class="u" title="${T('sent')}">↑ ${fmtB(r.up)}</span> <span class="d" title="${T('received')}">↓ ${fmtB(r.dn)}</span></span>` : ''}</td>
          ${conn ? `<td class="num mono"><span class="u" title="${T('inside hosts it connected to')}">→ ${fmtN(r.calls || 0)}</span> · <span class="d" title="${T('inside hosts that connected to it')}">← ${fmtN(r.callers || 0)}</span></td>` : byNet ? `<td class="num mono">${fmtN(r.hosts || 0)}</td>` : ''}<td class="num mono">${pct(tot(r), t.total)}</td><td class="num mono">${fmtN(r.fl)}</td><td class="num mono">${fmtR(tot(r) * 8 / secs)}</td>
          <td style="width:120px">${sp.has(r.k) ? sparkSvg(ts.map(x => sp.get(r.k).get(x) || 0), c, 120, 26) : ''}</td><td class="tacts">${!byNet ? `${isAdmin() ? `<button class="btn" data-hname="${esc(r.k)}" title="${r.own ? T('Edit name') : T('Name this host')}" aria-label="${r.own ? T('Edit name') : T('Name this host')}">${icon(ICO.edit, 14)}</button>` : ''}<button class="btn" data-open="${esc(r.k)}" title="${T('Host card')}">›</button>` : r.k ? `<button class="btn" data-open="${esc(r.k)}" title="${T('Hosts of the network')}">›</button>` : ''}</td></tr>`; }).join('') || `<tr><td colspan="${cols}"><div class="empty">${T('No data')}</div></td></tr>`}</tbody></table></div>${byNet && t.rows.some(r => r.auto) ? `<p class="note">${t.rows.some(r => r.auto === 'guess')
        ? T('Networks without a name are found from the addresses of the devices\' interfaces (SNMP or typed in Settings → Devices); a «/24 guessed» one means no interface holds it.')
        : T('Networks without a name are found from the addresses of the devices\' interfaces.')} <button class="lnk" id="toNets">${T('Name networks')}</button></p>` : ''}`);
    if (box) { box.classList.remove('loading');
      const tn = document.getElementById('toNets'); if (tn) tn.onclick = () => { state.view = 'settings'; state.setTab = 'flowcfg'; render(); };
      box.querySelectorAll('tr[data-pick]').forEach(tr => tr.onclick = () => addFilter(fk, tr.dataset.pick));
      box.querySelectorAll('[data-hname]').forEach(b => b.onclick = e => { e.stopPropagation(); openHost(b.dataset.hname, true); });
      box.querySelectorAll('[data-open]').forEach(b => b.onclick = e => { e.stopPropagation();
        if (byNet) { putFilter({k:'net', v:b.dataset.open, neg:false}); state.talkersBy = null; state.sel = null; render(); } else openHost(b.dataset.open); }); }
    // donut: top 5 + rest, same colours as the table
    const top5 = t.rows.slice(0, 5), rest = t.total - top5.reduce((a, r) => a + tot(r), 0);
    const drows = [...top5.map(r => ({k:r.k, label:label(r), up:r.up, dn:r.dn})), ...(rest > 0 ? [{k:'__other', label:T('Others'), up:rest, dn:0}] : [])];
    const db = fill('tDonut', `<div class="donut-wrap"><div class="chart donut" id="cTDonut"></div><div class="dl">${drows.map(r => `<i class="idot" style="background:${r.k === '__other' ? C.other : colorOf.get(r.k)}"></i>${r.k === '__other' ? `<span>${T('Others')}</span>` : byNet && !r.k ? `<span>${esc(r.label)}</span>` : `<button class="link${byNet ? '' : ' mono'}" data-f="${fk}" data-v="${esc(r.k)}">${esc(r.label)}</button>`}<span class="p">${pct(tot(r), t.total)}</span><span class="t"></span>`).join('')}</div></div>`);
    if (db) { db.classList.remove('loading'); wireFilters(db); donut(document.getElementById('cTDonut'), drows.map(r => ({...r, k:r.label})), k => { const r = drows.find(x => x.label === k); return r.k === '__other' ? C.other : colorOf.get(r.k); }, [fmtB(t.total), T('all traffic')]); }
    // stacked trend: top 5 + others, same colours
    api('series', {by:dim, top:5}).then(s5 => { const el = document.getElementById('cTop5'); if (!el) return;
      const {ts: t5, step} = grid(s5), keys = new Map(); for (const [x, k, b] of s5.rows) { if (!keys.has(k)) keys.set(k, new Map()); keys.get(k).set(x, b); }
      const order = [...keys.keys()].sort((a, b) => (a === '__other') - (b === '__other'));
      const c = mkChart(el);
      c.setOption({animation:false, grid:{left:14, right:10, top:36, bottom:4, containLabel:true}, legend:{top:0, left:0, icon:'roundRect', itemWidth:10, itemHeight:10, textStyle:{color:C.ink2, fontFamily:'Manrope'}},
        tooltip:{...tipBase(), trigger:'axis', order:'valueDesc', valueFormatter:v => fmtR(v)}, xAxis:axisX(t5), yAxis:axisY(v => fmtR(v)),
        series:order.map(k => { const col = k === '__other' ? C.other : (colorOf.get(k) || C.other), r = t.rows.find(x => x.k === k);
          return {name:k === '__other' ? T('others') : byNet ? netLabel(k) : (r && r.name) || k, type:'line', stack:'a', smooth:.3, showSymbol:false, lineStyle:{width:1.6, color:col}, itemStyle:{color:col},
            areaStyle:{color:new echarts.graphic.LinearGradient(0, 0, 0, 1, [{offset:0, color:hexA(col, .45)}, {offset:1, color:hexA(col, .05)}])}, data:t5.map(x => [x * 1000, (keys.get(k).get(x) || 0) * 8 / step])}; })});
      zoomable(c);
    }).catch(e => fill('cTop5', errBox(e)));
  }).catch(e => fill('tBox', errBox(e)));
  section('tSvc', async () => { const p = await api('top', {dim:'service', limit:6}); const rows = p.rows.slice(0, 5), rest = p.total - rows.reduce((a, r) => a + tot(r), 0);
    const all = [...rows.map(r => ({label:r.k, v:tot(r), k:r.k})), ...(rest > 0 ? [{label:T('Others'), v:rest}] : [])];
    return `<div class="pbars">${all.map(r => { const c = r.k ? keyColor(r.k) : C.other;
      return `<span>${r.k ? `<button class="link" data-f="service" data-v="${esc(r.k)}">${esc(r.label)}</button>` : r.label}</span><div class="vbar"><i style="width:${Math.max(1, 100 * r.v / (p.total || 1)).toFixed(1)}%;background:linear-gradient(90deg,${hexA(c, .6)},${c})"></i></div><b class="mono">${pct(r.v, p.total)}</b>`; }).join('') || `<div class="empty">${T('No data')}</div>`}</div>`; });
  section('tGeo', async () => { const [cc, city] = await Promise.all([api('top', {dim:'country', limit:5}), api('top', {dim:'city', limit:25})]);
    const rest = cc.total - cc.rows.reduce((a, r) => a + tot(r), 0), cols = ['#27D3F5', '#2F7BFF', '#2EE59D', '#8B5CFF', '#FFB547'];
    setTimeout(() => { const el = document.getElementById('cMini'); if (!el || !echarts.getMap('world')) return; const c = mkChart(el), cmax = city.rows.length ? tot(city.rows[0]) : 1;
      c.setOption({animation:false, geo:{map:'world', silent:true, roam:false, left:0, right:0, top:0, bottom:0, itemStyle:{areaColor:'rgba(30,56,120,.45)', borderColor:'rgba(110,160,255,.25)', borderWidth:.4}},
        series:[{type:'scatter', coordinateSystem:'geo', symbolSize:d => 4 + 10 * Math.sqrt(d[2] / cmax), itemStyle:{color:'#27D3F5', shadowBlur:10, shadowColor:'#27D3F5'},
          data:city.rows.filter(r => r.la || r.lo).map(r => [r.lo, r.la, tot(r)])}]}); });
    return `<div class="geomini"><div class="chart" id="cMini" style="height:120px"></div><div class="dl">${cc.rows.map((r, i) => `<i class="idot" style="background:${cols[i]}"></i><button class="link" data-f="country" data-v="${esc(r.k || 'unknown')}">${esc(r.k ? ccName(r.k) : T('Local'))}</button><span class="p">${pct(tot(r), cc.total)}</span><span class="t"></span>`).join('')}${rest > 0 ? `<i class="idot" style="background:${C.other}"></i><span>${T('Others')}</span><span class="p">${pct(rest, cc.total)}</span><span class="t"></span>` : ''}</div></div>`; });
  section('tDetail', async () => { const d = await api('top', {dim:byNet ? 'net_svc' : 'host_svc', limit:6});
    return `<div class="tw"><table class="compact"><thead><tr><th>${byNet ? T('Network') : T('Host')}</th><th>${T('Main service')}</th><th>${T('Protocol')}</th><th class="num">${T('Volume')}</th></tr></thead><tbody>${d.rows.map((r, i) => { const c = byNet && !r.k ? C.other : HOSTPAL[i % HOSTPAL.length];
      return `<tr${byNet && !r.k ? '' : ` class="click" data-f="${fk}" data-v="${esc(r.k)}"`}><td><span class="idot" style="background:${c};box-shadow:0 0 8px ${c}"></span><span class="${byNet ? '' : 'mono'}">${esc(byNet ? netLabel(r.k) : r.name || r.k)}</span></td><td>${svcBadge(r.service)}</td><td><span class="tag">${L4[r.proto] || r.proto} · ${esc(dv(r.l7))}</span></td><td class="num mono">${fmtB(tot(r))}</td></tr>`; }).join('')}</tbody></table></div>`; });
}
function vPorts(){
  const v = document.getElementById('view'), all = !!state.portsAll;
  v.innerHTML = `<div class="grid">
    <section class="glass panel s12">${ph('chart', T('Ports over time'), T('top 7 · click a line to filter by port'))}<div class="chart" id="cPorts"></div></section>
    <section class="glass panel s8">${ph('list', T('Top ports'), T('click to filter by port'), '<button class="lnk" id="pMore"></button>')}<div id="pTbl" class="loading"></div></section>
    <section class="glass panel s4">${ph('pie', T('L7 protocols'), T('by port'))}<div id="pL7" class="loading"></div></section></div>`;
  api('series', {by:'ext_port', top:7}).then(s => { const el = document.getElementById('cPorts'); if (el) stackChart(el, s, k => ':' + k, k => addFilter('port', k)); }).catch(e => fill('cPorts', errBox(e)));
  section('pTbl', async () => { const t = await api('top', {dim:'ext_port', limit:all ? 100 : 11}), rows = all ? t.rows : t.rows.slice(0, 10), max = rows.length ? tot(rows[0]) : 1;
    moreToggle('pMore', 'portsAll', all, t.rows.length > 10);
    setTimeout(() => document.querySelectorAll('#pTbl [data-pname]').forEach(b => b.onclick = e => { e.stopPropagation(); const [pr, po] = b.dataset.pname.split('/'); openPortName(pr, +po); }));
    return `<div class="tw"><table><thead><tr><th>${T('Port')}</th><th>${T('Protocol')}</th><th>${T('Typical service')}</th><th style="width:24%">${T('Volume')}</th><th class="num">%</th><th class="num">${T('Hosts')}</th><th class="num">${T('col::Outside addresses')}</th><th class="num">Flows</th></tr></thead><tbody>
      ${rows.map(r => `<tr class="click" data-f="port" data-v="${esc(r.k)}"><td><b class="mono">${esc(r.k)}</b></td><td><span class="tag">${L4[r.proto_n] || r.proto_n} · ${esc(dv(r.l7))}</span>${isAdmin() && (+r.proto_n === 6 || +r.proto_n === 17) && +r.k > 0 ? ` <button class="btn tiny" data-pname="${+r.proto_n === 17 ? 'udp' : 'tcp'}/${esc(r.k)}" title="${T('Give this port a name of yours')}" aria-label="${T('Give this port a name of yours')}">✎</button>` : ''}</td><td>${svcBadge(portSvc(r))}</td>
        <td><b class="mono">${fmtB(tot(r))}</b><div class="vbar"><i style="width:${(100 * tot(r) / max).toFixed(1)}%;background:linear-gradient(90deg,#1aa7d6,#27D3F5)"></i></div></td><td class="num mono">${pct(tot(r), t.total)}</td><td class="num mono">${r.hosts}</td><td class="num mono">${fmtN(r.peers)}</td><td class="num mono">${fmtN(r.fl)}</td></tr>`).join('') || `<tr><td colspan="8"><div class="empty">${T('No data')}</div></td></tr>`}</tbody></table></div>`; });
  section('pL7', async () => { const t = await api('top', {dim:'l7', limit:8});
    setTimeout(() => { const el = document.getElementById('cPL7'); if (el) donut(el, t.rows, k => PAL[t.rows.findIndex(r => r.k === k) % PAL.length], [String(t.rows.length), T('protocols')]); });
    return `<div class="chart" id="cPL7" style="height:200px"></div><div class="dl">${t.rows.map((r, i) => `<i class="idot" style="background:${PAL[i % PAL.length]}"></i><button class="link" data-f="l7" data-v="${esc(r.k)}">${esc(dv(r.k))}</button><span class="p">${pct(tot(r), t.total)}</span><span class="t">${fmtB(tot(r))}</span>`).join('')}</div>`; });
}
// "show all" / "top 10" link in a panel header; hidden when there is nothing more to show
function moreToggle(id, key, all, hasMore, less = T('Show top 10')){
  const b = document.getElementById(id); if (!b) return;
  b.hidden = !all && !hasMore; b.textContent = all ? less : T('Show all');
  b.onclick = () => { state[key] = !all; render(); };
}
// (2.3.0) Applications: what the devices named (Palo Alto App-ID / User-ID, FortiGate's application table); in the
// menu only when any device named one. Visual first: cards, applications over time + categories, users, new, table
// (2.3.0) a FortiGate application whose name has not arrived yet is stored as «#<id>»: say so instead of a bare number
const appLabel = k => String(k).startsWith('#') ? T('Application {id}', {id: k}) : k;
const appCell = k => String(k).startsWith('#') ? `${esc(appLabel(k))} <span class="nat">${T('name not received yet')}</span>` : esc(k);
function vApplications(){
  const v = document.getElementById('view');
  v.innerHTML = `<div class="grid">
    <section class="glass panel kcard gcard s3"><span class="ico">${icon(ICO.grid || ICO.list, 22)}</span><span class="k">${T('Applications')}</span><span class="v" id="kApps">—</span><span class="nat">${T('named in the period')}</span></section>
    <section class="glass panel kcard gcard s3"><span class="ico">${icon(USER_ICON, 22)}</span><span class="k">${T('Users')}</span><span class="v" id="kUsers">—</span><span class="nat">${T('named by the firewall (User-ID)')}</span></section>
    <section class="glass panel kcard gcard s3"><span class="ico">${icon(ICO.pie, 22)}</span><span class="k">${T('Identified')}</span><span class="v" id="kIdent">—</span><span class="nat">${T('of the traffic of the devices that name applications')}</span></section>
    <section class="glass panel kcard gcard s3"><span class="ico">${icon(ICO.chart, 22)}</span><span class="k">${T('Top category')}</span><span class="v" id="kCat" style="font-size:18px">—</span><span class="nat" id="kCatSub"></span></section>
    <section class="glass panel s8" id="appSec">${ph('chart', T('Applications over time'), T('named by the firewall'))}<div class="chart" id="cAppT" data-wait="line"></div></section>
    <section class="glass panel s4">${ph('pie', T('Categories'), T('application categories the firewall sends'))}<div id="catBox" class="loading"></div></section>
    <section class="glass panel s6" id="newSec">${ph('pulse', T('New applications'), T('none like them in the days before'))}<div id="newBox" class="loading"></div></section>
    <section class="glass panel s6" id="userSec">${ph(USER_ICON, T('Users'), T('named by the firewall (User-ID)'))}<div id="userBox" class="loading"></div></section>
    <section class="glass panel s12">${ph('grid', T('Applications'), T('click to filter every page by the application'), '<button class="lnk" id="appMore"></button>')}<div id="appBox" class="loading"></div></section></div>`;
  api('series', {by:'app', top:7}).then(sr => { const el = document.getElementById('cAppT'); if (el) { delete el.dataset.wait; stackChart(el, sr, appLabel, k => addFilter('app', k)); } }).catch(e => fill('cAppT', errBox(e)));
  api('apps').then(d => {
    fill('kApps', fmtN(d.apps)); fill('kIdent', d.naming_bytes ? pct(d.named_bytes, d.naming_bytes) : '—');
    const cats = d.categories.filter(c => c[0]), all = d.categories.reduce((a, c) => a + c[1], 0);
    fill('kCat', cats.length ? esc(cats[0][0]) : '—'); fill('kCatSub', cats.length ? pct(cats[0][1], all) : T('this device sends no categories'));
    const rows = cats.length ? d.categories.slice(0, 8).map(([k, b]) => ({k: k || T('no category'), up: 0, dn: b})) : [];
    setTimeout(() => { const el = document.getElementById('cCats'); if (el && rows.length) donut(el, rows, k => PAL[rows.findIndex(r => r.k === k) % PAL.length], [String(d.categories.length), T('categories')]); });
    ['catBox', 'newBox'].forEach(id => { const el = document.getElementById(id); if (el) el.classList.remove('loading'); });
    fill('catBox', rows.length ? `<div class="chart donut" id="cCats"></div><div class="dl">${rows.map((r, i) => `<i class="idot" style="background:${PAL[i % PAL.length]}"></i><span>${esc(r.k)}</span><span class="p">${pct(r.dn, all)}</span><span class="t">${fmtB(r.dn)}</span>`).join('')}</div>` : `<div class="empty">${T('No categories yet: FortiGate sends them with the application names; Palo Alto sends none')}</div>`);
    const nmax = d.new.length ? d.new[0][1] : 1;
    // before the devices have named applications for new_days there is nothing to compare with: no panel of one line
    if (!d.new_looks) { const ns = document.getElementById('newSec'); if (ns) ns.hidden = true; }
    fill('newBox', !d.new_looks ? '' : !d.new.length ? `<div class="empty">${T('No new applications')}</div>`
      : `<div class="blist">${d.new.map(([k, b]) => `<button class="brow" data-f="app" data-v="${esc(k)}"><span class="n">${appCell(k)}${d.cats[k] ? `<span class="nat"> · ${esc(d.cats[k])}</span>` : ''} <span class="pill warn">${T('new')}</span></span><span class="t">${fmtB(b)}</span><span class="p"></span><span class="bar2" style="width:${(100 * b / nmax).toFixed(1)}%"><i class="d" style="flex:1"></i></span></button>`).join('')}</div>`);
    wireFilters(document.getElementById('newBox'));
    section('appBox', async () => { const every = !!state.appListAll, t = await api('top', {dim:'app', limit:every ? 500 : 51}), tot2 = t.total || 1, max = tot(t.rows[0] || {}) || 1;
      // (2.3.0) more than 50 applications: the rest behind «Show all» instead of cut off without a word
      moreToggle('appMore', 'appListAll', every, t.rows.length > 50, T('Show top 50')); const rows = every ? t.rows : t.rows.slice(0, 50);      // a copy: api() answers are cached
      const hasU = rows.some(r => r.users);      // FortiGate names no users: no column of zeros
      return `<div class="tw"><table><thead><tr><th>${T('Application')}</th><th>${T('Category')}</th><th>${T('Share')}</th><th class="num">↓</th><th class="num">↑</th><th class="num">${T('Total')}</th><th class="num">%</th><th class="num">${T('Hosts')}</th>${hasU ? `<th class="num">${T('Users')}</th>` : ''}</tr></thead><tbody>
        ${rows.map(r => `<tr class="click" data-f="app" data-v="${esc(r.k)}"><td><button class="link" data-f="app" data-v="${esc(r.k)}">${appCell(r.k)}</button></td><td class="nat">${esc(d.cats[r.k] || '—')}</td>
          <td style="width:22%"><span class="bar2" style="width:${(100 * tot(r) / max).toFixed(1)}%;display:flex"><i class="u" style="width:${(100 * r.up / (tot(r) || 1)).toFixed(1)}%"></i><i class="d" style="flex:1"></i></span></td>
          <td class="num d mono">${fmtB(r.dn)}</td><td class="num u mono">${fmtB(r.up)}</td><td class="num mono">${fmtB(tot(r))}</td><td class="num mono">${pct(tot(r), tot2)}</td><td class="num mono">${fmtN(r.hosts || 0)}</td>${hasU ? `<td class="num mono">${fmtN(r.users || 0)}</td>` : ''}</tr>`).join('')}</tbody></table></div>`; });
  }).catch(e => fill('catBox', errBox(e)));
  api('top', {dim:'user_name', limit:10}).then(t => { const box = document.getElementById('userBox'); if (!box) return; box.classList.remove('loading');
    if (!t.rows.length) {           // FortiGate names no users: no empty panel — the new applications take the row
      fill('kUsers', '—'); const c = document.getElementById('kUsers'); if (c && c.nextElementSibling) c.nextElementSibling.textContent = T('The devices name no users');
      document.getElementById('userSec').hidden = true; const ns = document.getElementById('newSec'); if (ns) ns.classList.replace('s6', 's12'); return; }
    fill('kUsers', fmtN(t.count || 0));
    const max = tot(t.rows[0]) || 1;
    box.innerHTML = `<div class="blist">${t.rows.map(r => `<button class="brow" data-f="user" data-v="${esc(r.k)}"><span class="n">${esc(r.k)}<span class="nat"> · ${Tn(r.hosts || 0, '{n} host', '{n} hosts', {n: r.hosts || 0})}</span></span><span class="t">${fmtB(tot(r))}</span><span class="p">${pct(tot(r), t.total)}</span>
      <span class="bar2" style="width:${(100 * tot(r) / max).toFixed(1)}%"><i class="u" style="width:${(100 * r.up / (tot(r) || 1)).toFixed(1)}%"></i><i class="d" style="flex:1"></i></span></button>`).join('')}</div>`;
    wireFilters(box); }).catch(e => fill('userBox', errBox(e)));
}
function vApps(){
  const v = document.getElementById('view'), all = !!state.appsAll;
  v.innerHTML = `<div class="grid"><section class="glass panel s12">${ph('chart', T('Services over time'), T('the service comes from the destination ASN and port'))}<div class="chart" id="cApps"></div></section>
    <section class="glass panel s8">${ph('grid', T('Services'), T('click to filter by service'), '<button class="lnk" id="aMore"></button>')}<div id="aBox" class="loading"></div></section>
    <section class="glass panel s4">${ph('pie', T('Protocols'), T('L7 by port'))}<div id="pBox" class="loading"></div></section></div>`;
  api('series', {by:'service', top:7}).then(s => { const el = document.getElementById('cApps'); if (el) stackChart(el, s, k => k, k => addFilter('service', k)); }).catch(e => fill('cApps', errBox(e)));
  section('aBox', async () => { const t = await api('top', {dim:'service', limit:all ? 100 : 11}), rows = all ? t.rows : t.rows.slice(0, 10);
    moreToggle('aMore', 'appsAll', all, t.rows.length > 10);
    return `<div class="tw"><table><thead><tr><th>${T('Service')}</th><th>${T('Protocol')}</th><th class="num">↓</th><th class="num">↑</th><th class="num">${T('Total')}</th><th class="num">%</th><th class="num">${T('Hosts')}</th></tr></thead><tbody>
      ${rows.map(r => `<tr class="click" data-f="service" data-v="${esc(r.k)}"><td><button class="link" data-f="service" data-v="${esc(r.k)}">${svcBadge(r.k)}</button></td><td class="ipl">${esc(dv(r.l7))}</td><td class="num d mono">${fmtB(r.dn)}</td><td class="num u mono">${fmtB(r.up)}</td><td class="num mono"><b>${fmtB(tot(r))}</b></td><td class="num mono">${pct(tot(r), t.total)}</td><td class="num mono">${r.hosts}</td></tr>`).join('')}</tbody></table></div>`; });
  section('pBox', async () => { const t = await api('top', {dim:'l7', limit:10});
    setTimeout(() => { const el = document.getElementById('cL7'); if (el) donut(el, t.rows.slice(0, 8), k => PAL[t.rows.findIndex(r => r.k === k) % PAL.length], [String(t.rows.length), T('protocols')]); });
    return `<div class="chart" id="cL7" style="height:220px"></div><div class="dl">${t.rows.slice(0, 8).map((r, i) => `<i class="idot" style="background:${PAL[i % PAL.length]}"></i><button class="link" data-f="l7" data-v="${esc(r.k)}">${esc(dv(r.k))}</button><span class="p">${pct(tot(r), t.total)}</span><span class="t">${fmtB(tot(r))}</span>`).join('')}</div>`; });
}
// devices without a location: the map draws no lines from them — say so and where to set it
const noSite = () => { const n = META.devices.filter(d => d.lat == null || d.lon == null).map(d => d.name || d.ip);
  return n.length ? `<p class="note warn">${T('No lines from devices without a location — set City and Country (or Latitude and Longitude) in Settings → Devices')}: ${esc(n.join(', '))}</p>` : ''; };
// the countries as bars (Geolocation, and a panel of the Overview since 2.11.0)
// (2.12.5, forum #98) the «Local / unknown» row filters too: country:unknown = the records with no country
const ccList = t => { const max = t.rows.length ? tot(t.rows[0]) : 1;
  return `<div class="blist">${t.rows.map(r => `<button class="brow" data-f="country" data-v="${esc(r.k || 'unknown')}"><span class="n"><span class="tag mono">${esc(r.k || '—')}</span>&nbsp; ${esc(r.k ? ccName(r.k) : T('Local / unknown'))}</span><span class="t">${fmtB(tot(r))}</span><span class="p">${pct(tot(r), t.total)}</span>
      <span class="bar2" style="width:${(100 * tot(r) / max).toFixed(1)}%"><i class="u" style="width:${(100 * r.up / (tot(r) || 1)).toFixed(1)}%"></i><i class="d" style="flex:1"></i></span></button>`).join('')}</div>`; };
function vGeo(){
  const v = document.getElementById('view');
  v.innerHTML = `<div class="grid"><section class="glass panel s8">${ph('globe', T('Connection map'), T('destination GeoIP · a line appears when a new flow arrives · colour = direction'),
      `<span class="legend"><span><i class="bar" style="background:${C.down}"></i>${T('download')}</span><span><i class="bar" style="background:${C.up}"></i>${T('upload')}</span><span><i style="background:${C.int}"></i>${T('sites')}</span><span><i style="background:${C.ext}"></i>${T('destinations')}</span></span>`)}<div class="chart map" id="cMap"></div>${noSite()}</section>
    <section class="glass panel s4">${ph('pulse', T('Live connections'), T('new flows with geolocation'))}<div class="ticker" id="ticker"><div class="empty">${T('Waiting for new records (exporters send about once a minute)…')}</div></div></section>
    <section class="glass panel s4">${ph('globe', T('Countries'), T('by destination address'))}<div id="ccBox" class="loading"></div></section>
    <section class="glass panel s8">${ph('nodes', T('Autonomous systems'), T('who actually serves the traffic'))}<div id="asBox" class="loading"></div></section></div>`;
  const tk = document.getElementById('ticker');
  let geoUpd = null;      // (2.12.1, #16) the map's own update: the aggregate lines and places change, the live arcs go on
  api('geo').then(g => { const el = document.getElementById('cMap'); if (!el) return; geoUpd = flatMap(el, g, r => {
    if (tk.querySelector('.empty')) tk.innerHTML = '';
    const up = r.dir === 'up', site = siteCity(r.exporter), place = r.city || ccName(r.country);
    const d = document.createElement('div'); d.className = 'tick';
    d.innerHTML = `<span class="mono" style="color:var(--ink3)">${hms(r.t)}</span><span class="mid"><span class="ipl"><b class="${up ? 'u' : 'd'}">${up ? '↑' : '↓'}</b> ${esc(up ? site : place)} → ${esc(up ? place : site)}</span><span class="nat ipl">${esc(r.name || r.int_ip)} ${up ? '→' : '←'} ${esc(r.ext_ip)}:${r.ext_port} · ${esc(r.service)}</span></span><span class="mono">${fmtB(r.bytes)}</span>`;
    tk.prepend(d); while (tk.children.length > 14) tk.lastChild.remove(); }); }).catch(e => fill('cMap', errBox(e)));
  const geoParts = () => {
    section('ccBox', async () => ccList(await api('top', {dim:'country', limit:20})));
    section('asBox', async () => { const t = await api('top', {dim:'asn', limit:25});
      return `<div class="tw"><table><thead><tr><th>ASN</th><th>${T('Country')}</th><th class="num">↓</th><th class="num">↑</th><th class="num">${T('Total')}</th><th class="num">%</th></tr></thead><tbody>
        ${t.rows.map(r => `<tr><td>${r.k !== '0' ? `<button class="link" data-f="asn" data-v="${esc(r.k)}">AS${esc(r.k)} ${esc(r.as_org)}</button>` : T('local addresses')}</td><td><span class="tag mono">${asCountries(r) || '—'}</span></td><td class="num d mono">${fmtB(r.dn)}</td><td class="num u mono">${fmtB(r.up)}</td><td class="num mono"><b>${fmtB(tot(r))}</b></td><td class="num mono">${pct(tot(r), t.total)}</td></tr>`).join('')}</tbody></table></div>`; });
  };
  geoParts();
  pageEvery(() => { api('geo').then(g => { if (geoUpd) geoUpd(g); }).catch(() => {}); geoParts(); });
}
// detections and anomalies: name, what triggers it, its thresholds (keys as in detect.KINDS)
const EV_KINDS = () => ({
  port_scan:[T('Port scan'), T('one outside address calls many ports of ours, several of our management services, or one port on many of our addresses — within 10 min'),
    {ports:T('ports'), services:T('services'), hosts:T('addresses')}],
  brute_force:[T('Password guessing'), T('one address opens many sessions to a sensitive service (SSH, RDP, management) within 10 min'), {sessions:T('sessions / 10 min')}],
  probes:[T('Probes of management services'), T('one summary a day per sensitive service: how many outside addresses called it'), {}],
  heavy_client:[T('Aggressive client'), T('one address opens very many sessions to a public service (web) within 10 min'), {sessions:T('sessions / 10 min')}],
  ddos:[T('DDoS / flood'), T('minutes far above the usual peak (99th percentile of the week) and above a floor: new sessions to a service, inbound traffic, UDP reflection'),
    {factor:T('× usual peak'), min_sessions:T('sessions/min at least'), min_mbps:T('Mbit/s at least'), refl_mbps:T('reflection, Mbit/s'), minutes:T('minutes of 10')}],
  inside_scan:[T('Inside host scans the internet'), T('a host of ours calls many addresses on one port, or many ports of one address, mostly without answer — a sign of malware'),
    {hosts:T('addresses'), hosts_busy:T('on web / DNS / NTP'), ports:T('ports')}],
  lateral_scan:[T('Scan inside the network'), T('a host calls many hosts or ports of the local network without answer'), {hosts:T('hosts'), ports:T('ports')}],
  link_load:[T('Link near capacity'), T('an interface stays above this share of its capacity — your figures in Settings → Devices → Interfaces, else its speed — in every 5 minutes of the span, incoming or outgoing'),
    {pct:T('% of capacity'), span:T('minutes')}],
  db_recovered:[T('Database recovered after an unclean stop'), T('after a power cut or a hard reset the database set aside the parts that had not reached the disk and started by itself: when, what is missing, what was summed again'), {}],
  malware_contact:[T('Contact with malware infrastructure'), T('a host of ours opens a connection to a botnet controller or a malware host (abuse.ch lists)'), {}],
  listed_contact:[T('Contact with a listed address'), T('a host of ours opens a connection to an address on another enabled reputation list'), {}],
  listed_inbound:[T('Listed addresses calling us'), T('one summary a day: how many listed addresses called our services, by list'), {}],
  sustained_upload:[T('Sustained upload'), T('more than 5 Mbit/s to one address for 45 min out of 3 h'), {}],
  burst:[T('Traffic burst'), T('5 minutes ×8 above the host’s daily median'), {}],
  new_country:[T('New destination'), T('a host contacts a country for the first time this week'), {}],
  custom:[T('Your own rules'), T('the rules you write below («Your own rules»): this switch turns them all on or off, each has its own priority'), {}],
  site_silent:[T('Site went silent'), T('every device of a site you made has sent no flows for this long (a site link down, or the export of all its devices off); not while no device at all sends'), {silent_min:T('minutes')}],
  site_quiet:[T('Site went quiet'), T('nothing reached a site by networks for the minutes set in its dialog (a tunnel or the link to it down); only the sites that asked for it'), {}],      // (2.14.0) its minutes are set per site
});
const SEV = () => ({crit:T('critical'), warn:T('warning'), info:T('info')});
// stored times are UTC 'YYYY-MM-DD hh:mm:ss': local time, with the day when not today
function evTime(s, withDay = false){
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d/.test(String(s))) return String(s);
  const d = new Date(String(s).replace(' ', 'T') + 'Z'), today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString(LOC, today && !withDay ? {hour:'2-digit', minute:'2-digit'} : {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'});
}
// a stored event's span: the day once when both ends are on it
function evRange(a, b){
  const d = s => new Date(String(s).replace(' ', 'T') + 'Z');
  if (!/^\d{4}-/.test(String(a))) return `${evTime(a)} – ${evTime(b)}`;
  // (2.13.0, forum #134) over midnight both ends carry their day: «29 Nov, 03:00 – 02:40» read as ending before it began
  if (d(a).toDateString() !== d(b).toDateString()) return `${evTime(a, true)} – ${evTime(b, true)}`;
  return `${evTime(a)} – ${d(b).toLocaleTimeString(LOC, {hour:'2-digit', minute:'2-digit'})}`;
}
// the filter an event's button sets: the server names it for stored events (an outside attacker is an outside
// address), the anomalies computed from flows are about an inside host or a device
// an exclusion rule as people read it: "↑ 10.0.0.5 → 203.0.113.7:443", "↓ any → 10.0.0.9:8443"
const exText = r => `${({up:'↑', down:'↓'})[r.dir] || '⇅'} ${r.src || T('any')} → ${r.dst ? (r.dst.includes(':') && !r.dst.includes('/') && r.port ? `[${r.dst}]` : r.dst) : T('any')}${r.port ? ':' + r.port : ''}`;
// the rule the Exclude button of an event proposes: this source -> this target:port, in the event's direction
const UPLOAD_KINDS = ['sustained_upload', 'inside_scan', 'lateral_scan', 'malware_contact', 'listed_contact', 'new_country', 'burst'];
const exOf = x => (x.src || x.ip) && (x.dst || x.port) ? {dir:UPLOAD_KINDS.includes(x.kind) ? 'up' : 'down', src:x.src || x.ip, dst:x.dst || '', port:x.port || 0} : null;
const evFilter = x => x.fk && x.fv ? [x.fk, x.fv] : x.ip ? ['ip', x.ip] : x.device ? ['device', x.device] : null;
// (1.17.0) one colour per kind, the same on the page and in the PDF reports (reports.EV_COLORS); the collector's
// health, the license and the reports share the grey
const EV_COLOR = {port_scan:'#FF9F43', brute_force:'#FF5C7A', probes:'#6E9BFF', heavy_client:'#FFD166', ddos:'#E8384F', inside_scan:'#C77DFF',
  lateral_scan:'#8B5CFF', link_load:'#27D3F5', malware_contact:'#FF4FA0', listed_contact:'#F7A1C4', listed_inbound:'#2F7BFF',
  sustained_upload:'#2EE59D', burst:'#3FC8B4', new_country:'#A3E635', custom:'#F5C451', site_silent:'#FF7A45', site_quiet:'#B48CFF'};
const evColor = k => EV_COLOR[k] || C.other;
const cap1 = s => String(s).charAt(0).toUpperCase() + String(s).slice(1);
// one event as a card: what happened, priority, when, and its buttons (Filter / Exclude / Ignore)
// (2.9.1) a click on an event opens it: the whole text (the list cuts it at two lines), the device, both ends, where the
// outside end is, when it was seen, and «Show the flows» = Flows with the event's filter, device and time (forum #54)
function evMore(x){
  const row = (k, v) => v ? `<span class="k">${k}</span><span class="v">${v}</span>` : '';
  const end = (ip, port) => ip ? esc(ip.includes(':') && port ? `[${ip}]:${port}` : port ? `${ip}:${port}` : ip) : '';
  const t0 = x.stored ? evSec(x.first) : null, t1 = x.stored ? evSec(x.last) : null, f = evFilter(x);
  const go = t0 && t1 && f ? JSON.stringify({f:[{k:f[0], v:f[1]}, ...(x.exporter ? [{k:'device', v:x.exporter}] : [])], t0:t0 - 300, t1:t1 + 600}) : '';
  const where = [x.country, x.org, x.asn ? 'AS' + x.asn : ''].filter(Boolean).map(esc).join(' · ');
  const seen = x.stored ? esc(evRange(x.first, x.last)) + (x.hits > 1 && x.kind !== 'site_silent' ? ` <span class="nat">${Tn(x.hits, 'in {n} ten-minute window', 'in {n} ten-minute windows')}</span>` : '') : '';
  return `<div class="evdet">${row(T('Device'), x.exporter ? esc(devName(x.exporter)) + (devName(x.exporter) !== x.exporter ? ` <span class="nat mono">${esc(x.exporter)}</span>` : '') : '')}
    ${x.rule ? row(T('Rule'), `<span class="mono">${esc(cuFilterText(x.rule.filters) || T('all traffic'))}</span>`) : ''}${row(T('From'), end(x.src, x.dst ? 0 : x.port))}${row(T('To'), end(x.dst, x.port))}${row(T('Outside end'), where)}${row(T('Seen'), seen)}
    ${go ? `<span class="k"></span><span class="v"><button class="btn" type="button" data-evflows="${esc(go)}">${T('Show the flows')}</button></span>` : ''}</div>`;
}
const evSec = s => /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(String(s)) ? Math.floor(new Date(String(s).replace(' ', 'T') + 'Z') / 1000) : null;
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('[data-evflows]');
  if (b) { e.stopPropagation(); const g = JSON.parse(b.dataset.evflows); state.filters = []; g.f.forEach(x => putFilter(x)); state.view = 'flows'; setPeriod(g.t0, g.t1); return; }
  const o = e.target.closest && e.target.closest('[data-evopen]');
  if (o && !e.target.closest('button, a, input, select') && !String(getSelection())) o.closest('.alert').classList.toggle('open');
});
// (2.13.0, forum #142) a stored event can be acknowledged by any user: hidden from the lists until «Show acknowledged»,
// where it says who and when, with Undo
const evAckBtn = x => !x.eid ? '' : x.ack
  ? `<span class="ackd" title="${esc(T('Acknowledged by {u}, {t}', {u:x.ack.by, t:evTime(x.ack.at, true)}))}">✓ ${esc(x.ack.by)}</span><button class="btn" data-ackundo="${esc(x.eid)}">${T('Undo')}</button>`
  : `<button class="btn" data-ack="${esc(x.eid)}" title="${T('Mark it seen: it leaves the lists (Show acknowledged brings it back)')}">${T('Acknowledge')}</button>`;
// the bar over a list: show the acknowledged ones or not, acknowledge every event shown (all pages, the same choice)
function evAckBar(res, again){
  const n = res.acked || 0, any = (res.alerts || []).some(a => a.eid && !a.ack);
  return `<span class="evackbar">${n || state.evAcked ? `<label class="chk"><input type="checkbox" data-ackshow ${state.evAcked ? 'checked' : ''}> ${T('Show acknowledged ({n})', {n:fmtN(n)})}</label>` : ''}${any ? `<button class="btn" data-ackall>${T('Acknowledge all')}</button>` : ''}</span>`;
}
function wireAckBar(root, res, again){
  const sh = root.querySelector('[data-ackshow]'); if (sh) sh.onchange = () => { state.evAcked = sh.checked; state.evPage = 0; again(); };
  const all = root.querySelector('[data-ackall]'); if (all) all.onclick = async () => {
    const n = (res.matched ?? res.alerts.length) - (state.evAcked ? res.acked || 0 : 0);
    if (!confirm(T('Acknowledge all {n} events of this list (every page, the same period, filters and choice)? They leave the lists; Show acknowledged brings them back.', {n:fmtN(Math.max(n, 1))}))) return;
    all.disabled = true;
    const q = {...periodParams(), f:JSON.stringify(state.filters), ...evQuery(state.evQ && state.view === 'events' ? {q:state.evQ} : {})};
    try { await apiPost('events/ack', {query:q}); again(); } catch (e) { all.disabled = false; alert(e.message); } };
}
function evRow(x, sevs){
  return `<div class="alert ${x.sev}"><span class="sev">${x.sev === 'info' ? 'i' : '!'}</span><div class="body" data-evopen title="${T('Details')}"><b>${esc(x.title)}</b> <span class="evkind" style="--c:${evColor(x.kind)}"></span>${x.site ? `<button class="evsite" data-f="site" data-v="${esc(x.site)}" title="${esc(T('Show only the events of {s}', {s:x.site}))}">${icon(SITE_ICON, 12)}${esc(x.site)}</button>` : ''}<p>${esc(x.text)}</p>${evMore(x)}</div>
      <div class="meta"><span class="pill ${x.sev}">${sevs[x.sev] || x.sev}</span><span class="mono">${x.stored && x.first !== x.last ? esc(evRange(x.first, x.last)) : esc(evTime(x.when))}</span>
        <span class="acts">${evAckBtn(x)}${evFilter(x) ? `<button class="btn" data-f="${evFilter(x)[0]}" data-v="${esc(evFilter(x)[1])}" title="${esc(`${FILTER_LABEL[evFilter(x)[0]] || evFilter(x)[0]}: ${evFilter(x)[1]}`)}">${T('Filter')}</button>` : ''}${exOf(x) && isAdmin() ? `<button class="btn" data-exc="${esc(JSON.stringify(exOf(x)))}" title="${esc(T('Do not show events of this connection in this direction') + ': ' + exText(exOf(x)))}">${T('Exclude')}</button>` : ''}${x.stored && x.src && isAdmin() ? `<button class="btn" data-ign="${esc(x.src)}" title="${T('Do not record or show events of this address')}">${T('Ignore')}</button>` : ''}</span></div></div>`;
}
// the Exclude / Ignore buttons of a list; `again` shows the page anew after a change
function wireEvActs(root, again){
  root.querySelectorAll('[data-ack], [data-ackundo]').forEach(b => b.onclick = async e => { e.stopPropagation(); b.disabled = true;
    try { await apiPost('events/ack', {ids:[b.dataset.ack || b.dataset.ackundo], undo:!!b.dataset.ackundo}); again(); } catch (err) { b.disabled = false; alert(err.message); } });
  root.querySelectorAll('[data-exc]').forEach(b => b.onclick = async () => { const r = JSON.parse(b.dataset.exc);
    if (!confirm(T('Exclude {rule}? Such events will no longer be shown or notified. You can change it in Settings → Events.', {rule: exText(r)}))) return;
    try { await apiPost('events/exclude', r); again(); } catch (e) { alert(e.message); } });
  root.querySelectorAll('[data-ign]').forEach(b => b.onclick = async () => {
    if (!confirm(T('Ignore {addr}? Its events will no longer be recorded or shown. You can undo it in Settings → Events.', {addr: b.dataset.ign}))) return;
    try { await apiPost('events/ignore', {value:b.dataset.ign}); again(); } catch (e) { alert(e.message); } });
}
// the page's own choice of priority / kind (not a filter of the other pages): what the list and «All events» show
const evQuery = (extra = {}) => ({tz:capTz(), ...(state.evAcked ? {acked:1} : {}), ...(state.evSev && state.evSev !== 'all' ? {sev:state.evSev} : {}), ...(state.evKind ? {kind:state.evKind} : {}), ...extra});
const evSkip = res => { const skip = (res.unfiltered || []).map(k => FILTER_LABEL[k] || k); return skip.length ? `<p class="note evskip">${T('Not applied to events')}: ${esc(skip.join(', '))}</p>` : ''; };
const evCut = res => res.stats.truncated ? T('The period has more events than are read at once ({n}): the oldest are left out — choose a shorter period.', {n:fmtN(res.stats.total)}) : '';
// (1.17.0) Events: visual first — cards, how the number changes over time by kind, the share of each kind; then the
// newest 30 and «All events» for the rest. A period that ends now refreshes every minute.
function vThreats(){
  const v = document.getElementById('view'), sevs = SEV(), kinds = EV_KINDS();
  v.innerHTML = `<div class="grid">
    <section class="glass panel s12 caphead">${ph('shield', T('Events and anomalies'), T('in the chosen period and filters · scans, password guessing and floods are checked every 10 minutes'), `<button class="btn" id="evAllTop">${T('All events')} →</button>`, true)}</section>
    <div id="evKpi" style="display:contents"></div>
    <section class="glass panel s8 evfill">${ph('chart', T('Events over time'), `<span id="evChartSub">${T('how many began, by kind · click a kind to show only it')}</span>`)}<div id="evChart" class="loading" data-wait="bars" style="height:320px"></div><p class="note" id="evChartNote" hidden></p></section>
    <section class="glass panel s4">${ph('pie', T('By kind'), `<span id="evPieSub">${T('of the events in the period')}</span>`)}<div id="evPie" class="loading"></div></section>
    <section class="glass panel s12">${ph('users', T('By host'), `<span id="evLaneSub">${T('when each host\'s events ran')}</span>`, seg('evLaneN', [['10', T('Top 10')], ['50', T('Top 50')], ['0', T('All')]], String(state.evLanes ?? 10)))}<div id="evLanes" class="loading" data-wait="bars" style="height:300px"></div><p class="note" id="evLaneNote" hidden></p></section>
    <section class="glass panel s8">${ph('list', T('Latest events'), `<span id="evListSub">${T('the newest 30')}</span>`, '<span id="evAckBox"></span>')}<div id="alBox" class="loading"></div></section>
    <section class="glass panel s4">${ph('search', T('What is watched'), '', isAdmin() ? `<button class="btn" id="evCfg">${T('Configure')}</button>` : '')}<div id="watchBox" class="loading"></div></section></div>`;
  if (isAdmin()) document.getElementById('evCfg').onclick = () => { state.view = 'settings'; state.setTab = 'events'; render(); };
  document.getElementById('evAllTop').onclick = () => { state.view = 'events'; state.evPage = 0; render(); };
  const seq = renderSeq, done = (id, html) => { const el = fill(id, html); if (el) el.classList.remove('loading'); return el; };
  let chart = null, pie = null, lane = null, first = true;
  wireSeg('evLaneN', v => { state.evLanes = +v; document.querySelectorAll('#evLaneN button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === v))); reload(); });
  // (1.16.1) the kind under the pointer is brought forward after a short pause and the others fade over 0.3 s — the
  // built-in focus of ECharts darkened the whole chart at once on every segment the pointer crossed
  // (ECharts does not animate a changed opacity, so the fade is stepped here, frame by frame)
  let curOrder = [], hoverK = '', hoverT = 0, fadeF = 0, shown = {};
  const evOp = k => !hoverK || hoverK === k ? 1 : .35;
  const fade = () => { cancelAnimationFrame(fadeF); if (!chart || chart.isDisposed()) return;
    const from = {...shown}, t0 = performance.now(), D = REDUCED.matches ? 0 : 300;
    const step = now => { if (chart.isDisposed()) return; const u = D ? Math.min(1, (now - t0) / D) : 1, e = 1 - Math.pow(1 - u, 3);
      chart.setOption({series:curOrder.map(([id]) => { const a = from[id] ?? 1, v = a + (evOp(id) - a) * e; shown[id] = v; return {id, itemStyle:{opacity:v}}; })}, {lazyUpdate:false, silent:true});
      if (u < 1) fadeF = requestAnimationFrame(step); };
    fadeF = requestAnimationFrame(step); };
  const focusTo = k => { clearTimeout(hoverT); hoverT = setTimeout(() => { if (hoverK === k) return; hoverK = k; fade(); }, k ? 140 : 240); };
  onCleanup(() => { clearTimeout(hoverT); cancelAnimationFrame(fadeF); });
  const draw = res => {
    const st = res.stats, all = st.total, cur = state.evSev || 'all';
    let kind = state.evKind && st.kinds[state.evKind] ? state.evKind : '';
    if (first) { first = false; const W = document.getElementById('watchBox');
      if (W) { W.classList.remove('loading'); W.innerHTML = `<div class="watch">${Object.entries(kinds).map(([k, [name, desc]]) => { const c = (res.watch || {})[k] || {};
        return `<div class="${c.on === false ? 'off' : ''}"><b><i class="evkind" style="--c:${evColor(k)}"></i>${name}</b><span class="pill ${c.on === false ? '' : c.sev}">${c.on === false ? T('off') : sevs[c.sev] || ''}</span><p>${desc}</p></div>`; }).join('')}
        <div><b>${T('Export and collector health')}</b><span class="pill warn">${sevs.warn}</span><p>${T('lost packets, a collector falling behind, the edition limit, the license')}</p></div></div>`; } }
    // the cards: all, then each priority — a card is also the priority switch of the list
    const order = Object.entries(st.kinds).sort((a, b) => b[1].n - a[1].n), most = order[0];
    const kc = (k, ic, label, val, sub, col) => `<button class="glass panel kcard s3 evcard${cur === k ? ' on' : ''}" data-sev="${k}" aria-pressed="${cur === k}" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO[ic] || ic, 22)}</span><span class="k">${label}</span><span class="v"${col ? ` style="color:${col}"` : ''}>${val}</span><span class="nat" style="grid-column:2">${sub}</span></button>`;
    fill('evKpi', kc('all', 'shield', T('Events'), fmtN(all), all ? (most ? T('most often: {kind}', {kind:esc(most[1].title)}) : '') : T('No events — all quiet'), all ? '' : 'var(--ok)')
      + kc('crit', 'pulse', cap1(sevs.crit), fmtN(st.sev.crit || 0), T('need attention now'), st.sev.crit ? 'var(--crit)' : 'var(--ink3)')
      + kc('warn', 'search', cap1(sevs.warn), fmtN(st.sev.warn || 0), T('worth a look'), st.sev.warn ? 'var(--warn)' : 'var(--ink3)')
      + kc('info', 'list', cap1(sevs.info), fmtN(st.sev.info || 0), T('for the record'), st.sev.info ? 'var(--down)' : 'var(--ink3)'));
    document.querySelectorAll('#evKpi [data-sev]').forEach(b => b.onclick = () => { state.evSev = b.dataset.sev; reload(); });
    // over time: stacked bars of the events that began in each step, a colour per kind
    const s = st.series, ts = []; for (let t = s.from; t < s.to; t += s.step) ts.push(t);
    const m = new Map(s.rows.map(r => [r[0] + ':' + r[1], r[2]]));
    const cel = document.getElementById('evChart'); cel.classList.remove('loading');
    if (!chart) { chart = mkChart(cel); zoomable(chart);
      chart.on('click', p => { if (p.seriesId) setTimeout(() => { state.evKind = state.evKind === p.seriesId ? '' : p.seriesId; reload(); }); });
      chart.on('mouseover', p => { if (p.componentType === 'series') focusTo(p.seriesId); });
      chart.on('mouseout', p => { if (p.componentType === 'series') focusTo(''); });
      chart.on('globalout', () => focusTo(''));
      chart.on('legendselectchanged', p => { chart.dispatchAction({type:'legendSelect', name:p.name}); const k = curOrder.find(o => o[1].title === p.name);
        if (k) setTimeout(() => { state.evKind = state.evKind === k[0] ? '' : k[0]; reload(); }); }); }
    const stepTxt = s.step >= 86400 ? T('a day') : s.step >= 3600 ? Tn(s.step / 3600, '{n} hour', '{n} hours') : Tn(s.step / 60, '{n} minute', '{n} minutes');
    // (1.16.1) the chosen priority and kind apply to the chart too: a priority keeps the kinds that have it (a kind has
    // one priority, set in Settings → Events), a kind only its own bars; the ring offers the kinds of the priority
    const pri = cur === 'all' ? order : order.filter(([, o]) => o.sev === cur), priN = pri.reduce((a, [, o]) => a + o.n, 0);
    if (kind && !pri.some(([k]) => k === kind)) { kind = ''; state.evKind = ''; }
    const vis = kind ? pri.filter(([k]) => k === kind) : pri, chosen = kind ? st.kinds[kind].title : cur !== 'all' ? cap1(sevs[cur]) : '';
    curOrder = vis; cancelAnimationFrame(fadeF); hoverK = ''; shown = Object.fromEntries(vis.map(([k]) => [k, 1]));
    chart.setOption({animation:!REDUCED.matches, animationDuration:450, animationEasing:'cubicOut', animationDurationUpdate:320, animationEasingUpdate:'cubicOut',
      grid:{left:30, right:10, top:36, bottom:4, containLabel:true},     // room for the first time label (date + time)
      legend:{top:0, left:0, type:'scroll', icon:'roundRect', itemWidth:10, itemHeight:10, textStyle:{color:C.ink2, fontFamily:'Manrope'}, pageTextStyle:{color:C.ink2}, pageIconColor:C.ink2},
      tooltip:{...tipBase(), trigger:'axis', axisPointer:{type:'shadow', shadowStyle:{color:'rgba(120,160,255,.07)'}}, order:'valueDesc', transitionDuration:.25,
        formatter:ps => { const n = ps.reduce((a, p) => a + (p.value[1] || 0), 0); if (!n) return '';      // an empty step: no box
          const t0 = ps[0].value[0] / 1000 - s.step / 2, lbl = s.step >= 86400 ? new Date(t0 * 1000).toLocaleDateString(LOC, {day:'numeric', month:'short'}) : `${s.to - s.from > 86400 ? dmy(t0) + ' ' : ''}${hhmm(t0)} – ${hhmm(t0 + s.step)}`;
          return `${esc(lbl)} · <b>${Tn(n, '{n} event', '{n} events')}</b><br>` + ps.filter(p => p.value[1]).map(p => `${p.marker}${esc(p.seriesName)} <b>${p.value[1]}</b>`).join('<br>'); }},
      xAxis:{...axisX(ts), min:s.from * 1000, max:(ts.length ? ts[ts.length - 1] + s.step : s.to) * 1000},
      yAxis:{...axisY(v => fmtN(v)), minInterval:1},
      graphic:[{id:'evNone', type:'text', left:'center', top:'middle', silent:true, style:{text:all && !priN ? T('No events of this priority') : '', fill:C.ink3, font:'13px Manrope'}}],
      series:vis.map(([k, o]) => ({id:k, name:o.title, type:'bar', stack:'e', barMaxWidth:26, barCategoryGap:'22%', itemStyle:{color:evColor(k), opacity:evOp(k), borderRadius:0},
        emphasis:{focus:'none', itemStyle:{shadowBlur:14, shadowColor:evColor(k)}}, data:ts.map(t => [(t + s.step / 2) * 1000, m.get(t + ':' + k) || 0])}))},
      {replaceMerge:['series']});        // a refresh moves the bars to their new heights instead of drawing them anew
    fill('evChartSub', `${T('how many began, by kind · one bar = {step} · click a kind to show only it', {step:stepTxt})}${chosen ? ` · <b class="evwhat">${esc(chosen)}</b>` : ''}`);
    const cn = document.getElementById('evChartNote'), cnt = [st.before ? Tn(st.before, '{n} event began before the period and is not drawn here.', '{n} events began before the period and are not drawn here.') : '', evCut(res)].filter(Boolean);
    cn.hidden = !cnt.length; cn.innerHTML = cnt.join(' ');
    // the share of each kind
    const pel = document.getElementById('evPie'); pel.classList.remove('loading');
    fill('evPieSub', T('of the events in the period') + (chosen && !kind ? ` · <b class="evwhat">${esc(chosen)}</b>` : ''));
    if (!priN) { if (pie && !pie.isDisposed()) pie.dispose(); pie = null; pel.innerHTML = `<div class="empty evnone">${all ? T('No events of this priority') : state.filters.length ? T('No events for these filters in this period') : T('No events — all quiet')}</div>`; }
    else {
      if (!pie || !pel.querySelector('.evpie')) { pel.innerHTML = `<div class="chart evpie" style="height:230px"></div><div class="dl evleg"></div>`; pie = mkChart(pel.querySelector('.evpie'));
        pie.on('click', p => setTimeout(() => { state.evKind = state.evKind === p.data.id ? '' : p.data.id; reload(); })); }
      pie.setOption({animation:false, tooltip:{...tipBase(), formatter:p => `${esc(p.name)}<br><b>${Tn(p.value, '{n} event', '{n} events')}</b> · ${p.percent}%`},
        title:{text:fmtN(kind ? st.kinds[kind].n : priN), subtext:chosen || T('events'), left:'center', top:'38%', textStyle:{color:C.ink, fontFamily:'JetBrains Mono', fontSize:18, fontWeight:700}, subtextStyle:{color:C.ink2, fontFamily:'Manrope', fontSize:11.5, width:120, overflow:'truncate'}},
        series:[{type:'pie', radius:['64%', '86%'], padAngle:2, itemStyle:{borderRadius:5}, label:{show:false}, emphasis:{scale:true, scaleSize:4},
          data:pri.map(([k, o]) => ({id:k, name:o.title, value:o.n, itemStyle:{color:evColor(k), opacity:kind && kind !== k ? .25 : 1, shadowBlur:12, shadowColor:evColor(k)}}))}]}, {notMerge:true});
      pel.querySelector('.evleg').innerHTML = pri.map(([k, o]) => `<i class="idot" style="background:${evColor(k)}"></i><button class="link${kind === k ? ' on' : ''}" data-kind="${k}">${esc(o.title)}</button><span class="p">${pct(o.n, priN)}</span><span class="t">${fmtN(o.n)}</span>`).join('');
      pel.querySelectorAll('[data-kind]').forEach(b => b.onclick = () => { state.evKind = state.evKind === b.dataset.kind ? '' : b.dataset.kind; reload(); });
    }
    // (2.8.0, GitHub #9) by host: when each host's events ran — a lane per host (its name, else the address; outside
    // ones with their country), a bar per stretch of one kind in its colour; the chosen priority and kind apply;
    // Top 10 / 50 / All; a click on a host or a bar filters every page to that host
    const L = res.lanes, lel = document.getElementById('evLanes');
    if (L && lel) { lel.classList.remove('loading', 'wshow'); delete lel.dataset.w;
      const rows = L.rows, n = rows.length, by = Object.fromEntries(rows.map(h => [h.ip, h]));
      fill('evLaneSub', `${T('when each host\'s events ran · by kind · click a host to show only it')}${chosen ? ` · <b class="evwhat">${esc(chosen)}</b>` : ''}`);
      const ln = document.getElementById('evLaneNote'); ln.hidden = L.hosts <= n;
      ln.textContent = L.hosts > n ? T('The {n} hosts with the most events of {all}.', {n:fmtN(n), all:fmtN(L.hosts)}) : '';
      if (!n) { if (lane && !lane.isDisposed()) lane.dispose(); lane = null; lel.style.height = '';
        lel.innerHTML = `<div class="empty evnone">${all ? T('No host events of this priority or kind') : T('No events — all quiet')}</div>`; }
      else {
        const H = Math.max(150, n * 28 + 52);
        if (!lane || !lel.querySelector('.evlanes')) { lel.innerHTML = '<div class="chart evlanes" style="height:100%"></div>'; lane = mkChart(lel.firstChild); zoomable(lane);
          lane.on('click', p => { const ip = p.componentType === 'yAxis' ? p.value : p.data && p.data.ip; const h = ip && lane._by[ip];
            if (h) setTimeout(() => addFilter(h.inside ? 'ip' : 'dst', h.ip, false)); }); }
        lane._by = by; lel.style.height = H + 'px'; lane.resize();
        const cut = t => t.length > 26 ? t.slice(0, 25) + '…' : t, when = t => `${L.to - L.from > 86400 ? dmy(t) + ' ' : ''}${hhmm(t)}`;
        const data = rows.flatMap((h, i) => h.spans.map(([a, b, k, ne, hits]) => ({ip:h.ip, k, ne, hits, value:[i, a * 1000, b * 1000], itemStyle:{color:evColor(k)}})));
        // the label column measured here: ECharts' containLabel misjudged rich labels and cut a long name at the left edge
        const lw = Math.ceil(Math.max(...rows.map(h => (h.name ? cut(h.name).length : h.ip.length) * 7 + (!h.name && h.country ? 26 : 0)))) + 14;
        lane.setOption({animation:false, grid:{left:lw, right:16, top:8, bottom:24, containLabel:false},
          tooltip:{...tipBase(), trigger:'item', formatter:p => { const d = p.data, h = by[d.ip], k = st.kinds[d.k];
            return `<b>${esc(h.name || h.ip)}</b>${h.name ? ` <span style="color:${C.ink3}">${esc(h.ip)}</span>` : ''}${h.country ? ` · ${esc(h.country)}${h.org ? ' ' + esc(h.org) : ''}` : ''}<br>`
              + `${p.marker}${esc(k ? k.title : d.k)} · <b>${Tn(d.ne, '{n} event', '{n} events')}</b><br>`
              + `${esc(when(d.value[1] / 1000))}${d.value[2] > d.value[1] ? ' – ' + esc(when(d.value[2] / 1000)) : ''}`; }},
          xAxis:{...axisX(null), min:L.from * 1000, max:L.to * 1000},
          yAxis:{type:'category', inverse:true, data:rows.map(h => h.ip), triggerEvent:true, axisLine:{lineStyle:{color:C.hair}}, axisTick:{show:false},
            splitArea:{show:true, areaStyle:{color:['rgba(140,170,255,.035)', 'rgba(0,0,0,0)']}},
            axisLabel:{color:C.ink2, fontFamily:'JetBrains Mono', fontSize:11.5, formatter:ip => { const h = by[ip]; return h.name ? `{n|${cut(h.name)}}` : `{n|${ip}}${h.country ? `  {c|${h.country}}` : ''}`; },
              rich:{n:{color:C.ink, fontFamily:'JetBrains Mono', fontSize:11.5}, c:{color:C.ink3, fontFamily:'Manrope', fontSize:10.5}}}},
          series:[{type:'custom', encode:{x:[1, 2], y:0}, data,
            renderItem:(prm, api) => { const y = api.value(0), a = api.coord([api.value(1), y]), b = api.coord([api.value(2), y]), h = api.size([0, 1])[1] * .52;
              const w = Math.max(5, b[0] - a[0]), c = prm.coordSys;
              const r = echarts.graphic.clipRectByRect({x:a[0] - (w > b[0] - a[0] ? (w - (b[0] - a[0])) / 2 : 0), y:a[1] - h / 2, width:w, height:h}, {x:c.x, y:c.y, width:c.width, height:c.height});
              return r && {type:'rect', shape:{...r, r:3}, style:api.style(), emphasis:{style:{shadowBlur:10, shadowColor:api.visual('color')}}}; }}]}, {notMerge:true});
      }
    }
    // the newest events of the chosen priority / kind
    const what = [cur !== 'all' ? sevs[cur] : '', kind ? st.kinds[kind].title : ''].filter(Boolean);
    fill('evListSub', (res.matched > res.alerts.length ? T('the newest {n} of {all}', {n:res.alerts.length, all:fmtN(res.matched)}) : Tn(res.matched, '{n} event', '{n} events'))
      + (what.length ? ` · <span class="fchip evsel"><span>${esc(what.join(' · '))}</span><button id="evSelX" aria-label="${T('Show all')}" title="${T('Show all')}">×</button></span>` : ''));
    const x = document.getElementById('evSelX'); if (x) x.onclick = () => { state.evSev = 'all'; state.evKind = ''; reload(); };
    const box = done('alBox', evSkip(res) + (!all ? `<div class="empty">${state.filters.length ? T('No events for these filters in this period') : T('No events — all quiet')}</div>`
      : !res.alerts.length ? `<div class="empty">${T('No events of this priority')}</div>`
      : '<div class="alerts dense">' + res.alerts.map(e => evRow(e, sevs)).join('') + '</div>'
        + (res.matched > res.alerts.length ? `<div class="evmore"><button class="btn primary" id="evAll">${T('All events ({n})', {n:fmtN(res.matched)})} →</button></div>` : '')));
    const ab = fill('evAckBox', evAckBar(res)); if (ab) wireAckBar(ab, res, reload);
    if (box) { wireFilters(box); wireEvActs(box, reload); const b = document.getElementById('evAll'); if (b) b.onclick = () => { state.view = 'events'; state.evPage = 0; render(); }; }
  };
  const load = () => api('alerts', evQuery({limit:30, hosts:state.evLanes ?? 10}));
  const reload = () => load().then(r => { if (seq === renderSeq) draw(r); }).catch(e => fill('alBox', errBox(e)));
  load().then(r => { if (seq === renderSeq) draw(r); }).catch(e => { ['evChart', 'evPie', 'evLanes', 'alBox'].forEach(id => done(id, errBox(e))); });
  if (!isCustom()) every(60000, reload);
}
// (1.17.0) every event of the period, a page of 50 at a time: priority, kind, a text search; the newest first
const EV_PAGE = 50;
function vEvents(){
  const v = document.getElementById('view'), sevs = SEV(), cur = state.evSev || 'all';
  v.innerHTML = `<div class="grid"><section class="glass panel s12">${ph('list', T('All events'), T('in the chosen period and filters · the newest first'), `<button class="btn" id="evBack">← ${T('Events')}</button>`, true)}
    <div class="evbar"><div id="evSevBox"></div><select id="evKindSel" aria-label="${T('Kind')}"><option value="">${T('All kinds')}</option></select>
      <input id="evQ" type="search" placeholder="${T('Search: address, text …')}" value="${esc(state.evQ || '')}" autocomplete="off"><span class="note" id="evCount"></span><span id="evAckBox2"></span></div>
    <div id="evNote" hidden></div><div id="evList" class="loading"></div><div class="evpager" id="evPager"></div></section></div>`;
  document.getElementById('evBack').onclick = () => { state.view = 'threats'; render(); };
  const seq = renderSeq;
  const load = () => {
    const page = state.evPage || 0;
    return api('alerts', evQuery({limit:EV_PAGE, offset:page * EV_PAGE, ...(state.evQ ? {q:state.evQ} : {})})).then(res => { if (seq !== renderSeq) return;
      const st = res.stats, kinds = Object.entries(st.kinds).sort((a, b) => b[1].n - a[1].n);
      fill('evSevBox', seg('evSev', [['all', `${T('All')} <span class="mono">${st.total}</span>`], ...['crit', 'warn', 'info'].map(k => [k, `${cap1(sevs[k])} <span class="mono">${st.sev[k] || 0}</span>`])], cur));
      wireSeg('evSev', k => { state.evSev = k; state.evPage = 0; render(); });
      const ks = document.getElementById('evKindSel');
      ks.innerHTML = `<option value="">${T('All kinds')}</option>` + kinds.map(([k, o]) => `<option value="${k}">${esc(o.title)} (${o.n})</option>`).join('');
      ks.value = state.evKind && st.kinds[state.evKind] ? state.evKind : '';
      const nb = document.getElementById('evNote'), notes = evSkip(res) + (evCut(res) ? `<p class="note">${evCut(res)}</p>` : ''); nb.hidden = !notes; nb.innerHTML = notes;
      const n = res.matched, a = res.offset + 1, b = res.offset + res.alerts.length;
      fill('evCount', n ? T('{a}–{b} of {n}', {a, b, n:fmtN(n)}) : '');
      const box = fill('evList', n ? '<div class="alerts dense">' + res.alerts.map(e => evRow(e, sevs)).join('') + '</div>'
        : `<div class="empty">${st.total ? T('No events match') : state.filters.length ? T('No events for these filters in this period') : T('No events — all quiet')}</div>`);
      const ab = fill('evAckBox2', evAckBar(res)); if (ab) wireAckBar(ab, res, load);
      if (box) { box.classList.remove('loading'); wireFilters(box); wireEvActs(box, load); }
      const pages = Math.ceil(n / EV_PAGE);
      fill('evPager', pages > 1 ? `<button class="btn" data-p="${page - 1}" ${page ? '' : 'disabled'}>← ${T('Newer')}</button><span class="mono">${T('page {p} of {n}', {p:page + 1, n:pages})}</span><button class="btn" data-p="${page + 1}" ${page + 1 < pages ? '' : 'disabled'}>${T('Older')} →</button>` : '');
      document.querySelectorAll('#evPager [data-p]').forEach(x => x.onclick = () => { state.evPage = +x.dataset.p; load().then(() => document.getElementById('view').scrollIntoView({block:'start'})); });
    }).catch(e => { const el = fill('evList', errBox(e)); if (el) el.classList.remove('loading'); });
  };
  document.getElementById('evKindSel').onchange = e => { state.evKind = e.target.value; state.evPage = 0; load(); };
  let qt = 0; document.getElementById('evQ').oninput = e => { clearTimeout(qt); qt = setTimeout(() => { state.evQ = e.target.value.trim(); state.evPage = 0; load(); }, 300); };
  load();
  if (!isCustom()) every(60000, () => { if (!(state.evPage || 0)) load(); });      // a later page stays still while read
}
// (2.10.0, forum #58) Settings → Events → Detections: the operator's own rules. The filters are typed as in the search
// box (ip:, net:, service:, port:, country:, device: …, -key: leaves out), with the same guide
const CU_MEASURE = () => [['bytes', T('Traffic, MB')], ['flows', T('Flows')], ['addresses', T('Outside addresses')]];
const CU_MINUTES = [10, 20, 30, 60, 120, 180, 360, 720, 1440];
const cuFilterText = fl => (fl || []).map(f => `${f.neg ? '-' : ''}${f.k}:${f.v}`).join(' ');
function cuRow(r){
  const sevs = SEV(), sel = (x, opts, v, lbl) => `<select data-cu="${x}" aria-label="${esc(lbl)}">${opts.map(([o, l]) => `<option value="${o}" ${String(v) === String(o) ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const mins = m => m < 60 ? T('{n} min', {n:m}) : m === 1440 ? T('24 hours') : Tn(m / 60, '{n} hour', '{n} hours');
  return `<div class="curule" data-id="${esc(r.id || '')}">
    <div class="cuhead"><label class="chk"><input type="checkbox" data-cu="on" ${r.on !== false ? 'checked' : ''} aria-label="${T('On')}"></label>
      <input data-cu="name" value="${esc(r.name || '')}" placeholder="${T('Name, e.g. Backup server uploads too much')}" aria-label="${T('Name')}" maxlength="80">
      ${sel('sev', ['info', 'warn', 'crit'].map(x => [x, sevs[x]]), r.sev || 'warn', T('Priority'))}
      <button class="btn" type="button" data-cutest>${T('Check now')}</button><button class="btn tiny" type="button" data-cudel title="${T('Delete the rule')}" aria-label="${T('Delete the rule')}">×</button></div>
    <div class="cugrid"><label>${T('What (filters as in the search box)')}<input data-cu="filters" id="cuF${Math.random().toString(36).slice(2, 8)}" value="${esc(cuFilterText(r.filters))}" placeholder="${T('empty = all traffic · e.g. ip:10.0.0.5 service:SSH -country:UA')}" autocomplete="off"></label>
      <label>${T('Traffic')}${sel('traffic', [['internet', T('Internet')], ['internal', T('Internal')], ['all', T('All traffic')]], r.traffic || 'internet', T('Traffic'))}</label>
      <label>${T('Measure')}${sel('measure', CU_MEASURE(), r.measure || 'bytes', T('Measure'))}</label>
      <label>${T('Above')}<input data-cu="threshold" type="number" min="0" step="any" value="${esc(r.threshold ?? '')}" placeholder="500"></label>
      <label>${T('Within the last')}${sel('minutes', CU_MINUTES.map(m => [m, mins(m)]), r.minutes || 30, T('Within the last'))}</label>
      <label>${T('Counted')}${sel('per', [['all', T('all together')], ['host', T('for each inside host')]], r.per || 'all', T('Counted'))}</label></div>
    <p class="note cusay" aria-live="polite"></p></div>`;
}
function cuRead(row, strict){
  const $ = x => row.querySelector(`[data-cu="${x}"]`), filters = [];
  for (const t of $('filters').value.trim().split(/\s+/).filter(Boolean)) { const r = qParse(t);
    if (r.err || !r.f) throw new Error(`${$('name').value.trim() || T('A rule')}: ${r.err || T('not a filter: {v}', {v:t})}`); filters.push(r.f); }
  const r = {id:row.dataset.id || undefined, on:$('on').checked, name:$('name').value.trim(), sev:$('sev').value, filters, traffic:$('traffic').value,
    measure:$('measure').value, threshold:Number($('threshold').value), minutes:Number($('minutes').value), per:$('per').value};
  if (strict && !r.name) throw new Error(T('Every own rule needs a name.'));
  return r;
}
const cuCollect = () => [...document.querySelectorAll('#cuBox .curule')].map(r => cuRead(r, true));
function cuShow(rules){
  const box = document.getElementById('cuBox'); if (!box) return; box.classList.remove('loading');
  box.innerHTML = `<div class="curules form">${rules.map(cuRow).join('')}</div><p class="note cuempty" ${rules.length ? 'hidden' : ''}>${T('No own rules yet. Example: an event when ip:10.0.0.5 sends more than 500 MB to the Internet within 30 minutes, or when anyone in country:RU makes more than 1,000 flows.')}</p>`;
  const wire = row => { filterGuide(row.querySelector('[data-cu="filters"]'));
    row.querySelector('[data-cudel]').onclick = () => { row.remove(); document.querySelector('#cuBox .cuempty').hidden = !!document.querySelector('#cuBox .curule'); };
    row.querySelector('[data-cutest]').onclick = async () => { const say = row.querySelector('.cusay'); say.style.color = ''; say.textContent = T('Counting…');
      try { const r = cuRead(row, false); if (!r.name) r.name = T('A rule');
        const d = await apiPost('events/custom/test', {rule:r}), over = d.rows.filter(x => x.over);
        const top = d.rows.length ? d.rows.map(x => `${x.host ? esc(x.name && x.name !== x.host ? `${x.name} (${x.host})` : x.host) + ': ' : ''}<b>${esc(x.text)}</b>`).join(' · ') : T('nothing matched');
        say.innerHTML = `${T('Within the last {m} min: {top}.', {m:d.minutes, top})} ${over.length ? `<span style="color:var(--warn)">${T('Above the threshold ({t}): this rule would make an event now.', {t:esc(d.threshold_text)})}</span>` : T('Below the threshold ({t}).', {t:esc(d.threshold_text)})}`;
      } catch (e) { say.style.color = 'var(--crit)'; say.textContent = e.message; } }; };
  box.querySelectorAll('.curule').forEach(wire);
  const add = r => { box.querySelector('.curules').insertAdjacentHTML('beforeend', cuRow(r)); const row = box.querySelector('.curules').lastElementChild; wire(row);
    box.querySelector('.cuempty').hidden = true; row.querySelector('[data-cu="name"]').focus(); };
  document.getElementById('cuAdd').onclick = () => add({});
  const from = document.getElementById('cuFrom'); if (from) from.onclick = () => add({filters:state.filters, traffic:state.traffic});
}
// Settings → Events (administrators): detections on/off, priority, thresholds; roles of our services; exceptions
function vEventsCfg(){
  const v = document.getElementById('setBody');
  // (1.8.4) four parts, one shown at a time; Detections, Notifications and IP reputation share Save, the exceptions
  // are saved row by row
  const SUBS = [['det', T('Detections')], ['notify', T('Notifications')], ['rep', T('IP reputation')], ['exc', T('Exceptions')]];
  const sub = SUBS.some(x => x[0] === state.evSub) ? state.evSub : 'det';
  v.innerHTML = `<div class="seg evsub" id="evSub" role="tablist" aria-label="${T('Events')}">${SUBS.map(([k, l]) => `<button type="button" role="tab" data-sub="${k}" aria-selected="${k === sub}" aria-pressed="${k === sub}">${l}</button>`).join('')}</div>
    <div class="grid"><section class="glass panel s12" data-part="det">${ph('shield', T('Detections'), T('on or off, the priority each event gets, and when it triggers'))}<div id="evkBox" class="loading"></div></section>
    <section class="glass panel s12" data-part="det" id="cuSec">${ph('M3 14l4-5 3 3 5-7', T('Your own rules'), T('an event when what the filters match goes above a threshold · checked every 10 minutes · notified like the others'), `<span style="display:flex;gap:8px;flex-wrap:wrap">${state.filters.length ? `<button class="btn" type="button" id="cuFrom">${T('+ From the current filters')}</button>` : ''}<button class="btn primary" type="button" id="cuAdd">${T('+ Add a rule')}</button></span>`)}<div id="cuBox" class="loading"></div></section>
    <section class="glass panel s12" data-part="notify">${ph('M2 9l14-6-5 14-2-6zM9 11l7-8', T('Notifications'), T('a new event goes out once · what continues is not sent again'))}<div id="evtBox" class="loading"></div></section>
    <section class="glass panel s12" data-part="rep">${ph('globe', T('IP reputation'), T('public lists of malicious addresses · downloaded once a day by this server from their publishers · checked every 10 minutes, not per record'))}<div id="evrBox" class="loading"></div></section>
    <section class="glass panel s12" data-part="exc">${ph('M4 9h10M9 4v10', T('Exclude connections'), T('the events of a connection in one direction are neither shown nor notified — e.g. a nightly backup to a server of yours'))}<div id="excBox" class="loading"></div></section>
    <section class="glass panel s12" data-part="exc">${ph('list', T('Ignore addresses'), T('no events at all about these addresses, networks or ASNs'), `<button class="lnk" id="toFlowCfg">${T('Roles of our services')} →</button>`)}<div id="ignBox" class="loading"></div></section>
    <section class="glass panel s12 evsave" data-part="det notify rep"><div><button class="btn primary" id="evSave">${T('Save')}</button> <button class="btn" id="evDef">${T('Restore defaults')}</button></div><p class="err" id="evErr"></p><p class="note" id="evOk" hidden>${T('Saved. The next 10-minute check uses the new settings.')}</p></section></div>`;
  const get = async u => { const r = await fetch(u); if (!r.ok) throw new Error((await r.json()).error || r.status); return r.json(); };
  const load = async () => { const [ev, nt] = await Promise.all([get('api/events/config'), get('api/notify')]); return {...ev, notify:nt}; };
  const show = res => {
    const cfg = res.config, kinds = EV_KINDS(), sevs = SEV();
    const box = (id, html) => { const el = document.getElementById(id); el.classList.remove('loading'); el.innerHTML = html; };
    box('evkBox', `<div class="tw form"><table class="evk"><thead><tr><th>${T('On')}</th><th>${T('Event')}</th><th>${T('Priority')}</th><th title="${T('Send this kind to Telegram')}">Telegram</th><th title="${T('Send this kind by e-mail')}">E-mail</th><th title="${T('Send this kind to the webhook')}">${T('Webhook')}</th><th title="${T('Send this kind to the SIEM')}">SIEM</th><th>${T('Triggers at')}</th></tr></thead><tbody>
      ${Object.entries(kinds).map(([k, [name, desc, thr]]) => { const c = cfg.kinds[k] || {};
        return `<tr data-k="${k}"><td><label class="chk"><input type="checkbox" data-x="on" ${c.on ? 'checked' : ''} aria-label="${esc(name)}"></label></td><td class="wrap"><b>${name}</b><p class="note">${desc}</p></td>
        <td>${k === 'custom' ? `<span class="note">${T('per rule')}</span>` : `<select data-x="sev">${['info', 'warn', 'crit'].map(s => `<option value="${s}" ${c.sev === s ? 'selected' : ''}>${sevs[s]}</option>`).join('')}</select>`}</td>
        <td><label class="chk"><input type="checkbox" data-n="${k}" ${res.notify.kinds[k] !== false ? 'checked' : ''} aria-label="Telegram: ${esc(name)}"></label></td>
        <td><label class="chk"><input type="checkbox" data-m="${k}" ${res.notify.email_kinds[k] !== false ? 'checked' : ''} aria-label="E-mail: ${esc(name)}"></label></td>
        <td><label class="chk"><input type="checkbox" data-w="${k}" ${(res.notify.webhook_kinds || {})[k] !== false ? 'checked' : ''} aria-label="${T('Webhook')}: ${esc(name)}"></label></td>
        <td><label class="chk"><input type="checkbox" data-s="${k}" ${(res.notify.siem_kinds || {})[k] !== false ? 'checked' : ''} aria-label="SIEM: ${esc(name)}"></label></td>
        <td class="thr"><div>${Object.entries(thr).map(([t, l]) => `<label><input type="number" min="1" data-x="${t}" value="${esc(c[t])}">${l}</label>`).join('') || '<span class="note">—</span>'}</div></td></tr>`; }).join('')}</tbody></table></div>`);
    cuShow(cfg.custom || []);
    const tg = res.notify.telegram, ml = res.notify.email, wh = res.notify.webhook || {}, sm = res.notify.siem || {}, sevSel = (id, v) => `<select id="${id}">${['info', 'warn', 'crit'].map(s => `<option value="${s}" ${v === s ? 'selected' : ''}>${sevs[s]}</option>`).join('')}</select>`;
    const langSel = (id, v) => `<select id="${id}">${langs().map(([c, l]) => `<option value="${c}" lang="${c}" ${v === c ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const on = ch => res.notify[ch].on ? ` <span class="pill ok">${T('on')}</span>` : '';
    const ntTab = state.ntTab || 'telegram';
    box('evtBox', `<div class="seg ntseg" id="ntSeg" role="tablist">${[['telegram', 'Telegram'], ['email', 'E-mail'], ['webhook', T('Webhook')], ['siem', 'Syslog / SIEM']].map(([v, l]) =>
        `<button type="button" role="tab" data-v="${v}" aria-pressed="${v === ntTab}" aria-selected="${v === ntTab}">${l}${on(v)}</button>`).join('')}</div>
      <div class="form tgform" id="ntTelegram" ${ntTab === 'telegram' ? '' : 'hidden'}>
      <p class="note" style="margin:0">${T('1) In Telegram open <b>@BotFather</b>, send /newbot and copy the token. 2) Write any message to your new bot (or add it to a group). 3) Paste the token, press <b>Find chat</b>, pick the chat, Save, and Send a test.')}</p>
      <label class="chk"><input type="checkbox" id="tgOn" ${tg.on ? 'checked' : ''}>${T('Send new events to Telegram')}</label>
      <div class="two"><label>${T('Bot token')}<input id="tgTok" type="password" autocomplete="off" placeholder="${tg.token_set ? T('saved — leave empty to keep') : '123456789:AA…'}"></label>
        <label>${T('Chat ID')}<span class="tgchat"><input id="tgChat" value="${esc(tg.chat)}" placeholder="123456789 / -100… / @channel"><button class="btn" type="button" id="tgFind">${T('Find chat')}</button></span></label></div>
      <div id="tgChats" class="tgchats"></div>
      <div class="two"><label>${T('Send from priority')}${sevSel('tgSev', tg.min_sev)}</label>
        <label>${T('Language of the messages')}${langSel('tgLang', tg.lang)}</label></div>
      <div><button class="btn" type="button" id="tgTest">${T('Send a test')}</button> <span class="note" id="tgSay"></span></div></div>
      <div class="form tgform" id="ntEmail" ${ntTab === 'email' ? '' : 'hidden'}>
      <p class="note" style="margin:0">${T('New events by e-mail: one letter per 10-minute check, to all recipients.')}</p>
      <label class="chk"><input type="checkbox" id="mlOn" ${ml.on ? 'checked' : ''}>${T('Send new events by e-mail')}</label>
      <div id="mlSrv">${mailLine(ml)}</div>
      <label>${T('To (several: comma-separated)')}<input id="mlTo" value="${esc(ml.to.join(', '))}" placeholder="admin@example.com, noc@example.com"></label>
      <div class="two"><label>${T('Send from priority')}${sevSel('mlSev', ml.min_sev)}</label>
        <label>${T('Language of the messages')}${langSel('mlLang', ml.lang)}</label></div>
      <div><button class="btn" type="button" id="mlTest">${T('Send a test')}</button> <span class="note" id="mlSay"></span></div></div>
      <div class="form tgform" id="ntWebhook" ${ntTab === 'webhook' ? '' : 'hidden'}>
      <p class="note" style="margin:0">${T('New events as an HTTP POST: to your own system (FlowSphera JSON), or a message to Slack, Mattermost, Rocket.Chat or Discord (their incoming webhook address).')} ${T('For ntfy give the topic address (https://ntfy.sh/your-topic); an access token goes into the extra header: Authorization: Bearer tk_…')}</p>
      <label class="chk"><input type="checkbox" id="whOn" ${wh.on ? 'checked' : ''}>${T('Send new events to the webhook')}</label>
      <div class="two"><label>${T('Webhook address')}<input id="whUrl" value="${esc(wh.url)}" placeholder="https://hooks.example.com/flowsphera" autocomplete="off"></label>
        <label>${T('Format')}<select id="whFmt">${[['json', T('FlowSphera JSON')], ['slack', 'Slack / Mattermost / Rocket.Chat'], ['discord', 'Discord'], ['ntfy', 'ntfy']].map(([v, l]) => `<option value="${v}" ${wh.format === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
      <div class="two"><label>${T('Secret for the signature (optional)')}<input id="whSec" type="password" autocomplete="new-password" placeholder="${wh.secret_set ? T('saved — leave empty to keep') : T('e.g. a long random string')}"></label>
        <label>${T('Extra header (optional)')}<input id="whHdr" autocomplete="off" placeholder="${wh.header_set ? esc(wh.header) + ': ' + T('saved — leave empty to keep') : 'Authorization: Bearer abc123'}"></label></div>
      ${wh.secret_set || wh.header_set ? `<div style="display:flex;gap:14px;flex-wrap:wrap">${wh.secret_set ? `<label class="chk"><input type="checkbox" id="whSecX">${T('Remove the saved secret')}</label>` : ''}${wh.header_set ? `<label class="chk"><input type="checkbox" id="whHdrX">${T('Remove the saved header')}</label>` : ''}</div>` : ''}
      <label class="chk"><input type="checkbox" id="whVerify" ${wh.verify ? 'checked' : ''}>${T('Verify the certificate of the server')}</label>
      <div class="two"><label>${T('Send from priority')}${sevSel('whSev', wh.min_sev)}</label>
        <label>${T('Language of the messages')}${langSel('whLang', wh.lang)}</label></div>
      <details class="note"><summary>${T('How to check the signature')}</summary><p style="margin:6px 0 0">${T('With a secret every request carries X-FlowSphera-Timestamp and X-FlowSphera-Signature: sha256=HMAC-SHA256(secret, timestamp + "." + body). Compute it over the raw body and compare; refuse timestamps older than 5 minutes.')}</p></details>
      <div><button class="btn" type="button" id="whTest">${T('Send a test')}</button> <span class="note" id="whSay"></span></div></div>
      <div class="form tgform" id="ntSiem" ${ntTab === 'siem' ? '' : 'hidden'}>
      <p class="note" style="margin:0">${T('Every new event as its own syslog message (RFC 5424) to your SIEM or log server — Splunk, QRadar, ArcSight, Microsoft Sentinel, Elastic, Graylog, Wazuh, rsyslog. The hourly limit does not apply.')}</p>
      <label class="chk"><input type="checkbox" id="smOn" ${sm.on ? 'checked' : ''}>${T('Send new events to the SIEM')}</label>
      <div class="two"><label>${T('Server')}<input id="smHost" value="${esc(sm.host || '')}" placeholder="siem.example.com" autocomplete="off"></label>
        <div class="two"><label>${T('Port')}<input id="smPort" type="number" min="1" max="65535" value="${esc(sm.port || 514)}"></label>
          <label>${T('Transport')}<select id="smTr">${[['udp', 'UDP'], ['tcp', 'TCP'], ['tls', 'TLS']].map(([v, l]) => `<option value="${v}" ${sm.transport === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div></div>
      <div class="two"><label>${T('Format')}<select id="smFmt">${[['cef', T('CEF — ArcSight, QRadar, Splunk, Sentinel')], ['json', T('JSON — Elastic, Graylog, Splunk, Wazuh')]].map(([v, l]) => `<option value="${v}" ${sm.format === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>${T('Facility')}<select id="smFac">${[...Array(8)].map((_, i) => `<option value="${16 + i}" ${+sm.facility === 16 + i ? 'selected' : ''}>local${i}</option>`).join('')}</select></label></div>
      <label class="chk"><input type="checkbox" id="smVerify" ${sm.verify !== false ? 'checked' : ''}>${T('Verify the certificate of the server')}</label>
      <div class="two"><label>${T('Send from priority')}${sevSel('smSev', sm.min_sev || 'info')}</label>
        <label>${T('Language of the messages')}${langSel('smLang', sm.lang || 'en')}</label></div>
      <div><button class="btn" type="button" id="smTest">${T('Send a test')}</button> <span class="note" id="smSay"></span></div></div>
      <div class="form tgform ntshared"><div class="two"><label>${T('FlowSphera address for the link in messages (optional)')}<input id="tgLink" value="${esc(res.notify.link)}" placeholder="${esc(location.origin)}"></label>
        <label>${T('At most messages an hour, per channel')}<input id="tgHour" type="number" min="1" max="600" value="${esc(res.notify.per_hour)}"></label></div></div>`);
    document.querySelectorAll('#ntSeg [data-v]').forEach(b => b.onclick = () => { state.ntTab = b.dataset.v;
      document.querySelectorAll('#ntSeg [data-v]').forEach(x => { x.setAttribute('aria-pressed', String(x === b)); x.setAttribute('aria-selected', String(x === b)); });
      document.getElementById('ntTelegram').hidden = b.dataset.v !== 'telegram'; document.getElementById('ntEmail').hidden = b.dataset.v !== 'email';
      document.getElementById('ntWebhook').hidden = b.dataset.v !== 'webhook'; document.getElementById('ntSiem').hidden = b.dataset.v !== 'siem'; });
    const smTls = () => { document.getElementById('smVerify').disabled = document.getElementById('smTr').value !== 'tls';
      const p = document.getElementById('smPort'); if (['514', '6514'].includes(p.value)) p.value = document.getElementById('smTr').value === 'tls' ? '6514' : '514'; };
    document.getElementById('smTr').onchange = smTls; document.getElementById('smVerify').disabled = document.getElementById('smTr').value !== 'tls';
    const ssay = (m, bad) => { const e = document.getElementById('smSay'); e.textContent = m; e.style.color = bad ? 'var(--crit)' : 'var(--ok)'; };
    document.getElementById('smTest').onclick = async () => { ssay(T('Sending…'));
      try { await apiPost('notify/test', {...collectNotify(), channel:'siem'}); ssay(document.getElementById('smTr').value === 'udp' ? T('Sent over UDP — check that it arrived in the SIEM (UDP has no answer).') : T('Sent — the server took it.')); }
      catch (e) { ssay(e.message, true); } };
    const whTls = () => { const u = document.getElementById('whUrl').value; document.getElementById('whVerify').disabled = /^http:/i.test(u); };
    document.getElementById('whUrl').oninput = whTls; whTls();
    const wsay = (m, bad) => { const e = document.getElementById('whSay'); e.textContent = m; e.style.color = bad ? 'var(--crit)' : 'var(--ok)'; };
    document.getElementById('whTest').onclick = async () => { wsay(T('Sending…'));
      try { await apiPost('notify/test', {...collectNotify(), channel:'webhook'}); wsay(T('Sent — the webhook answered OK.')); } catch (e) { wsay(e.message, true); } };
    wireMailLine(document.getElementById('mlSrv'));
    const msay = (m, bad) => { const e = document.getElementById('mlSay'); e.textContent = m; e.style.color = bad ? 'var(--crit)' : 'var(--ok)'; };
    document.getElementById('mlTest').onclick = async () => { msay(T('Sending…'));
      try { await apiPost('notify/test', {...collectNotify(), channel:'email'}); msay(T('Sent — check the mailbox (and the spam folder).')); } catch (e) { msay(e.message, true); } };
    const say = (m, bad) => { const e = document.getElementById('tgSay'); e.textContent = m; e.style.color = bad ? 'var(--crit)' : 'var(--ok)'; };
    document.getElementById('tgFind').onclick = async () => { say(T('Asking Telegram…'));
      try { const r = await apiPost('notify/chats', collectNotify()); const box2 = document.getElementById('tgChats');
        const kind = t => ({private:T('private chat'), group:T('group'), supergroup:T('group'), channel:T('channel')})[t] || t;
        const others = r.chats.filter(c => !r.checked || c.id !== r.checked.id);
        if (r.checked) say(T('✓ {name} · {kind} — the chat ID is right.', {name:r.checked.name || r.checked.id, kind:kind(r.checked.type)}));
        else if (r.check_error) say(r.check_error, true);
        else if (!others.length) say(T('No chats in the last 24 hours (Telegram keeps the messages to a bot that long): write any message to the bot (or add it to a group) and press again.'), true);
        else say('');
        box2.innerHTML = others.map(c => `<button class="btn" type="button" data-chat="${esc(c.id)}">${esc(c.name || c.id)} <span class="mono">${esc(c.id)}</span> · ${esc(kind(c.type))}</button>`).join(' ');
        box2.querySelectorAll('[data-chat]').forEach(b => b.onclick = () => { document.getElementById('tgChat').value = b.dataset.chat; box2.innerHTML = ''; });
      } catch (e) { say(e.message, true); } };
    document.getElementById('tgTest').onclick = async () => { say(T('Sending…'));
      try { await apiPost('notify/test', collectNotify()); say(T('Sent — check the chat.')); } catch (e) { say(e.message, true); } };
    const cats = {malware:T('malware: botnet controllers, malware hosts'), drop:T('criminal netblocks'), attack:T('hosts seen attacking'), spam:T('spam sources'), anon:T('Tor exit relays')};
    const when = t => t ? new Date(t * 1000).toLocaleString(LOC, {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'}) : '';
    // (1.16.2) a key per list (a publisher may ask for one: abuse.ch ThreatFox since 2025); the saved key never comes back
    const noKey = l => l.key_need && !l.key_set;
    const keyCell = l => `<td class="evkey"><input type="password" autocomplete="new-password" data-key="${esc(l.name)}" aria-label="${esc(T('Key for {list}', {list:l.title}))}"
        placeholder="${l.key_set ? T('saved — leave empty to keep') : l.key_need ? T('needed — paste the key') : T('only if the publisher asks')}">
        ${l.key_set ? `<label class="chk"><input type="checkbox" data-keyx="${esc(l.name)}">${T('Remove')}</label>` : ''}
        ${noKey(l) && l.key_link ? `<div class="note"><a href="${esc(l.key_link)}" target="_blank" rel="noopener">${T('Get a free key')}</a></div>` : ''}</td>`;
    const HOURS = [[1, T('every hour')], [6, T('every 6 hours')], [12, T('every 12 hours')], [24, T('daily')], [168, T('weekly')]];
    const urlRow = x => `<tr data-u="${esc(x.id || '')}"><td><label class="chk"><input type="checkbox" data-uk="on" ${x.on !== false ? 'checked' : ''} aria-label="${T('On')}"></label></td>
      <td><input data-uk="name" value="${esc(x.name || '')}" maxlength="40" placeholder="${T('My blocklist')}" aria-label="${T('Name')}"></td>
      <td><input data-uk="url" class="mono" value="${esc(x.url || '')}" maxlength="500" placeholder="https://example.org/blocklist.txt" aria-label="URL"></td>
      <td><select data-uk="category" aria-label="${T('What it holds')}">${Object.entries(cats).map(([k, v]) => `<option value="${k}"${k === x.category ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select></td>
      <td><select data-uk="hours" aria-label="${T('How often')}">${HOURS.map(([h, v]) => `<option value="${h}"${h === (x.hours || 24) ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select></td>
      <td class="num mono">${x.count ? x.count.toLocaleString(LOC) : '—'}</td>
      <td>${x.id ? listState(x) : ''}<span class="note">${x.updated ? when(x.updated) : x.id && x.on !== false && !x.error ? T('not yet — within 10 min') : ''}</span></td>
      <td><button class="btn tiny" type="button" data-urm title="${T('Remove')}" aria-label="${T('Remove')}">×</button></td></tr>`;
    const listState = l => l.error === 'needs a key' ? `<span class="pill warn">${T('needs a key')}</span>`
      : l.error === 'the key was refused' ? `<span class="pill crit">${T('the key was refused')}</span> `
      : l.error ? `<span class="pill crit" title="${esc(l.error)}">${T('failed')}</span> ` : '';
    box('evrBox', `<div class="tw form"><table class="evr"><thead><tr><th>${T('On')}</th><th>${T('List')}</th><th>${T('What it holds')}</th><th class="num">${T('Entries')}</th><th>${T('Updated')}</th><th>${T('Key (Auth-Key)')}</th></tr></thead><tbody>
      ${res.lists.map(l => `<tr><td><label class="chk"><input type="checkbox" data-list="${esc(l.name)}" ${l.on ? 'checked' : ''} aria-label="${esc(l.title)}"></label></td>
        <td><a href="${esc(l.link)}" target="_blank" rel="noopener">${esc(l.title)}</a></td><td class="note">${cats[l.category] || ''}</td><td class="num mono">${l.count ? l.count.toLocaleString(LOC) : '—'}</td>
        <td>${listState(l)}<span class="note">${l.updated ? when(l.updated) : l.on && !l.error ? T('not yet — within 10 min') : ''}</span></td>${keyCell(l)}</tr>`).join('')}</tbody></table></div>
      <div class="form evown"><label>${T('Own list — addresses and networks you consider malicious (one per line)')}<textarea id="evOwn" rows="3" placeholder="203.0.113.66&#10;198.51.100.0/24">${esc((cfg.own_list || []).join('\n'))}</textarea></label></div>
      <div class="form evurl"><span class="lbl">${T('Lists by URL — a list on the web that FlowSphera downloads again by itself')}</span>
        <div class="tw"><table class="evr evu"><thead><tr><th>${T('On')}</th><th>${T('Name')}</th><th>URL</th><th>${T('What it holds')}</th><th>${T('How often')}</th><th class="num">${T('Entries')}</th><th>${T('Updated')}</th><th></th></tr></thead>
        <tbody id="evuRows">${(cfg.url_lists || []).map(urlRow).join('')}</tbody></table></div>
        <div><button class="btn" type="button" id="evuAdd">+ ${T('Add a list by URL')}</button> <span class="note">${T('Text with one address or network per line (# and ; start a comment), CSV or JSON. Downloaded within 10 minutes of saving, then on its schedule; a failed or empty download keeps the last good copy.')}</span></div></div>`);
    // (2.6.0) lists by URL: rows added and removed here, saved with the page
    const evuWire = () => { document.querySelectorAll('#evuRows [data-urm]').forEach(b => b.onclick = () => { b.closest('tr').remove(); evuMax(); }); };
    const evuMax = () => { document.getElementById('evuAdd').disabled = document.querySelectorAll('#evuRows tr').length >= 10; };
    document.getElementById('evuAdd').onclick = () => { document.getElementById('evuRows').insertAdjacentHTML('beforeend', urlRow({on:true, category:'attack', hours:24}));
      evuWire(); evuMax(); const r = document.querySelectorAll('#evuRows tr'); r[r.length - 1].querySelector('[data-uk=url]').focus(); };
    evuWire(); evuMax();
    excTables(cfg);
    mark();
  };
  const collect = () => {
    const kinds = {};
    document.querySelectorAll('table.evk tr[data-k]').forEach(tr => { const k = {};
      tr.querySelectorAll('[data-x]').forEach(i => { k[i.dataset.x] = i.type === 'checkbox' ? i.checked : i.type === 'number' ? Number(i.value) : i.value; });
      kinds[tr.dataset.k] = k; });
    const lists = {}; document.querySelectorAll('table.evr [data-list]').forEach(i => { lists[i.dataset.list] = i.checked; });
    const list_keys = {}; document.querySelectorAll('table.evr [data-key]').forEach(i => { if (i.value.trim()) list_keys[i.dataset.key] = i.value.trim(); });
    const clear_keys = [...document.querySelectorAll('table.evr [data-keyx]:checked')].map(i => i.dataset.keyx);
    const url_lists = [...document.querySelectorAll('#evuRows tr')].map(tr => { const v = k => tr.querySelector(`[data-uk=${k}]`);     // (2.6.0)
      return {id:tr.dataset.u, on:v('on').checked, name:v('name').value.trim(), url:v('url').value.trim(), category:v('category').value, hours:Number(v('hours').value)}; })
      .filter(x => x.url || x.name);
    return {kinds, lists, list_keys, clear_keys, url_lists, own_list:document.getElementById('evOwn').value.split('\n').filter(x => x.trim()), custom:cuCollect()};
  };
  const collectNotify = () => { const kinds = {}, email_kinds = {}, webhook_kinds = {}, siem_kinds = {}, v = id => document.getElementById(id);
    document.querySelectorAll('table.evk [data-s]').forEach(i => { siem_kinds[i.dataset.s] = i.checked; });
    document.querySelectorAll('table.evk [data-w]').forEach(i => { webhook_kinds[i.dataset.w] = i.checked; });
    document.querySelectorAll('table.evk [data-n]').forEach(i => { kinds[i.dataset.n] = i.checked; });
    document.querySelectorAll('table.evk [data-m]').forEach(i => { email_kinds[i.dataset.m] = i.checked; });
    return {telegram:{on:v('tgOn').checked, token:v('tgTok').value.trim(), chat:v('tgChat').value.trim(), min_sev:v('tgSev').value, lang:v('tgLang').value},
      email:{on:v('mlOn').checked, to:v('mlTo').value, min_sev:v('mlSev').value, lang:v('mlLang').value},
      webhook:{on:v('whOn').checked, url:v('whUrl').value.trim(), format:v('whFmt').value, secret:v('whSec').value, header:v('whHdr').value.trim(),
        clear_secret:!!(v('whSecX') && v('whSecX').checked), clear_header:!!(v('whHdrX') && v('whHdrX').checked), verify:v('whVerify').checked,
        min_sev:v('whSev').value, lang:v('whLang').value},
      siem:{on:v('smOn').checked, host:v('smHost').value.trim(), port:Number(v('smPort').value), transport:v('smTr').value, format:v('smFmt').value,
        facility:Number(v('smFac').value), verify:v('smVerify').checked, min_sev:v('smSev').value, lang:v('smLang').value},
      kinds, email_kinds, webhook_kinds, siem_kinds, link:v('tgLink').value.trim(), per_hour:Number(v('tgHour').value)}; };
  // the parts: one at a time, remembered for the session
  const part = k => { state.evSub = k;
    document.querySelectorAll('#evSub [data-sub]').forEach(b => { const on = b.dataset.sub === k; b.setAttribute('aria-selected', String(on)); b.setAttribute('aria-pressed', String(on)); });
    document.querySelectorAll('[data-part]').forEach(x => { x.hidden = !x.dataset.part.split(' ').includes(k); }); };
  document.querySelectorAll('#evSub [data-sub]').forEach(b => b.onclick = () => part(b.dataset.sub)); part(sub);
  // the exceptions: connections excluded in one direction, addresses ignored — tables, saved at once
  let exc = null, ign = null;
  const DIRS = [['up', T('Outgoing — we send or call out')], ['down', T('Incoming — arrives to us')], ['any', T('Both directions')]];
  const dirShort = {up:'↑ ' + T('outgoing'), down:'↓ ' + T('incoming'), any:'⇅ ' + T('both')};
  const anyCell = v => v ? `<span class="mono">${esc(v)}</span>` : `<span class="note">${T('any')}</span>`;
  const excTables = cfg => {
    const rows = (cfg.exclude || []).map(x => ({dir:x.dir, src:x.src || '', dst:x.dst || '', port:x.port ? String(x.port) : ''}));
    let cur = rows;
    const same = (a, b) => a.dir === b.dir && a.src === b.src && a.dst === b.dst && (+a.port || 0) === (+b.port || 0);
    exc = rowTable(document.getElementById('excBox'), {id:'ex', admin:true, items:rows, cols:'minmax(0,1.3fr) minmax(0,1fr) minmax(0,1fr) 100px auto',
      fields:[{k:'dir', label:T('Direction'), opts:DIRS}, {k:'src', label:T('Source (who opens it)'), ph:T('any'), mono:true, max:50},
        {k:'dst', label:T('Target'), ph:T('any'), mono:true, max:50}, {k:'port', label:T('Target port'), ph:T('any'), mono:true, num:true, max:5}],
      hint:T('Give a source, a target or a target port: an address or a network (10.0.0.0/24); an empty field means any. Outgoing = what we send or call out (uploads, contacts, scans from inside); incoming = what arrives (scans, guessing, floods).'),
      check:(r, at) => { const bad = [];
        if (r.src && !addrOk(r.src, true, false)) bad.push('src');
        if (r.dst && !addrOk(r.dst, true, false)) bad.push('dst');
        if (r.port && !(+r.port >= 1 && +r.port <= 65535)) bad.push('port');
        if (bad.length) return {bad, err:bad.includes('port') ? T('A port is a number from 1 to 65535.') : T('Not an address or network: {v}', {v:r[bad[0]]})};
        if (!r.src && !r.dst && !r.port) return {bad:['src', 'dst', 'port'], err:T('Give a source, a target or a target port.')};      // (2.7.1, issue #13) a port alone will do
        if (cur.some((x, i) => i !== at && same(x, r))) return {err:T('This rule is already in the list.')};
        return {hint:T('Events of this connection will no longer be shown or notified.')}; },
      show:(it, k) => k === 'dir' ? `<span class="tag">${dirShort[it.dir]}</span>` : k === 'port' ? anyCell(it.port) : anyCell(it[k]),
      save:async list => { const r = await apiPost('events/exceptions', {exclude:list.map(x => ({dir:x.dir, src:x.src, dst:x.dst, port:+x.port || 0}))});
        cur = r.exclude.map(x => ({dir:x.dir, src:x.src || '', dst:x.dst || '', port:x.port ? String(x.port) : ''})); return cur; },
      delAsk:it => T('Delete the rule {rule}? Such events are shown and notified again.', {rule:exText({...it, port:+it.port || 0})}),
      empty:T('No excluded connections. The Exclude button of an event adds its rule here.')});
    let curI = (cfg.ignore || []).map(v => ({v}));
    const kind = v => /^AS\d/i.test(v) ? T('ASN') : v.includes('/') ? T('network') : T('address');
    ign = rowTable(document.getElementById('ignBox'), {id:'ig', admin:true, items:curI, cols:'minmax(0,1fr) auto',
      fields:[{k:'v', label:T('Address, network or ASN'), ph:'203.0.113.7 · 198.51.100.0/24 · AS40934', mono:true, max:50}],
      extraHead:T('Kind'), extra:it => kind(it.v),
      hint:T('Their events are neither recorded nor shown — use it for your own scanners, monitoring, partners.'),
      check:(r, at) => !addrOk(r.v, true, true) ? {bad:['v'], err:T('Not an address, network or ASN: {v}', {v:r.v})}
        : curI.some((x, i) => i !== at && x.v.toLowerCase() === r.v.toLowerCase()) ? {err:T('Already in the list.')} : {hint:kind(r.v)},
      show:it => `<span class="mono">${esc(it.v)}</span>`,
      save:async list => { const r = await apiPost('events/exceptions', {ignore:list.map(x => x.v)}); curI = r.ignore.map(v => ({v})); return curI; },
      delAsk:it => T('Stop ignoring {addr}? Its events are recorded again.', {addr:it.v}),
      empty:T('Nothing ignored. The Ignore button of an event adds its address here.')});
  };
  const mark = dirtyGuard(() => { if (!document.getElementById('evOwn')) throw new Error('not drawn'); return [collect(), collectNotify()]; }), cfgDirty = state.dirty;
  state.dirty = () => cfgDirty() || !!(exc && exc.dirty()) || !!(ign && ign.dirty());
  const err = document.getElementById('evErr'), ok = document.getElementById('evOk');
  document.getElementById('toFlowCfg').onclick = () => { state.setTab = 'flowcfg'; render(); };
  load().then(show).catch(e => { err.textContent = e.message; });
  document.getElementById('evSave').onclick = async () => { err.textContent = ''; ok.hidden = true;
    try { const cfg = collect(), nt = await apiPost('notify', collectNotify()); show({...await apiPost('events/config', cfg), notify:nt}); ok.hidden = false; } catch (e) { err.textContent = e.message; } };
  document.getElementById('evDef').onclick = async () => { if (!confirm(T('Restore the default settings of all events? Exceptions are cleared too.'))) return;
    err.textContent = ''; ok.hidden = true;
    try { show({...await apiPost('events/config', {}), notify:await get('api/notify')}); ok.hidden = false; } catch (e) { err.textContent = e.message; } };
}
// How each vendor exports flows: the protocols it can send, in the order offered (the first is the recommended one),
// each with the configuration for the device. FlowSphera recognises the protocol of every packet by itself; the choice
// picks the instructions and lets the Devices page warn when something else arrives.
const PROTO_NAME = {netflow5:'NetFlow v5', netflow9:'NetFlow v9', ipfix:'IPFIX', sflow:'sFlow v5'};
const PROTO_READY = ['netflow5', 'netflow9', 'ipfix', 'sflow'];      // what the collector decodes
// the sampling of the form (1:N): the snippets that set a rate on the device are marked rated(); for the others the
// configuration says to set the same rate there (FlowSphera scales records that carry no rate by it)
const sampleRate = v => { const n = parseInt(String(v || '').split(':').pop(), 10); return n >= 1 ? n : 1; };
const sfRate = (o, d) => o.rate > 1 ? o.rate : d;        // sFlow: the vendor's usual rate until one is entered
const rated = f => Object.assign(f, {rated:true});
// the interfaces of the form (chosen from SNMP or typed): the snippets that name interfaces are marked named() and use
// these instead of their examples; for the others the configuration lists them
const named = f => Object.assign(f, {named:true});
const mtIfs = o => o.ifs.length ? o.ifs.join(',') : 'all';     // RouterOS: a list or all
// RouterOS samples sampling-interval packets in a row, then skips sampling-space: 1 of N = 1 and N - 1
const mtSamp = o => o.rate > 1 ? ` packet-sampling=yes sampling-interval=1 sampling-space=${o.rate - 1}` : '';
const each = (o, examples, fn) => (o.ifs.length ? o.ifs : examples).map(fn).join('');
// (2.12.5, a customer's Catalyst 9000 on IOS-XE 17) a record keyed on the input interface is refused on an output monitor
// there, and sys-uptime times are not offered: one record per direction (FT-REC / FT-REC-OUT) and absolute times (the
// core reads fields 152/153 in v9 since 1.9.1). The same lines work on IOS-XE routers (ISR 4000, ASR 1000, C8000)
const fnfRec = (name, key, other) => `flow record ${name}\n match ipv4 source address\n match ipv4 destination address\n match ipv4 protocol\n match transport source-port\n match transport destination-port\n match interface ${key}\n match flow direction\n collect interface ${other}\n collect counter bytes long\n collect counter packets long\n collect timestamp absolute first\n collect timestamp absolute last\n!\n`;
const ciscoFnf = proto => named(rated((ip, port, o) => { const smp = o.rate > 1 ? ' sampler FT-SAMP' : '';
  // (2.12.6) said which Cisco this is: IOS 15 (ISR G2) may refuse `timestamp absolute` — it takes the sys-uptime lines
  return `! ${T('Cisco IOS-XE (Catalyst 9000, ISR 1000/4000). Older IOS 15: write «timestamp sys-uptime» instead of «timestamp absolute»')}\n${o.rate > 1 ? `sampler FT-SAMP\n mode random 1 out-of ${o.rate}\n!\n` : ''}${fnfRec('FT-REC', 'input', 'output')}${fnfRec('FT-REC-OUT', 'output', 'input')}flow exporter FLOWSPHERA\n destination ${ip}\n transport udp ${port}\n export-protocol ${proto}\n template data timeout 60\n!\nflow monitor FT-MON\n exporter FLOWSPHERA\n record FT-REC\n cache timeout active 60\n!\nflow monitor FT-MON-OUT\n exporter FLOWSPHERA\n record FT-REC-OUT\n cache timeout active 60\n! ${T('on every interface to watch (WAN and LAN)')}${each(o, ['GigabitEthernet0/0/0'], n => `\ninterface ${n}\n ip flow monitor FT-MON${smp} input\n ip flow monitor FT-MON-OUT${smp} output`)}`; }));
const juniper = (tpl, kw) => named(rated((ip, port, o) => `set services flow-monitoring ${tpl} template FT ipv4-template\nset forwarding-options sampling instance FT input rate ${o.rate}\nset forwarding-options sampling instance FT family inet output flow-server ${ip} port ${port}\nset forwarding-options sampling instance FT family inet output flow-server ${ip} ${kw} template FT\n# ${T('on every interface to watch (WAN and LAN)')}${each(o, ['ge-0/0/0.0'], n => { const [ifd, unit = '0'] = n.split('.');
    return `\nset interfaces ${ifd} unit ${unit} family inet sampling input\nset interfaces ${ifd} unit ${unit} family inet sampling output`; })}`));
const vyos = v => named(rated((ip, port, o) => `set system flow-accounting netflow version ${v}\nset system flow-accounting netflow server ${ip} port ${port}\n${o.rate > 1 ? `set system flow-accounting netflow sampling-rate ${o.rate}\n` : ''}set system flow-accounting netflow timeout expiry-interval 60\n${each(o, ['eth0'], n => `set system flow-accounting interface ${n}\n`)}# ${T('VyOS 1.4 and newer: set system flow-accounting netflow interface eth0')}\ncommit; save`));
const huawei = v => named(rated((ip, port, o) => `ip netstream timeout active 1\nip netstream export version ${v}\n${o.rate > 1 ? `ip netstream sampler fix-packets ${o.rate} inbound\nip netstream sampler fix-packets ${o.rate} outbound\nip netstream export template option sampler\n` : ''}ip netstream export source <${T('address of this device')}>\nip netstream export host ${ip} ${port}\n# ${T('on every interface to watch (WAN and LAN)')}${each(o, ['GigabitEthernet0/0/1'], n => `\ninterface ${n}\n ip netstream inbound\n ip netstream outbound`)}`));
const steps = list => (ip, port, o) => list(ip, port, o).map((x, i) => `${i + 1}. ${x}`).join('\n');
// sFlow: a switch samples what comes IN on every port (both directions everywhere counts traffic twice); a router or
// firewall doing NAT samples its LAN side in both directions — on the WAN the packets carry its public address, not the host's
const SFLOW_NOTE = () => T('switches: sample incoming traffic (ingress) on every port — both directions everywhere counts the traffic twice; a router or firewall doing NAT: sample the LAN-side interfaces in both directions and not the WAN, where packets carry the public address instead of the inside host');
const VENDORS = {
  Fortinet:{netflow9:named(rated((ip, port, o) => `config system netflow\n    set active-flow-timeout 60\n    config collectors\n        edit 1\n            set collector-ip ${ip}\n            set collector-port ${port}\n        next\n    end\nend\n# ${T('WAN + internal interfaces (not Wi-Fi SSIDs)')}${o.rate > 1 ? `\n# ${T('netflow-sample-rate: FortiOS 7.6 and newer; FortiOS 7.4 and older sends every session — set 1:1 in FlowSphera there and leave the line out')}` : ''}\nconfig system interface${each(o, ['wan1', 'internal'], n => `\n    edit "${n}"\n        set netflow-sampler both${o.rate > 1 ? `\n        set netflow-sample-rate ${o.rate}` : ''}\n    next`)}\nend`)),
    sflow:named(rated((ip, port, o) => `config system sflow\n    config collectors\n        edit 1\n            set collector-ip ${ip}\n            set collector-port ${port}\n        next\n    end\nend\n# ${T('FortiOS 7.0 and older: set collector-ip / set collector-port directly under config system sflow')}\n# ${T('the LAN-side interfaces in both directions, not the WAN: on the WAN sFlow sees the public address instead of the inside host (FortiOS samples before NAT)')}\n# ${T('Wi-Fi through FortiAPs in tunnel mode shows as the access point\'s CAPWAP traffic (UDP 5247), not as its clients; for per-host traffic use NetFlow v9')}\nconfig system interface${each(o, ['internal'], n => `\n    edit "${n}"\n        set sflow-sampler enable\n        set sample-rate ${sfRate(o, 1000)}\n        set sample-direction both\n        set polling-interval 20\n    next`)}\nend`))},
  Cisco:{netflow9:ciscoFnf('netflow-v9'), ipfix:ciscoFnf('ipfix'),
    sflow:named(rated((ip, port, o) => `! ${T('Cisco Nexus (NX-OS); IOS routers export NetFlow / IPFIX')}\nfeature sflow\nsflow sampling-rate ${sfRate(o, 1024)}\nsflow counter-poll-interval 20\nsflow collector-ip ${ip} vrf default\nsflow collector-port ${port}\nsflow agent-ip <${T('address of this device')}>\n! ${SFLOW_NOTE()}${each(o, ['ethernet 1/1'], n => `\nsflow data-source interface ${n}`)}`)),
    netflow5:named(rated((ip, port, o) => `! ${T('classic NetFlow (older IOS): IPv4 only')}\n${o.rate > 1 ? `flow-sampler-map FT-SAMP\n mode random one-out-of ${o.rate}\n` : ''}ip flow-export version 5\nip flow-export destination ${ip} ${port}\nip flow-cache timeout active 1\n! ${T('on every interface to watch (WAN and LAN)')}${each(o, ['GigabitEthernet0/0/0'], n => o.rate > 1 ? `\ninterface ${n}\n flow-sampler FT-SAMP` : `\ninterface ${n}\n ip flow ingress\n ip flow egress`)}${o.rate > 1 ? `\n! ${T('a sampler counts the traffic coming in: no ip flow ingress / egress on these interfaces (full NetFlow would override it)')}` : ''}`))},
  // (2.6.0) RouterOS makes a new interface (a new SNMP index) for each VPN / PPPoE session: a static binding keeps one per user
  MikroTik:{netflow9:named(rated((ip, port, o) => `/ip traffic-flow set enabled=yes interfaces=${mtIfs(o)} active-flow-timeout=1m${mtSamp(o)}\n/ip traffic-flow target add dst-address=${ip} port=${port} version=9${mtVpn()}`)),
    ipfix:named(rated((ip, port, o) => `/ip traffic-flow set enabled=yes interfaces=${mtIfs(o)} active-flow-timeout=1m${mtSamp(o)}\n/ip traffic-flow target add dst-address=${ip} port=${port} version=ipfix${mtVpn()}`)),
    netflow5:named(rated((ip, port, o) => `/ip traffic-flow set enabled=yes interfaces=${mtIfs(o)} active-flow-timeout=1m${mtSamp(o)}\n/ip traffic-flow target add dst-address=${ip} port=${port} version=5${mtVpn()}`))},
  Juniper:{ipfix:juniper('version-ipfix', 'version-ipfix'), netflow9:juniper('version9', 'version9'),
    sflow:named(rated((ip, port, o) => `# ${T('EX / QFX switches')}\nset protocols sflow collector ${ip} udp-port ${port}\nset protocols sflow sample-rate ingress ${sfRate(o, 1000)}\nset protocols sflow polling-interval 20\n# ${SFLOW_NOTE()}${each(o, ['ge-0/0/0'], n => `\nset protocols sflow interfaces ${n}`)}`))},
  'Palo Alto':{netflow9:steps((ip, port) => [T('Device → Server Profiles → NetFlow → Add: name FlowSphera, active timeout 1 min, template refresh 1 min.'),
    T('Servers → Add: address {ip}, port {port}.', {ip, port}), T('In the same profile tick PAN-OS Field Types: FlowSphera then shows the application (App-ID) and the user (User-ID) of every flow.'),
    T('Network → Interfaces → every inside AND every Internet-facing interface → Advanced → NetFlow Profile: FlowSphera.'),
    T('PAN-OS exports only the traffic entering an interface: without the profile on the external interfaces the replies from the Internet are not sent, and downloads show 0 B.'), T('Commit.')])},
  'Check Point':{netflow9:(ip, port) => `# Gaia clish\nadd netflow collector ip ${ip} port ${port} export-format Netflow_V9\nsave config`,
    netflow5:(ip, port) => `# Gaia clish\nadd netflow collector ip ${ip} port ${port} export-format Netflow_V5\nsave config`},
  SonicWall:Object.fromEntries([['ipfix', 'IPFIX'], ['netflow9', 'NetFlow version-9'], ['netflow5', 'NetFlow version-5']].map(([k, l]) => [k, steps((ip, port) => [
    T('Device → AppFlow → Flow Reporting (older SonicOS: Log → Flow Reporting).'), T('Send flows to an external collector: on; protocol: {proto}.', {proto: l}),
    T('External collector: {ip}, port {port}.', {ip, port}), T('Report on the interfaces to watch (WAN and LAN), then Accept.')])])),
  Huawei:{netflow9:huawei(9), netflow5:huawei(5),
    sflow:named(rated((ip, port, o) => `sflow agent ip <${T('address of this device')}>\nsflow collector 1 ip ${ip} udp-port ${port}\n# ${SFLOW_NOTE()}${each(o, ['GigabitEthernet0/0/1'], n => `\ninterface ${n}\n sflow flow-sampling collector 1\n sflow flow-sampling rate ${sfRate(o, 1000)}\n sflow flow-sampling inbound\n sflow counter-sampling collector 1\n sflow counter-sampling interval 20`)}`))},
  Arista:{sflow:rated((ip, port, o) => `sflow sample ${sfRate(o, 1024)}\nsflow polling-interval 20\nsflow destination ${ip} ${port}\nsflow source-interface Management1\nsflow run`),
    ipfix:named(rated((ip, port, o) => `flow tracking sampled\n   sample ${sfRate(o, 1024)}\n   tracker FT\n      exporter FT\n         collector ${ip} port ${port}\n         local interface Management1\n   no shutdown\n! ${T('on every interface to watch (WAN and LAN)')}${each(o, ['Ethernet1'], n => `\ninterface ${n}\n   flow tracker sampled FT`)}`))},
  'VyOS / EdgeOS':{netflow9:vyos(9), ipfix:vyos(10), netflow5:vyos(5),
    sflow:named(rated((ip, port, o) => `# VyOS 1.4+\nset system sflow server ${ip} port ${port}\nset system sflow sampling-rate ${sfRate(o, 1000)}\n${each(o, ['eth0'], n => `set system sflow interface ${n}\n`)}# ${T('EdgeOS: set system flow-accounting sflow server {ip} port {port}; set system flow-accounting interface eth0', {ip, port})}\ncommit; save`))},
  'pfSense / OPNsense':Object.fromEntries([['netflow9', 'v9', '9'], ['ipfix', null, '10'], ['netflow5', 'v5', '5']].map(([k, opn, pf]) => [k, steps((ip, port) => [
    ...(opn ? [T('OPNsense: Reporting → NetFlow: listening interfaces (WAN and LAN), version {v}, destination {ip}:{port}, Apply.', {v: opn, ip, port})] : []),
    T('pfSense: install the softflowd package; Services → softflowd: interfaces (WAN and LAN), host {ip}, port {port}, NetFlow version {v}, Save.', {ip, port, v: pf})])])),
  'Linux / pmacct':Object.fromEntries([['ipfix', 10], ['netflow9', 9], ['netflow5', 5]].map(([k, v]) => [k, named(rated((ip, port, o) =>
    `# /etc/pmacct/pmacctd.conf\nplugins: nfprobe\nnfprobe_receiver: ${ip}:${port}\nnfprobe_version: ${v}\n${o.rate > 1 ? `sampling_rate: ${o.rate}\n` : ''}pcap_interface: ${(o.ifs[0] || 'eth0')}\n# ${T('or softflowd')}: softflowd -i ${(o.ifs[0] || 'eth0')} -n ${ip}:${port} -v ${v} -t maxlife=60${o.rate > 1 ? ` -s ${o.rate}` : ''}${o.ifs.length > 1 ? `\n# ${T('one interface per process: run one more for each of {names}', {names: o.ifs.slice(1).join(', ')})}` : ''}`))]).concat([['sflow',
    named(rated((ip, port, o) => `# /etc/hsflowd.conf (host-sflow)\nsflow {\n  collector { ip = ${ip} udpport = ${port} }\n  sampling = ${sfRate(o, 1000)}\n  polling = 20\n${each(o, ['eth0'], n => `  pcap { dev = ${n} }\n`)}}\n# ${T('or pmacct')}: plugins: sfprobe · sfprobe_receiver: ${ip}:${port} · sampling_rate: ${sfRate(o, 1000)}`))]])),
  Other:Object.fromEntries(['netflow9', 'ipfix', 'netflow5'].map(k => [k, rated(steps((ip, port, o) => [
    T('Flow export ({proto}) to {ip}, UDP port {port}.', {proto: PROTO_NAME[k], ip, port}), T('Active timeout 60 s, inactive timeout 15 s; templates resent at least every minute.'),
    T('On every interface to watch (WAN and LAN), ingress — or ingress and egress when the record carries the flow direction.'),
    T('Fields: addresses, ports, protocol, input and output interface, bytes, packets, first and last time.'),
    ...(o.rate > 1 ? [T('Packet sampling 1 of {n} — or, if the device cannot sample, none and 1:1 in FlowSphera.', {n: o.rate})] : [])]))]).concat([['sflow', rated(steps((ip, port, o) => [
    T('sFlow version 5 to {ip}, UDP port {port}.', {ip, port}), o.rate > 1 ? T('Sampling 1 of {n} packets, counter polling every 20 s.', {n: o.rate}) : T('Sampling 1 of 1000 packets on fast links (1 of 100–500 on slower ones), counter polling every 20 s.'),
    SFLOW_NOTE()]))]])),
  'HPE Aruba':{sflow:named(rated((ip, port, o) => `! AOS-CX\nsflow\nsflow collector ${ip} port ${port}\nsflow sampling ${sfRate(o, 1024)}\nsflow polling 20\n! ${SFLOW_NOTE()}${each(o, ['1/1/1'], n => `\ninterface ${n}\n    sflow`)}\n! ${T('AOS-S (ProCurve): sflow 1 destination {ip} {port} · interface 1-24 sflow 1 sampling {rate} · sflow 1 polling 1-24 20', {ip, port, rate: sfRate(o, 1024)})}`))},
};
// the protocols FlowSphera takes from this vendor now, recommended first; vendors with none are not offered yet
const vendorProtos = v => Object.keys(VENDORS[v] || {}).filter(p => PROTO_READY.includes(p) && VENDORS[v][p]);
const VENDOR_LIST = () => Object.keys(VENDORS).filter(v => vendorProtos(v).length);
const vendorLabel = v => v === 'Other' ? T('Other') : v;
// SNMP on the device, from the values in the form (stored secrets are not sent to the browser: placeholders then)
const SNMP_AUTH = ['MD5', 'SHA', 'SHA-224', 'SHA-256', 'SHA-384', 'SHA-512'], SNMP_PRIV = ['DES', 'AES', 'AES-192', 'AES-256'];
const SNMP_LEVELS = {noAuthNoPriv:T('no authentication, no privacy'), authNoPriv:T('authentication only'), authPriv:T('authentication + privacy')};
const snmpVal = (s, k, ph) => s[k] || `<${ph}>`;
// the protocols each vendor's SNMP agent accepts: the form offers only these (FlowSphera itself takes all)
const SNMP_SUPPORT = {MikroTik:{auth:['MD5', 'SHA'], priv:['DES', 'AES']}, Cisco:{auth:['MD5', 'SHA', 'SHA-256', 'SHA-384', 'SHA-512'], priv:['DES', 'AES']},
  Fortinet:{priv:['DES', 'AES', 'AES-256']}, Juniper:{priv:['DES', 'AES']}};
const snmpChoices = (vendor, k) => ((SNMP_SUPPORT[vendor] || {})[k]) || (k === 'auth' ? SNMP_AUTH : SNMP_PRIV);
const SNMP_LABEL = {SHA:'SHA1', AES:'AES-128'};
// the strongest pair each vendor takes (used until the user picks a protocol)
const snmpDefaults = vendor => ({Fortinet:['SHA-256', 'AES-256'], MikroTik:['SHA', 'AES']}[vendor] || ['SHA-256', 'AES']);
// a protocol the vendor does not take moves to its strongest one
const snmpFit = (vendor, s) => { for (const [k, f] of [['auth', 'auth_proto'], ['priv', 'priv_proto']]) { const c = snmpChoices(vendor, k); if (!c.includes(s[f])) s[f] = c[c.length - 1]; } };
const mtVpn = () => `\n# ${T('VPN users (SSTP, L2TP, PPTP, OpenVPN, PPPoE): a static binding keeps one interface per user, not a new one each session')}\n# /interface sstp-server add name=sstp-USER user=USER`;
const SNMP_VENDORS = {
  Fortinet:(ip, s) => (s.version === '3'
    ? `config system snmp sysinfo\n    set status enable\nend\nconfig system snmp user\n    edit "${snmpVal(s, 'user', 'user')}"\n        set trap-status disable\n        # ${T('FortiOS answers SNMPv3 queries only from these hosts')}\n        set notify-hosts ${ip}\n        set queries enable\n        set query-port ${s.port || 161}\n        set security-level ${{noAuthNoPriv:'no-auth-no-priv', authNoPriv:'auth-no-priv', authPriv:'auth-priv'}[s.level]}${s.level !== 'noAuthNoPriv' ? `\n        set auth-proto ${{MD5:'md5', SHA:'sha', 'SHA-224':'sha224', 'SHA-256':'sha256', 'SHA-384':'sha384', 'SHA-512':'sha512'}[s.auth_proto]}\n        set auth-pwd ${snmpVal(s, 'auth_pass', 'auth-password')}` : ''}${s.level === 'authPriv' ? `\n        set priv-proto ${{DES:'des', AES:'aes', 'AES-192':'aes', 'AES-256':'aes256'}[s.priv_proto]}\n        set priv-pwd ${snmpVal(s, 'priv_pass', 'priv-password')}` : ''}\n    next\nend\n# ${T('SNMP access on the interface FlowSphera reaches the device through')}\nconfig system interface\n    edit "internal"\n        append allowaccess snmp\n    next\nend\n# ${T('No answer after this? Restart the SNMP agent once')}:\n# diagnose test application snmpd 99`
    : `config system snmp sysinfo\n    set status enable\nend\nconfig system snmp community\n    edit 1\n        set name "${snmpVal(s, 'community', 'community')}"\n        config hosts\n            edit 1\n                set ip ${ip} 255.255.255.255\n            next\n        end\n        set query-v1-status disable\n        set query-v2c-port ${s.port || 161}\n        set trap-v1-status disable\n        set trap-v2c-status disable\n    next\nend\n# ${T('SNMP access on the interface FlowSphera reaches the device through')}\nconfig system interface\n    edit "internal"\n        append allowaccess snmp\n    next\nend\n# ${T('No answer after this? Restart the SNMP agent once')}:\n# diagnose test application snmpd 99`),
  Cisco:(ip, s) => `ip access-list standard FLOWSPHERA-SNMP\n permit ${ip}\nsnmp-server ifindex persist\n` + (s.version === '3'
    ? `snmp-server group FLOWSPHERA v3 ${{noAuthNoPriv:'noauth', authNoPriv:'auth', authPriv:'priv'}[s.level]} access FLOWSPHERA-SNMP\nsnmp-server user ${snmpVal(s, 'user', 'user')} FLOWSPHERA v3${s.level !== 'noAuthNoPriv' ? ` auth ${s.auth_proto === 'MD5' ? 'md5' : s.auth_proto === 'SHA' ? 'sha' : 'sha-2 ' + s.auth_proto.slice(4)} ${snmpVal(s, 'auth_pass', 'auth-password')}` : ''}${s.level === 'authPriv' ? ` priv ${s.priv_proto === 'DES' ? 'des' : 'aes 128'} ${snmpVal(s, 'priv_pass', 'priv-password')}` : ''}`
    : `snmp-server community ${snmpVal(s, 'community', 'community')} RO FLOWSPHERA-SNMP`),
  MikroTik:(ip, s) => (s.version === '3'
    ? `/snmp community add name=${snmpVal(s, 'user', 'user')} addresses=${ip}/32 read-access=yes security=${{noAuthNoPriv:'none', authNoPriv:'authorized', authPriv:'private'}[s.level]}${s.level !== 'noAuthNoPriv' ? ` authentication-protocol=${s.auth_proto === 'SHA' ? 'SHA1' : s.auth_proto} authentication-password="${snmpVal(s, 'auth_pass', 'auth-password')}"` : ''}${s.level === 'authPriv' ? ` encryption-protocol=${s.priv_proto} encryption-password="${snmpVal(s, 'priv_pass', 'priv-password')}"` : ''}`
    : `/snmp community add name="${snmpVal(s, 'community', 'community')}" addresses=${ip}/32 read-access=yes`) + `\n/snmp set enabled=yes\n# ${T('The default firewall drops input from interfaces outside the LAN list (tunnels, WAN): let FlowSphera in')}\n/ip firewall filter add chain=input protocol=udp dst-port=161 src-address=${ip} action=accept place-before=0 comment=FlowSphera-SNMP`,
  Juniper:(ip, s) => (s.version === '3'
    ? `set snmp v3 usm local-engine user ${snmpVal(s, 'user', 'user')} ${s.level === 'noAuthNoPriv' ? 'authentication-none' : `authentication-${s.auth_proto.toLowerCase().replace('-', '')} authentication-password "${snmpVal(s, 'auth_pass', 'auth-password')}"`}${s.level === 'authPriv' ? `\nset snmp v3 usm local-engine user ${snmpVal(s, 'user', 'user')} privacy-${s.priv_proto === 'DES' ? 'des' : 'aes128'} privacy-password "${snmpVal(s, 'priv_pass', 'priv-password')}"` : ''}\nset snmp v3 vacm security-to-group security-model usm security-name ${snmpVal(s, 'user', 'user')} group flowsphera\nset snmp v3 vacm access group flowsphera default-context-prefix security-model usm security-level ${{noAuthNoPriv:'none', authNoPriv:'authentication', authPriv:'privacy'}[s.level]} read-view all\nset snmp view all oid .1 include`
    : `set snmp community "${snmpVal(s, 'community', 'community')}" authorization read-only\nset snmp community "${snmpVal(s, 'community', 'community')}" clients ${ip}/32`),
  Other:(ip, s) => s.version === '3'
    ? `# ${T('SNMPv3, read-only, from {ip}: user {user}, level {level}', {ip, user: snmpVal(s, 'user', 'user'), level: s.level})}` + (s.level !== 'noAuthNoPriv' ? `\n# ${T('authentication')} ${s.auth_proto}` : '') + (s.level === 'authPriv' ? `, ${T('privacy')} ${s.priv_proto}` : '')
    : `# ${T('SNMP v2c, read-only, from {ip}: community {community}', {ip, community: snmpVal(s, 'community', 'community')})}`,
  'Linux / pmacct':(ip, s) => s.version === '3'
    ? `# /etc/snmp/snmpd.conf\nagentAddress udp:${s.port || 161}\nrouser ${snmpVal(s, 'user', 'user')} ${{noAuthNoPriv:'noauth', authNoPriv:'auth', authPriv:'priv'}[s.level]}\n# ${T('stop snmpd, add the user, start snmpd')}:\n# net-snmp-create-v3-user -ro${s.level !== 'noAuthNoPriv' ? ` -a ${s.auth_proto} -A '${snmpVal(s, 'auth_pass', 'auth-password')}'` : ''}${s.level === 'authPriv' ? ` -x ${s.priv_proto} -X '${snmpVal(s, 'priv_pass', 'priv-password')}'` : ''} ${snmpVal(s, 'user', 'user')}`
    : `# /etc/snmp/snmpd.conf\nagentAddress udp:${s.port || 161}\nrocommunity ${snmpVal(s, 'community', 'community')} ${ip}`,
};
const snmpTag = x => !x.snmp || !x.snmp.enabled ? '' : x.snmp.ok === false
  ? ` <span class="pill warn" title="${esc(x.snmp.error_text || '')}">${T('SNMP error')}</span>`
  : ` <span class="tag" title="${x.snmp.polled ? esc(T('SNMP: {ifs} interfaces, {addrs} addresses', {ifs: x.snmp.interfaces, addrs: x.snmp.addresses})) : T('SNMP: waiting for the first poll')}">SNMP</span>`;
// ---- edition: limits in effect and the license key (admin)
const fmtInt = n => (+n || 0).toLocaleString(LOC);
const LIC_BAD = ['invalid', 'other_instance', 'returned', 'clock', 'expired'];
function copyText(text, btn){
  const done = () => { const t = btn.textContent; btn.textContent = T('Copied'); setTimeout(() => btn.textContent = t, 1500); };
  if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(text).then(done); return; }
  const ta = Object.assign(document.createElement('textarea'), {value:text}); document.body.appendChild(ta); ta.select();   // plain-HTTP installs
  try { document.execCommand('copy'); done(); } finally { ta.remove(); }
}
// (1.8.8) a ready-made text (device configuration, a command) with a Copy button over it; the button copies what the
// box shows at the moment (the configuration follows the form)
const codeBox = (text, id = '', cls = 'codebox', style = '') => `<div class="codewrap"><pre class="${cls}"${id ? ` id="${id}"` : ''}${style ? ` style="${style}"` : ''}>${esc(text)}</pre><button type="button" class="btn copybtn" data-copy>${T('Copy')}</button></div>`;
document.addEventListener('click', e => { const b = e.target.closest('[data-copy]'); if (b) copyText(b.parentElement.querySelector('pre').textContent, b); });
function saveText(name, text){
  const a = Object.assign(document.createElement('a'), {href:URL.createObjectURL(new Blob([text], {type:'text/plain'})), download:name});
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); });
}
// (2.13.1) with Pro (no records/s limit of Community) a server that fits a bigger size than the database has now is told
// so on the License page, with the way to Settings → General → Database memory (never changed by itself: the database
// restarts, the administrator decides)
async function licSizeOffer(pro){
  const el = document.getElementById('licSize'); if (!el) return;
  el.hidden = true; if (!pro) return;
  let c; try { const r = await fetch('api/chmemory'); if (!r.ok) return; c = await r.json(); } catch (e) { return; }
  // (2.14.1, Yegor 17.12) only the sizes the license's records/s allow (a Pro license may name its own number)
  const fit = (c.sizes || []).filter(x => x.fits === true && x.licensed !== false); if (!fit.length || !el.isConnected) return;
  const big = fit[fit.length - 1], cur = (c.sizes || []).findIndex(x => x.name === c.size);
  if ((cur >= 0 && (c.sizes || []).indexOf(big) <= cur) || big.ch_mb <= (c.mb || 0)) return;
  const say = {s:big.name, r:big.rate.toLocaleString(LANG), n:gib(big.ch_mb), m:gib(c.mb || 0), l:(c.lic_rps || 0).toLocaleString(LANG)};
  el.innerHTML = `<section class="glass panel"><p class="note" style="margin:0">${c.lic_rps ? T('Your license allows {l} records/s. This server fits size {s}: up to {r} records/s with {n} for the database (now {m}).', say)
    : T('FlowSphera Pro takes any number of records/s. This server fits size {s}: up to {r} records/s with {n} for the database (now {m}).', say)}
    <button class="lnk" id="toChm">${T('Database memory')} →</button></p></section>`;
  el.hidden = false;
  document.getElementById('toChm').onclick = () => { state.setTab = 'general'; state.goChm = true; render(); };
}
async function editionPanel(returned){
  const box = document.getElementById('edBox'); if (!box) return;
  let ed; try { ed = await api('edition'); } catch (e) { box.innerHTML = errBox(e); box.classList.remove('loading'); return; }
  if (!box.isConnected) return;
  const pro = ed.status === 'active', lic = ed.license || {};
  if (isAdmin()) licSizeOffer(pro);        // (2.13.1) Pro raises the records/s: a bigger server size may fit now
  const name = pro ? 'FlowSphera Pro' : 'FlowSphera Community';
  const status = {community:T('free edition'), active:T('license active'),
    invalid:T('the license is not valid'), other_instance:T('license of another server'),
    returned:T('license deactivated'), clock:T('the clock is wrong'),
    expired:T('license expired — Community limits apply'),
    unconfirmed:T('not confirmed by the license server — Community limits apply')}[ed.status] || ed.status;
  const fmtDay = t => new Date(t * 1000).toLocaleDateString(LOC, {day:'numeric', month:'long', year:'numeric'});
  const chk = ed.last_checkin, online = ed.online ? `<div class="lic-online"><span class="nat">${
    ed.lease_until ? T('Online license · confirmed by the license server until {date}', {date: fmtDay(ed.lease_until)})
                   : T('Online license · not confirmed by the license server')}${
    chk ? ' · ' + (chk.ok ? T('last check ') + new Date(chk.ts * 1000).toLocaleString(LOC) : T('last check failed: ') + esc(chk.error)) : ''}</span>${
    isAdmin() ? `<button class="btn" id="licCheck">${T('Check now')}</button>` : ''}</div>`
    // an offline (or expired) license never contacts the server by itself: ask on request whether the vendor renewed it
    : lic.customer && isAdmin() ? `<div class="lic-online"><span class="nat">${T('Offline license · FlowSphera does not contact the license server by itself')}</span><button class="btn" id="licCheck">${T('Check for renewal')}</button></div>` : '';
  const note = window.__licNote; window.__licNote = null;
  const noteHtml = note ? `<p class="note" role="status" style="color:${note.renewed ? 'var(--ok)' : note.error ? 'var(--crit)' : 'inherit'}">${esc(note.note)}</p>` : '';
  const soon = pro && lic.days_left != null && lic.days_left < 30;
  const until = lic.expires ? new Date(lic.expires * 1000).toLocaleDateString(LOC, {day:'numeric', month:'long', year:'numeric', timeZone:'UTC'}) : '';   // licenses end at 23:59 UTC of their last day
  box.innerHTML = `<div class="edition">
    <div class="ed-name"><b>${name}</b><span class="pill ${pro ? 'ok' : ed.status === 'community' ? 'info' : 'crit'}">${esc(status)}</span>${soon ? `<span class="pill warn">${Tn(lic.days_left, 'ends in {n} day', 'ends in {n} days')}</span>` : ''}${ed.message ? `<span class="nat">${esc(ed.message)}</span>` : ''}</div>
    <div class="ed-lim">
      <div><span>${T('Records per second')}</span><b>${ed.rps ? T('up to ') + fmtInt(ed.rps) : T('no limit')}</b></div>
      <div title="${T('New records are kept this long. Records already stored keep their own term and are never shortened; without a license only the last {days} days are shown, older records show again with a license.', {days: ed.community_days || 30})}"><span>${T('Flow details kept')}</span><b>${ed.retention_days} ${T('days')}${ed.view_days > ed.retention_days ? ` <small>${T('(earlier records: the last {days} days shown)', {days: ed.view_days})}</small>` : ''}</b></div>
      <div><span>${T('Not stored over the limit, 24 h')}</span><b class="${ed.license_drops_24h ? 'warnc' : ''}">${fmtInt(ed.license_drops_24h)}</b></div>
      ${lic.customer ? `<div><span>${T('Licensed to')}</span><b>${esc(lic.customer)}</b></div><div><span>${pro ? T('Valid until') : ed.status === 'expired' ? T('Expired on') : T('Term')}</span><b class="${soon || !pro ? 'warnc' : ''}">${until}</b></div>` : ''}
    </div>${online}${noteHtml}
  </div>`;
  box.classList.remove('loading');
  const lc = document.getElementById('licCheck'); if (lc) lc.onclick = async () => { lc.disabled = true; lc.textContent = T('Checking…');
    try { window.__licNote = (await apiPost('license/checkin', {})).checked; } catch (e) { window.__licNote = {error:true, note:e.message}; }
    META = await fetch('api/meta').then(r => r.json()); editionBadge(); editionPanel(); };
  const act = document.getElementById('actBox'); if (!act || !isAdmin()) return;
  // activation: this server's identity and request on the left, the license from the vendor on the right
  act.innerHTML = `${ed.status === 'community' ? trialBox(ed) : ''}<div class="lic-grid">
    <div class="lic-col">
      <div class="lic-step"><span class="lic-n">1</span><div><b>${T('Send the activation request')}</b>
        <p class="note">${T('Not needed with a license key. Without internet access, send it to your FlowSphera vendor — by e-mail, or read it out by phone from a closed network. The license will work on this server only.')}</p></div></div>
      <div class="lic-field"><span>${T('Instance ID')}</span><code class="mono" id="licInst">${esc(ed.instance || '')}</code></div>
      <div class="lic-field"><span>${T('Activation request')}</span><code class="mono lic-code" id="licReq">${esc(ed.request || '')}</code></div>
      <div class="acts"><button class="btn" id="reqCopy">${T('Copy')}</button><button class="btn" id="reqSave">${T('Download')}</button></div>
    </div>
    <div class="lic-col">
      <div class="lic-step"><span class="lic-n">2</span><div><b>${pro ? T('Enter a renewed license') : T('Enter the license')}</b>
        <p class="note">${T('Paste the license key (FTK-…): FlowSphera activates it online. Or load the .lic file (or paste the FTL-… code) from your vendor: it works at once and is then confirmed by the license server daily — only an offline license never needs the internet.')}</p></div></div>
      <textarea id="edKey" rows="4" spellcheck="false" autocomplete="off" placeholder="FTK-XXXXX-… / FTL-XXXXX-…" aria-label="${T('License key or code')}"></textarea>
      ${eulaBox(ed.eula)}
      <div class="acts"><span class="nat" id="edMsg" role="status"></span><input type="file" id="licFile" accept=".lic,.txt,text/plain" hidden>
        <button class="btn" id="licLoad">${T('Load file…')}</button><button class="btn primary" id="edSave">${T('Activate')}</button></div>
    </div>
  </div>
  ${returned === 'released' ? `<div class="lic-return" role="alert"><b>${T('The license was deactivated on this server')}</b>
    <p class="note">${T('The license key is free again: enter it on the other server.')}</p></div>` : ''}
  ${returned && returned !== 'released' ? `<div class="lic-return" role="alert"><b>${T('The license was deactivated on this server')}</b>
    <p class="note">${T('Send this return code to your vendor to get the license for another server. This server will not accept that license again.')}</p>
    <div class="lic-field"><code class="mono lic-code" id="retCode">${esc(returned)}</code></div><div class="acts"><button class="btn" id="retCopy">${T('Copy')}</button></div></div>` : ''}
  ${ed.status !== 'community' ? `<div class="lic-move"><div><b>${T('Move the license to another server')}</b>
    <p class="note">${ed.online ? T('Deactivation removes the license from this server and frees the license key for another one. Community limits apply here again; stored data is kept.')
      : T('Deactivation removes the license from this server and gives a return code for the vendor. Community limits apply here again; stored data is kept.')}</p></div>
    <button class="btn danger" id="licOff">${ed.status === 'active' ? T('Deactivate…') : T('Remove…')}</button></div>` : ''}`;
  const say = (t, c) => { const m = document.getElementById('edMsg'); m.textContent = t; m.style.color = c || ''; };
  const refresh = async ret => { META = await fetch('api/meta').then(r => r.json()); editionBadge(); editionPanel(ret); };
  if (ed.status === 'community') bindTrial(refresh);
  document.getElementById('reqCopy').onclick = e => copyText(ed.request, e.currentTarget);
  document.getElementById('reqSave').onclick = () => saveText(`flowsphera-request-${(ed.instance || '').replace(/-/g, '')}.txt`,
    `# FlowSphera activation request\n# Instance ID: ${ed.instance}\n# FlowSphera ${verText(META.version, META.build)}, ${new Date().toISOString().slice(0, 10)}\n${ed.request}\n`);
  const file = document.getElementById('licFile');
  document.getElementById('licLoad').onclick = () => file.click();
  file.onchange = async () => { const f = file.files[0]; if (!f) return; document.getElementById('edKey').value = (await f.text()).trim(); file.value = ''; say(f.name); };
  const eulaOk = document.getElementById('eulaOk'), save = document.getElementById('edSave');
  const eulaSync = () => { save.disabled = !eulaOk.checked; }; eulaOk.onchange = () => { eulaSync(); if (eulaOk.checked) say(''); }; eulaSync();
  save.onclick = async () => { const k = document.getElementById('edKey').value.trim();
    if (!k) return say(T('Paste the license key or code first'), 'var(--crit)');
    if (!eulaOk.checked) return say(T('Accept the License Agreement first'), 'var(--crit)');
    say(/^\s*ftk/i.test(k) ? T('Activating at the license server…') : T('Checking…'));
    try { await apiPost('license', {key:k, accept_eula:true}); await refresh(); } catch (e) { say(e.message, 'var(--crit)'); } };
  const rc = document.getElementById('retCopy'); if (rc) rc.onclick = e => copyText(returned, e.currentTarget);
  const off = document.getElementById('licOff'); if (off) off.onclick = async () => {
    if (ed.status !== 'active') {           // a license that does not work here: just remove it
      if (!confirm(T('Remove the license from this server?'))) return;
      try { await apiPost('license', {key:''}); await refresh(); } catch (e) { alert(e.message); } return; }
    if (!confirm(T('Deactivate the license on this server? Community limits apply here again, and this server will not accept this license again. You get a return code to move the license to another server.'))) return;
    try { const r = await apiPost('license/deactivate', {}); await refresh(r.released ? 'released' : r.return_code); } catch (e) { alert(e.message); } };
}
// (2.12.2) the License Agreement next to the license field: a checkbox (activation needs it) + the last acceptance here
// (2.14.0) «Try Pro for 30 days»: e-mail -> a code from the license server -> the trial license. Only on an installation
// without a license; the box says exactly what is sent (Community sends nothing by itself).
function trialBox(ed){
  return `<section class="trial" id="trialBox" aria-labelledby="trialH">
    <div class="trial-head"><div><h3 id="trialH">${T('Try FlowSphera Pro free for 30 days')}</h3>
      <p class="note">${T('No records/s limit and 90 days of flow details while it runs. One trial per server and e-mail address; afterwards the Community limits apply again and the records already stored are kept.')}</p></div>
      <button class="btn primary" id="trialGo" aria-expanded="false" aria-controls="trialForm">${T('Try Pro for 30 days')}</button></div>
    <form id="trialForm" class="form" hidden novalidate>
      <div class="trial-step" id="trialS1"><label>${T('Your e-mail')}<input id="trialMail" type="email" autocomplete="email" required maxlength="160"></label>
        <label>${T('Organisation (optional)')}<input id="trialOrg" maxlength="160" autocomplete="organization"></label>
        <button class="btn primary" id="trialSend" type="button">${T('Send the code')}</button></div>
      <div class="trial-step" id="trialS2" hidden><label>${T('Code from the e-mail')}<input id="trialCode" inputmode="numeric" autocomplete="one-time-code" maxlength="7" pattern="[0-9 ]{6,7}"></label>
        <label class="lic-eula"><input type="checkbox" id="trialEula"><span>${T('I accept the')} <a href="${esc(((ed.eula || {}).url || {})[LANG === 'uk' ? 'uk' : 'en'] || 'https://telesphera.net/legal/eula/')}" target="_blank" rel="noopener">${T('FlowSphera License Agreement')}</a></span></label>
        <button class="btn primary" id="trialStart" type="button">${T('Start the trial')}</button><button class="btn" id="trialAgain" type="button">${T('Send a new code')}</button></div>
      <p class="note trial-sent">${T('Sent to the TELESPHERA license server only when you press a button: the e-mail and organisation, this server’s Instance ID and activation request, a hash of the board ID and network card addresses (so a reinstall is the same server), the FlowSphera version and the interface language; when the trial starts, also your acceptance of the License Agreement (its version, the time and your user name) and this server’s license check-in token. Nothing else, and nothing afterwards except the daily license check of the trial.')}</p>
      <p class="nat" id="trialMsg" role="status"></p>
    </form></section>`;
}
function bindTrial(refresh){
  const $ = id => document.getElementById(id), msg = (t, c) => { $('trialMsg').textContent = t; $('trialMsg').style.color = c || ''; };
  // opened, the form has its own buttons: the «Try Pro» button goes (no second way to the same thing)
  $('trialGo').onclick = () => { $('trialForm').hidden = false; $('trialGo').setAttribute('aria-expanded', 'true'); $('trialGo').hidden = true; $('trialMail').focus(); };
  const send = async () => { const email = $('trialMail').value.trim();
    if (!$('trialMail').checkValidity() || !email) return msg(T('Enter a valid e-mail address'), 'var(--crit)');
    $('trialSend').disabled = $('trialAgain').disabled = true; msg(T('Sending the code…'));
    try { const r = await apiPost('license/trial', {email, org: $('trialOrg').value.trim()});
      $('trialS1').hidden = true; $('trialS2').hidden = false; $('trialCode').focus();
      msg(T('The code went to {to}. It is valid for one hour — check the spam folder too.', {to: r.to || email}), 'var(--ok)');
    } catch (e) { msg(e.message, 'var(--crit)'); }
    $('trialSend').disabled = $('trialAgain').disabled = false; };
  $('trialSend').onclick = send; $('trialAgain').onclick = send;
  $('trialStart').onclick = async () => { const code = $('trialCode').value.replace(/\D/g, '');
    if (code.length !== 6) return msg(T('Enter the 6 digits from the e-mail'), 'var(--crit)');
    if (!$('trialEula').checked) return msg(T('Accept the License Agreement first'), 'var(--crit)');
    $('trialStart').disabled = true; msg(T('Starting the trial…'));
    try { await apiPost('license/trial', {code, accept_eula: true}); await refresh(); } catch (e) { msg(e.message, 'var(--crit)'); $('trialStart').disabled = false; } };
}
function eulaBox(eu){
  if (!eu) return '';
  const url = (eu.url || {})[LANG === 'uk' ? 'uk' : 'en'] || (eu.url || {}).en || '', a = eu.accepted;
  const how = {install:T('at install'), web:T('in the web interface'), cli:T('on the command line')};
  return `<label class="lic-eula"><input type="checkbox" id="eulaOk"><span>${T('I accept the')} <a href="${esc(url)}" target="_blank" rel="noopener">${T('FlowSphera License Agreement')}</a></span></label>
    ${a ? `<p class="note lic-eula-done">${T('Accepted here: version {v}, {when}, {who} {how}').replace('{v}', esc(a.version)).replace('{when}', esc(new Date(a.ts * 1000).toLocaleString(LANG === 'uk' ? 'uk-UA' : 'en-GB')))
      .replace('{who}', esc(a.by || '')).replace('{how}', how[a.how] || esc(a.how || ''))}</p>` : ''}`;
}
// edition badge under the logo: Community / Pro, coloured when a license ends soon or has ended; opens the license panel
function editionBadge(){
  const b = document.getElementById('edBadge'), ed = META.edition; if (!b || !ed) return;
  const pro = ed.status === 'active', left = ed.days_left;
  b.textContent = pro ? 'Pro' : 'Community';
  b.className = 'edbadge' + (pro ? ' pro' : '') + (pro && left != null && left < 30 ? ' warn' : '') + (LIC_BAD.includes(ed.status) ? ' crit' : '');
  b.title = (pro ? 'FlowSphera Pro' + (left != null ? Tn(left, ' · {n} day left', ' · {n} days left') : '') : `FlowSphera Community · ${T('up to')} ${fmtInt(ed.rps)} ${T('records/s')}`)
    + (ed.status === 'expired' ? T(' · license expired') : LIC_BAD.includes(ed.status) ? T(' · the license does not work here') : '') + ' — ' + T('edition and license');
  b.hidden = false;
  b.onclick = () => { state.view = 'settings'; state.setTab = 'license'; render(); };
}
// ===================== settings: one page, tabs on top =====================
const SET_TABS = () => [['general', T('General'), ICO.grid], ['devices', T('Devices'), DEV_ICON], ['flowcfg', T('Flow configuration'), ICO.flow],
  ...(isAdmin() ? [['users', T('Users'), USER_ICON], ['events', T('Events'), ICO.pulse], ['backups', T('Backups'), BK_ICON], ['reports', T('Reports'), REP_ICON], ['api', T('API'), API_ICON]] : []), ['license', T('License'), ICO.shield]];
function vSettings(){
  const tabs = SET_TABS(); if (!tabs.some(t => t[0] === state.setTab)) state.setTab = 'general';
  document.getElementById('view').innerHTML = `<nav class="settabs glass" role="tablist" aria-label="${T('Settings')}">${tabs.map(([k, l, ic]) =>
    `<button role="tab" data-tab="${k}" aria-selected="${k === state.setTab}" ${k === state.setTab ? '' : 'tabindex="-1"'}>${icon(ic, 16)}${l}</button>`).join('')}</nav><div id="setBody"></div>`;
  const bar = document.querySelector('.settabs');
  bar.querySelectorAll('button').forEach(b => b.onclick = () => { if (b.dataset.tab === state.setTab) return;
    if (state.ifEdit && !confirm(T('Discard unsaved interface changes?'))) return;
    state.setTab = b.dataset.tab; render(); });
  bar.addEventListener('keydown', e => { if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;   // arrow keys move between tabs
    const i = tabs.findIndex(t => t[0] === state.setTab), n = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length][0];
    state.setTab = n; render(); setTimeout(() => { const b = document.querySelector(`.settabs [data-tab="${n}"]`); if (b) b.focus(); }); });
  ({general:vGeneral, devices:vDevices, flowcfg:vFlowCfg, users:vUsers, events:vEventsCfg, backups:vBackups, reports:vReports, api:vApi, license:vLicense})[state.setTab]();
}
// (1.10.0) scheduled reports: a PDF of the last day / week / month e-mailed at its hour; Download and Send now any time
const REP_ICON = 'M4 2h7l3 3v11H4zM11 2v3h3M6.5 9h5M6.5 12h5';
const REP_EVERY = () => [['day', T('Daily')], ['week', T('Weekly')], ['month', T('Monthly')]];
// (2.4.0) every page that has something for a report: in the order of reports.SECTIONS (= the PDF's)
const REP_SECTIONS = () => ({summary:T('Totals'), chart:T('Traffic over time'), sites:T('Sites'), hosts:T('Busiest inside hosts'), outside:T('Outside networks (AS)'),
  conversations:T('Conversations'), applications:T('Applications'), services:T('Services'), countries:T('Countries'), ports:T('Ports'),
  networks:T('Your networks'), usage:T('Usage by host'), qos:T('Traffic classes (DSCP)'), interfaces:T('Interfaces'), capacity:T('Link capacity'),
  events:T('Security events'), devices:T('Devices')});
const REP_TRAFFIC = () => [['internet', T('Internet traffic')], ['internal', T('Traffic between inside hosts')], ['all', T('All traffic')]];
// weekday names in the language of the page (0 = Monday, as on the server); 5 Jan 2026 was a Monday
const WDAYS = () => [...Array(7)].map((_, i) => new Date(Date.UTC(2026, 0, 5 + i)).toLocaleDateString(LOC, {weekday:'long', timeZone:'UTC'}));
const repWhen = r => r.every === 'day' ? T('daily at {t}', {t:r.at}) : r.every === 'week' ? T('weekly: {day}, {t}', {day:WDAYS()[r.wday || 0], t:r.at})
  : T('monthly: day {n}, {t}', {n:r.mday || 1, t:r.at});
// the next sending and the days it covers, as the server works them out (reports.period): dates only, no clock
function repNext(r){
  const d0 = new Date(), today = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate()), [h, m] = (r.at || '07:00').split(':').map(Number);
  const day = (y, mo, dd) => new Date(y, mo, dd), wd = x => (x.getDay() + 6) % 7;
  let send = new Date(today), start;
  const past = x => x < today || (+x === +today && (d0.getHours() * 60 + d0.getMinutes()) >= h * 60 + m);
  if (r.every === 'day') { if (past(send)) send = day(send.getFullYear(), send.getMonth(), send.getDate() + 1); start = day(send.getFullYear(), send.getMonth(), send.getDate() - 1); }
  else if (r.every === 'week') { send = day(today.getFullYear(), today.getMonth(), today.getDate() + ((r.wday || 0) - wd(today) + 7) % 7);
    if (past(send)) send = day(send.getFullYear(), send.getMonth(), send.getDate() + 7); start = day(send.getFullYear(), send.getMonth(), send.getDate() - 7); }
  else { const n = r.mday || 1; send = day(today.getFullYear(), today.getMonth(), n); if (past(send)) send = day(send.getFullYear(), send.getMonth() + 1, n);
    start = day(send.getFullYear(), send.getMonth() - 1, n); }
  const end = day(send.getFullYear(), send.getMonth(), send.getDate() - 1), f = x => x.toLocaleDateString(LOC, {day:'numeric', month:'short'});
  return T('Next: {when}, covering {from} — {to}', {when:`${send.toLocaleDateString(LOC, {weekday:'short', day:'numeric', month:'short'})} ${r.at}`,
    from:f(start), to:f(end)});
}
// browsers still name some zones by their old names (Chromium: Europe/Kiev); the server's list has the new ones
const TZ_RENAMED = {'Europe/Kiev':'Europe/Kyiv', 'Europe/Uzhgorod':'Europe/Kyiv', 'Europe/Zaporozhye':'Europe/Kyiv', 'Asia/Calcutta':'Asia/Kolkata',
  'Asia/Saigon':'Asia/Ho_Chi_Minh', 'Asia/Katmandu':'Asia/Kathmandu', 'Asia/Rangoon':'Asia/Yangon', 'Atlantic/Faeroe':'Atlantic/Faroe',
  'America/Buenos_Aires':'America/Argentina/Buenos_Aires', 'Pacific/Truk':'Pacific/Chuuk', 'Etc/UTC':'UTC'};
// filters back as the words of the box: a device by its name, a named network with _ for its spaces (1.11.1)
const repFilters = f => (f || []).map(x => (x.neg ? '-' : '') + x.k + ':' + (x.k === 'device' ? ((META.devices || []).find(d => d.ip === x.v) || {}).name || x.v
  : x.k === 'net' ? netTyped(x.v) : x.v)).join(' ');
async function repDownload(q, btn, path = 'reports/pdf'){
  const old = btn.textContent; btn.disabled = true; btn.textContent = T('Making the PDF…');
  try {
    const r = await fetch(`api/${path}?` + new URLSearchParams(q));
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || r.status); }
    const name = (/filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') || '') || [])[1] || 'flowsphera-report.pdf';
    const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    return '';
  } catch (e) { return e.message; } finally { btn.disabled = false; btn.textContent = old; }
}
// (1.10.0) the mail server (SMTP) of Settings → General: the reports and the e-mail notifications send through it.
// A summary when it is set up, the form when it is not (or on Change); a test letter goes to any address.
const MAIL_ICON = 'M2 4h14v10H2zM2 4l7 6 7-6';
const mailReady = m => !!(m && m.host && m.sender);
// one line for the pages that send mail: where it goes through, or that it is not set up — with the way to General
const mailLine = m => mailReady(m)
  ? `<p class="note" style="margin:0 0 10px">${T('Mail goes through {server}', {server:`<span class="mono">${esc(m.host)}:${esc(m.port)}</span>`})} · <button class="lnk" data-go="mail">${T('Change in General')} →</button></p>`
  : `<p class="note" style="margin:0 0 10px;padding:8px 12px;border-radius:10px;background:rgba(255,195,77,.10);border:1px solid rgba(255,195,77,.35);color:var(--warn)">${T('The mail server is not set up: nothing is sent by e-mail.')} <button class="lnk" data-go="mail">${T('Set up the mail server')} →</button></p>`;
const wireMailLine = root => root.querySelectorAll('[data-go="mail"]').forEach(b => b.onclick = () => { state.setTab = 'general'; state.goMail = true; render(); });
function mailPanel(el, d){
  let open = false;
  const $ = id => document.getElementById(id);
  const draw = () => {
    if (!el.isConnected) return;
    el.classList.remove('loading');
    const m = d.mail, sec = {starttls:'STARTTLS', ssl:'SSL/TLS', none:T('none')};
    if (m.ready && !open) {
      el.innerHTML = `<div class="about"><div><span>${T('Server')}</span><b class="mono">${esc(m.host)}:${esc(m.port)}</b><span class="nat">${m.security === 'none' ? T('no encryption') : esc(sec[m.security])}${m.user ? ' · ' + esc(m.user) : ''}</span></div>
        <div><span>${T('From')}</span><b class="mono">${esc(m.sender)}</b><button class="lnk" id="rmChange">${T('Change')}</button></div></div>
        <div style="margin-top:10px"><button class="btn danger" type="button" id="rmDel">${T('Delete the mail server')}</button></div>`;
      $('rmChange').onclick = () => { open = true; draw(); };
      // (1.12.1) deleting it: asked for in a window of its own that says what stops working
      $('rmDel').onclick = () => {
        const md = openModal(T('Delete the mail server?'), esc(`${m.host}:${m.port}`), `<div class="form" style="padding:4px 2px">
          <p class="note" style="margin:0">${T('FlowSphera forgets the server, the login and the password. Until you set up another one:')}</p>
          <ul class="note" style="margin:0;padding-left:18px"><li>${T('scheduled reports are not sent (they stay, marked «not sent»);')}</li>
            <li>${T('e-mail notifications are switched off (their recipients are kept);')}</li><li>${T('Telegram, webhooks and the SIEM go on as before.')}</li></ul>
          <p class="err" id="rmDelErr" hidden></p>
          <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn danger" type="button" id="rmDelYes">${T('Delete')}</button><button class="btn" type="button" id="rmDelNo">${T('Cancel')}</button></div></div>`);
        document.getElementById('rmDelNo').onclick = md.close;
        document.getElementById('rmDelYes').onclick = async () => {
          try { d = await apiPost('mail/delete', {}); md.close(); open = false; draw(); }
          catch (x) { formErr('rmDelErr', x.message); } };
      };
      return;
    }
    el.innerHTML = `${m.ready ? '' : `<p class="note" style="color:var(--warn);margin:0 0 10px"><b>${T('Not set up yet: nothing is sent by e-mail.')}</b> ${T('Enter the SMTP server you send mail through — your own, Gmail or Microsoft 365 (with an app password), or a relay of your provider. FlowSphera only sends: no POP3 or IMAP is needed.')}</p>`}
      <form class="form" id="rmForm" novalidate>
      <div class="two"><label>${T('Mail server (SMTP)')}<input id="rmHost" value="${esc(m.host)}" placeholder="smtp.example.com" autocomplete="off"></label>
        <div class="two"><label>${T('Port')}<input id="rmPort" type="number" min="1" max="65535" value="${esc(m.port)}"></label>
          <label>${T('Encryption')}<select id="rmSec">${Object.entries(sec).map(([k, l]) => `<option value="${k}" ${m.security === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div></div>
      <label class="chk"><input type="checkbox" id="rmVerify" ${m.verify ? 'checked' : ''}>${T('Verify the certificate of the server')}</label>
      <div class="two"><label>${T('Login (empty: without a login)')}<input id="rmUser" value="${esc(m.user)}" autocomplete="off"></label>
        <label>${T('Password')}<input id="rmPass" type="password" autocomplete="new-password" placeholder="${m.password_set ? T('saved — leave empty to keep') : ''}"></label></div>
      <div class="two"><label>${T('From')}<input id="rmFrom" value="${esc(m.sender)}" placeholder="flowsphera@example.com"></label>
        <label>${T('Send a test letter to')}<input id="rmTo" value="${esc((d.to || [])[0] || '')}" placeholder="admin@example.com"></label></div>
      <p class="err" id="rmErr" hidden></p><p class="note" id="rmOk" hidden></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" type="submit">${T('Save')}</button><button class="btn" type="button" id="rmTest">${T('Send a test')}</button>${m.ready ? `<button class="btn" type="button" id="rmNo">${T('Cancel')}</button>` : ''}</div></form>`;
    const tls = () => { $('rmVerify').disabled = $('rmSec').value === 'none'; }; $('rmSec').onchange = tls; tls();
    const body = () => ({host:$('rmHost').value.trim(), port:Number($('rmPort').value), security:$('rmSec').value, verify:$('rmVerify').checked,
      user:$('rmUser').value.trim(), password:$('rmPass').value, sender:$('rmFrom').value.trim()});
    const say = (ok, msg) => { formErr('rmErr', ok ? '' : msg); const n = $('rmOk'); n.textContent = ok ? msg : ''; n.hidden = !ok; };
    if ($('rmNo')) $('rmNo').onclick = () => { open = false; draw(); };
    $('rmTest').onclick = async e => { const b = e.target, old = b.textContent; b.disabled = true; b.textContent = T('Sending…'); say(true, '');
      try { await apiPost('mail/test', Object.assign(body(), {to:$('rmTo').value.trim(), lang:LANG})); say(true, T('Sent — check the mailbox (and the spam folder).')); }
      catch (x) { say(false, x.message); } finally { b.disabled = false; b.textContent = old; } };
    $('rmForm').onsubmit = async e => { e.preventDefault(); say(true, '');
      try { d = await apiPost('mail', body()); open = false; draw(); } catch (x) { say(false, x.message); } };
  };
  draw();
}
// (1.10.0) a report of any period, made now — an attack or an outage the engineer has zoomed into: the period and the
// filters of the page come along; Download PDF for anyone, Send by e-mail for administrators
const dtLocal = t => { const d = new Date(t * 1000); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
async function openPeriodReport(){
  const now = Math.floor(Date.now() / 1000), t1 = isCustom() ? Math.min(state.to, now) : now, t0 = isCustom() ? state.from : now - rangeSecs();
  let mail = null; if (isAdmin()) { try { mail = (await (await fetch('api/mail')).json()).mail; } catch (e) {} }
  let tz = 'UTC'; try { const b = Intl.DateTimeFormat().resolvedOptions().timeZone; tz = TZ_RENAMED[b] || b; } catch (e) {}
  const secs = REP_SECTIONS();
  const md = openModal(T('Report for a period'), T('a PDF of any period, made now — e.g. an attack or an outage'), `<form class="form" id="opForm" novalidate style="padding:4px 2px">
    <label>${T('Name')}<input id="opName" maxlength="80" value="${esc(T('Report for a period'))}"></label>
    <div class="two"><label>${T('From')}<input id="opFrom" type="datetime-local" value="${dtLocal(t0)}"></label><label>${T('To')}<input id="opTo" type="datetime-local" value="${dtLocal(t1)}"></label></div>
    <p class="note" id="opLen" style="margin:0"></p>
    <div class="cols" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px">
      <label>${T('Traffic')}<select id="opT">${REP_TRAFFIC().map(([k, l]) => `<option value="${k}" ${state.traffic === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label>${T('Language')}<select id="opLang">${langs().map(([k, l]) => `<option value="${k}" ${LANG === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label></div>
    <div><label for="opF">${T('Filters')} <span class="nat">${T('— as in the search box; empty: all traffic')}</span></label><input id="opF" class="mono" value="${esc(repFilters(state.filters))}" placeholder="net:Office ip:10.0.0.5 -service:Telegram"></div>
    <fieldset style="border:0;padding:0;margin:0"><legend class="nat" style="margin-bottom:6px">${T('What the report holds')}</legend>
      <div class="repsecs" style="--rows:${Math.ceil(Object.keys(secs).length / 3)}">${Object.entries(secs).map(([k, l]) =>
        `<label class="chk"><input type="checkbox" data-sec="${k}" checked>${l}</label>`).join('')}</div></fieldset>
    ${isAdmin() ? `<label>${T('Send by e-mail to (optional)')}<textarea id="opTo2" rows="2" ${mailReady(mail) ? '' : 'disabled'} placeholder="${mailReady(mail) ? 'noc@example.com, boss@example.com' : esc(T('The mail server is not set up: nothing is sent by e-mail.'))}"></textarea></label>` : ''}
    <p class="err" id="opErr" hidden></p><p class="note" id="opOk" hidden></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" type="submit">${T('Download PDF')}</button>${isAdmin() ? `<button class="btn" type="button" id="opSend" ${mailReady(mail) ? '' : 'disabled'}>${T('Send')}</button>` : ''}<button class="btn" type="button" id="opNo">${T('Cancel')}</button></div></form>`, true);
  const $ = id => document.getElementById(id);
  const span = () => { const a = new Date($('opFrom').value).getTime() / 1000, b = new Date($('opTo').value).getTime() / 1000; return [Math.round(a), Math.round(b)]; };
  const len = () => { const [a, b] = span(), m = Math.round((b - a) / 60);
    $('opLen').textContent = !(b > a) ? T('The end must be after the start.') : m < 120 ? T('{n} min', {n:m}) : m < 2880 ? T('{n} h', {n:Math.round(m / 6) / 10}) : T('{n} d', {n:Math.round(m / 144) / 10}); };
  $('opFrom').oninput = len; $('opTo').oninput = len; len();
  filterGuide($('opF'));
  const body = () => { const f = [];
    for (const t of $('opF').value.trim().split(/\s+/).filter(Boolean)) { const p = qParse(t); if (p.err) throw new Error(p.err); if (!p.f) throw new Error(T('Not a filter: {v}', {v:t})); f.push(p.f); }
    const [a, b] = span(); if (!(b > a)) throw new Error(T('The end must be after the start.'));
    return {from:a, to:b, form:{name:$('opName').value.trim(), t:$('opT').value, f, lang:$('opLang').value, tz, to:$('opTo2') ? $('opTo2').value : '',
      sections:[...document.querySelectorAll('#opForm [data-sec]:checked')].map(c => c.dataset.sec)}}; };
  const say = (ok, msg) => { formErr('opErr', ok ? '' : msg); const n = $('opOk'); n.textContent = ok ? msg : ''; n.hidden = !ok; };
  $('opNo').onclick = md.close;
  $('opForm').onsubmit = async e => { e.preventDefault(); say(true, ''); let b; try { b = body(); } catch (x) { return say(false, x.message); }
    const err = await repDownload({from:b.from, to:b.to, form:JSON.stringify(b.form)}, e.submitter || $('opForm').querySelector('button[type=submit]'), 'report/pdf');
    if (err) say(false, err); };
  if ($('opSend')) $('opSend').onclick = async e => { say(true, ''); let b; try { b = body(); } catch (x) { return say(false, x.message); }
    const btn = e.target, old = btn.textContent; btn.disabled = true; btn.textContent = T('Sending…');
    try { const x = await apiPost('reports/send_once', b); say(true, '✓ ' + Tn(x.sent, 'sent to {n} recipient', 'sent to {n} recipients', {n:x.sent}) + ' · ' + x.period); }
    catch (x) { say(false, x.message); } finally { btn.disabled = false; btn.textContent = old; } };
}
// (1.11.0) API tokens for scripts, monitoring and integrations: created here, shown once, revoked here
const API_ICON = 'M6 5L2 9l4 4M12 5l4 4-4 4M10 3L8 15';
const TOKEN_SCOPES = () => ({read:[T('Read only'), T('what a viewer sees: every page’s data, events, devices')],
  write:[T('Read and change'), T('also what an administrator changes — devices, names, networks, events, reports — except users, tokens, the license and deleting backups')]});
function vApi(){
  const v = document.getElementById('setBody'), seq = renderSeq;
  const ex = `curl -k -H "Authorization: Bearer ftapi_…" \\\n  "${location.origin}/api/summary?range=24h&f=[]"`;
  v.innerHTML = `<div class="grid"><section class="glass panel s12">${ph(API_ICON, T('API tokens'), T('for scripts, monitoring and integrations · sent as Authorization: Bearer …'),
    `<button class="btn primary" id="tkNew">${T('New token')}</button>`)}<div id="tkList" class="loading"></div><p class="err" id="tkErr" hidden></p></section>
    <section class="glass panel s12">${ph('list', T('How to use'), T('the same JSON the pages use · every filter of the search box works'))}
      ${codeBox(ex, 'tkEx')}
      <div class="tw" style="margin-top:12px"><table class="compact"><tbody>${[['/api/summary?range=24h&f=[]', T('totals, against the period before')], ['/api/top?dim=int_ip&limit=10&range=24h&f=[]', T('busiest inside hosts (dim: ext_ip, service, country, asn, net…)')],
        ['/api/series?range=24h&f=[]', T('traffic over time')], ['/api/alerts?range=24h&f=[]', T('security events')], ['/api/devices', T('devices and their export health')]].map(([u, d]) =>
        `<tr><td class="mono" style="white-space:nowrap;font-size:12.5px">GET ${esc(u)}</td><td class="nat">${esc(d)}</td></tr>`).join('')}</tbody></table></div>
      <p class="note" style="margin:10px 0 0">${T('Periods: range=1h|6h|24h|7d|30d, or from/to in unix seconds; filters: f=[{"k":"net","v":"Office"}].')} <a href="https://github.com/telesphera/flowsphera/blob/main/docs/api.md" target="_blank" rel="noopener">${T('All endpoints')} ↗</a></p></section></div>`;
  let d = null;
  const $ = id => document.getElementById(id);
  const when = t => new Date(t * 1000).toLocaleString(LOC, {day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit'});
  const draw = () => {
    const el = $('tkList'); if (!el || seq !== renderSeq) return;
    el.classList.remove('loading');
    const now = Date.now() / 1000, sc = TOKEN_SCOPES();
    el.innerHTML = d.tokens.length ? `<div class="tw"><table class="compact"><thead><tr><th>${T('Name')}</th><th>${T('Access')}</th><th>${T('Token')}</th><th>${T('Created')}</th><th>${T('Last used')}</th><th>${T('Valid until')}</th><th></th></tr></thead><tbody>
      ${d.tokens.map(t => { const ended = t.expires && t.expires < now;
        return `<tr data-id="${esc(t.id)}"><td><b>${esc(t.name)}</b></td><td><span class="pill ${t.scope === 'write' ? 'warn' : ''}" title="${esc(sc[t.scope][1])}">${esc(sc[t.scope][0])}</span></td>
        <td class="mono">${esc(t.hint)}</td><td>${when(t.created)}<div class="nat">${esc(t.by || '')}</div></td>
        <td>${t.last_used ? `${when(t.last_used)}<div class="nat mono">${esc(t.last_ip)}</div>` : `<span class="nat">${T('never')}</span>`}</td>
        <td>${!t.expires ? `<span class="nat">${T('no end date')}</span>` : ended ? `<span class="pill crit">${T('ended')}</span> <span class="nat">${when(t.expires)}</span>` : when(t.expires)}</td>
        <td style="text-align:right"><button class="btn" data-a="del">${T('Revoke')}</button></td></tr>`; }).join('')}</tbody></table></div>`
      : `<div class="empty">${T('No tokens yet. A token lets a script or a monitoring system (Zabbix, Grafana, your own) read FlowSphera without a password: press New token.')}</div>`;
    el.querySelectorAll('[data-a="del"]').forEach(b => b.onclick = async () => { const t = d.tokens.find(x => x.id === b.closest('tr').dataset.id);
      if (!confirm(T('Revoke the token {name}? Scripts that use it stop working at once.', {name:t.name}))) return;
      try { d = await apiPost('tokens/delete', {id:t.id}); draw(); } catch (e) { formErr('tkErr', e.message); } });
  };
  const openNew = () => {
    const sc = TOKEN_SCOPES();
    const md = openModal(T('New token'), T('shown once — keep it like a password'), `<form class="form" id="tkForm" novalidate style="padding:4px 2px">
      <label>${T('Name')}<input id="tkName" maxlength="48" placeholder="${T('e.g. Zabbix, Grafana, backup script')}"></label>
      <fieldset style="border:0;padding:0;margin:0"><legend class="nat" style="margin-bottom:6px">${T('Access')}</legend>${Object.entries(sc).map(([k, [l, dsc]]) =>
        `<label class="chk" style="align-items:flex-start;margin-bottom:6px"><input type="radio" name="tkScope" value="${k}" ${k === 'read' ? 'checked' : ''}><span><b>${l}</b><br><span class="nat">${dsc}</span></span></label>`).join('')}</fieldset>
      <label>${T('Valid')}<select id="tkDays">${[[0, T('no end date')], [30, T('30 days')], [90, T('90 days')], [365, T('1 year')]].map(([k, l]) => `<option value="${k}" ${k === 365 ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <p class="err" id="tkFErr" hidden></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" type="submit">${T('Create the token')}</button><button class="btn" type="button" id="tkNo">${T('Cancel')}</button></div></form>`);
    $('tkNo').onclick = md.close; $('tkName').focus();
    $('tkForm').onsubmit = async e => { e.preventDefault(); formErr('tkFErr', '');
      try { const r = await apiPost('tokens', {name:$('tkName').value.trim(), scope:document.querySelector('[name="tkScope"]:checked').value, days:Number($('tkDays').value)});
        d = {tokens:r.tokens}; draw();
        md.root.querySelector('.modal').lastElementChild.outerHTML = `<div class="form" style="padding:4px 2px">
          <p class="note" style="margin:0;color:var(--warn)"><b>${T('Copy the token now: FlowSphera keeps only its fingerprint and cannot show it again.')}</b></p>
          ${codeBox(r.token, 'tkTok', 'mono', 'margin:0;padding:10px 104px 10px 12px;border-radius:10px;background:rgba(0,0,0,.35);white-space:pre-wrap;word-break:break-all')}
          ${codeBox(`curl -k -H "Authorization: Bearer ${r.token}" \\\n  "${location.origin}/api/summary?range=24h&f=[]"`, '', 'mono', 'margin:0;padding:10px 104px 10px 12px;border-radius:10px;background:rgba(0,0,0,.35);white-space:pre-wrap;word-break:break-all;font-size:12px')}
          <div><button class="btn primary" type="button" id="tkDone">${T('Done')}</button></div></div>`;
        $('tkDone').onclick = md.close; }
      catch (x) { formErr('tkFErr', x.message); } };
  };
  $('tkNew').onclick = openNew;
  (async () => { try { const r = await fetch('api/tokens'); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); d = j; draw(); }
    catch (e) { const el = $('tkList'); if (el) { el.classList.remove('loading'); el.innerHTML = `<p class="err">${esc(e.message)}</p>`; } } })();
}
function vReports(){
  const v = document.getElementById('setBody'), seq = renderSeq;
  v.innerHTML = `<div class="grid"><section class="glass panel s12">${ph(REP_ICON, T('Reports'), T('a PDF of the last day, week or month, e-mailed at its hour · the same numbers as the pages'),
    `<button class="btn" id="repOnce">${T('Report for a period')}</button> <button class="btn primary" id="repNew">${T('New report')}</button>`)}<div id="repMail"></div><div id="repList" class="loading"></div><p class="err" id="repErr" hidden></p></section></div>`;
  let d = null;
  const $ = id => document.getElementById(id);
  const when = t => new Date(t * 1000).toLocaleString(LOC, {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'});
  const draw = () => {
    const el = $('repList'); if (!el || seq !== renderSeq) return;
    el.classList.remove('loading');
    $('repMail').innerHTML = mailLine(d.mail); wireMailLine($('repMail'));
    el.innerHTML = d.reports.length ? `<div class="tw"><table class="compact"><thead><tr><th>${T('Report')}</th><th>${T('When')}</th><th>${T('Recipients')}</th><th>${T('Last sent')}</th><th>${T('Next')}</th><th></th></tr></thead><tbody>
      ${d.reports.map(r => { const s = d.status[r.id] || {}, to = r.to.length ? r.to : d.mail_to;
        const last = s.error && s.error_at > (s.sent || 0) ? `<span class="pill crit" title="${esc(s.error)}">${T('failed')}</span> <span class="nat" title="${esc(s.error)}">${esc(s.error.slice(0, 70))}</span>`
          : s.sent ? `${when(s.sent)}<div class="nat">${esc(s.sent_period)} · ${Tn(s.to, '{n} recipient', '{n} recipients', {n:s.to})}</div>` : `<span class="nat">${T('not yet')}</span>`;
        const next = !r.on ? '—' : s.blocked ? `<span class="pill warn">${T('not sent')}</span><div class="nat" style="font-family:var(--f-body)">${esc(s.blocked)}</div>` : s.next ? when(s.next) : '—';
        return `<tr data-id="${esc(r.id)}"><td><b>${esc(r.name)}</b>${r.on ? '' : ` <span class="pill">${T('off')}</span>`}<div class="nat">${esc(REP_TRAFFIC().find(x => x[0] === r.t)[1])}${r.f.length ? ' · <span class="mono">' + esc(repFilters(r.f)) + '</span>' : ''}</div></td>
          <td>${esc(repWhen(r))}<div class="nat">${esc(r.tz)} · ${esc((langs().find(x => x[0] === r.lang) || [, r.lang])[1])}</div></td>
          <td>${to.length ? esc(to.slice(0, 2).join(', ')) + (to.length > 2 ? ` +${to.length - 2}` : '') : `<span class="nat">${T('none')}</span>`}${r.to.length ? '' : `<div class="nat">${T('those of the notifications')}</div>`}</td>
          <td>${last}</td><td class="mono">${next}</td>
          <td style="white-space:nowrap;text-align:right"><button class="btn" data-a="pdf" title="${T('Download PDF')} · ${T('The last period, made now')}">PDF ↓</button> <button class="btn" data-a="send" ${s.blocked ? `disabled title="${esc(s.blocked)}"` : ''}>${T('Send now')}</button> <button class="btn" data-a="edit">${T('Edit')}</button> <button class="btn" data-a="del" title="${T('Delete')}" aria-label="${T('Delete')}">✕</button></td></tr>`; }).join('')}
      </tbody></table></div>` : `<div class="empty">${T('No reports yet. A weekly report for the management or a daily one for the duty engineer: press New report.')}</div>`;
    el.querySelectorAll('button[data-a]').forEach(b => b.onclick = async () => {
      const r = d.reports.find(x => x.id === b.closest('tr').dataset.id); formErr('repErr', '');
      if (b.dataset.a === 'edit') return openReport(r);
      if (b.dataset.a === 'pdf') return formErr('repErr', await repDownload({id:r.id}, b));
      if (b.dataset.a === 'del') { if (!confirm(T('Delete the report {name}?', {name:r.name}))) return;
        try { d = await apiPost('reports/delete', {id:r.id}); draw(); } catch (e) { formErr('repErr', e.message); } return; }
      const old = b.textContent; b.disabled = true; b.textContent = T('Sending…');
      try { const x = await apiPost('reports/send', {id:r.id}); b.textContent = '✓ ' + Tn(x.sent, 'sent to {n} recipient', 'sent to {n} recipients', {n:x.sent});
        setTimeout(async () => { try { d = await (await fetch('api/reports')).json(); draw(); } catch (e) { b.textContent = old; b.disabled = false; } }, 2500); }
      catch (e) { b.textContent = old; b.disabled = false; formErr('repErr', e.message); }
    });
  };
  // ---- the form of a new or a changed report (a modal): Download PDF tries it before it is saved
  const openReport = r => {
    const x = Object.assign({}, d.blank, r || {name:'', to:[]}), secs = REP_SECTIONS();
    let tz = x.tz; if (!r) { try { const b = Intl.DateTimeFormat().resolvedOptions().timeZone, n = TZ_RENAMED[b] || b; if (d.timezones.includes(n)) tz = n; } catch (e) {} }
    if (!r) x.lang = LANG;
    const md = openModal(r ? T('Edit the report') : T('New report'), r ? esc(r.name) : T('sent by e-mail as a PDF'), `<form class="form" id="rpForm" novalidate style="padding:4px 2px">
      ${d.mail_ready ? '' : `<p class="note" id="rpNoMail" style="margin:0;padding:8px 12px;border-radius:10px;background:rgba(255,195,77,.10);border:1px solid rgba(255,195,77,.35);color:var(--warn)">${T('The mail server is not set up: the report can be saved and downloaded, but it is not sent until you set up the mail server in Settings → General.')}</p>`}
      <label>${T('Name')}<input id="rpName" maxlength="80" value="${esc(x.name)}" placeholder="${T('e.g. Weekly traffic report')}"></label>
      <div class="cols" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px">
        <label>${T('How often')}<select id="rpEvery">${REP_EVERY().map(([k, l]) => `<option value="${k}" ${x.every === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label id="rpWdayL">${T('Day of the week')}<select id="rpWday">${WDAYS().map((l, i) => `<option value="${i}" ${+x.wday === i ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <label id="rpMdayL">${T('Day of the month')}<select id="rpMday">${[...Array(28)].map((_, i) => `<option value="${i + 1}" ${+x.mday === i + 1 ? 'selected' : ''}>${i + 1}</option>`).join('')}</select></label>
        <label>${T('At')}<input id="rpAt" type="time" value="${esc(x.at)}"></label>
        <label>${T('Language')}<select id="rpLang">${langs().map(([k, l]) => `<option value="${k}" ${x.lang === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label></div>
      <div style="display:flex;gap:6px 16px;align-items:center;flex-wrap:wrap"><label class="chk"><input type="checkbox" id="rpOn" ${x.on ? 'checked' : ''}>${T('Send on schedule')}</label><p class="note" id="rpWhen" style="margin:0"></p></div>
      <label>${T('Time zone')}<select id="rpTz">${d.timezones.map(z => `<option ${z === tz ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
      <label>${T('Recipients')}<textarea id="rpTo" rows="2" placeholder="${esc(d.mail_to.length ? T('empty: those of the notifications ({to})', {to:d.mail_to.join(', ')}) : 'noc@example.com, boss@example.com')}">${esc(x.to.join(', '))}</textarea></label>
      <label>${T('Traffic')}<select id="rpT">${REP_TRAFFIC().map(([k, l]) => `<option value="${k}" ${x.t === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <div><label for="rpF">${T('Filters')} <span class="nat">${T('— as in the search box; empty: all traffic')}</span></label><input id="rpF" class="mono" value="${esc(repFilters(x.f))}" placeholder="net:Office device:fw-main -service:Telegram"></div>
      <fieldset style="border:0;padding:0;margin:0"><legend class="nat" style="margin-bottom:6px">${T('What the report holds')}</legend>
        <div class="repsecs" style="--rows:${Math.ceil(Object.keys(secs).length / 3)}">${Object.entries(secs).map(([k, l]) =>
          `<label class="chk"><input type="checkbox" data-sec="${k}" ${x.sections.includes(k) ? 'checked' : ''}>${l}</label>`).join('')}</div></fieldset>
      <p class="err" id="rpErr" hidden></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" type="submit">${T('Save')}</button><button class="btn" type="button" id="rpPdf">${T('Download PDF')}</button><button class="btn" type="button" id="rpNo">${T('Cancel')}</button></div></form>`, true);
    const sched = () => ({every:$('rpEvery').value, wday:Number($('rpWday').value), mday:Number($('rpMday').value), at:$('rpAt').value || '07:00'});
    const hint = () => { const s = sched(); $('rpWdayL').hidden = s.every !== 'week'; $('rpMdayL').hidden = s.every !== 'month';
      $('rpWhen').textContent = repWhen(s) + ' · ' + repNext(s); };
    ['rpEvery', 'rpWday', 'rpMday'].forEach(id => $(id).onchange = hint); $('rpAt').oninput = hint; hint();
    filterGuide($('rpF'));
    const form = () => { const f = [];
      for (const t of $('rpF').value.trim().split(/\s+/).filter(Boolean)) { const p = qParse(t); if (p.err) throw new Error(p.err); if (!p.f) throw new Error(T('Not a filter: {v}', {v:t})); f.push(p.f); }
      return Object.assign(sched(), {id:r ? r.id : '', name:$('rpName').value.trim(), lang:$('rpLang').value, tz:$('rpTz').value, to:$('rpTo').value, t:$('rpT').value, f,
        sections:[...document.querySelectorAll('#rpForm [data-sec]:checked')].map(c => c.dataset.sec), on:$('rpOn').checked}); };
    $('rpNo').onclick = md.close;
    $('rpPdf').onclick = async e => { let f; try { f = form(); } catch (x) { return formErr('rpErr', x.message); }
      formErr('rpErr', await repDownload({form:JSON.stringify(Object.assign(f, {name:f.name || T('Report')}))}, e.target)); };
    $('rpForm').onsubmit = async e => { e.preventDefault(); formErr('rpErr', '');
      try { d = await apiPost('reports/save', form()); md.close(); draw(); } catch (x) { formErr('rpErr', x.message); } };
    $('rpName').focus();
  };
  $('repNew').onclick = () => d && openReport(null);
  $('repOnce').onclick = openPeriodReport;
  (async () => { try { const r = await fetch('api/reports'); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); d = j; draw(); }
    catch (e) { const el = $('repList'); if (el) { el.classList.remove('loading'); el.innerHTML = `<p class="err">${esc(e.message)}</p>`; } } })();
}
// (2.11.0) New versions. The web service looks at the published version every 12 hours (updates.py); an administrator
// sees «2.x.y available» in the top bar and in Settings → General, opens what is new, and upgrades from here: the page
// hands it to the root unit flowsphera-upgrade.path (confirmed with the own password) and shows the installer's log
// while it runs — the web service restarts in the middle, the page keeps asking until the new version answers
let UPD = null;
const UPD_BUSY = ['asked', 'running'];
const updWhen = t => new Date(t * 1000).toLocaleString(LOC, {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'});
async function updFetch(){ if (!isAdmin() || KIOSK.on) return null;
  try { const r = await fetch('api/update'); UPD = r.ok ? await r.json() : null; } catch (e) { UPD = null; } updPill(); return UPD; }
function updPill(){ const b = document.getElementById('updBtn'); if (!b) return;
  const busy = !!(UPD && UPD.upgrade && UPD.upgrade.state === 'running'), on = !!(UPD && (UPD.available || busy));
  b.hidden = !on; if (!on) return;
  b.textContent = busy ? T('Upgrading…') : T('{v} available', {v:verText(UPD.latest, UPD.latest_build)});
  b.title = busy ? T('FlowSphera is being upgraded') : T('A new FlowSphera version is published: what is new and how to upgrade'); }
function updLine(u){
  if (u.env_off) return T('Checking for new versions is turned off on this server (FT_UPDATE_CHECK=0).');
  if (!u.check) return T('Checking for new versions is off.');
  if (u.error && !u.latest) return T('The last check failed ({when}): {error}', {when:u.checked ? updWhen(u.checked) : '—', error:u.error});
  if (!u.checked) return T('The first check comes within a few minutes after the start.');
  return u.available ? T('FlowSphera {v} is published (checked {when}).', {v:verText(u.latest, u.latest_build), when:updWhen(u.checked)})
    : T('This is the newest version (checked {when}).', {when:updWhen(u.checked)}) + (u.error ? ' ' + T('The last check failed: {error}', {error:u.error}) : ''); }
function openUpdate(){
  const u = UPD; if (!u) return;
  const md = openModal(T('FlowSphera upgrade'), T('Installed: {v}', {v:verText(u.version, u.build)}), `<div class="form updform" id="updBody" style="padding:4px 2px"></div>`, true);
  const body = document.getElementById('updBody'), was = u.version + '.' + u.build;
  let timer = null, lost = 0;
  const stop = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const obs = new MutationObserver(() => { if (!body.isConnected) { stop(); obs.disconnect(); } }); obs.observe(document.getElementById('drawerRoot'), {childList:true});
  const logBox = t => `<pre class="updlog" id="updLog">${esc(t || T('Waiting for the server to start the upgrade…'))}</pre>`;
  const draw = () => { const x = UPD || u, st = (x.upgrade || {}).state, now = x.version + '.' + x.build;
    if (UPD_BUSY.includes(st) || lost) {
      body.innerHTML = `<p class="note updstate"><span class="spin"></span>${lost ? T('The web interface restarts with the new version — waiting for it…') : st === 'asked' ? T('Asked; the server starts the upgrade within seconds.') : T('Upgrading: download, database, services. Settings and data are kept. This takes a few minutes; this window may stay open or be closed.')}</p>${logBox(x.log)}`;
    } else if (st === 'done' && now !== was) {
      const hd = md.root.querySelector('.modal header .nat'); if (hd) hd.textContent = T('Installed: {v}', {v:verText(x.version, x.build)});
      body.innerHTML = `<p class="note ok">${T('FlowSphera {v} is installed.', {v:verText(x.version, x.build)})}</p>${logBox(x.log)}<div><button class="btn primary" id="updReload">${T('Reload the page')}</button></div>`;
      document.getElementById('updReload').onclick = () => location.reload();
    } else {
      const failed = ['failed', 'interrupted'].includes(st) || (st === 'done' && now === was && x.upgrade.started > (u._asked || Infinity));
      body.innerHTML = `${failed ? `<p class="err">${st === 'interrupted' ? T('The last upgrade was cut off ({when}). Run it again; the log of that try is below.', {when:updWhen(x.upgrade.started)}) : T('The upgrade did not finish (code {rc}). FlowSphera keeps running the version it had; the log is below.', {rc:x.upgrade.rc ?? '?'})}</p>${logBox(x.log)}` : ''}
        <p class="note">${updLine(x)}${x.available && x.news ? ` <a href="${esc(x.news)}" target="_blank" rel="noopener">${T('What is new in {v}', {v:x.latest})} ↗</a>` : ''}</p>
        ${x.available ? (x.can_upgrade ? `<form class="form" id="updForm" novalidate>
          <p class="note" style="margin:0">${T('Upgrade now downloads the new version, upgrades the database and restarts the services; the settings, the data and the license are kept. Collecting pauses briefly while the services restart.')}</p>
          <label>${T('Your password ({user}) to confirm', {user:esc(ME.name)})}<input id="updPass" type="password" autocomplete="current-password"></label>
          <p class="err" id="updErr" hidden></p>
          <div><button class="btn primary" type="submit" id="updOk" disabled>${T('Upgrade to {v} now', {v:verText(x.latest, x.latest_build)})}</button></div></form>`
          : `<p class="note" style="margin:0">${T('This installation learns to upgrade itself from here with this upgrade. Run once on the server:')}</p>`) : ''}
        ${x.available ? `<p class="note" style="margin:0">${x.can_upgrade ? T('Or on the server:') : ''}</p>${codeBox('sudo flowsphera upgrade', '', 'mono', 'margin:0;padding:10px 12px;border-radius:10px;background:rgba(0,0,0,.35)')}` : ''}`;
      const f = document.getElementById('updForm');
      if (f) { const pw = document.getElementById('updPass'), ok = document.getElementById('updOk');
        pw.addEventListener('input', () => { ok.disabled = !pw.value; }); pw.focus();
        f.onsubmit = async e => { e.preventDefault(); if (ok.disabled) return; ok.disabled = true; formErr('updErr', '');
          try { u._asked = Math.floor(Date.now() / 1000) - 5; UPD = await apiPost('update/run', {password:pw.value}); updPill(); draw(); poll(); }
          catch (err) { formErr('updErr', err.message); pw.select(); ok.disabled = false; } }; }
    }
    const lg = document.getElementById('updLog'); if (lg) lg.scrollTop = lg.scrollHeight; };
  // while it runs: every 2 s; the web service is away while it restarts (an error or a 502 from a proxy) — keep asking
  const poll = () => { stop(); timer = setTimeout(async () => { if (!body.isConnected) return;
    try { const r = await fetch('api/update'); if (r.status === 401) { location.reload(); return; } if (!r.ok) throw new Error(r.status); UPD = await r.json(); lost = 0; } catch (e) { lost++; }
    updPill(); draw(); const st = ((UPD || {}).upgrade || {}).state; if (lost || UPD_BUSY.includes(st)) poll(); }, 2000); };
  draw(); if (UPD_BUSY.includes((u.upgrade || {}).state)) poll();
}
async function updPanel(){
  const el = document.getElementById('updBody2'); if (!el) return;
  const u = await updFetch(); el.classList.remove('loading');
  if (!u) { el.innerHTML = `<p class="err">${T('API unavailable')}</p>`; return; }
  const last = u.upgrade || {};
  // (2.12.0) the Version card at the top says what this panel knows: the newest version, or a newer one with a way here
  const vs = document.getElementById('verState');
  if (vs) { const b = META.build > 1 ? esc(T('build {n}', {n: META.build})) + ' · ' : '';
    vs.innerHTML = u.available ? `<button class="lnk" id="toUpd">${T('{v} available', {v:esc(verText(u.latest, u.latest_build))})} →</button> · `
      : u.latest && !u.env_off && u.check ? `${b}<span class="ok">✓ ${T('the newest')}</span> · ` : b;
    const t = document.getElementById('toUpd'); if (t) t.onclick = () => document.getElementById('updBox').scrollIntoView({behavior:'smooth', block:'start'}); }
  el.innerHTML = `<div class="dnsrow">${u.env_off ? '' : seg('updChk', [['on', T('Every {n} hours', {n:u.every_h})], ['off', T('Off')]], u.check ? 'on' : 'off')}
      ${u.check && !u.env_off ? `<button class="btn" id="updNow">${T('Check now')}</button>` : ''}
      ${u.available || UPD_BUSY.includes(last.state) ? `<button class="btn primary" id="updOpen">${UPD_BUSY.includes(last.state) ? T('Upgrading…') : T('Upgrade to {v}…', {v:verText(u.latest, u.latest_build)})}</button>` : ''}
      <span class="nat" id="updMsg" role="status"></span></div>
    <p class="note">${updLine(u)}${u.available && u.news ? ` <a href="${esc(u.news)}" target="_blank" rel="noopener">${T('What is new in {v}', {v:u.latest})} ↗</a>` : ''}</p>
    <p class="nat">${T('Only the published version number is read (from GitHub, where the installer comes from); nothing about this server is sent.')}${last.state === 'done' && last.ended ? ' ' + T('Last upgrade from this page: {from} → {to}, {when}.', {from:verText(last.from, last.from_build), to:verText(last.to, last.to_build), when:updWhen(last.ended)}) : ''}</p>`;
  if (!u.env_off) wireSeg('updChk', async v => { try { await apiPost('update/config', {check:v === 'on'}); } catch (e) { document.getElementById('updMsg').textContent = e.message; return; } updPanel(); });
  const n = document.getElementById('updNow'); if (n) n.onclick = async () => { n.disabled = true; document.getElementById('updMsg').textContent = T('Checking…');
    try { UPD = await apiPost('update/check', {}); } catch (e) { document.getElementById('updMsg').textContent = e.message; n.disabled = false; return; } updPanel(); };
  const o = document.getElementById('updOpen'); if (o) o.onclick = openUpdate;
}
function vGeneral(){
  const ed = META.edition || {};
  // (1.10.0) one even row of four cards (as on Backups), the mail server under it: no panel shorter than its neighbour
  const card = (ic, k, v, sub) => `<section class="glass panel kcard gcard s3"><span class="ico">${icon(ICO[ic] || ic, 22)}</span><span class="k">${k}</span><span class="v">${v}</span><span class="nat">${sub}</span></section>`;
  document.getElementById('setBody').innerHTML = `<div class="grid">
    ${card('list', T('Version'), `FlowSphera ${esc(META.version || '—')}`, `<span id="verState">${META.build > 1 ? esc(T('build {n}', {n: META.build})) + ' · ' : ''}</span><a href="https://github.com/telesphera/flowsphera" target="_blank" rel="noopener">${T('Source code')} ↗</a>`)}
    ${card('shield', T('Edition'), ed.status === 'active' ? 'Pro' : 'Community', `<button class="lnk" id="toLic">${T('License')} →</button>`)}
    ${card('globe', T('Language'), `<select id="langSel" aria-label="${T('Language')}">${langs().map(([v, l]) => `<option value="${v}" lang="${v}" ${LANG === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`,
      T('only in this browser'))}
    ${card(USER_ICON, T('Account'), esc(ME.display || ME.name), `${ME.role === 'admin' ? T('Administrator') : T('Viewer')}${ME.source === 'ldap' ? ` · ${T('directory account')}` : ` · <button class="lnk" id="myPass">${T('Change my password')}</button>`}`)}
    <section class="glass panel s12" id="srvBox">${ph('pulse', T('Server state'), T('each part of FlowSphera on this server · checked every minute'))}<div id="srvBody" class="loading"></div></section>
    ${isAdmin() ? `<section class="glass panel s12" id="keepBox">${ph(DISK_ICON, T('Data retention'), T('how many days flow details are kept · at most what your license allows'))}<div id="keepBody" class="loading"></div></section>` : ''}
    ${isAdmin() ? `<section class="glass panel s12" id="chmBox">${ph(DISK_ICON, T('Database memory'), T('how much of the RAM the database (ClickHouse) may use · busy networks and long periods need more'))}<div id="chmBody" class="loading"></div></section>` : ''}
    ${isAdmin() ? `<section class="glass panel s12" id="updBox">${ph('pulse', T('Updates'), T('new FlowSphera versions · the upgrade from here'))}<div id="updBody2" class="loading"></div></section>` : ''}
    ${isAdmin() ? `<section class="glass panel s12" id="dnsBox">${ph('search', T('Host names from DNS'), T('reverse DNS (PTR) names of your inside hosts · what FlowSphera asks your DNS server'))}<div id="dnsBody" class="loading"></div></section>` : ''}
    ${isAdmin() ? `<section class="glass panel s12" id="glBox">${ph('sparkle', T('New Year garland'), T('a thin string of lights over the top bar from 20 December to 7 January · it blinks with the records received'))}<div id="glBody"></div></section>` : ''}
    ${isAdmin() ? `<section class="glass panel s12" id="mailBox">${ph(MAIL_ICON, T('Mail server'), T('e-mail (SMTP) for the reports and the e-mail notifications'))}<div id="mailBody" class="loading"></div></section>` : ''}</div>`;
  if (isAdmin()) (async () => { const el = document.getElementById('mailBody');
    try { const r = await fetch('api/mail'); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); mailPanel(el, j);
      if (state.goMail) { state.goMail = false; document.getElementById('mailBox').scrollIntoView({block:'start', behavior:'smooth'}); const h = document.getElementById('rmHost'); if (h) h.focus({preventScroll:true}); } }
    catch (e) { el.classList.remove('loading'); el.innerHTML = `<p class="err">${esc(e.message)}</p>`; } })();
  srvPanel();
  if (isAdmin()) { keepPanel(); chmPanel(); dnsPanel(); updPanel(); glPanel(); }
  if (state.goChm) { state.goChm = false; const b = document.getElementById('chmBox'); if (b) setTimeout(() => b.scrollIntoView({block:'start', behavior:'smooth'}), 50); }
  document.getElementById('langSel').onchange = e => { if (e.target.value !== LANG) setLang(e.target.value); };
  document.getElementById('toLic').onclick = () => { state.setTab = 'license'; render(); };
  const mp = document.getElementById('myPass'); if (mp) mp.onclick = openPassword;
}
ICO.sparkle = 'M9 2l1.6 5.4L16 9l-5.4 1.6L9 16l-1.6-5.4L2 9l5.4-1.6z';
// (2.14.1) the New Year garland for everyone: in its season or off (each user may still hide it for themself)
function glPanel(){
  const el = document.getElementById('glBody'); if (!el) return;
  const draw = () => { el.innerHTML = `<div class="dnsrow">${seg('glMode', [['on', T('On in its season')], ['off', T('Off for everyone')]], META.garland === false ? 'off' : 'on')} <span class="nat" id="glMsg" role="status"></span></div>
    <p class="note">${T('Never on a kiosk screen, in reports or when the system asks for reduced motion; no sound. Each user can hide it for themself until next year with the ✶ at its end.')}</p>`;
    wireSeg('glMode', async v => { const m = document.getElementById('glMsg');
      try { META.garland = (await apiPost('garland', {off:v === 'off'})).garland; draw(); garland(); document.getElementById('glMsg').textContent = T('Saved.'); }
      catch (e) { m.textContent = e.message; m.style.color = 'var(--crit)'; } }); };
  draw();
}
// (2.6.0) Host names from DNS: off / only the hosts a page shows / also in the background at 5, 20 or 50 lookups a
// second — a big network's DNS server, or one that forwards private PTR queries outside, is the administrator's call
async function dnsPanel(){
  const el = document.getElementById('dnsBody'); if (!el) return;
  let d; try { d = await fetch('api/dns').then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); return j; }); }
  catch (e) { el.classList.remove('loading'); el.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  let mode = d.mode, rate = d.rate;
  const when = t => new Date(t * 1000).toLocaleString(LOC, {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'});
  const say = {off:T('FlowSphera asks your DNS server nothing; hosts show the names you give them (Settings → Flow configuration → Hosts) or their address.'),
    shown:T('Only the inside hosts a page shows are looked up, each at most once an hour — as before 2.5. The search box finds a host by its DNS name only after it was shown.'),
    background:T('Also the inside hosts of the last {days} days, the busiest first (at most {max}), once a day each — so the search box finds any of them by name. At most {rate} lookups a second and 4 at a time: a slow DNS server gets fewer.', {days:d.days, max:d.max_hosts.toLocaleString(LOC), rate:'{rate}'})};
  const draw = () => {
    el.classList.remove('loading');
    el.innerHTML = `<div class="dnsrow">${seg('dnsMode', [['off', T('Off')], ['shown', T('Only shown hosts')], ['background', T('In the background')]], mode)}
      <label class="sel glass"${mode === 'background' ? '' : ' hidden'}><select id="dnsRate" aria-label="${T('Lookups a second')}">${d.rates.map(r => `<option value="${r}"${r === rate ? ' selected' : ''}>${T('{n} lookups a second', {n:r})}</option>`).join('')}</select></label>
      <button class="btn primary" id="dnsSave" disabled>${T('Save')}</button> <span class="nat" id="dnsMsg" role="status"></span></div>
      <p class="note">${say[mode].replace('{rate}', rate)}</p>
      <p class="nat">${mode === 'off' ? '' : T('Known now: {named} names for {asked} inside addresses asked.', {named:d.named.toLocaleString(LOC), asked:d.asked.toLocaleString(LOC)})}${d.last_pass && mode === 'background' ? ' ' + T('Last background pass {when}: {n} hosts.', {when:when(d.last_pass), n:d.last_hosts.toLocaleString(LOC)}) : ''}
      ${T('Only private addresses are looked up, with this server\'s own resolver. Turn it off or slow it down when your DNS server forwards private PTR queries to your provider.')}</p>`;
    const dirty = () => { document.getElementById('dnsSave').disabled = mode === d.mode && rate === d.rate; };
    wireSeg('dnsMode', v => { mode = v; draw(); dirty(); });
    document.getElementById('dnsRate').onchange = e => { rate = +e.target.value; draw(); dirty(); };
    document.getElementById('dnsSave').onclick = async () => { const m = document.getElementById('dnsMsg');
      try { d = await apiPost('dns', {mode, rate}); mode = d.mode; rate = d.rate; draw(); document.getElementById('dnsMsg').textContent = T('Saved.'); }
      catch (e) { m.textContent = e.message; m.style.color = 'var(--crit)'; } };
    dirty();
  };
  draw();
}
// (2.0.0 build 4) Data retention: the administrator keeps fewer days than the license allows (a small disk). Visual
// first: what the data takes now, per day, and after the choice; then the choice. Fewer days than kept now delete the
// older records (the collector, within a minute): confirmed with the admin's own password.
const DISK_ICON = 'M3 4.5c0-1.4 2.7-2.5 6-2.5s6 1.1 6 2.5v9c0 1.4-2.7 2.5-6 2.5s-6-1.1-6-2.5zM3 4.5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5M3 9c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5';
// (2.13.1) Database memory: a picture of the RAM first (the database's share, the rest for the system, the size the
// measured busy pages need at this server's records/s), then the size — own (kept through upgrades, like the
// installer's --ch-memory) or from the RAM. Applied by the root unit flowsphera-chmem.path: the database restarts while
// the collector keeps its records, then the collector and this web service restart (the page waits for it)
const gib = mb => (mb / 1024).toLocaleString(LANG, {maximumFractionDigits: mb % 1024 ? 2 : 0}) + ' GiB';
async function chmPanel(){
  const el = document.getElementById('chmBody'); if (!el) return;
  let c; try { const r = await fetch('api/chmemory'); c = await r.json(); if (!r.ok) throw new Error(c.error || r.status); }
  catch (e) { el.classList.remove('loading'); el.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  el.classList.remove('loading');
  const st = (c.change || {}).state, busy = UPD_BUSY.includes(st), ram = c.ram_mb || 0, mb = c.mb || 0, need = c.need_mb;
  const pct = v => Math.max(0, Math.min(100, v / ram * 100)).toFixed(2);
  const sizes = c.sizes || [], forRate = sizes.find(x => x.name === c.for_rate), rate = (c.rate || 0).toLocaleString(LANG);
  const short = need && mb < need, fits = forRate ? forRate.fits !== false : true;
  // (2.13.1) the server sizes measured in the Lab: the current one, the one for this server's records/s, those it has no RAM for
  // (2.14.1, Yegor 17.12) a size above the license's records/s is shown but not offered: it is for FlowSphera Pro with more
  const tile = x => { const mine = x.name === c.for_rate, lic = x.licensed === false, no = x.fits === false || lic;
    return `<button class="chmsize${c.size === x.name ? ' cur' : ''}${mine ? ' mine' : ''}${no ? ' no' : ''}" data-size="${x.name}" ${no || busy || !c.can_change ? 'disabled' : ''}
      title="${esc(lic ? T('Your license allows up to {r} records/s: size {s} is for FlowSphera Pro with more', {r:(c.lic_rps || 0).toLocaleString(LANG), s:x.name}) : no ? T('Needs a server with {r} of RAM and {c} processors', {r:gib(x.ram_mb), c:x.vcpu}) : T('Give the database {n}', {n:gib(x.ch_mb)}))}">
      <span class="hd"><b>${x.name}</b>${c.size === x.name ? `<span class="pill ok">${T('now')}</span>` : mine ? `<span class="pill info">${T('for your records/s')}</span>` : ''}</span>
      <span class="k">${T('up to {r} records/s', {r:x.rate.toLocaleString(LANG)})}</span>
      <span class="nat">${T('server {r} · {c} processors', {r:gib(x.ram_mb), c:x.vcpu})}</span>
      <span class="nat">${T('database {n}', {n:gib(x.ch_mb)})}</span>${lic ? `<span class="nat warn">${T('needs FlowSphera Pro')}</span>` : no ? `<span class="nat warn">${T('needs a bigger server')}</span>` : ''}</button>`; };
  el.innerHTML = `${ram ? `<div class="chmbar" role="img" aria-label="${esc(T('Database {db} of {ram} RAM', {db:gib(mb), ram:gib(ram)}))}">
      <span class="db${short ? ' short' : ''}" style="width:${pct(mb)}%">${T('Database')} · ${gib(mb)}</span><span class="sys">${T('System and FlowSphera')} · ${gib(Math.max(0, ram - mb))}</span>
      ${need ? `<i class="need" style="left:${pct(Math.min(need, ram))}%" title="${esc(T('size {s} for {r} records/s', {s:c.for_rate, r:rate}))}"></i>` : ''}</div>
    ${need ? `<div class="chmscale nat"><span class="needl${Math.min(need, ram) / ram > .6 ? ' end' : ''}" style="left:${pct(Math.min(need, ram))}%">${T('size {s} for {r} records/s: {n}', {s:c.for_rate, r:rate, n:gib(need)})}</span></div>` : '<div class="chmscale"></div>'}` : ''}
    ${sizes.length ? `<div class="chmsizes">${sizes.map(tile).join('')}</div>` : ''}
    <p class="note">${ram ? T('The server has {n} of RAM and {c} processors.', {n:gib(ram), c:c.vcpu || '?'}) + ' ' : ''}${c.size ? T('Size {s}: {n} for the database, kept through upgrades.', {s:c.size, n:gib(mb)}) : c.own ? T('Your own size: {n}. It is kept through upgrades.', {n:gib(mb)}) : (c.cap_mb && c.auto_mb >= c.cap_mb ? T('Sized from the RAM and your license: {n}.', {n:gib(mb)}) : T('Sized from the RAM: {n} (half of it, at most 8 GiB).', {n:gib(mb)}))}
      ${c.rate != null ? ' ' + T('The devices send {r} records/s now.', {r:rate}) : ''}
      ${c.limited ? ' ' + T('Your own size {n} is kept: it comes back with a license that allows it.', {n:gib(c.own)}) : ''}
      ${c.cap_size ? ' ' + T('Your license allows {r} records/s: the database gets at most size {s} ({n}).', {r:(c.lic_rps || 0).toLocaleString(LANG), s:c.cap_size, n:gib(c.cap_mb)}) + ` <button class="lnk" id="chmLic">${T('License')} →</button>` : ''}
      ${c.above ? ` <span class="warn">${T('More than {r} records/s was not measured in our Lab: write to flowsphera@telesphera.net about the server for it.', {r:(sizes.length ? sizes[sizes.length - 1].rate : 0).toLocaleString(LANG)})}</span>`
        : short ? (fits ? ` <span class="warn">${T('That is less than size {s} was measured with: pages of a day may fail with «Not enough memory» when several people open them.', {s:c.for_rate})}</span>`
        : ` <span class="warn">${T('This server is smaller than size {s} needs for this rate: {r} of RAM and {c} processors. Add RAM and processors to the server.', {s:c.for_rate, r:gib(forRate.ram_mb), c:forRate.vcpu})}</span>`) : ''}</p>
    ${st === 'failed' || st === 'interrupted' ? `<p class="err">${T('The last change did not finish: {msg}', {msg:esc((c.change || {}).msg || st)})}</p>` : ''}
    ${st === 'postponed' && c.follow_pending ? `<p class="note">${T('The license changed: the database memory follows it once the running backup or upgrade is over.')}</p>` : ''}
    ${!c.can_change ? `<p class="note">${T('This installation learns to change it from here with the next upgrade. On the server:')}</p>${codeBox('sudo flowsphera upgrade --size S', '', 'mono', 'margin:0;padding:10px 12px;border-radius:10px;background:rgba(0,0,0,.35)')}`
      : busy ? `<p class="note updstate"><span class="spin"></span>${T('Changing: the database restarts, then the web interface. Records keep being collected meanwhile.')}</p>`
      : `<details class="chmown"${c.own && !c.size ? ' open' : ''}><summary>${T('Your own size')}</summary><div class="dnsrow"><label>${T('Size, GiB')} <input id="chmVal" type="number" step="0.25" min="${(c.min_mb / 1024).toFixed(2)}" max="${((c.max_mb || 0) / 1024).toFixed(2)}" value="${(Math.max(mb, need && fits ? need : 0) / 1024).toFixed(2)}"></label>
          <button class="btn primary" id="chmSet">${T('Apply…')}</button>
          ${c.own ? `<button class="btn" id="chmAuto">${T('Back to the size from the RAM ({n})…', {n:gib(c.auto_mb || 0)})}</button>` : ''}
          <span class="nat" id="chmMsg" role="status">${(c.cap_mb && c.cap_mb <= (c.server_max_mb || c.max_mb) ? T('from {lo} to {hi} with your license', {lo:gib(c.min_mb), hi:gib(c.max_mb || 0)}) : T('from {lo} to {hi} on this server', {lo:gib(c.min_mb), hi:gib(c.max_mb || 0)}))}</span></div></details>`}`;
  if (busy) { setTimeout(chmWait, 2000); return; }
  const go = (want, n, name) => chmConfirm(want, want === 'auto' ? c.auto_mb : n || want, name);
  el.querySelectorAll('.chmsize[data-size]:not([disabled])').forEach(t => t.onclick = () => { const x = sizes.find(z => z.name === t.dataset.size); go(x.name, x.ch_mb, x.name); });
  const b = document.getElementById('chmSet'); if (b) b.onclick = () => { const v = Math.round(parseFloat(document.getElementById('chmVal').value) * 1024);
    if (!(v >= c.min_mb && v <= c.max_mb)) { const m = document.getElementById('chmMsg'); m.textContent = (c.cap_mb && c.cap_mb <= (c.server_max_mb || c.max_mb) ? T('from {lo} to {hi} with your license', {lo:gib(c.min_mb), hi:gib(c.max_mb)}) : T('from {lo} to {hi} on this server', {lo:gib(c.min_mb), hi:gib(c.max_mb)})); m.classList.add('warn'); return; } go(v); };
  const a = document.getElementById('chmAuto'); if (a) a.onclick = () => go('auto');
  const l = document.getElementById('chmLic'); if (l) l.onclick = () => { state.setTab = 'license'; render(); };
}
function chmConfirm(want, mb, name){
  const md = openModal(T('Database memory'), name ? T('Size {s}: {n} for the database', {s:name, n:gib(mb || 0)}) : T('{n} for the database', {n:gib(mb || 0)}), `<form class="form" id="chmForm" novalidate style="padding:4px 2px">
    <p class="note" style="margin:0">${T('The database restarts with the new size (about half a minute), then the web interface. The collector keeps the records meanwhile and writes them when the database is back; pages wait.')}</p>
    <label>${T('Your password ({user}) to confirm', {user:esc(ME.name)})}<input id="chmPass" type="password" autocomplete="current-password"></label>
    <p class="err" id="chmErr" hidden></p><div><button class="btn primary" type="submit" id="chmOk" disabled>${T('Change')}</button></div></form>`);
  const pw = document.getElementById('chmPass'), ok = document.getElementById('chmOk');
  pw.addEventListener('input', () => { ok.disabled = !pw.value; }); pw.focus();
  document.getElementById('chmForm').onsubmit = async e => { e.preventDefault(); if (ok.disabled) return; ok.disabled = true; formErr('chmErr', '');
    try { await apiPost('chmemory/set', {mb:want, password:pw.value}); md.close(); chmPanel(); }
    catch (err) { formErr('chmErr', err.message); pw.select(); ok.disabled = false; } };
}
// while the change runs the web service restarts: keep asking until it answers with a finished state
async function chmWait(){
  const el = document.getElementById('chmBody'); if (!el || !el.isConnected) return;
  try { const r = await fetch('api/chmemory'); if (r.status === 401) { location.reload(); return; } if (!r.ok) throw new Error(r.status);
    const c = await r.json(); if (UPD_BUSY.includes((c.change || {}).state)) { setTimeout(chmWait, 2000); return; } }
  catch (e) { setTimeout(chmWait, 2000); return; }
  chmPanel();
}
async function keepPanel(){
  const el = document.getElementById('keepBody'); if (!el) return;
  let d; try { d = await fetch('api/retention').then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); return j; }); }
  catch (e) { el.classList.remove('loading'); el.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  el.classList.remove('loading');
  const est = n => d.per_day ? fmtB(d.per_day * n) : '—';
  const stat = (k, v, sub) => `<div class="kstat"><span class="k">${k}</span><span class="v">${v}</span><span class="nat">${sub}</span></div>`;
  const quick = [7, 14, 30, 90, 365].filter(n => n < d.max);
  const draw = () => { el.innerHTML = `<div class="kstats">
      ${stat(T('Kept now'), Tn(d.keep_days, '{n} day', '{n} days', {n: d.keep_days}), d.choice ? T('your choice · the license allows {max}', {max: d.max}) : T('as long as the license allows'))}
      ${stat(T('On disk now'), fmtB(d.bytes), Tn(d.days_stored, 'over {n} day of records', 'over {n} days of records', {n: d.days_stored}))}
      ${stat(T('About a day'), est(1), T('records and the totals of long periods'))}
      ${stat(T('With your choice'), `<span id="kpEst">${est(d.keep_days)}</span>`, T('estimate at today\'s traffic'))}</div>
    <form class="form keepform" id="kpForm" novalidate>
      <label>${T('Keep flow details, days')}<span class="kpin"><input id="kpDays" type="number" min="${d.min}" max="${d.max}" step="1" value="${d.keep_days}" inputmode="numeric"></span></label>
      <div class="kpq">${quick.map(n => `<button type="button" class="btn sm" data-kd="${n}">${Tn(n, '{n} day', '{n} days', {n})}</button>`).join('')}<button type="button" class="btn sm" data-kd="${d.max}">${T('Most: {n}', {n: d.max})}</button></div>
      <button class="btn primary" type="submit" id="kpSave" disabled>${T('Save')}</button></form>
    <p class="note" id="kpNote">${T('Your license keeps at most {max} days; choose any fewer. Long-period pages (Capacity, Usage, Events learning) see only what is kept.', {max: d.max})}</p>
    <p class="err" id="kpErr" hidden></p>`;
    const inp = document.getElementById('kpDays'), save = document.getElementById('kpSave');
    const val = () => { const n = Math.round(+inp.value); return Number.isFinite(n) ? n : 0; };
    const check = () => { const n = val(), ok = n >= d.min && n <= d.max; save.disabled = !ok || n === d.keep_days;
      document.getElementById('kpEst').textContent = ok ? est(n) : '—'; formErr('kpErr', ok ? '' : T('Choose {min} to {max} days: your edition keeps at most {max}', {min: d.min, max: d.max}));
      const nt = document.getElementById('kpNote'); nt.classList.toggle('warnline', ok && n < d.keep_days);
      nt.textContent = ok && n < d.keep_days ? T('Records older than {n} days will be deleted within a minute. It cannot be undone.', {n}) : T('Your license keeps at most {max} days; choose any fewer. Long-period pages (Capacity, Usage, Events learning) see only what is kept.', {max: d.max}); };
    inp.addEventListener('input', check);
    el.querySelectorAll('[data-kd]').forEach(b => b.onclick = () => { inp.value = b.dataset.kd; check(); });
    document.getElementById('kpForm').onsubmit = e => { e.preventDefault(); if (save.disabled) return; const n = val();
      if (n >= d.keep_days) return send({days: n});
      const md = openModal(T('Keep fewer days'), '', `<form class="form" id="kpcForm" novalidate style="padding:4px 2px">
        <p class="note" style="margin:0">${T('Flow details older than {n} days are deleted within a minute, the totals of long periods too. About {size} is freed. It cannot be undone; a backup made before keeps them.', {n, size: `<b>${est(Math.max(0, d.days_stored - n))}</b>`})}</p>
        <label>${T('Your password ({user}) to confirm', {user: esc(ME.name)})}<input id="kpPass" type="password" autocomplete="current-password"></label>
        <p class="err" id="kpcErr" hidden></p>
        <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn danger" type="submit" id="kpcOk" disabled>${Tn(n, 'Keep {n} day', 'Keep {n} days', {n})}</button><button class="btn" type="button" id="kpcNo">${T('Cancel')}</button></div></form>`);
      const pw = document.getElementById('kpPass'), ok = document.getElementById('kpcOk');
      pw.addEventListener('input', () => { ok.disabled = !pw.value; }); pw.focus();
      document.getElementById('kpcNo').onclick = md.close;
      document.getElementById('kpcForm').onsubmit = async ev => { ev.preventDefault(); if (ok.disabled) return; ok.disabled = true; formErr('kpcErr', '');
        try { await send({days: n, password: pw.value}, true); md.close(); } catch (err) { formErr('kpcErr', err.message); pw.select(); ok.disabled = false; } }; };
  };
  const send = async (body, raise) => { try { d = await apiPost('retention', body); META.edition = Object.assign(META.edition || {}, {keep_days: d.keep_days, retention_choice: d.choice}); draw(); }
    catch (err) { if (raise) throw err; formErr('kpErr', err.message); } };
  draw();
}
// (1.8.4) a table of settings rows: each added with a checked form, changed or deleted in its row, saved at once.
// o: {id, admin, fields:[{k, label, opts:[[v, label]], ph, max, mono, num, def}], cols (grid of the form), items,
//     check(row, index of the row being changed or -1) -> {err, bad:[keys], hint, warn}, show(item, key) -> html,
//     extraHead / extra(item) for more columns, save(list) -> Promise of the new items, delAsk(item) -> text, empty, hint}
function rowTable(el, o){
  let items = o.items.slice(), edit = null;
  const F = o.fields, ID = o.id;
  const ctl = (f, v, id) => f.opts
    ? `<select id="${id}" aria-label="${esc(f.label)}">${f.opts.map(([k, l]) => `<option value="${esc(k)}" ${String(v) === String(k) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`
    : `<input id="${id}" class="${f.mono ? 'mono' : ''}" ${f.num ? 'inputmode="numeric"' : ''} maxlength="${f.max || 64}" placeholder="${esc(f.ph || '')}" value="${esc(v == null ? '' : v)}" autocomplete="off" aria-label="${esc(f.label)}">`;
  const read = pre => Object.fromEntries(F.map((f, i) => { const x = document.getElementById(pre + i); if (!x) return [f.k, ''];
    if (f.num && x.value !== x.value.replace(/\D/g, '')) x.value = x.value.replace(/\D/g, ''); return [f.k, x.value.trim()]; }));
  const cell = (it, f) => o.show ? o.show(it, f.k) : esc(it[f.k]);
  const fail = e => { const x = el.querySelector('.rterr'); if (x) { x.textContent = e ? e.message || e : ''; x.hidden = !e; } };
  const save = async list => { fail(''); try { items = await o.save(list); edit = null; draw(); return true; } catch (e) { fail(e); return false; } };
  const draw = () => {
    el.classList.remove('loading');
    el.innerHTML = `${o.admin ? `<form class="form pnadd rtadd" id="${ID}Add" novalidate style="grid-template-columns:${o.cols}">
        ${F.map((f, i) => `<label>${esc(f.label)}${ctl(f, f.def == null ? '' : f.def, ID + 'A' + i)}</label>`).join('')}
        <button class="btn primary" type="submit" id="${ID}Go">${T('Add')}</button><p class="note pnhint" id="${ID}Hint"></p></form>` : ''}
      ${items.length ? `<div class="tw"><table class="pntbl"><thead><tr>${F.map(f => `<th>${esc(f.label)}</th>`).join('')}${o.extraHead ? `<th>${o.extraHead}</th>` : ''}${o.admin ? '<th></th>' : ''}</tr></thead><tbody>
        ${items.map((it, i) => i === edit
          ? `<tr class="pnedit">${F.map((f, j) => `<td>${ctl(f, it[f.k], ID + 'E' + j)}</td>`).join('')}${o.extraHead ? `<td class="note" id="${ID}EHint"></td>` : ''}
            <td class="acts"><button class="btn primary" id="${ID}EOk">${T('Save')}</button> <button class="btn" id="${ID}ENo">${T('Cancel')}</button></td></tr>`
          : `<tr>${F.map(f => `<td>${cell(it, f)}</td>`).join('')}${o.extraHead ? `<td class="note">${o.extra(it)}</td>` : ''}
            ${o.admin ? `<td class="acts"><button class="btn" data-re="${i}" ${edit !== null ? 'disabled' : ''}>${T('Edit')}</button> <button class="btn danger" data-rd="${i}" ${edit !== null ? 'disabled' : ''}>${T('Delete')}</button></td>` : ''}</tr>`).join('')}
        </tbody></table></div>` : `<div class="empty">${o.empty}</div>`}
      <p class="err rterr" hidden></p>`;
    if (!o.admin) return;
    const go = document.getElementById(ID + 'Go'), hint = document.getElementById(ID + 'Hint');
    const check = () => { const row = read(ID + 'A'), filled = F.some(f => !f.opts && row[f.k]);
      const r = filled ? o.check(row, -1) || {} : {};
      F.forEach((f, i) => document.getElementById(ID + 'A' + i).classList.toggle('bad', (r.bad || []).includes(f.k)));
      go.disabled = !filled || !!r.err || !!(r.bad || []).length;
      hint.classList.toggle('warn', !!r.err || !!r.warn);
      hint.innerHTML = !filled ? o.hint : r.err ? esc(r.err) : (r.hint || ''); };
    F.forEach((f, i) => document.getElementById(ID + 'A' + i).addEventListener('input', check)); check();
    document.getElementById(ID + 'Add').onsubmit = async e => { e.preventDefault(); check(); if (go.disabled) return;
      const row = read(ID + 'A'), r = o.check(row, -1) || {};
      if (await save(r.replace != null ? items.map((x, i) => i === r.replace ? row : x) : [...items, row])) { const f = document.getElementById(ID + 'A' + F.findIndex(x => !x.opts)); if (f) f.focus(); } };
    el.querySelectorAll('[data-re]').forEach(b => b.onclick = () => { edit = +b.dataset.re; draw(); const f = document.getElementById(ID + 'E' + F.findIndex(x => !x.opts)); if (f) { f.focus(); f.select(); } });
    el.querySelectorAll('[data-rd]').forEach(b => b.onclick = async () => { const it = items[+b.dataset.rd];
      if (confirm(o.delAsk(it))) await save(items.filter(x => x !== it)); });
    if (edit !== null) {
      const ok = document.getElementById(ID + 'EOk'), eh = document.getElementById(ID + 'EHint');
      const echk = () => { const row = read(ID + 'E'), r = o.check(row, edit) || {};
        F.forEach((f, i) => document.getElementById(ID + 'E' + i).classList.toggle('bad', (r.bad || []).includes(f.k)));
        ok.disabled = !!r.err || !!(r.bad || []).length; ok.title = r.err || '';
        if (eh) eh.textContent = r.err || ''; };
      F.forEach((f, i) => document.getElementById(ID + 'E' + i).addEventListener('input', echk)); echk();
      const commit = () => { if (!ok.disabled) save(items.map((x, i) => i === edit ? read(ID + 'E') : x)); };
      ok.onclick = commit; document.getElementById(ID + 'ENo').onclick = () => { edit = null; draw(); };
      F.forEach((f, i) => document.getElementById(ID + 'E' + i).addEventListener('keydown', e => { if (e.key === 'Enter') commit(); else if (e.key === 'Escape') { edit = null; draw(); } }));
    } };
  draw();
  // something typed in the add form or a row being changed counts as unsaved
  return {set:list => { items = list.slice(); edit = null; draw(); },      // (2.12.0) the table changed elsewhere (Names from DNS)
    dirty:() => edit !== null || (o.admin && F.some((f, i) => { const x = document.getElementById(ID + 'A' + i); return x && !f.opts && x.value.trim() !== ''; }))};
}
// addresses as people type them: an IPv4 / IPv6 address, a network with net=true, AS<number> with asn=true
function addrOk(v, net, asn){
  if (asn && /^AS\d{1,10}$/i.test(v)) return true;
  const [a, pre, extra] = v.split('/');
  if (extra !== undefined || (pre !== undefined && (!net || !/^\d{1,3}$/.test(pre)))) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) return a.split('.').every(x => +x <= 255) && (pre === undefined || +pre <= 32);
  return a.includes(':') && /^[0-9a-f:.]+$/i.test(a) && (a.match(/::/g) || []).length <= 1 && (pre === undefined || +pre <= 128);
}
// (1.8.4) a name of yours for one port, from the report (Ports page): the same rules as the table in Flow configuration
async function openPortName(proto, port){
  let d; try { d = await api('ports'); } catch (e) { alert(e.message); return; }
  const have = d.items.find(x => x.proto === proto && x.port === port), def = have ? have.default : (d.known[`${proto}/${port}`] || (port < 1024 ? `${proto.toUpperCase()}/${port}` : `${proto.toUpperCase()} other`));
  const m = openModal(T('Name of {p}', {p:`${proto.toUpperCase()} ${port}`}), T('FlowSphera calls it: {name}', {name:esc(def)}), `<form class="form" id="opnForm" novalidate>
    <label>${T('Name')}<input id="opnName" maxlength="40" value="${esc(have ? have.name : '')}" placeholder="${T('HTTPS management')}" autocomplete="off"></label>
    <p class="note" style="margin:0">${T('New records get the name at once; the records of the last 30 days within a minute, the totals of longer periods after the current hour.')} ${T('All names: Settings → Flow configuration.')}</p>
    <p class="err" id="opnErr" hidden></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" type="submit" id="opnOk">${T('Save')}</button>${have ? `<button class="btn danger" type="button" id="opnDel">${T('Delete the name')}</button>` : ''}</div></form>`);
  const inp = document.getElementById('opnName'), ok = document.getElementById('opnOk');
  const chk = () => { ok.disabled = !inp.value.trim(); }; inp.addEventListener('input', chk); chk(); inp.focus(); inp.select();
  const put = async list => { try { await apiPost('ports', {items:list.map(({proto, port, name}) => ({proto, port, name}))}); m.close(); render(); } catch (e) { formErr('opnErr', e.message); } };
  const rest = d.items.filter(x => !(x.proto === proto && x.port === port));
  document.getElementById('opnForm').onsubmit = e => { e.preventDefault(); if (!ok.disabled) put([...rest, {proto, port, name:inp.value.trim()}]); };
  const del = document.getElementById('opnDel'); if (del) del.onclick = () => put(rest);
}
// ===================== Settings → Flow configuration: how FlowSphera names and treats the traffic =====================
// (1.8.4) own port names (a table, added with a form) and the roles of our services (from the Events tab)
// (2.4.0, GitHub issue #2) the Flow configuration tables as CSV and back. Read: a UTF-8 BOM, «,» «;» or a tab (the
// first line decides — a Ukrainian Excel saves «;»), quotes, an optional header; written: «,» + BOM so Excel shows the
// names right. An import adds and replaces rows by their key and keeps the rest; the server checks every row as before.
function csvParse(text){
  text = String(text).replace(/^﻿/, '');
  const first = text.split(/\r?\n/, 1)[0], d = [';', '\t', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) { const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === d) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c; }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.map(r => r.map(x => x.trim())).filter(r => r.some(Boolean));
}
const csvCell = v => /[",;\n\r]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
const csvBtns = id => `<span class="csvbtns"><button type="button" class="btn sm" id="${id}CsvOut">${T('Export CSV')}</button><button type="button" class="btn sm" id="${id}CsvIn">${T('Import CSV…')}</button><button type="button" class="btn sm danger" id="${id}CsvDel">${T('Delete all…')}</button><input type="file" id="${id}CsvFile" accept=".csv,text/csv,text/plain" hidden></span>`;
// o: {id, file, header: [..], toRow(item) -> cells, fromRow(cells) -> item | {err}, key(item), items() -> current, save(list), del (API path)}
// (2.7.0, GitHub issue #7) «Delete all…» empties the table in one step (an Export CSV is offered first), and an import
// may replace the whole table with the file: Export CSV → edit → Import is a clean round trip.
function csvTools(o){
  const out = document.getElementById(`${o.id}CsvOut`), inp = document.getElementById(`${o.id}CsvIn`), file = document.getElementById(`${o.id}CsvFile`);
  if (!out || !inp || !file) return;
  out.onclick = () => { const text = '﻿' + [o.header, ...o.items().map(o.toRow)].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], {type:'text/csv;charset=utf-8'}));
    a.download = `flowsphera-${o.file}-${new Date().toISOString().slice(0, 10)}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
  inp.onclick = () => { file.value = ''; file.click(); };
  const del = document.getElementById(`${o.id}CsvDel`);
  if (del) del.onclick = () => { const n = o.items().length;
    const md = openModal(T('Delete all'), '', `<div class="form" style="padding:4px 2px">
      <p class="note" style="margin:0">${n ? Tn(n, 'The only row of this table is deleted. Export CSV first if you may want it back: Import CSV puts it back.', 'All {n} rows of this table are deleted. Export CSV first if you may want them back: Import CSV puts them back.') : T('The table is empty.')}</p>
      <p class="err" id="csvDelErr" hidden></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">${n ? `<button class="btn" id="csvDelOut">${T('Export CSV')}</button><button class="btn danger" id="csvDelOk">${T('Delete all')}</button>` : ''}<button class="btn" id="csvDelNo">${n ? T('Cancel') : T('Close')}</button></div></div>`);
    document.getElementById('csvDelNo').onclick = md.close;
    if (!n) return;
    document.getElementById('csvDelOut').onclick = () => out.onclick();
    document.getElementById('csvDelOk').onclick = async () => { try { await apiPost(o.del, {all:true}); if (o.cleared) o.cleared(); md.close(); render(); } catch (err) { formErr('csvDelErr', err.message); } }; };
  file.onchange = async () => { const f = file.files[0]; if (!f) return;
    let rows = csvParse(await f.text()), skip = 0;
    if (rows.length && rows[0].map(x => x.toLowerCase()).join() === o.header.map(x => x.toLowerCase()).join()) { rows = rows.slice(1); skip = 1; }
    const got = [], bad = [];     // line numbers as in the file (the header counts), blank lines aside
    rows.forEach((r, i) => { const it = o.fromRow(r); if (it && !it.err) got.push(it); else bad.push(`${T('line {n}', {n: i + 1 + skip})}: ${(it && it.err) || r.join(', ')}`); });
    const cur = o.items(), byKey = new Map(cur.map(x => [o.key(x), x])), seen = new Map();
    got.forEach(x => seen.set(o.key(x), x));
    const fresh = [...seen.values()].filter(x => !byKey.has(o.key(x))), changed = [...seen.values()].filter(x => byKey.has(o.key(x)) && JSON.stringify(o.toRow(byKey.get(o.key(x)))) !== JSON.stringify(o.toRow(x)));
    const merged = [...cur.map(x => seen.get(o.key(x)) || x), ...fresh], gone = cur.filter(x => !seen.has(o.key(x))).length;
    let whole = false;
    const say = () => whole ? T('{a} new, {c} changed, {d} deleted: the table becomes the file.', {a: fresh.length, c: changed.length, d: gone})
      : T('{a} new, {c} changed, {k} kept as they are. Rows already here and not in the file stay.', {a: fresh.length, c: changed.length, k: cur.length - changed.length});
    const md = openModal(T('Import CSV'), esc(f.name), `<div class="form" style="padding:4px 2px">
      <p class="note" style="margin:0" id="csvSay">${say()}</p>
      ${gone ? `<label class="chk"><input type="checkbox" id="csvWhole"> ${Tn(gone, 'Replace the whole table: delete the {n} row that is not in the file', 'Replace the whole table: delete the {n} rows that are not in the file')}</label>` : ''}
      ${bad.length ? `<p class="err" style="margin:0">${T('{n} lines could not be read and are left out:', {n: bad.length})}<br>${bad.slice(0, 8).map(esc).join('<br>')}${bad.length > 8 ? '<br>…' : ''}</p>` : ''}
      <p class="err" id="csvErr" hidden></p>
      <div style="display:flex;gap:8px"><button class="btn primary" id="csvOk" ${fresh.length + changed.length ? '' : 'disabled'}>${T('Import')}</button><button class="btn" id="csvNo">${T('Cancel')}</button></div></div>`);
    document.getElementById('csvNo').onclick = md.close;
    const wb = document.getElementById('csvWhole'), ok = document.getElementById('csvOk');
    if (wb) wb.onchange = () => { whole = wb.checked; document.getElementById('csvSay').textContent = say(); ok.disabled = !(fresh.length + changed.length + (whole ? gone : 0)); };
    ok.onclick = async () => { try { await o.save(whole ? [...seen.values()] : merged); md.close(); render(); } catch (err) { formErr('csvErr', err.message); } }; };
}
function vFlowCfg(){
  const admin = isAdmin();
  document.getElementById('setBody').innerHTML = `<div class="grid top">
    <section class="glass panel s12">${ph('list', T('Port names'), T('your own names of ports: they replace the protocol FlowSphera names (e.g. TCP other) in every report'), admin ? csvBtns('pn') : '')}<div id="pnBox" class="loading"></div></section>
    <section class="glass panel s12">${ph('dev', T('Host names'), T('your own names of the hosts in your network: shown next to their addresses everywhere, over the names from DNS'), admin ? csvBtns('hn') : '')}<div id="hnBox" class="loading"></div></section>
    <section class="glass panel s12" id="hdSec">${ph('search', T('Names from DNS'), T('the names your DNS server gave your hosts (reverse DNS) · a name of your own above wins over them'))}<div id="hdBox" class="loading"></div></section>
    <section class="glass panel s12">${ph('nodes', T('Network names'), T('your own names of networks: filter by them (net:Office) and see the traffic of each on Top hosts → Networks'), admin ? csvBtns('nn') : '')}<div id="nnBox" class="loading"></div></section>
    ${admin ? `<section class="glass panel s7">${ph('dev', T('Services on our side'), T('learned from the last day: what outside addresses call · the role decides which events they get'))}<div id="evsBox" class="loading"></div></section>
    <section class="glass panel s5">${ph('shield', T('Port roles'), T('for services not listed on the left'))}<div id="prBox" class="loading"></div></section>
    <section class="glass panel s12 evsave"><div><button class="btn primary" id="svSave">${T('Save')}</button> <button class="btn" id="svDef">${T('Restore defaults')}</button></div><p class="err" id="svErr"></p><p class="note" id="svOk" hidden>${T('Saved. The next 10-minute check uses the new settings.')}</p></section>` : ''}</div>`;
  const PROTOS = [['tcp', 'TCP'], ['udp', 'UDP']], up = p => p.toUpperCase();
  let items = [], known = {}, edit = null;      // edit = index of the row being changed
  const pnDirty = () => edit !== null || ['pnN', 'pnT'].some(id => { const x = document.getElementById(id); return x && x.value.trim() !== ''; });
  const deflt = (pr, port) => known[`${pr}/${port}`] || (port < 1024 ? `${up(pr)}/${port}` : `${up(pr)} other`);
  const portOk = v => /^\d{1,5}$/.test(v) && +v >= 1 && +v <= 65535;
  const save = async list => { const d = await apiPost('ports', {items:list.map(({proto, port, name}) => ({proto, port, name}))}); edit = null; draw(d); return d; };
  const draw = d => { const el = document.getElementById('pnBox'); if (!el) return;
    items = d.items; known = d.known || {}; el.classList.remove('loading');
    const sel = (id, v) => `<select id="${id}" aria-label="${T('Protocol')}">${PROTOS.map(([k, l]) => `<option value="${k}" ${v === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    const row = (it, i) => i === edit
      ? `<tr class="pnedit"><td>${sel('pnEdP', it.proto)}</td><td><input id="pnEdN" class="mono" inputmode="numeric" maxlength="5" value="${it.port}" aria-label="${T('Port')}"></td>
          <td><input id="pnEdT" maxlength="40" value="${esc(it.name)}" aria-label="${T('Name')}"></td><td class="note" id="pnEdD">${esc(deflt(it.proto, it.port))}</td>
          <td class="acts"><button class="btn primary" id="pnEdOk">${T('Save')}</button> <button class="btn" id="pnEdNo">${T('Cancel')}</button></td></tr>`
      : `<tr><td><span class="tag">${up(it.proto)}</span></td><td class="mono">${it.port}</td><td><b>${esc(it.name)}</b></td><td class="note">${esc(it.default)}</td>
          ${admin ? `<td class="acts"><button class="btn" data-pe="${i}" ${edit !== null ? 'disabled' : ''}>${T('Edit')}</button> <button class="btn danger" data-pd="${i}" ${edit !== null ? 'disabled' : ''}>${T('Delete')}</button></td>` : ''}</tr>`;
    el.innerHTML = `${admin ? `<form class="form pnadd" id="pnAdd" novalidate>
        <label>${T('Protocol')}${sel('pnP', 'tcp')}</label>
        <label>${T('Port')}<input id="pnN" class="mono" inputmode="numeric" maxlength="5" placeholder="8443" autocomplete="off"></label>
        <label class="pnname">${T('Name')}<input id="pnT" maxlength="40" placeholder="${T('HTTPS management')}" autocomplete="off"></label>
        <button class="btn primary" type="submit" id="pnGo">${T('Add')}</button>
        <p class="note pnhint" id="pnHint">${T('Pick the protocol, type the port number (1–65535) and the name you want to see in the reports.')}</p></form>` : ''}
      ${items.length ? `<div class="tw"><table class="pntbl"><thead><tr><th>${T('Protocol')}</th><th>${T('Port')}</th><th>${T('Name')}</th><th>${T('Without your name')}</th>${admin ? '<th></th>' : ''}</tr></thead>
        <tbody>${items.map(row).join('')}</tbody></table></div>`
        : `<div class="empty">${T('No own names yet.')}${admin ? ' ' + T('Example: TCP 8443 → HTTPS management.') : ''}</div>`}
      <p class="note">${T('New records get the name at once; the records of the last 30 days within a minute, the totals of longer periods after the current hour.')}${d.applied ? '' : ' <b>' + T('Renaming the totals…') + '</b>'}</p>
      <p class="err" id="pnErr" hidden></p>`;
    const fail = e => { const x = document.getElementById('pnErr'); if (x) { x.textContent = e.message || e; x.hidden = false; } };
    if (!admin) return;
    // the add form: the button only works with a valid port and a name; the hint says what the port is called now
    const P = document.getElementById('pnP'), N = document.getElementById('pnN'), Tt = document.getElementById('pnT'), go = document.getElementById('pnGo'), hint = document.getElementById('pnHint');
    const check = () => { const v = N.value.trim(), pr = P.value; N.value = v.replace(/\D/g, '');
      const ok = portOk(N.value), dup = ok && items.find(it => it.proto === pr && it.port === +N.value);
      N.classList.toggle('bad', !!N.value && !ok);
      go.disabled = !ok || !Tt.value.trim();
      hint.classList.toggle('warn', !!dup || (!!N.value && !ok));
      hint.innerHTML = !N.value ? T('Pick the protocol, type the port number (1–65535) and the name you want to see in the reports.')
        : !ok ? T('A port is a number from 1 to 65535.')
        : dup ? T('{p} already has the name «{name}» — adding replaces it.', {p:`${up(pr)} ${N.value}`, name:esc(dup.name)})
        : T('Now FlowSphera calls it: {name}', {name:`<b>${esc(deflt(pr, +N.value))}</b>`}); };
    [P, N, Tt].forEach(x => x.addEventListener('input', check)); check();
    document.getElementById('pnAdd').onsubmit = async e => { e.preventDefault(); check(); if (go.disabled) return;
      const it = {proto:P.value, port:+N.value, name:Tt.value.trim()};
      try { await save([...items.filter(x => !(x.proto === it.proto && x.port === it.port)), it]); setTimeout(() => { const n = document.getElementById('pnN'); if (n) n.focus(); }); } catch (err) { fail(err); } };
    el.querySelectorAll('[data-pe]').forEach(b => b.onclick = () => { edit = +b.dataset.pe; draw(d); const t = document.getElementById('pnEdT'); t.focus(); t.select(); });
    el.querySelectorAll('[data-pd]').forEach(b => b.onclick = async () => { const it = items[+b.dataset.pd];
      if (!confirm(T('Delete the name «{name}» of {p}? The port gets back the name FlowSphera gives it: {def}.', {name:it.name, p:`${up(it.proto)} ${it.port}`, def:it.default}))) return;
      try { await save(items.filter(x => x !== it)); } catch (err) { fail(err); } });
    if (edit !== null) {
      const eP = document.getElementById('pnEdP'), eN = document.getElementById('pnEdN'), eT = document.getElementById('pnEdT'), ok = document.getElementById('pnEdOk');
      const echk = () => { eN.value = eN.value.replace(/\D/g, ''); const good = portOk(eN.value), clash = good && items.some((x, i) => i !== edit && x.proto === eP.value && x.port === +eN.value);
        eN.classList.toggle('bad', !good || clash); ok.disabled = !good || clash || !eT.value.trim();
        document.getElementById('pnEdD').textContent = clash ? T('already named — edit that row') : good ? deflt(eP.value, +eN.value) : ''; };
      [eP, eN, eT].forEach(x => x.addEventListener('input', echk)); echk();
      const commit = async () => { if (ok.disabled) return; const list = items.slice(); list[edit] = {proto:eP.value, port:+eN.value, name:eT.value.trim()};
        try { await save(list); } catch (err) { fail(err); } };
      ok.onclick = commit; document.getElementById('pnEdNo').onclick = () => { edit = null; draw(d); };
      [eN, eT].forEach(x => x.addEventListener('keydown', e => { if (e.key === 'Enter') commit(); else if (e.key === 'Escape') { edit = null; draw(d); } }));
    } };
  api('ports').then(d => { draw(d);
    csvTools({id:'pn', file:'port-names', header:['protocol', 'port', 'name'], items:() => items, key:x => `${x.proto}/${x.port}`,
      toRow:x => [x.proto, x.port, x.name], save, del:'ports/delete',
      fromRow:([pr = '', port = '', ...rest]) => { const name = rest.join(' ').trim(), p = pr.toLowerCase();
        if (!['tcp', 'udp'].includes(p)) return {err:T('the protocol must be TCP or UDP')};
        if (!portOk(port)) return {err:T('A port is a number from 1 to 65535.')};
        return name ? {proto:p, port:+port, name} : {err:T('no name')}; }}); }).catch(e => fill('pnBox', errBox(e)));
  // host names: the IP of a host and the name to show
  let hn = null;
  api('hosts/names').then(d => { if (!document.getElementById('hnBox')) return;
    let cur = d.items; const hnItems = () => cur;
    hn = rowTable(document.getElementById('hnBox'), {id:'hn', admin, items:d.items, cols:'minmax(0,200px) minmax(0,1fr) minmax(0,1.2fr) auto',
      // (2.12.7, GitHub #19) a free comment (a MAC address, where it stands): shown on the host card under the address
      fields:[{k:'ip', label:T('IP address'), ph:'10.0.0.15', mono:true, max:45}, {k:'name', label:T('Name'), ph:T('NAS in the office'), max:64}, {k:'note', label:T('Comment (optional)'), ph:T('MAC 00:1A:2B:3C:4D:5E, rack 2'), max:200}],
      hint:T('Type the address of a host of yours and the name to show for it.'),
      check:(r, at) => { const bad = [], dup = r.ip ? hnItems().findIndex((x, i) => i !== at && x.ip === r.ip) : -1;
        if (r.ip && !addrOk(r.ip, false, false)) return {bad:['ip'], err:T('Not an IP address: {v}', {v:r.ip})};
        if (!r.ip) bad.push('ip'); if (!r.name) bad.push('name');
        if (at >= 0 && dup >= 0) return {bad:['ip'], err:T('This address already has a name — change that row')};
        return {bad, replace:dup >= 0 ? dup : null, warn:dup >= 0, hint:dup >= 0 ? T('{ip} is already named «{name}» — adding replaces it.', {ip:esc(r.ip), name:esc(hnItems()[dup].name)}) : ''}; },
      show:(it, k) => k === 'ip' ? `<span class="mono">${esc(it.ip)}</span>` : k === 'note' ? `<span class="hnnote">${esc(it.note || '')}</span>` : `<b>${esc(it.name)}</b>`,
      save:async list => { const r = await apiPost('hosts/names', {items:list}); cur = r.items; hdDraw(); return r.items; },
      delAsk:it => T('Delete the name «{name}» of {ip}?', {name:it.name, ip:it.ip}),
      empty:T('No own host names yet.') + (admin ? ' ' + T('Example: 10.0.0.15 → NAS in the office.') : '')});
    csvTools({id:'hn', file:'host-names', header:['ip', 'name', 'note'], items:() => cur, key:x => x.ip, toRow:x => [x.ip, x.name, x.note || ''], del:'hosts/names/delete',
      save:async list => { const r = await apiPost('hosts/names', {items:list}); cur = r.items; hdDraw(); },
      fromRow:([ip = '', nm = '', ...rest]) => { const name = nm.trim(), note = rest.join(' ').trim().slice(0, 200), c = addrCheck(ip);     /* (2.12.7) third column = the comment */
        return !c.ok || c.net ? {err:T('Not an IP address: {v}', {v:ip})} : name ? {ip:c.v, name, ...(note ? {note} : {})} : {err:T('no name')}; }});
    // (2.12.0, forum #54) Names from DNS: what reverse DNS answered for the hosts, searchable, a page of 50 at a time;
    // an administrator makes one his own (it lands in the table above and wins over DNS from then on)
    let hq = '', hoff = 0, hedit = null, hseq = 0, hwait = 0; const HPAGE = 50;
    async function hdDraw(){ const box = document.getElementById('hdBox'); if (!box) return;
      let d; try { d = await api('hosts/dns', {q:hq, offset:hoff, limit:HPAGE, n:++hseq}); } catch (e) { fill('hdBox', errBox(e)); return; }
      if (!document.getElementById('hdBox')) return;
      const typed = document.getElementById('hdQ'), keep = typed && document.activeElement === typed;
      box.classList.remove('loading');
      const off = d.mode === 'off' ? `<p class="note warn">${T('Names from DNS are switched off (Settings → General → Host names from DNS): these are the ones learnt before, they are not shown elsewhere.')}</p>` : '';
      const row = it => it.ip === hedit
        ? `<tr class="pnedit"><td class="mono">${esc(it.ip)}</td><td><b>${esc(it.name)}</b></td><td><input id="hdName" maxlength="64" value="${esc(it.own || it.name)}" aria-label="${T('Own name')}"></td>
           <td class="acts"><button class="btn primary" id="hdOk">${T('Save')}</button> <button class="btn" id="hdNo">${T('Cancel')}</button></td></tr>`
        : `<tr><td class="mono">${esc(it.ip)}</td><td><b>${esc(it.name)}</b></td><td>${it.own ? `<span class="tag">${T('own name')}</span> ${esc(it.own)}` : '<span class="note">—</span>'}</td>
           ${admin ? `<td class="acts"><button class="btn" data-hdedit="${esc(it.ip)}" ${hedit ? 'disabled' : ''}>${it.own ? T('Edit') : T('Make it my name')}</button></td>` : ''}</tr>`;
      const pages = Math.max(1, Math.ceil(d.total / HPAGE)), page = Math.floor(hoff / HPAGE) + 1;
      box.innerHTML = `${off}<div class="form hdtools"><input id="hdQ" type="search" placeholder="${T('Search by address or name')}" value="${esc(hq)}" aria-label="${T('Search by address or name')}" autocomplete="off">
          <span class="note">${Tn(d.total, '{n} name', '{n} names')}${pages > 1 ? ' · ' + T('page {p} of {n}', {p:page, n:pages}) : ''}</span>
          ${pages > 1 ? `<button class="btn" id="hdPrev" ${page <= 1 ? 'disabled' : ''}>‹</button><button class="btn" id="hdNext" ${page >= pages ? 'disabled' : ''}>›</button>` : ''}
          ${admin && d.total && !hq ? `<button class="btn" id="hdForget" style="margin-left:auto">${T('Forget these names')}</button>` : ''}</div>
        ${d.items.length ? `<div class="tw"><table class="pntbl"><thead><tr><th>${T('IP address')}</th><th>${T('Name from DNS')}</th><th>${T('Own name')}</th>${admin ? '<th></th>' : ''}</tr></thead><tbody>${d.items.map(row).join('')}</tbody></table></div>`
          : `<div class="empty">${hq ? T('No DNS name matches this search.') : T('No names from DNS yet: they come as your hosts show up on the pages (or in the background, Settings → General).')}</div>`}
        <p class="err" id="hdErr" hidden></p>`;
      const q = document.getElementById('hdQ'); q.oninput = () => { clearTimeout(hwait); hwait = setTimeout(() => { hq = q.value.trim(); hoff = 0; hdDraw(); }, 300); };
      if (keep) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
      const pv = document.getElementById('hdPrev'), nx = document.getElementById('hdNext');
      if (pv) pv.onclick = () => { hoff = Math.max(0, hoff - HPAGE); hdDraw(); }; if (nx) nx.onclick = () => { hoff += HPAGE; hdDraw(); };
      // (2.13.2, forum #148) an administrator forgets the names learnt from DNS; own names stay
      const fg = document.getElementById('hdForget');
      if (fg) fg.onclick = async () => {
        if (!confirm(d.mode === 'off' ? T('Forget all {n} names from DNS? Your own names stay.', {n:fmtN(d.total)})
          : T('Forget all {n} names from DNS? Your own names stay. Host names from DNS is on, so names come back as your hosts show up.', {n:fmtN(d.total)}))) return;
        try { await apiPost('dns/forget', {}); hoff = 0; hdDraw(); }
        catch (e) { const err = document.getElementById('hdErr'); err.textContent = e.message || e; err.hidden = false; } };
      box.querySelectorAll('[data-hdedit]').forEach(b => b.onclick = () => { hedit = b.dataset.hdedit; hdDraw().then(() => { const x = document.getElementById('hdName'); if (x) { x.focus(); x.select(); } }); });
      if (hedit) { const inp = document.getElementById('hdName'), err = document.getElementById('hdErr');
        const commit = async () => { const name = inp.value.trim().replace(/\s+/g, ' '); if (!name) { inp.classList.add('bad'); return; }
          try { const r = await apiPost('hosts/names/add', {items:[{ip:hedit, name}]}); cur = r.items; if (hn) hn.set(r.items); hedit = null; hdDraw(); }
          catch (e) { err.textContent = e.message || e; err.hidden = false; } };
        document.getElementById('hdOk').onclick = commit; document.getElementById('hdNo').onclick = () => { hedit = null; hdDraw(); };
        inp.addEventListener('keydown', e => { if (e.key === 'Enter') commit(); else if (e.key === 'Escape') { hedit = null; hdDraw(); } }); } }
    hdDraw();
  }).catch(e => fill('hnBox', errBox(e)));
  // (1.8.7) network names: a network (CIDR) and its name; several networks may share one name
  let nn = null;
  api('networks').then(d => { if (!document.getElementById('nnBox')) return;
    let cur = d.items; const norm = v => { const c = addrCheck(v); return c.ok && c.net ? c.v : null; };
    // (2.14.0, GitHub #23) a named network can belong to a site by networks right here (the issue's own mockup): the column
    // shows and sets it; the sites keep the networks typed in their own dialog too
    const vsites = () => (META.sites || []).filter(x => x.kind === 'nets');
    const siteOf = n => (vsites().find(x => x.nets.includes(n)) || {}).name || '';
    const withSite = list => list.map(x => ({...x, site:siteOf(x.net)}));
    const putSites = async list => {
      const all = (META.sites || []).map(y => ({id:y.id, name:y.name, city:y.city, country:y.country, devices:y.devices, edge:y.edge, ...(y.geo_src === 'manual' ? {lat:y.lat, lon:y.lon} : {}),
        ...(y.kind === 'nets' ? {kind:'nets', nets:y.nets, ifaces:y.ifaces, quiet_min:y.quiet_min} : {})}));
      // (ultra review) only the rows whose site the admin changed move a network: the column shows one site per network
      // (the first that lists it), and a network two sites hold must not be taken from the other one by any save
      let changed = false; const byName = nm => all.find(y => y.kind === 'nets' && y.name === nm);
      for (const x of list) {
        const n = norm(x.net) || x.net, was = siteOf(n), now = x.site || '';
        if (was === now) continue;
        const from = was && byName(was), to = now && byName(now);
        if (from && from.nets.includes(n)) { from.nets = from.nets.filter(z => z !== n); changed = true; }
        if (to && !to.nets.includes(n)) { to.nets = [...to.nets, n]; changed = true; } }
      if (changed && all.some(y => y.kind === 'nets' && !y.nets.length && !y.ifaces.length)) throw new Error(T('A site by networks would be left with nothing: keep one network or an interface in it.'));
      if (changed) { await apiPost('sites/save', {sites:all}); await metaReload(); } };
    nn = rowTable(document.getElementById('nnBox'), {id:'nn', admin, items:withSite(d.items), cols:'minmax(0,220px) minmax(0,1fr) minmax(0,240px) auto',
      fields:[{k:'net', label:T('Network'), ph:'172.16.0.0/24', mono:true, max:49}, {k:'name', label:T('Name'), ph:T('Office'), max:40},
        {k:'site', label:T('Site by networks'), opts:[['', T('— none')], ...vsites().map(x => [x.name, x.name]), ['__new', T('+ New site by networks…')]]}],
      hint:T('Type a network of yours with its mask and the name to show for it. Give several networks one name to count them together.'),
      check:(r, at) => { const bad = [], n = r.net ? norm(r.net) : null, dup = n ? cur.findIndex((x, i) => i !== at && norm(x.net) === n) : -1;
        if (r.net && !n) return {bad:['net'], err:addrCheck(r.net).ok ? T('Write the network with its mask: {v}/24', {v:r.net}) : addrCheck(r.net).msg};
        if (!r.net) bad.push('net'); if (!r.name) bad.push('name');
        if (at >= 0 && dup >= 0) return {bad:['net'], err:T('This network already has a name — change that row')};
        const same = r.name ? cur.filter((x, i) => i !== at && i !== dup && x.name.toLowerCase() === r.name.toLowerCase()).map(x => x.net) : [];
        return {bad, replace:dup >= 0 ? dup : null, warn:dup >= 0, hint:dup >= 0 ? T('{net} is already named «{name}» — adding replaces it.', {net:esc(n), name:esc(cur[dup].name)})
          : same.length ? T('«{name}» also takes in {nets}: their traffic counts together.', {name:esc(r.name), nets:esc(same.join(', '))}) : n && n !== r.net ? T('Saved as {net}', {net:`<b>${esc(n)}</b>`}) : ''}; },
      show:(it, k) => k === 'net' ? `<span class="mono">${esc(it.net)}</span>` : k === 'site' ? (it.site ? `<span class="st-tg virt">${esc(it.site)}</span>` : '<span class="nat">—</span>') : `<b>${esc(it.name)}</b>`,
      save:async list => { const fresh = list.find(x => x.site === '__new');
        const clean = list.map(x => x.site === '__new' ? {...x, site:''} : x);
        const r = await apiPost('networks', {items:clean.map(({net, name}) => ({net, name}))}); cur = r.items; META.networks = r.items;
        await putSites(clean);
        if (fresh) setTimeout(() => openSite(null, {kind:'nets', name:fresh.name, city:'', country:'', devices:[], edge:[], nets:[norm(fresh.net) || fresh.net]}));
        return withSite(r.items); },
      delAsk:it => T('Delete the name «{name}» of {net}?', {name:it.name, net:it.net}),
      empty:T('No named networks yet.') + (admin ? ' ' + T('Example: 172.16.0.0/24 → Office.') : '')});
    csvTools({id:'nn', file:'network-names', header:['network', 'name'], items:() => cur, key:x => norm(x.net) || x.net, toRow:x => [x.net, x.name], del:'networks/delete', cleared:() => { META.networks = []; },
      save:async list => { const r = await apiPost('networks', {items:list}); cur = r.items; META.networks = r.items; },
      fromRow:([net = '', ...rest]) => { const name = rest.join(' ').trim(), n = norm(net);
        return !n ? {err:T('Write the network with its mask: {v}/24', {v:net})} : name ? {net:n, name} : {err:T('no name')}; }});
  }).catch(e => fill('nnBox', errBox(e)));
  if (!admin) return;
  // the roles of our services and the port lists (detections read them; saved apart from the rest of the Events tab)
  const get = async u => { const r = await fetch(u); if (!r.ok) throw new Error((await r.json()).error || r.status); return r.json(); };
  const show = res => { const cfg = res.config;
    const box = (id, html) => { const el = document.getElementById(id); if (!el) return; el.classList.remove('loading'); el.innerHTML = html; };
    const roles = {'':T('auto'), public:T('public — floods only'), sensitive:T('sensitive — guessing, probes'), normal:T('ordinary — scans only')};
    // a busy network has hundreds of services: the busiest and the ones with a role of their own first, a search for the rest
    const TOP = 12, many = res.services.length > TOP;
    box('evsBox', res.services.length ? `${many ? `<div class="form svfind"><input id="svQ" type="search" placeholder="${T('Find a service: address or port')}" aria-label="${T('Find a service: address or port')}"></div>` : ''}
      <div class="tw form"><table class="evs"><thead><tr><th>${T('Service')}</th><th class="num">${T('Callers / day')}</th><th>${T('Role')}</th></tr></thead><tbody>
      ${res.services.map((s, i) => `<tr data-q="${esc(s.ep.toLowerCase())}" ${many && i >= TOP && !s.set ? 'hidden data-more' : ''}><td class="mono">${esc(s.ep.replace('/6', ' TCP').replace('/17', ' UDP'))}</td><td class="num mono">${s.peers.toLocaleString(LOC)}</td>
        <td><select data-ep="${esc(s.ep)}">${Object.entries(roles).map(([r, l]) => `<option value="${r}" ${(s.set ? s.role : '') === r ? 'selected' : ''}>${r ? l : `${l}: ${roles[s.role].split(' — ')[0]}`}</option>`).join('')}</select></td></tr>`).join('')}</tbody></table></div>
      ${many ? `<div class="svmore"><button class="lnk" id="svAll">${T('Show all {n} services', {n:res.services.length.toLocaleString(LOC)})}</button><span class="note" id="svNone" hidden>${T('No service matches.')}</span></div>` : ''}
      <p class="note">${T('Public services (web sites) get many visitors: only floods and aggressive clients count there. Sensitive ones (SSH, management, VPN) also get password guessing and the daily probe summary.')}</p>`
      : `<div class="empty">${T('Nothing learned yet — services show up within an hour of traffic.')}</div>`);
    box('prBox', `<div class="form">
      <label>${T('Sensitive ports')}<textarea id="evSens" rows="3" placeholder="22, 3389, 8443">${esc(cfg.sensitive.join(', '))}</textarea></label>
      <label>${T('Public ports')}<textarea id="evPub" rows="2" placeholder="80, 443">${esc(cfg.public.join(', '))}</textarea></label>
      <p class="note">${T('Port numbers, separated by commas.')} ${T('The role of a service listed on the left wins over these ports.')}</p></div>`);
    const q = document.getElementById('svQ'), all = document.getElementById('svAll');
    const filt = () => { const v = q.value.trim().toLowerCase(), showAll = all.dataset.on === '1'; let n = 0;
      document.querySelectorAll('table.evs tbody tr').forEach(tr => { const hit = v ? tr.dataset.q.includes(v) : (showAll || !tr.hasAttribute('data-more')); tr.hidden = !hit; n += hit; });
      document.getElementById('svNone').hidden = n > 0; all.hidden = !!v || showAll; };
    if (q) { q.addEventListener('input', filt); all.onclick = () => { all.dataset.on = '1'; filt(); }; }
    mark(); };
  const svCollect = () => { const roles = {}; document.querySelectorAll('table.evs select[data-ep]').forEach(s => { if (s.value) roles[s.dataset.ep] = s.value; });
    const sens = document.getElementById('evSens'); if (!sens) throw new Error('not drawn');
    return {roles, sensitive:sens.value, public:document.getElementById('evPub').value}; };
  const mark = dirtyGuard(svCollect), svDirty = state.dirty;
  state.dirty = () => svDirty() || pnDirty() || !!(hn && hn.dirty()) || !!(nn && nn.dirty());
  const err = document.getElementById('svErr'), ok = document.getElementById('svOk');
  get('api/events/config').then(show).catch(e => { err.textContent = e.message; });
  document.getElementById('svSave').onclick = async () => { err.textContent = ''; ok.hidden = true;
    try { show(await apiPost('events/services', svCollect())); ok.hidden = false; } catch (e) { err.textContent = e.message; } };
  document.getElementById('svDef').onclick = async () => { if (!confirm(T('Restore the default port roles? The roles set per service are cleared too.'))) return;
    err.textContent = ''; ok.hidden = true;
    try { show(await apiPost('events/services', {reset:true})); ok.hidden = false; } catch (e) { err.textContent = e.message; } };
}
// ===================== backups: data + settings, on a schedule, here and off the server (backup.py runs them as root) =====================
const BK_ICON = 'M2 4h14v3H2zM3 7v8h12V7M7 10h4';
const BK_DESTS = [['s3', 'S3'], ['sftp', 'SFTP'], ['ftp', 'FTP']];
function vBackups(){
  const v = document.getElementById('setBody'), seq = renderSeq;
  v.innerHTML = `<div class="grid"><div id="bkKpi" style="display:contents"></div>
    <section class="glass panel s12">${ph(BK_ICON, T('Backups'), T('the flow data and every setting · a full one weekly, the changes since it on the other days · newest first'),
      `<label class="chk" title="${T('A full backup does not depend on older ones')}"><input type="checkbox" id="bkFull">${T('full')}</label> <button class="btn primary" id="bkNow">${T('Back up now')}</button>`)}<div id="bkList" class="loading"></div></section>
    <section class="glass panel s6">${ph('chart', T('Schedule and keeping'), T('runs on this server, also when nobody is logged in'))}<div id="bkSched" class="form"></div></section>
    <section class="glass panel s6">${ph('key', T('Encryption'), T('of the copies off the server (S3, SFTP, FTP)'))}<div id="bkEnc" class="form"></div></section>
    <section class="glass panel s12">${ph('globe', T('Where to keep'), T('a folder on this server always · copies to S3, SFTP or FTP: a backup survives the loss of the server'))}<div id="bkDest" class="loading"></div></section>
    <section class="glass panel s12 evsave"><div><button class="btn primary" id="bkSave">${T('Save')}</button></div><p class="err" id="bkErr" hidden></p><p class="note" id="bkOk" hidden>${T('Saved.')}</p></section></div>`;
  let d = null, fp = '', checking = null, asked = 0, deleting = 0;
  const box = (id, html) => { const el = document.getElementById(id); if (!el) return null; el.classList.remove('loading'); el.innerHTML = html; return el; };
  const ago = t => { const s = Math.floor(Date.now() / 1000) - t; return s < 3600 ? T('{n} min ago', {n:Math.max(1, Math.round(s / 60))}) : s < 86400 ? T('{n} h ago', {n:Math.round(s / 3600)}) : T('{n} d ago', {n:Math.round(s / 86400)}); };
  const when = t => new Date(t * 1000).toLocaleString(LOC, {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'});
  const busy = () => !!(d && (d.running || d.pending));
  const load = async () => { const r = await fetch('api/backups'); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.status); return j; };
  // ---- what changes while a backup runs: the cards, the list, the button
  const draw = () => {
    const c = d.config, last = d.last, newest = d.backups[0];
    const kc = (ic, k, val, sub, col) => `<section class="glass panel kcard s3" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO[ic] || ic, 22)}</span><span class="k">${k}</span><span class="v"${col ? ` style="color:${col}"` : ''}>${val}</span>${sub ? `<span class="nat" style="grid-column:2">${sub}</span>` : ''}</section>`;
    const lastSub = !last ? T('none yet') : !last.ok ? `<span class="pill ${newest && newest.id === last.id ? 'warn' : 'crit'}">${newest && newest.id === last.id ? T('a copy failed') : T('failed')}</span> <span title="${esc(last.error)}">${esc(last.error.slice(0, 90))}</span>`
      : last.prune_error ? `<span class="pill warn">${T('old backups not deleted')}</span> <span title="${esc(last.prune_error)}">${esc(last.prune_error.slice(0, 90))}</span>`
      : newest ? `<span class="pill ok">OK</span> ${newest.kind === 'full' ? T('Full') : T('Changes')} · ${fmtB(newest.size)}` : '';
    box('bkKpi', kc(BK_ICON, T('Last backup'), last ? ago(last.t) : '—', lastSub)
      + kc('pulse', T('Next backup'), d.next ? `${dmy(d.next)} ${hhmm(d.next)}` : T('off'), d.next ? (c.schedule.full === 'week' ? T('full every week, the changes every day') : T('full every day'))
          + (d.tz_offset !== -new Date(d.next * 1000).getTimezoneOffset() * 60 ? ` · ${T('{t} on the server', {t:new Date((d.next + d.tz_offset) * 1000).toLocaleTimeString(LOC, {hour:'2-digit', minute:'2-digit', timeZone:'UTC'})})}` : '') : T('only by hand'))
      + kc('list', T('Kept'), `${d.backups.length}`, `${fmtB(d.used)} · ${T('{free} free on the disk', {free:fmtB(d.free)})}`)
      + kc('shield', T('Encryption'), c.encrypt.on ? T('on') : T('off'), c.encrypt.on ? T('copies: AES-256-GCM') : BK_DESTS.some(([k]) => c[k].on) ? T('the copies hold passwords and tokens') : T('no copies off the server'), c.encrypt.on ? 'var(--ok)' : BK_DESTS.some(([k]) => c[k].on) ? 'var(--warn)' : ''));
    const on = BK_DESTS.filter(([k]) => c[k].on);
    const place = (m, k, l) => { const s = (m.places || {})[k];
      if (s === 'ok') return `<span class="pill ok" title="${T('stored')}">${l}</span>`;
      if (s === 'error') return `<span class="pill crit" title="${esc((m.errors || {})[k] || T('failed'))}">${l} ✕</span>`;
      return c[k].on ? `<span class="pill" style="opacity:.6" title="${T('not copied yet — with the next backup')}">${l} …</span>` : ''; };
    const vf = m => { const x = m.verified; if (checking === m.id) return T('Checking…');
      return x ? (x.ok ? `✓ ${T('intact')}` : x.ok === null ? `⚠ ${T('check failed')}` : `✕ ${T('damaged')}`) : T('Check'); };
    const rows = d.backups.slice(0, state.bkAll ? 999 : 8);
    const el = box('bkList', (d.backups.length ? `<div class="tw"><table class="compact"><thead><tr><th>${T('Time')}</th><th>${T('Type')}</th><th class="num">${T('Size')}</th><th>${T('Version')}</th><th>${T('Where')}</th><th></th><th></th></tr></thead><tbody>
      ${rows.map(m => `<tr data-id="${esc(m.id)}"><td class="mono">${when(m.t)}<div class="nat">${ago(m.t)}</div></td><td>${m.kind === 'full' ? `<b>${T('Full')}</b>` : T('Changes')}${m.encrypted ? ` <span title="${T('the copies are encrypted')}">🔒</span>` : ''}</td>
        <td class="num mono">${fmtB(m.size)}</td><td class="mono">${esc(verText(m.version, m.build))}</td><td>${[`<span class="pill ok">${T('here')}</span>`, ...on.map(([k, l]) => place(m, k, l))].join(' ')}</td>
        <td class="nat">${Math.round(m.took)} s</td><td style="white-space:nowrap"><button class="btn" data-a="restore">${T('Restore…')}</button> <button class="btn" data-a="verify" ${busy() ? 'disabled' : ''} title="${esc(m.verified && m.verified.ok === null ? T('The check could not run: {err}', {err:m.verified.error || ''}) : m.verified && !m.verified.ok ? m.verified.problems.join('\n') : m.verified ? T('checked {when}', {when:when(m.verified.t)}) + (m.verified.deep ? ' · ' + T('full check: restored and counted') : '') : T('Check that every file of the backup is in place'))}">${vf(m)}</button> <button class="btn danger" data-a="del" ${busy() ? 'disabled' : ''}>${T('Delete…')}</button></td></tr>`).join('')}</tbody></table></div>
      ${d.backups.length > 8 ? `<p style="margin:8px 0 0"><button class="btn" id="bkMore">${state.bkAll ? T('Show the last 8') : T('Show all ({n})', {n:d.backups.length})}</button></p>` : ''}
      <p class="note">${T('A backup of the changes needs the full one before it; the keeping rule deletes a full backup together with the changes after it. A failed copy is tried again with the next backup.')}</p>`
      : `<div class="empty">${d.next ? T('No backups yet — the first one runs {when}, or press Back up now.', {when:when(d.next)}) : T('No backups yet — press Back up now.')}</div>`) + delNote());
    if (!el) return;
    const more = document.getElementById('bkMore'); if (more) more.onclick = () => { state.bkAll = !state.bkAll; draw(); };
    el.querySelectorAll('button[data-a="restore"]').forEach(b => b.onclick = () => openRestore(d.backups.find(x => x.id === b.closest('tr').dataset.id)));
    el.querySelectorAll('button[data-a="del"]').forEach(b => b.onclick = () => openDelete(d.backups.find(x => x.id === b.closest('tr').dataset.id)));
    el.querySelectorAll('button[data-a="verify"]').forEach(b => b.onclick = async () => { const id = b.closest('tr').dataset.id;
      try { const r = await apiPost('backups/verify', {id}); checking = id; asked = r.t || Math.floor(Date.now() / 1000); draw(); poll(); } catch (e) { formErr('bkErr', e.message); } });
    const nb = document.getElementById('bkNow'), r = d.running;
    nb.disabled = busy();
    nb.textContent = !r ? (d.pending ? T('Starting…') : T('Back up now'))
      : r.stage === 'data' ? T('Backing up the flow data…') : r.stage === 'settings' ? T('Saving the settings…')
      : T('Copying to {where}… {pct} %', {where:r.stage.toUpperCase(), pct:r.total ? Math.min(99, Math.floor(100 * r.done / r.total)) : 0});
  };
  // (1.8.8) deleting by hand: a full backup takes its changes with it; confirmed with the admin's own password
  const delNote = () => { const x = d.deleted; if (!x || x.t < deleting - 5 || !deleting) return '';
    return x.error ? `<p class="err" style="margin:8px 0 0">${esc(x.error)}</p>`
      : `<p class="note" style="margin:8px 0 0;color:var(--ok)">${Tn(x.ids.length, 'Deleted {n} backup.', 'Deleted {n} backups.', {n:x.ids.length})}</p>`; };
  const openDelete = m => {
    const goes = [m, ...(m.kind === 'full' ? d.backups.filter(x => x.base === m.id) : [])].sort((a, b) => a.t - b.t);
    const fullsLeft = d.backups.filter(x => x.kind === 'full' && !goes.includes(x)).length, places = BK_DESTS.filter(([k]) => d.config[k].on);
    const md = openModal(T('Delete a backup'), when(m.t), `<form class="form" id="bdForm" novalidate style="padding:4px 2px">
      <p class="note" style="margin:0">${goes.length > 1 ? T('A backup of the changes cannot be restored without its full one, so these go together:') : T('This backup goes:')}</p>
      <div class="tw"><table class="compact"><tbody>${goes.map(x => `<tr><td class="mono">${when(x.t)}</td><td>${x.kind === 'full' ? `<b>${T('Full')}</b>` : T('Changes')}</td><td class="num mono">${fmtB(x.size)}</td></tr>`).join('')}</tbody></table></div>
      <p class="note" style="margin:0">${T('Frees {size} on this server. It cannot be undone.', {size:`<b>${fmtB(goes.reduce((a, x) => a + (x.size || 0), 0))}</b>`})}</p>
      ${fullsLeft ? '' : `<p class="note" style="margin:0;color:var(--warn)">${T('No full backup is left after it: the next backup will be a full one.')}</p>`}
      ${places.length ? `<label class="chk"><input type="checkbox" id="bdCopies">${T('Also delete their copies on {places}', {places:places.map(([, l]) => l).join(', ')})}</label>` : ''}
      <label>${T('Your password ({user}) to confirm', {user:esc(ME.name)})}<input id="bdPass" type="password" autocomplete="current-password"></label>
      <p class="err" id="bdErr" hidden></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn danger" type="submit" id="bdOk" disabled>${Tn(goes.length, 'Delete {n} backup', 'Delete {n} backups', {n:goes.length})}</button><button class="btn" type="button" id="bdNo">${T('Cancel')}</button></div></form>`);
    const pw = document.getElementById('bdPass'), ok = document.getElementById('bdOk');
    pw.addEventListener('input', () => { ok.disabled = !pw.value; }); pw.focus();
    document.getElementById('bdNo').onclick = md.close;
    document.getElementById('bdForm').onsubmit = async e => { e.preventDefault(); if (ok.disabled) return; ok.disabled = true; formErr('bdErr', '');
      const cp = document.getElementById('bdCopies');
      try { const r = await apiPost('backups/delete', {ids:[m.id], password:pw.value, copies:!!(cp && cp.checked)}); md.close();
        deleting = asked = r.t || Math.floor(Date.now() / 1000); d.pending = true; draw(); poll(); }
      catch (err) { formErr('bdErr', err.message); pw.select(); ok.disabled = false; } }; };
  const openRestore = m => openModal(T('Restore a backup'), when(m.t), `<div class="form" style="padding:4px 2px">
      <p class="note" style="margin:0">${T('Restoring stops collecting and the web interface for a few minutes, replaces the flow data and the settings with the backup, and starts them again. Records that arrive meanwhile are lost. The current data is set aside until the backup is in place and comes back if the restore fails.')}</p>
      <p class="note" style="margin:0">${T('Run on the server:')}</p>
      ${codeBox(`sudo flowsphera restore ${m.id}`, '', 'mono', 'margin:0;padding:10px 12px;border-radius:10px;background:rgba(0,0,0,.35);white-space:pre-wrap')}
      <p class="note" style="margin:0">${T('Options: --only-settings (keep the flow data), --only-data (keep the settings), --with-license (also the license files — only on the same server). On a new server: install FlowSphera, set the same place here (S3, SFTP or FTP), then run sudo flowsphera restore --from s3 (or sftp, ftp, a folder) and pick the backup.')}</p>
      ${m.encrypted ? `<p class="note" style="margin:0;color:var(--warn)">${T('The copies of this backup are encrypted: a restore from them asks for the passphrase.')}</p>` : ''}</div>`);
  // ---- the forms: drawn once, so a refresh while a backup runs never clears what is being typed
  const forms = () => {
    const c = d.config, s = c.schedule, days = [T('Sunday'), T('Monday'), T('Tuesday'), T('Wednesday'), T('Thursday'), T('Friday'), T('Saturday')];
    const fulls = d.backups.filter(m => m.kind === 'full'), diffs = d.backups.filter(m => m.kind !== 'full');
    const fullSz = fulls.length ? fulls[0].size : 0, daySz = diffs.length ? diffs.reduce((a, m) => a + m.size, 0) / diffs.length : 0;
    box('bkSched', `<label class="chk"><input type="checkbox" id="bkOn" ${s.on ? 'checked' : ''}>${T('Back up every day')}</label>
      <div class="two"><label>${T('At (server time)')}<input id="bkTime" type="time" value="${esc(s.time)}"></label>
        <label>${T('Full backup')}<select id="bkFullSel"><option value="week" ${s.full === 'week' ? 'selected' : ''}>${T('once a week, the changes on the other days')}</option><option value="day" ${s.full === 'day' ? 'selected' : ''}>${T('every day')}</option></select></label></div>
      <div class="two"><label>${T('Full backup on')}<select id="bkDay">${days.map((n, i) => `<option value="${i}" ${s.weekday === i ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label>${T('Keep full backups (plus the 3 newest changes)')}<input id="bkKeep" type="number" min="1" max="60" value="${esc(c.keep_full)}"></label></div>
      <p class="note" style="margin:0" id="bkEst"></p>`);
    const est = () => { const n = +document.getElementById('bkKeep').value || 1, wk = document.getElementById('bkFullSel').value === 'week';
      document.getElementById('bkEst').textContent = fullSz ? T('About {size} with these settings: a full backup ≈ {full}, a day of changes ≈ {day}.', {size:fmtB(n * (wk ? fullSz + 6 * daySz : fullSz)), full:fmtB(fullSz), day:fmtB(daySz)}) : ''; };
    box('bkEnc', `<label class="chk"><input type="checkbox" id="bkEncOn" ${c.encrypt.on ? 'checked' : ''}>${T('Encrypt the copies with a passphrase')}</label>
      <div class="two"><label>${T('Passphrase')}<input id="bkPass" type="password" autocomplete="new-password" placeholder="${c.encrypt.set ? T('saved — leave empty to keep') : T('at least 10 characters')}"></label>
        <label>${T('Repeat')}<input id="bkPass2" type="password" autocomplete="new-password"></label></div>
      <p class="note" style="margin:0;color:var(--warn)">${T('Keep the passphrase somewhere else too (a password manager). Without it an encrypted copy cannot be restored — nobody, us included, can recover it.')}</p>
      <p class="note" style="margin:0">${T('The folder on this server is not encrypted: only root can read it, and the next backup of the changes needs it as it is. The backups hold the users, SNMP and Telegram / e-mail secrets.')}</p>`);
    const dTab = state.bkTab || 'local', pill = k => c[k].on ? ` <span class="pill ok">${T('on')}</span>` : '';
    const sec = (id, set) => `<input id="${id}" type="password" autocomplete="new-password" placeholder="${set ? T('saved — leave empty to keep') : ''}">`;
    const testRow = k => `<div><button class="btn" type="button" data-test="${k}">${T('Test')}</button> <span class="note" data-say="${k}"></span></div>`;
    const x3 = c.s3, sf = c.sftp, ft = c.ftp;
    fp = sf.fingerprint || '';
    box('bkDest', `<div class="seg ntseg" id="bkSeg" role="tablist">${[['local', T('Folder here')], ...BK_DESTS].map(([k, l]) => `<button type="button" role="tab" data-v="${k}" aria-pressed="${k === dTab}" aria-selected="${k === dTab}">${l}${k === 'local' ? '' : pill(k)}</button>`).join('')}</div>
      <div class="form tgform" data-p="local" ${dTab === 'local' ? '' : 'hidden'}>
        <label>${T('Folder')}<input value="${esc(d.dir)}" readonly></label>
        <p class="note" style="margin:0">${T('Always used: the newest backups stay here for a quick restore. {free} free.', {free:fmtB(d.free)})} ${T('Another folder (e.g. a disk mounted from a NAS) is set when installing or upgrading:')} <span class="mono">sudo flowsphera upgrade --force --backup-dir /mnt/nas/flowsphera</span></p></div>
      <div class="form tgform" data-p="s3" ${dTab === 's3' ? '' : 'hidden'}>
        <p class="note" style="margin:0">${T('Amazon S3 or any storage that speaks S3: MinIO, Backblaze B2, Wasabi, Cloudflare R2, Hetzner. Give FlowSphera a key that may only write and read this bucket.')}</p>
        <label class="chk"><input type="checkbox" id="s3On" ${x3.on ? 'checked' : ''}>${T('Copy every backup to S3')}</label>
        <div class="two"><label>${T('Endpoint (empty: Amazon S3)')}<input id="s3Ep" value="${esc(x3.endpoint)}" placeholder="https://s3.eu-central-1.amazonaws.com"></label><label>${T('Region')}<input id="s3Reg" value="${esc(x3.region)}" placeholder="eu-central-1"></label></div>
        <div class="two"><label>${T('Bucket')}<input id="s3Bk" value="${esc(x3.bucket)}"></label><label>${T('Folder in the bucket (optional)')}<input id="s3Pre" value="${esc(x3.prefix)}" placeholder="flowsphera/"></label></div>
        <div class="two"><label>${T('Access key ID')}<input id="s3Key" value="${esc(x3.key_id)}" autocomplete="off"></label><label>${T('Secret access key')}${sec('s3Sec', x3.secret_set)}</label></div>
        ${testRow('s3')}</div>
      <div class="form tgform" data-p="sftp" ${dTab === 'sftp' ? '' : 'hidden'}>
        <p class="note" style="margin:0">${T('Any server with SSH: a NAS (Synology, QNAP, TrueNAS), a Linux box, a hosting account. A key is safer than a password.')}</p>
        <label class="chk"><input type="checkbox" id="sfOn" ${sf.on ? 'checked' : ''}>${T('Copy every backup over SFTP')}</label>
        <div class="two"><label>${T('Server')}<input id="sfHost" value="${esc(sf.host)}" placeholder="backup.example.net"></label><div class="two"><label>${T('Port')}<input id="sfPort" type="number" min="1" max="65535" value="${esc(sf.port)}"></label><label>${T('User')}<input id="sfUser" value="${esc(sf.user)}" autocomplete="off"></label></div></div>
        <div class="two"><label>${T('Sign in with')}<select id="sfAuth"><option value="key" ${sf.auth === 'key' ? 'selected' : ''}>${T('a private key')}</option><option value="password" ${sf.auth === 'password' ? 'selected' : ''}>${T('a password')}</option></select></label>
          <label>${T('Folder on the server')}<input id="sfPath" value="${esc(sf.path)}" placeholder="/backups/flowsphera"></label></div>
        <label data-auth="key">${T('Private key (OpenSSH, without a passphrase)')}<textarea id="sfKey" rows="3" class="mono" placeholder="${sf.key_set ? T('saved — leave empty to keep') : '-----BEGIN OPENSSH PRIVATE KEY-----'}" style="border:1px solid var(--edge);border-radius:10px;padding:8px 12px;background:rgba(0,0,0,.3);color:var(--ink)"></textarea></label>
        <label data-auth="password" hidden>${T('Password')}${sec('sfPass', sf.password_set)}</label>
        <p class="note" style="margin:0" id="sfFp"></p>
        ${testRow('sftp')}</div>
      <div class="form tgform" data-p="ftp" ${dTab === 'ftp' ? '' : 'hidden'}>
        <p class="note" style="margin:0">${T('An FTP server: a NAS, a router with a disk, a hosting account. With TLS (FTPS) the password and the files are encrypted on the way; plain FTP sends them as they are — use it only inside a trusted network.')}</p>
        <label class="chk"><input type="checkbox" id="ftOn" ${ft.on ? 'checked' : ''}>${T('Copy every backup over FTP')}</label>
        <div class="two"><label>${T('Server')}<input id="ftHost" value="${esc(ft.host)}" placeholder="nas.example.lan"></label><div class="two"><label>${T('Port')}<input id="ftPort" type="number" min="1" max="65535" value="${esc(ft.port)}"></label><label>${T('Encryption')}<select id="ftTls"><option value="tls" ${ft.tls ? 'selected' : ''}>${T('TLS (FTPS, explicit)')}</option><option value="none" ${ft.tls ? '' : 'selected'}>${T('none (plain FTP)')}</option></select></label></div></div>
        <label class="chk"><input type="checkbox" id="ftVerify" ${ft.verify ? 'checked' : ''}>${T('Verify the certificate of the server')}</label>
        <div class="two"><label>${T('User')}<input id="ftUser" value="${esc(ft.user)}" autocomplete="off"></label><label>${T('Password')}${sec('ftPass', ft.password_set)}</label></div>
        <label>${T('Folder on the server')}<input id="ftPath" value="${esc(ft.path)}" placeholder="/backups/flowsphera"></label>
        <p class="note" id="ftWarn" style="margin:0;color:var(--warn)" hidden>${T('Plain FTP: anyone on the way sees the login, the password and — without encryption of the copies — the secrets inside them.')}</p>
        ${testRow('ftp')}</div>`);
    const $ = id => document.getElementById(id);
    document.querySelectorAll('#bkSeg [data-v]').forEach(b => b.onclick = () => { state.bkTab = b.dataset.v;
      document.querySelectorAll('#bkSeg [data-v]').forEach(x => { x.setAttribute('aria-pressed', String(x === b)); x.setAttribute('aria-selected', String(x === b)); });
      document.querySelectorAll('#bkDest [data-p]').forEach(p => { p.hidden = p.dataset.p !== b.dataset.v; }); });
    const auth = () => { const a = $('sfAuth').value; document.querySelectorAll('#bkDest [data-auth]').forEach(l => { l.hidden = l.dataset.auth !== a; }); };
    $('sfAuth').onchange = auth; auth();
    const fpNote = () => { $('sfFp').innerHTML = fp ? T('Server key trusted: {fp}. If it changes, copies stop until you test and accept the new one.', {fp:`<span class="mono">${esc(fp)}</span>`}) : T('The first Test shows the key of the server to accept.'); };
    fpNote();
    ['sfHost', 'sfPort'].forEach(id => { $(id).oninput = () => { if ($('sfHost').value.trim() !== sf.host || +$('sfPort').value !== +sf.port) { fp = ''; fpNote(); } else { fp = sf.fingerprint || ''; fpNote(); } }; });
    const sched = () => { const off = !$('bkOn').checked; ['bkTime', 'bkFullSel', 'bkDay'].forEach(id => { $(id).disabled = off; });
      if (!off) $('bkDay').disabled = $('bkFullSel').value !== 'week'; est(); };
    ['bkOn', 'bkFullSel'].forEach(id => { $(id).onchange = sched; }); $('bkKeep').oninput = est; sched();
    const enc = () => { const off = !$('bkEncOn').checked; ['bkPass', 'bkPass2'].forEach(id => { $(id).disabled = off; }); };
    $('bkEncOn').onchange = enc; enc();
    const ftls = () => { const plain = $('ftTls').value === 'none'; $('ftVerify').disabled = plain; $('ftWarn').hidden = !plain; };
    $('ftTls').onchange = ftls; ftls();
    document.querySelectorAll('#bkDest [data-test]').forEach(b => b.onclick = async () => { const k = b.dataset.test, say = document.querySelector(`#bkDest [data-say="${k}"]`);
      const form = collect(); say.textContent = T('Testing…'); say.style.color = ''; b.disabled = true;
      try { const r = await apiPost('backups/test', {kind:k, [k]:form[k]});
        say.style.color = r.ok ? 'var(--ok)' : 'var(--crit)'; say.textContent = r.message;
        if (r.ok && r.fingerprint) { const a = document.createElement('button'); a.className = 'btn'; a.type = 'button'; a.textContent = T('Accept this key');
          a.onclick = () => { fp = r.fingerprint; fpNote(); say.style.color = 'var(--ok)'; say.textContent = T('Accepted — Test again, then Save.'); };
          say.append(' ', a); }
      } catch (e) { say.style.color = 'var(--crit)'; say.textContent = e.message; } finally { b.disabled = false; } });
  };
  const collect = () => { const $ = id => document.getElementById(id), val = id => $(id).value.trim();
    return {schedule:{on:$('bkOn').checked, time:$('bkTime').value || '03:00', full:$('bkFullSel').value, weekday:+$('bkDay').value}, keep_full:+$('bkKeep').value,
      encrypt:{on:$('bkEncOn').checked, passphrase:$('bkPass').value},
      s3:{on:$('s3On').checked, endpoint:val('s3Ep'), region:val('s3Reg'), bucket:val('s3Bk'), prefix:val('s3Pre'), key_id:val('s3Key'), secret:$('s3Sec').value},
      sftp:{on:$('sfOn').checked, host:val('sfHost'), port:+$('sfPort').value || 22, user:val('sfUser'), auth:$('sfAuth').value, path:val('sfPath'), key:$('sfKey').value.trim(), password:$('sfPass').value, fingerprint:fp},
      ftp:{on:$('ftOn').checked, host:val('ftHost'), port:+$('ftPort').value || 21, tls:$('ftTls').value === 'tls', verify:$('ftVerify').checked, user:val('ftUser'), password:$('ftPass').value, path:val('ftPath')}}; };
  const bkMark = dirtyGuard(collect);
  document.getElementById('bkSave').onclick = async () => { const a = document.getElementById('bkPass').value, b2 = document.getElementById('bkPass2').value;
    document.getElementById('bkOk').hidden = true;
    if (a !== b2) return formErr('bkErr', T('The passphrases differ'));
    formErr('bkErr', '');
    try { const r = await apiPost('backups/config', collect()); d.config = r.config; d.next = r.next;
      ['bkPass', 'bkPass2', 's3Sec', 'sfKey', 'sfPass', 'ftPass'].forEach(id => { document.getElementById(id).value = ''; });
      forms(); bkMark(); draw(); document.getElementById('bkOk').hidden = false;
    } catch (e) { formErr('bkErr', e.message); } };
  document.getElementById('bkNow').onclick = async () => { formErr('bkErr', '');
    try { const r = await apiPost('backups/run', {full:document.getElementById('bkFull').checked}); d.pending = true; asked = r.t || Math.floor(Date.now() / 1000); draw(); poll(); }
    catch (e) { formErr('bkErr', e.message); } };
  // ---- while a backup or a check runs: ask every 2 s; it ends when the service has written its result
  let polling = false;
  const poll = () => { if (polling) return; polling = true;
    const tick = async () => { if (seq !== renderSeq) { polling = false; return; }
      try { const n = await load();
        if (checking) { const v = (n.backups.find(m => m.id === checking) || {}).verified;
          if ((v && v.t >= asked) || Date.now() / 1000 - asked > 900) checking = null; }
        d = {...n, config:d.config}; draw();
        const delWait = deleting && !(n.deleted && n.deleted.t >= deleting - 5) && Date.now() / 1000 - deleting < 300;
        if (n.running || n.pending || checking || delWait) { setTimeout(tick, 2000); return; }
      } catch (e) { setTimeout(tick, 5000); return; }
      polling = false; };
    setTimeout(tick, 1500); };
  load().then(n => { if (seq !== renderSeq) return; d = n; forms(); bkMark(); draw(); if (busy()) poll(); })
    .catch(e => { box('bkList', errBox(e)); box('bkDest', ''); });
  every(30000, () => { if (!polling && d) load().then(n => { if (seq === renderSeq) { d = {...n, config:d.config}; draw(); if (busy()) poll(); } }).catch(() => {}); });
}
function vLicense(){
  document.getElementById('setBody').innerHTML = `<div class="grid"><section class="glass panel s12">${ph('shield', T('Edition and license'), T('limits in effect · a FlowSphera Pro license raises them'))}<div id="edBox" class="loading"></div></section>
    ${isAdmin() ? '<div class="s12" id="licSize" hidden></div>' : ''}
    ${isAdmin() ? `<section class="glass panel s12">${ph('key', T('Activation'), T('the license is bound to this server · a key or a license file'))}<div id="actBox"></div></section>` : ''}</div>`;
  editionPanel();
}
function vDevices(){
  const v = document.getElementById('setBody'); state.ifEdit = null;
  v.innerHTML = `<div class="grid"><section class="glass panel s12">${ph('dev', T('Exporter devices'), T('NetFlow v5/v9 and IPFIX from any vendor · statistics for 15 min'), isAdmin() ? `<span style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" id="devExp">${T('Export')}</button><button class="btn" id="devImp">${T('Import…')}</button><input type="file" id="devFile" accept=".json,application/json" hidden><button class="btn primary" id="addDev">${T('+ Connect a device')}</button></span>` : `<span class="nat">${T('an administrator can add devices')}</span>`)}<div id="dBox" class="loading"></div></section>
    <section class="glass panel s12" id="siteSec">${ph('globe', T('Sites'), T('devices of one place together: a filter, a page of their own, a place on the map'), isAdmin() ? `<button class="btn primary" id="addSite">${T('+ New site')}</button>` : '')}<div id="siteBox"></div></section>
    <section class="glass panel s12">${ph('ip', T('Interfaces'), T('indexes the collector saw in 24 h · the WAN role defines what is upload and download'))}<div id="ifBox" class="loading"></div></section>
</div>`;
  sitesPanel();
  if (isAdmin()) { document.getElementById('addDev').onclick = () => openDevice(null);
    // (2.4.0, issue #4) every device described here as a JSON file, and back: to another server or edited by hand
    document.getElementById('devExp').onclick = async () => { try { const d = await api('devices/export');
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(d, null, 1)], {type:'application/json'}));
      a.download = `flowsphera-devices-${new Date().toISOString().slice(0, 10)}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
      catch (e) { alert(e.message); } };
    const file = document.getElementById('devFile');
    document.getElementById('devImp').onclick = () => { file.value = ''; file.click(); };
    file.onchange = async () => { const f = file.files[0]; if (!f) return; let data;
      try { data = JSON.parse(await f.text()); } catch (e) { data = null; }
      const devs = data && data.format === 'flowsphera-devices' && data.devices && typeof data.devices === 'object' ? Object.keys(data.devices) : null;
      const have = new Set((window.__devs || []).filter(x => x.configured).map(x => x.ip));
      const md = openModal(T('Import devices'), esc(f.name), !devs ? `<p class="err">${T('Not a FlowSphera devices file')}</p>` : `<form class="form" id="diForm" novalidate style="padding:4px 2px">
        <p class="note" style="margin:0">${T('{n} devices in the file: {a} new, {u} replace the description here. Devices not in the file stay as they are; SNMP settings are not touched.', {n: devs.length, a: devs.filter(x => !have.has(x)).length, u: devs.filter(x => have.has(x)).length})}</p>
        <div class="tw"><table class="compact"><tbody>${devs.slice(0, 20).map(ip => `<tr><td class="mono">${esc(ip)}</td><td>${esc(data.devices[ip].name || '')}</td><td>${have.has(ip) ? `<span class="pill warn">${T('replaces')}</span>` : `<span class="pill ok">${T('new')}</span>`}</td></tr>`).join('')}</tbody></table></div>
        <label>${T('Your password ({user}) to confirm', {user: esc(ME.name)})}<input id="diPass" type="password" autocomplete="current-password"></label>
        <p class="err" id="diErr" hidden></p>
        <div style="display:flex;gap:8px"><button class="btn primary" type="submit" id="diOk" disabled>${T('Import')}</button><button class="btn" type="button" id="diNo">${T('Cancel')}</button></div></form>`);
      if (!devs) return;
      const pw = document.getElementById('diPass'), ok = document.getElementById('diOk');
      pw.addEventListener('input', () => { ok.disabled = !pw.value; }); pw.focus(); document.getElementById('diNo').onclick = md.close;
      document.getElementById('diForm').onsubmit = async e => { e.preventDefault(); if (ok.disabled) return; ok.disabled = true; formErr('diErr', '');
        try { await apiPost('devices/import', {data, password: pw.value}); md.close(); META = await fetch('api/meta').then(r => r.json()); render(); }
        catch (err) { formErr('diErr', err.message); ok.disabled = false; } }; }; }
  section('dBox', async () => { const res = await api('devices'), d = res.devices; window.__devs = d; window.__snmpTools = res.snmp_tools;
    // the interfaces panel shows one device: the one picked in the table, else the global device filter, else the first
    const df = state.filters.find(f => f.k === 'device' && !f.neg);
    if (!d.some(x => x.ip === state.ifDev)) state.ifDev = (d.find(x => df && x.ip === df.v) || d.find(x => x.interfaces.length) || d[0] || {}).ip;
    setTimeout(() => {
      showIfaces(d);
      document.querySelectorAll('#dBox tr[data-pick]').forEach(tr => tr.onclick = () => { if (tr.dataset.pick === state.ifDev) return; if (state.ifEdit && !confirm(T('Discard unsaved interface changes?'))) return; state.ifEdit = null; state.ifDev = tr.dataset.pick; showIfaces(d); });
      document.querySelectorAll('[data-edit]').forEach(b => b.onclick = e => { e.stopPropagation(); openDevice(d.find(x => x.ip === b.dataset.edit)); });
      // (2.4.0, issue #4) a source that should not send here: ignored (dropped unread), and back
      document.querySelectorAll('[data-ignore]').forEach(b => b.onclick = async e => { e.stopPropagation();
        try { await apiPost('devices/ignore', {ip:b.dataset.ignore}); render(); } catch (err) { alert(err.message); } });
      document.querySelectorAll('[data-unignore]').forEach(b => b.onclick = async e => { e.stopPropagation();
        try { await apiPost('devices/ignore', {ip:b.dataset.unignore, stop:true}); render(); } catch (err) { alert(err.message); } });
    });
    return `<div class="tw"><table><thead><tr><th>${T('Status')}</th><th>${T('Device')}</th><th>${T('Vendor / model')}</th><th>${T('Protocol')}</th><th>${T('Site')}</th><th>${T('Export IP')}</th><th class="num">${T('Records/s')}</th><th class="num">${T('Templates')}</th><th>${T('Sampling')}</th><th class="num">${T('Loss')}</th><th class="num">${T('No template')}</th>${isAdmin() ? '<th></th>' : ''}</tr></thead><tbody>
      ${d.map(x => { const never = !x.last, stale = srvNow(res) - x.last > 180, st = never ? 'warn' : stale ? 'crit' : x.loss_pct > 0.5 ? 'warn' : '';
        return `<tr class="click" data-pick="${esc(x.ip)}"><td><span class="dot ${st}" title="${never ? T('has not sent data yet') : stale ? T('no data for over 3 min') : T('online')}"></span></td><td><b class="mono">${esc(x.name)}</b>${x.configured ? '' : ` <span class="tag" title="${T('It sends, but has no description here. Describe it to keep it, or ignore it if it should not send here; without data it leaves this list after 15 minutes.')}">${T('not described')}</span>`}${protoPill(x)}${snmpTag(x)}${dupPill(x)}${repeatPill(x)}${runningPill(x)}${appsPill(x)}</td><td>${esc(x.vendor || '—')}<br><span class="nat">${esc(x.model)}</span></td><td><span class="tag">${never ? T('waiting') : esc(x.proto)}</span></td><td>${esc(x.site || '—')}</td><td class="ipl">${esc(x.ip)}</td>
          <td class="num mono">${x.rps}</td><td class="num mono">${x.templates}</td><td class="mono nowrap">${esc(x.sampling)}${sampN(x.sampling) > 1 ? ` <span class="pill ${sampN(x.sampling) >= 100 ? 'warn' : 'info'}">${T('estimate')}</span>` : ''}</td><td class="num mono" style="color:${x.loss_pct ? 'var(--warn)' : 'inherit'}">${x.loss_pct}%</td><td class="num mono">${x.no_template}</td>
          ${isAdmin() ? `<td style="white-space:nowrap"><button class="btn" data-edit="${esc(x.ip)}">${x.configured ? T('Edit') : T('Describe')}</button>${x.configured ? '' : ` <button class="btn" data-ignore="${esc(x.ip)}" title="${T('Drop what this address sends; undo below the table')}">${T('Ignore')}</button>`}</td>` : ''}</tr>`; }).join('') || `<tr><td colspan="12"><div class="empty">${T('No device has sent data yet')}</div></td></tr>`}</tbody></table></div>${sampNote(d)}${(res.ignored || []).length && isAdmin() ? `<p class="note">${T('Ignored sources (what they send is dropped):')} ${res.ignored.map(ip => `<span class="mono">${esc(ip)}</span> <button class="lnk" data-unignore="${esc(ip)}">${T('stop ignoring')}</button>`).join(' · ')}</p>` : ''}${collectorBar(res.collector, res.listen)}<p class="note">${T('Click a row to see the device’s interfaces below. To filter by device, use the device list at the top.')}${isAdmin() ? T(' The collector picks up description changes within a minute.') : ''}</p>`; });
}
// (2.14.0, Yegor 15.12: accuracy) 1:N sampling — the volumes are estimates: '1:1000' -> 1000 (1 when not sampled)
const sampN = v => { const m = /^\s*1\s*:\s*(\d+)\s*$/.exec(String(v || '')); return m ? +m[1] : 1; };
function sampNote(d){
  const s = d.filter(x => sampN(x.sampling) > 1); if (!s.length) return '';
  const top = Math.max(...s.map(x => sampN(x.sampling))), names = s.map(x => x.name).slice(0, 3).join(', ') + (s.length > 3 ? '…' : '');
  const ed = (META && META.edition) || {};
  return `<p class="note samp-note" role="note"><span class="pill ${top >= 100 ? 'warn' : 'info'}">${T('estimate')}</span> ${T('Sampled export ({names}: 1 of up to {n} packets): volumes are scaled up and close for busy hosts and links, but short sessions and quiet hosts may be missing or rough. For exact per-host figures export every flow (1:1).', {names: esc(names), n: fmtInt(top)})}${
    ed.rps ? ' ' + T('Every flow means more records per second: above {n} records/s that needs a Pro license.', {n: fmtInt(ed.rps)}) : ''}</p>`;
}
// the protocol chosen in the description and the one that arrives differ
const protoPill = x => x.config && x.config.protocol && x.detected && x.config.protocol !== x.detected
  ? ` <span class="pill warn" title="${T('The device sends {got}, while {want} is chosen in its description: change the export on the device, or the protocol in the description.', {got: PROTO_NAME[x.detected] || x.detected, want: PROTO_NAME[x.config.protocol] || x.config.protocol})}">${T('expected {proto}', {proto: PROTO_NAME[x.config.protocol] || x.config.protocol})}</span>` : '';
// duplicates: removed ones (direction field present) or a warning when the exporter reports flows twice
// (2.1.1) the explanation follows whether the device sends a direction field: PAN-OS does (always «ingress») and still
// sent copies (forum #20) — «sends no direction field» was wrong there. Identical ingress copies are all stored.
const dupPill = x => x.dup_pct >= 2
  ? ` <span class="pill warn" title="${x.direction_field ? T('{pct}% of the records of the last 5 minutes arrive twice, the same in every field, the direction too: the device exports the same flows more than once. Both copies are stored, so the traffic of these flows counts twice — check where and how often the device sends its flow export.', {pct: x.dup_pct}) : T('{pct}% of the records of the last 5 minutes arrive twice. The device monitors both directions on several interfaces but sends no direction field, so the copies cannot be told apart: add the flow direction field to the exported record, or monitor ingress only.', {pct: x.dup_pct})}">${T('duplicates {pct}%', {pct: x.dup_pct})}</span>`
  : x.dup_dropped ? ` <span class="pill info" title="${T('Copies of flows seen on ingress and again on egress, removed by the collector (15 min)')}">${T('{n} duplicates removed', {n: fmtN(x.dup_dropped)})}</span>` : '';
// an exporter that sends the running totals of long sessions: the collector stores only their growth
const runningPill = x => x.running_totals ? ` <span class="pill info" title="${T('This device sends long sessions again at every export with all their bytes since the start (a running total). FlowSphera stores only what each session grew by since its last export.')}">${T('running totals corrected')}</span>` : '';
// whole packets the exporter sent more than once (same content, own sequence counter): dropped by the receiver
// (2.3.0) a FortiGate / Palo Alto that sends records but names no application: how to turn it on (quietly, a hint)
const appsPill = x => { const v = ((x.config || {}).vendor || x.vendor || '').toLowerCase(), fgt = /forti/.test(v), pan = /palo/.test(v);
  if (!(fgt || pan) || x.apps_named || !x.rps) return '';
  return ` <span class="pill info" title="${fgt ? T('FortiGate can name the application of every flow: turn on Application Control in the firewall policies (a profile, even monitor-only).') : T('Palo Alto can name the application and the user of every flow: tick PAN-OS Field Types in its NetFlow server profile.')}">${T('applications: off')}</span>`; };
const repeatPill = x => x.dup_packets ? ` <span class="pill warn" title="${T('The device sent {n} packets in 15 min a second time with the same content. FlowSphera dropped the copies, so traffic and loss are not affected. The device\'s export is misbehaving: check its NetFlow targets or restart its flow export.', {n: fmtN(x.dup_packets)})}">${T('{n} repeated packets dropped', {n: fmtN(x.dup_packets)})}</span>` : '';
// where devices must send NetFlow: the collector's own interface address when it listens on specific interfaces
// (the web UI may be on another one), otherwise the address this page was opened with
function collectorTarget(){
  const nf = (META.listen || {}).netflow, addrs = nf ? nf.listen.flatMap(x => x.addrs) : [];
  return [addrs.find(a => !a.includes(':')) || addrs[0] || location.hostname, nf ? nf.port : 2055, nf ? nf.sflow_port || nf.port : 6343];
}
const listenText = l => !l ? '—' : l.listen.map(x => x.iface ? x.iface + (x.addrs.length ? ` (${x.addrs.join(', ')})` : '') : x.addrs.join(', ') || T('all interfaces')).join('; ');
// receiver health: workers, socket buffer and every place a packet can be lost on the way to the database
function collectorBar(c, listen){
  const nf = listen && listen.netflow, web = listen && listen.web;
  const where = (nf || web) ? `<div class="collbar-where">${nf ? `<span>${T('NetFlow/IPFIX received on')}: <b class="mono">UDP ${nf.port}${nf.sflow_port ? `, sFlow UDP ${nf.sflow_port}` : ''} · ${esc(listenText(nf))}</b></span>` : ''}${web ? `<span>${T('Web interface')}: <b class="mono">TCP ${web.port} · ${esc(listenText(web))}</b></span>` : ''}</div>` : '';
  if (!c) return where ? `<div class="collbar">${where}</div>` : '';
  const lost = c.socket_drops + c.queue_drops, pct = 100 * lost / Math.max(1, c.packets + lost), fill = c.rcvbuf ? Math.round(100 * c.rx_queue_peak / c.rcvbuf) : 0;
  const cell = (k, v, tip, bad) => `<div title="${esc(tip)}"><span>${k}</span><b class="mono"${bad ? ' style="color:var(--warn)"' : ''}>${v}</b></div>`;
  return `<div class="collbar"><div class="collbar-h"><b>${T('Collector')}</b><span class="nat">${T('last {min} min', {min: c.minutes})}</span></div>
    ${cell(T('Workers'), c.workers, T('Processes that decode packets (FT_WORKERS in /etc/flowsphera/env)'), !c.workers)}
    ${cell(T('Packets received'), c.packets.toLocaleString(LOC), T('Datagrams read from the socket'))}
    ${cell(T('Dropped by socket'), c.socket_drops.toLocaleString(LOC), T('The kernel dropped packets: the socket buffer was full (the collector fell behind or a burst exceeded the buffer)'), c.socket_drops)}
    ${cell(T('Dropped by queue'), c.queue_drops.toLocaleString(LOC), T('The workers could not take packets in time'), c.queue_drops)}
    ${cell(T('Records lost'), c.dropped_rows.toLocaleString(LOC), T('Records that could not be stored: ClickHouse was unavailable for too long'), c.dropped_rows)}
    ${cell(T('Socket buffer'), T('{size} · peak {fill}%', {size: fmtB(c.rcvbuf), fill}), T('Receive buffer size and its highest fill (net.core.rmem_max limits the size)'), fill > 50)}
    ${cell(T('Loss'), (lost ? pct.toFixed(pct < 0.01 ? 3 : 2) : '0') + '%', T('Share of packets the collector did not process'), lost)}${where}</div>`;
}
// generic centered dialog; returns {root, close}
const ROLE_UI = {lan:'LAN', wan:T('WAN (internet)'), mgmt:T('Management (out of band)'), local:T('The device itself')};
// (2.9.0) the usual names of out-of-band management ports: the table suggests the role, never sets it
const MGMT_NAME = /^(fxp\d|em0|me\d|re\d:mgmt|mgmt|management|mgmteth|gigabitethernet0$|gi0$)/i;
// (2.9.0, issue #12) the other end of an interface: LLDP neighbours and the link set by hand
const nbText = n => `<span class="ipl">${esc(n.peer_name)}</span>${n.peer_if_name ? ` · <span class="mono">${esc(n.peer_if_name)}</span>` : ''} <span class="tag" title="${n.how === 'lldp' ? T('Read from the device over SNMP (LLDP-MIB)') : T('Set by hand')}">${n.how === 'lldp' ? 'LLDP' : T('by hand')}</span>`;
let devicesAll = [];
// (2.9.0) <option>s of a device's interfaces for the far end of a link set by hand
const peerIfOptions = (ip, sel) => { const d = (devicesAll || []).find(z => z.ip === ip); const ifs = d ? d.interfaces.filter(i => i.dyn == null) : [];
  return `<option value="">${T('interface not known')}</option>` + ifs.map(i => `<option value="${i.index}"${i.index === sel ? ' selected' : ''}>${esc(i.name)} (${i.index})</option>`).join(''); };
function showIfaces(devices){
  document.querySelectorAll('#dBox tr[data-pick]').forEach(tr => tr.classList.toggle('picked', tr.dataset.pick === state.ifDev));
  const x = devices.find(d => d.ip === state.ifDev), box = document.getElementById('ifBox'); if (!box) return;
  box.classList.remove('loading');
  if (!x) { box.innerHTML = `<div class="empty">${T('No device has sent data yet')}</div>`; return; }
  devicesAll = devices;
  box.innerHTML = ifaceTable(x, state.ifEdit === x.ip);
  wireIfaces(box, x, devices);
}
const addrHtml = i => {
  const sa = i.addrs.length ? [] : (i.snmp_addrs || []), known = [...i.addrs, ...sa];
  const own = [...i.addrs.map(a => `<b class="mono">${esc(a)}</b>`), ...sa.map(a => `<span class="mono" title="SNMP">${esc(a)}</span>`)];
  const seen = known.length ? [] : i.seen_addrs;
  const auto = seen.map(a => `<span class="mono nat" title="${a.includes('/') ? T('network that sends traffic into this interface (24 h)') : T('NAT address traffic leaves this interface with (24 h)')}">${esc(a)}</span>`);
  return [...own, ...auto].join('<br>') || '<span class="nat">—</span>';
};
// what the sFlow interface counters of the last minutes say: in / out bit/s (share of the speed), speed, state, errors
const ifCounters = c => { if (!c) return '<span class="nat">—</span>';
  const rate = v => v == null ? '—' : fmtR(v) + (c.speed ? ` <span class="nat">${(100 * v / c.speed).toFixed(v < 0.1 * c.speed ? 1 : 0)}%</span>` : '');
  return `${c.up ? '' : `<span class="tag" title="ifOperStatus">${T('down')}</span> `}<span class="mono" title="${T('average of the last {min} min', {min: c.minutes})}">↓ ${rate(c.in_bps)}<br>↑ ${rate(c.out_bps)}</span>`
    + (c.speed ? `<div class="nat">${T('speed {speed}', {speed: fmtR(c.speed)})}</div>` : '')
    + (c.errors || c.discards ? `<span class="pill warn" title="${T('in the last {min} min, both directions', {min: c.minutes})}">${T('errors {e} · discards {d}', {e: fmtInt(c.errors), d: fmtInt(c.discards)})}</span>` : ''); };
function ifaceTable(x, edit){
  const admin = isAdmin(), total = x.interfaces.reduce((a, i) => a + i.bytes, 0) || 1, counted = x.interfaces.some(i => i.counters), csrc = new Set(x.interfaces.filter(i => i.counters).map(i => i.counters.src || 'sflow'));
  // suggest the interface that clearly carries the most internet-facing traffic
  const ranked = [...x.interfaces].filter(i => i.bytes > 0.02 * total).sort((a, b) => b.ext_share - a.ext_share);
  const best = ranked[0] && ranked[0].ext_share >= 0.3 && ranked[0].ext_share >= 3 * ((ranked[1] || {}).ext_share || 0) ? ranked[0].index : null;
  // (2.6.0) dynamic interfaces (a MikroTik VPN session each, a new index every time): one line per name under the others
  const dyn = x.interfaces.filter(i => i.dyn != null), dynBy = [...dyn.reduce((m, i) => m.set(i.dyn, [...(m.get(i.dyn) || []), i]), new Map())];
  const dynRows = !dyn.length ? '' : `<tr class="ifdyn"><td colspan="20"><b>${T('Dynamic interfaces')}</b> <span class="nat">${T('A VPN or PPPoE session makes its own interface on the device, with a new number each time: they are no links to plan, so they are shown here by name.')}</span></td></tr>`
    + dynBy.map(([nm, l]) => `<tr class="ifdyn"><td class="num mono nat">${l.length > 1 ? Tn(l.length, '{n} session', '{n} sessions') : l[0].index}</td><td><b class="ipl mono">${esc(nm || T('earlier sessions'))}</b>${!nm ? `<div class="nat">${Tn(l.length, '{n} session from before names were kept', '{n} sessions from before names were kept')}</div>` : ''}</td>
      <td>${[...new Set(l.flatMap(i => [...(i.snmp_addrs || []), ...(i.addrs || [])]))].slice(0, 3).map(a => `<span class="mono nat">${esc(a)}</span>`).join(' ')}</td><td><span class="tag">${T('dynamic')}</span></td><td></td>
      <td class="num mono">${fmtB(l.reduce((a, i) => a + i.bytes, 0))}</td><td class="num mono">${Math.round(100 * l.reduce((a, i) => a + i.ext_share * i.bytes, 0) / Math.max(1, l.reduce((a, i) => a + i.bytes, 0)))}%</td><td colspan="20"></td></tr>`).join('');
  const rows = x.interfaces.filter(i => i.dyn == null).map(i => {
    const hint = i.index === best && i.role !== 'wan' ? `<span class="pill info" title="${T('{pct}% of this interface’s traffic is from/to public addresses; much less on the others', {pct: Math.round(i.ext_share * 100)})}">${T('looks like WAN')}</span>`
      : i.role === 'lan' && [i.snmp_name, i.custom_name, i.snmp_descr].some(n => n && MGMT_NAME.test(n)) ? `<span class="pill info" title="${T('A management port is not on the paths traffic takes: with the role «Management» Path analysis draws no link through it')}">${T('looks like management')}</span>` : '';
    const nbs = i.neighbours || [], man = nbs.find(n => n.how === 'manual');
    const others = (devicesAll || []).filter(d => d.ip !== x.ip);
    const peerSel = !edit ? '' : `<span class="ifpeer"><select class="ifpeerdev" data-idx="${i.index}" aria-label="${T('Interface {idx}: device at the other end', {idx: i.index})}"><option value="">${nbs.some(n => n.how === 'lldp') ? T('as LLDP shows') : '—'}</option>${others.map(d => `<option value="${esc(d.ip)}"${man && man.peer === d.ip ? ' selected' : ''}>${esc(d.name)}</option>`).join('')}</select><select class="ifpeerif" data-idx="${i.index}" aria-label="${T('Interface {idx}: its interface at the other end', {idx: i.index})}"${man ? '' : ' hidden'}>${man ? peerIfOptions(man.peer, man.peer_if) : ''}</select></span>${nbs.filter(n => n.how === 'lldp').map(n => `<div class="nat">${nbText(n)}</div>`).join('')}`;
    const nbCell = edit ? peerSel : nbs.length ? nbs.map(n => `<div>${nbText(n)}</div>`).join('') : '<span class="nat">—</span>';
    const name = edit ? `<input class="ifname" data-idx="${i.index}" value="${esc(i.custom_name)}" placeholder="${esc(i.snmp_name || (i.role === 'local' ? 'local' : 'if ' + i.index))}" maxlength="32" aria-label="${T('Interface {idx} name', {idx: i.index})}">`
                      : `<b class="ipl"${i.snmp_alias ? ` title="${esc(i.snmp_alias)}"` : ''}>${esc(i.name)}</b>${i.snmp_up === false ? ` <span class="tag" title="ifOperStatus">${T('down')}</span>` : ''}${i.snmp_alias && i.snmp_alias !== i.name ? `<div class="nat">${esc(i.snmp_alias)}</div>` : ''}`;
    const role = edit ? `<select class="ifrole" data-idx="${i.index}" aria-label="${T('Interface {idx} role', {idx: i.index})}">${Object.entries(ROLE_UI).map(([k, l]) => `<option value="${k}"${k === i.role ? ' selected' : ''}>${l}</option>`).join('')}</select>`
                      : (i.role === 'wan' ? '<span class="pill warn">WAN</span>' : i.role === 'local' ? `<span class="tag">${T('the device itself')}</span>` : i.role === 'mgmt' ? `<span class="tag">${T('management')}</span>` : '<span class="tag">LAN</span>');
    const addrs = edit ? `<input class="ifaddr" data-idx="${i.index}" value="${esc(i.addrs.join(', '))}" placeholder="${esc((i.snmp_addrs || []).join(', ') || T('IP or IP/mask, comma-separated'))}" aria-label="${T('Interface {idx} IP addresses', {idx: i.index})}">${i.seen_addrs.length ? `<div class="nat ifseen">${T('in the data')}: ${i.seen_addrs.map(esc).join(', ')}</div>` : ''}`
                       : addrHtml(i);
    const unseen = i.unseen ? ` <span class="pill warn" title="${T('The index is in the settings but did not appear in the data for 24 h — it may be wrong')}">${T('not seen in 24 h')}</span>` : '';
    // (1.12.0) capacity: the port speed, or own figures in / out (an ISP contract)
    const capv = v => v ? (v >= 1000 && v % 1000 === 0 ? `${v / 1000} G` : `${v} M`) : '';
    const cap = edit ? `<span class="ifcap"><input class="ifcapin" data-idx="${i.index}" type="number" min="0" step="any" value="${i.cap_own ? i.cap_in : ''}" placeholder="${i.cap_auto || '—'}" aria-label="${T('Interface {idx} capacity in, Mbit/s', {idx: i.index})}"><span>↓</span><input class="ifcapout" data-idx="${i.index}" type="number" min="0" step="any" value="${i.cap_own ? i.cap_out : ''}" placeholder="${i.cap_auto || '—'}" aria-label="${T('Interface {idx} capacity out, Mbit/s', {idx: i.index})}"><span>↑</span></span>`
      : !i.cap_in && !i.cap_out ? '<span class="nat">—</span>' : `<span class="mono">${i.cap_in === i.cap_out ? capv(i.cap_in) : `${capv(i.cap_in)} ↓ ${capv(i.cap_out)} ↑`}</span>${i.cap_own ? ` <span class="tag" title="${T('your figures')}">${T('own')}</span>` : ''}`;
    return `<tr${i.unseen ? ' class="unseen"' : ''}><td class="num mono">${i.index}</td><td>${name}</td><td>${addrs}</td><td>${role} ${hint}${unseen}</td><td class="ifnb">${nbCell}</td><td class="nowrap">${cap}</td><td class="num mono">${i.unseen ? '—' : fmtB(i.bytes)}</td><td class="num mono">${i.unseen ? '—' : Math.round(i.ext_share * 100) + '%'}</td>${counted ? `<td class="ifcnt">${ifCounters(i.counters)}</td>` : ''}</tr>`;
  }).join('');
  const sn = x.snmp || {}, when = t => new Date(t * 1000).toLocaleString(LOC, {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'});
  const snmpLine = !sn.enabled ? '' : `<div class="ifsnmp">${sn.polled ? (sn.ok ? `<span class="pill ok">SNMP</span> <span class="nat">${esc(sn.sys && sn.sys.name || '')}${sn.sys && sn.sys.name ? ' · ' : ''}${T('{ifs} interfaces, {addrs} addresses · polled {when}', {ifs: sn.interfaces, addrs: sn.addresses, when: when(sn.polled)})}${sn.counters ? ' · ' + (sn.counters.ok ? T('traffic counters every minute, read {when}', {when: when(sn.counters.t)}) : T('traffic counters not read: {err}', {err: sn.counters.error || '?'})) : ''}</span>`
      : `<span class="pill warn" title="${esc(sn.detail || '')}">${T('SNMP error')}</span> <span class="nat">${esc(sn.error_text || '')}${sn.last_ok ? ' · ' + T('last good poll {when}', {when: when(sn.last_ok)}) : ''}</span>`)
      : `<span class="pill info">SNMP</span> <span class="nat">${T('waiting for the first poll')}</span>`}${admin && !edit ? ` <button class="btn snmppoll">${T('Poll now')}</button>` : ''}</div>`;
  const btns = !admin || !x.interfaces.length ? '' : edit ? `<span class="nat ifmsg"></span><button class="btn ifcancel">${T('Cancel')}</button><button class="btn primary ifsave" disabled>${T('Save')}</button>`
                                                           : `<span class="nat ifmsg"></span><button class="btn ifedit">${T('Edit')}</button>`;
  return `<div class="ifdev${edit ? ' editing' : ''}" data-dev="${esc(x.ip)}"><div class="ifdev-h"><h4 class="mono">${esc(x.name)} <span class="nat">${esc(x.ip)}${x.vendor ? ' · ' + esc(x.vendor) : ''}</span></h4>${btns}</div>${snmpLine}
    ${x.interfaces.length ? `<div class="tw"><table class="compact"><thead><tr><th class="num">${T('Index')}</th><th>${T('Name')}</th><th>${T('IP addresses')}</th><th>${T('Role')}</th><th title="${T('The device at the other end: what LLDP shows over SNMP, or set by hand (an unnumbered link has no subnet to find it by)')}">${T('Neighbour')}</th><th title="${T('Mbit/s: the port speed, or your own figures in ↓ / out ↑ (e.g. your ISP contract) — empty keeps the port speed')}">${T('Capacity, Mbit/s')}</th><th class="num">${T('Traffic, 24 h')}</th><th class="num" title="${T('Share of traffic with outside addresses')}">${T('Ext.')}</th>${counted ? (csrc.size === 1 && csrc.has('snmp') ? `<th title="${T('From the interface counters read over SNMP every minute')}">${T('Load (SNMP counters)')}</th>`
      : csrc.size === 1 ? `<th title="${T('From the interface counters the device sends with sFlow')}">${T('Load (sFlow counters)')}</th>` : `<th title="${T('From the interface counters: read over SNMP or sent with sFlow')}">${T('Load (interface counters)')}</th>`) : ''}</tr></thead><tbody>${rows}${edit ? '' : dynRows}</tbody></table></div>
    <p class="note">${T('Bold: addresses entered by hand; plain: read over SNMP; grey (when neither is known): what the flows of the last 24 h show — the NAT address traffic leaves to the internet with (this is how a WAN usually looks) and the networks that send traffic into the interface. Names and addresses entered by hand take priority over SNMP.')}</p>`
      : `<div class="empty">${T('The collector has not seen interfaces of this device yet (24 h)')}</div>`}</div>`;
}
function wireIfaces(box, x, devices){
  const card = box.querySelector('.ifdev'), msg = card.querySelector('.ifmsg');
  const say = (t, color) => { if (msg) { msg.textContent = t; msg.style.color = color || ''; } };
  const poll = card.querySelector('.snmppoll');
  if (poll) poll.onclick = async () => { poll.disabled = true; poll.textContent = T('Polling…');
    try { await apiPost('devices/snmp_poll', {ip:x.ip}); const fresh = (await api('devices')).devices, i = devices.findIndex(d => d.ip === x.ip), nx = fresh.find(d => d.ip === x.ip);
      if (i >= 0 && nx) devices[i] = nx; META = await fetch('api/meta').then(r => r.json()); showIfaces(devices);
    } catch (e) { poll.disabled = false; poll.textContent = T('Poll now'); say(e.message, 'var(--crit)'); } };
  const edit = card.querySelector('.ifedit'); if (edit) edit.onclick = () => { state.ifEdit = x.ip; showIfaces(devices); const f = box.querySelector('.ifname'); if (f) f.focus(); };
  const cancel = card.querySelector('.ifcancel'); if (cancel) cancel.onclick = () => { state.ifEdit = null; showIfaces(devices); };
  const save = card.querySelector('.ifsave'); if (!save) return;
  card.querySelectorAll('input,select').forEach(el => el.addEventListener('input', () => { save.disabled = false; say(T('unsaved changes'), 'var(--warn)'); }));
  card.querySelectorAll('.ifpeerdev').forEach(sel => sel.addEventListener('change', () => {      // (2.9.0) its interfaces
    const f = card.querySelector(`.ifpeerif[data-idx="${sel.dataset.idx}"]`); f.innerHTML = sel.value ? peerIfOptions(sel.value, null) : ''; f.hidden = !sel.value; }));
  card.addEventListener('keydown', e => { if (e.key === 'Escape') cancel.click(); else if (e.key === 'Enter' && e.target.matches('input') && !save.disabled) save.click(); });
  save.onclick = async () => {
    const roles = [...card.querySelectorAll('.ifrole')], val = (cls, idx) => card.querySelector(`.${cls}[data-idx="${idx}"]`).value.trim();
    if (roles.filter(r => r.value === 'local').length > 1) { say(T('Only one interface can have the role «The device itself»'), 'var(--crit)'); return; }
    const interfaces = roles.map(r => ({index:+r.dataset.idx, role:r.value, name:val('ifname', r.dataset.idx), addrs:val('ifaddr', r.dataset.idx).split(/[\s,;]+/).filter(Boolean),
      cap_in:val('ifcapin', r.dataset.idx), cap_out:val('ifcapout', r.dataset.idx),
      peer:val('ifpeerdev', r.dataset.idx) ? {device:val('ifpeerdev', r.dataset.idx), index:val('ifpeerif', r.dataset.idx)} : null}));
    save.disabled = true; say(T('Saving…'));
    try {
      await apiPost('devices/interfaces', {ip:x.ip, interfaces});
      META = await fetch('api/meta').then(r => r.json());
      const fresh = (await api('devices')).devices, i = devices.findIndex(d => d.ip === x.ip), nx = fresh.find(d => d.ip === x.ip);
      if (i >= 0 && nx) devices[i] = nx;
      state.ifEdit = null; showIfaces(devices);
      const m = document.querySelector('#ifBox .ifmsg'); if (m) { m.textContent = T('Saved · the collector applies roles within a minute'); m.style.color = 'var(--ok)'; }
    } catch (e) { save.disabled = false; say(e.message, 'var(--crit)'); }
  };
}
function openModal(title, sub, body, wide){
  maxLeave();                // a full-screen panel would hide it
  const root = document.getElementById('drawerRoot');
  root.innerHTML = `<div class="scrim" id="scrim"></div><div class="modal glass${wide ? '' : ' narrow'}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <header><div><h3>${esc(title)}</h3>${sub ? `<span class="nat">${sub}</span>` : ''}</div><button class="btn x" id="dx">${T('Close')}</button></header>${body}</div>`;
  const close = () => { root.innerHTML = ''; document.removeEventListener('keydown', onKey); };
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  document.getElementById('scrim').onclick = close; document.getElementById('dx').onclick = close;
  return {root, close};
}
const formErr = (id, msg) => { const el = document.getElementById(id); if (el) { el.textContent = msg || ''; el.hidden = !msg; } };
// (2.6.0) City + Country put a device on the map without coordinates (the DB-IP place index, api/geo/places): the
// City field offers the country's places, the line under the coordinates says where the map puts the device
const placeFold = s => (s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/-/g, ' ').split(/\s+/).filter(Boolean).join(' ');
const placeAsk = (cc, q, limit) => fetch(`api/geo/places?country=${encodeURIComponent(cc)}&q=${encodeURIComponent(q)}&limit=${limit}`)
  .then(r => r.ok ? r.json() : {places:[], ready:false}).catch(() => ({places:[], ready:false}));
// (2.13.0) Settings → Devices → Sites: the list, the offer for devices of one city, the site dialog
const metaReload = async () => { try { META = await fetch('api/meta').then(x => x.json()); } catch (e) {} };
const devLabel = ip => { const d = META.devices.find(x => x.ip === ip); return d ? d.name : ip; };
function sitesPanel(){
  const box = document.getElementById('siteBox'); if (!box) return;
  const sites = META.sites || [], inSite = new Set(sites.filter(x => !x.default).flatMap(x => x.devices));
  // devices of one city (City + Country) in no site of their own yet («Default»): one click opens a site for them
  const groups = {}; META.devices.filter(d => !inSite.has(d.ip) && d.city && d.country).forEach(d => (groups[`${d.city}|${d.country}`] ||= []).push(d));
  const offers = Object.entries(groups).filter(([, ds]) => ds.length > 1);
  const place = x => x.city ? `${esc(x.city)}${x.country ? ', ' + esc(ccName(x.country)) : ''}` : x.lat != null ? `${(+x.lat).toFixed(2)}, ${(+x.lon).toFixed(2)}` : `<span class="nat">${T('not on the map')}</span>`;
  box.innerHTML = (offers.length && isAdmin() ? offers.map(([k, ds], i) => `<div class="siteoffer"><span>${T('{names} stand in {city}: one site for them?', {names:esc(ds.map(d => d.name).join(', ')), city:esc(ds[0].city)})}</span><button class="btn tiny" data-offer="${i}">${T('Make a site')}</button></div>`).join('') : '')
    + (sites.length ? `<div class="tw"><table><thead><tr><th>${T('Name')}</th><th>${T('Place')}</th><th>${T('Devices')}</th><th></th></tr></thead><tbody>${sites.map((x, i) => `<tr><td><b>${esc(x.name)}</b>${x.default ? ` <span class="pill" title="${T('every device in no other site belongs here — a new one too')}">${T('for new devices')}</span>` : ''}</td><td>${place(x)}</td>
        <td>${x.kind === 'nets' ? `<span class="st-tg virt">${T('by networks')}</span> ${[...x.nets, ...x.ifaces.map(([d, n]) => `${devLabel(d)} #${n}`)].map(v => `<span class="tag mono">${esc(v)}</span>`).join(' ')}`
          : x.devices.map(ip => `<span class="tag${x.edge.includes(ip) ? ' edge' : ''}" title="${x.edge.includes(ip) ? T('edge device: its records make the site\'s totals') : ''}">${x.edge.includes(ip) ? '★ ' : ''}${esc(devLabel(ip))}</span>`).join(' ') || '—'}</td>
        <td>${isAdmin() ? `<button class="btn tiny" data-site="${i}">${T('Edit')}</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`
      : `<div class="empty">${T('No sites yet.')} ${T('A site puts the devices of one place together — a branch, a data center, a client: pick it at the top like a device.')}</div>`);
  box.querySelectorAll('[data-site]').forEach(b => b.onclick = () => openSite(sites[+b.dataset.site]));
  box.querySelectorAll('[data-offer]').forEach(b => b.onclick = () => { const ds = offers[+b.dataset.offer][1]; openSite(null, {name:ds[0].city, city:ds[0].city, country:ds[0].country, devices:ds.map(d => d.ip), edge:[]}); });
  const add = document.getElementById('addSite'); if (add) add.onclick = () => openSite(null);
}
// (2.14.0) do two networks (CIDR) share addresses? IPv4 and IPv6; a different family never does
function cidrOverlap(a, b){
  const parse = c => { const [ip, len] = c.split('/'); if (ip.includes(':')) { const full = ip.includes('::') ? (() => { const [h, t] = ip.split('::'), hs = h ? h.split(':') : [], ts = t ? t.split(':') : [];
        return [...hs, ...Array(8 - hs.length - ts.length).fill('0'), ...ts]; })() : ip.split(':');
      return {v:6, bits:full.map(x => parseInt(x || '0', 16).toString(2).padStart(16, '0')).join(''), len:+len}; }
    return {v:4, bits:ip.split('.').map(x => (+x).toString(2).padStart(8, '0')).join(''), len:+len}; };
  try { const x = parse(a), y = parse(b); if (x.v !== y.v) return false; const n = Math.min(x.len, y.len); return x.bits.slice(0, n) === y.bits.slice(0, n); } catch (e) { return false; }
}
function openSite(site, pre){
  const x = site || pre || {name:'', city:'', country:'', devices:[], edge:[]}, editing = !!site, dflt = !!(site && site.default);
  // (2.13.0) a device of «Default» is free to be picked; «Default» itself holds every device no other site has
  const others = new Map((META.sites || []).filter(y => y !== site && !y.default).flatMap(y => y.devices.map(ip => [ip, y.name])));
  // (2.14.0, #23) a site by networks: a remote place that sends no flows of its own, known by its networks and/or the tunnel to it
  let kind = x.kind === 'nets' ? 'nets' : 'devices';
  const vnets = (x.nets || []).slice(), vifs = (x.ifaces || []).map(i => i.slice());
  const m = openModal(editing ? T('Site {name}', {name:x.name}) : T('New site'), kind === 'nets' && editing ? T('its networks are one filter, one card on the Sites page, one place on the map') : T('its devices are one filter, one card on the Sites page, one place on the map'), `<form class="form" id="stForm" novalidate>
    ${editing ? '' : `<div class="stkind" role="radiogroup"><button type="button" data-kind="devices" aria-pressed="${kind === 'devices'}"><b>${T('By devices')}</b>${T('the devices of one place send their own flows')}</button>
      <button type="button" data-kind="nets" aria-pressed="${kind === 'nets'}"><b>${T('By networks')}</b>${T('a remote place with no flows of its own: Azure, a partner\'s data centre, a branch behind a tunnel')}</button></div>`}
    <label>${T('Name')}<input id="stName" maxlength="40" value="${esc(x.name)}" placeholder="${T('Kyiv office')}" autocomplete="off"></label>
    <div class="two"><label>${T('City')}<input id="fCity" value="${esc(x.city || '')}" placeholder="Kyiv"></label><label>${T('Country code')}<input id="fCc" value="${esc(x.country || '')}" maxlength="2" placeholder="UA"></label></div>
    <div class="two"><label>${T('Latitude')}<input id="fLat" value="${site && site.geo_src === 'manual' ? x.lat : ''}" placeholder="50.45"></label><label>${T('Longitude')}<input id="fLon" value="${site && site.geo_src === 'manual' ? x.lon : ''}" placeholder="30.52"></label></div>
    <p class="nat" id="fSite" role="status"></p>
    <div id="stNetSec"${kind === 'nets' ? '' : ' hidden'}>
      <h4 style="margin:4px 0 0">${T('What belongs to the site')}</h4>
      <p class="note" style="margin:4px 0">${T('Its networks and/or the interface of your device it is reached through (a tunnel). It sends no flows itself, so the map shows «traffic N min ago» instead of «on air». Its traffic is counted on the edge devices of your sites — or, when an interface is listed, only on that interface’s device: then traffic of its networks that bypasses the tunnel is not in its totals (so no flow is ever counted twice).')}</p>
      <div class="stnets" id="stNets"></div>
      <div class="stnetadd"><label>${T('Network')}<input id="stNetIn" class="mono" list="stNetList" placeholder="10.50.0.0/16" autocomplete="off"></label>
        <label>${T('or an interface of a device')}<span class="stifpick"><select id="stIfDev"><option value="">${T('— device —')}</option>${META.devices.map(d => `<option value="${esc(d.ip)}">${esc(d.name)}</option>`).join('')}</select><select id="stIfIdx" disabled><option value="">${T('— interface —')}</option></select></span></label></div>
      <datalist id="stNetList">${(META.networks || []).map(n => `<option value="${esc(n.net)}">${esc(n.name)}</option>`).join('')}</datalist>
      <button class="btn" type="button" id="stNetAdd">${T('Add')}</button>
      <p class="note warn" id="stOverlap" hidden></p>
      <label class="chk" style="margin-top:8px"><input type="checkbox" id="stQuiet"${x.quiet_min ? ' checked' : ''}> ${T('Tell me when nothing reaches it for')} <input id="stQuietMin" inputmode="numeric" style="width:70px;display:inline-block" value="${x.quiet_min || 15}"> ${T('min (event «Site went quiet»)')}</label>
    </div>
    <div id="stDevSec"${kind === 'nets' ? ' hidden' : ''}>
    <h4 style="margin:4px 0 0">${T('Devices')}</h4>
    <p class="note" style="margin:0">${T('★ Edge: the device whose records make the site\'s totals — the firewall that sees all of its traffic. A router behind it would count the same traffic again. None marked: every device of the site counts.')}</p>
    ${dflt ? `<p class="note" style="margin:0">${T('Every device in no other site is here, a new device too. To move one, add it to another site or choose the site in the device\'s own settings.')}</p>` : ''}
    <div class="stdevs">${META.devices.map(d => { const o = others.get(d.ip), on = x.devices.includes(d.ip);
      return `<div class="stdev${o ? ' off' : ''}"><label class="chk"><input type="checkbox" data-stdev="${esc(d.ip)}"${on ? ' checked' : ''}${o || dflt ? ' disabled' : ''}>${esc(d.name)} <span class="nat mono">${esc(d.ip)}</span></label>
        ${o ? `<span class="nat">${T('in {site}', {site:esc(o)})}</span>` : `<label class="chk edgechk"><input type="checkbox" data-stedge="${esc(d.ip)}"${x.edge.includes(d.ip) ? ' checked' : ''}${on ? '' : ' disabled'}>★ ${T('edge')}</label>`}</div>`; }).join('') || `<p class="nat">${T('No devices yet.')}</p>`}</div>
    </div>
    <p class="err" id="stErr" hidden></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" type="submit">${editing ? T('Save') : T('Create')}</button>${editing && !dflt ? `<button class="btn" type="button" id="stDel">${T('Delete site')}</button><span class="nat" id="stDelAsk" hidden>${T('Sure? Its devices stay, only the site goes.')} <button class="btn" type="button" id="stDelYes">${T('Yes, delete')}</button></span>` : ''}</div></form>`);
  wirePlace(m.root);
  // (2.14.0, #23) the networks section: rows, adding a network (a named one offered) or a device's interface, the overlaps
  const netName = n => ((META.networks || []).find(y => y.net === n) || {}).name || '';
  const drawNets = () => { fill('stNets', [...vnets.map((n, i) => `<div class="stnet"><span class="mono">${esc(n)}</span><span>${esc(netName(n)) || `<span class="nat">${T('typed here')}</span>`}</span><button class="lnk" type="button" data-rmn="${i}" aria-label="${T('Remove')}">✕</button></div>`),
      ...vifs.map(([d, i], j) => `<div class="stnet"><span class="mono">${esc(devLabel(d))} · ${IFN[d] && IFN[d][i] ? esc(IFN[d][i]) : '#' + i}</span><span class="nat">${T('interface of a device')}${IFN[d] && IFN[d][i] ? ` #${i}` : ''}</span><button class="lnk" type="button" data-rmi="${j}" aria-label="${T('Remove')}">✕</button></div>`)].join('')
      || `<p class="nat">${T('Nothing yet: add a network or an interface.')}</p>`);
    m.root.querySelectorAll('[data-rmn]').forEach(b => b.onclick = () => { vnets.splice(+b.dataset.rmn, 1); drawNets(); });
    m.root.querySelectorAll('[data-rmi]').forEach(b => b.onclick = () => { vifs.splice(+b.dataset.rmi, 1); drawNets(); });
    const hits = vnets.flatMap(n => (META.sites || []).filter(y => y !== site && y.kind === 'nets').flatMap(y => y.nets.filter(o => cidrOverlap(n, o)).map(o => [n, y.name, o])));
    const ov = document.getElementById('stOverlap'); ov.hidden = !hits.length;
    ov.innerHTML = hits.map(([n, sn, o]) => T('{net} overlaps {other} of the site {site}: the traffic of the common part counts in both sites.', {net:`<b>${esc(n)}</b>`, other:esc(o), site:`<b>${esc(sn)}</b>`})).join('<br>'); };
  const IFN = {};
  drawNets();
  // (2.14.0, README shots 16.12) a saved site's interfaces by their names (before: «core-sw #2» until a device was picked)
  if (vifs.length) api('devices').then(d => { vifs.forEach(([ip]) => { const dv_ = d.devices.find(y => y.ip === ip);
    if (dv_) IFN[ip] = Object.fromEntries((dv_.interfaces || []).map(i => [i.index, i.name || ''])); }); if (m.root.isConnected) drawNets(); }).catch(() => {});     // (review) only into this dialog, never one opened since
  m.root.querySelectorAll('[data-kind]').forEach(b => b.onclick = () => { kind = b.dataset.kind; m.root.querySelectorAll('[data-kind]').forEach(y => y.setAttribute('aria-pressed', y === b));
    document.getElementById('stNetSec').hidden = kind !== 'nets'; document.getElementById('stDevSec').hidden = kind === 'nets'; });
  const ifDev = document.getElementById('stIfDev'), ifIdx = document.getElementById('stIfIdx');
  ifDev.onchange = async () => { ifIdx.disabled = true; ifIdx.innerHTML = `<option value="">${T('— interface —')}</option>`; if (!ifDev.value) return;
    try { const d = await api('devices'), dv_ = d.devices.find(y => y.ip === ifDev.value) || {};
      IFN[ifDev.value] = Object.fromEntries((dv_.interfaces || []).map(i => [i.index, i.name || '']));
      ifIdx.innerHTML += (dv_.interfaces || []).map(i => `<option value="${i.index}">#${i.index}${i.name ? ' · ' + esc(i.name) : ''}</option>`).join(''); ifIdx.disabled = false; } catch (e) { formErr('stErr', e.message); } };
  document.getElementById('stNetAdd').onclick = () => { formErr('stErr'); const inp = document.getElementById('stNetIn'), v = inp.value.trim();
    if (v) { const c = addrCheck(v); if (!c.ok || !c.net) { formErr('stErr', c.ok ? T('Write the network with its mask: {v}/24', {v}) : c.msg); return; }
      if (!vnets.includes(c.v)) vnets.push(c.v); inp.value = ''; }
    if (ifDev.value && ifIdx.value !== '') { const pair = [ifDev.value, +ifIdx.value]; if (!vifs.some(([d, i]) => d === pair[0] && i === pair[1])) vifs.push(pair); ifIdx.value = ''; }
    drawNets(); };
  m.root.querySelectorAll('[data-stdev]').forEach(c => c.onchange = () => { const e = m.root.querySelector(`[data-stedge="${CSS.escape(c.dataset.stdev)}"]`); if (e) { e.disabled = !c.checked; if (!c.checked) e.checked = false; } });
  const save = async list => { try { await apiPost('sites/save', {sites:list}); await metaReload(); m.close(); render(); } catch (err) { formErr('stErr', err.message); } };
  const rest = () => (META.sites || []).filter(y => y !== site).map(y => ({id:y.id, name:y.name, city:y.city, country:y.country, devices:y.devices, edge:y.edge, ...(y.geo_src === 'manual' ? {lat:y.lat, lon:y.lon} : {}),
    ...(y.kind === 'nets' ? {kind:'nets', nets:y.nets, ifaces:y.ifaces, quiet_min:y.quiet_min} : {})}));      // (2.14.0) a site by networks stays whole
  document.getElementById('stForm').addEventListener('submit', e => { e.preventDefault(); formErr('stErr');
    const devs = kind === 'nets' ? [] : dflt ? x.devices : [...m.root.querySelectorAll('[data-stdev]:checked')].map(c => c.dataset.stdev), edge = kind === 'nets' ? [] : [...m.root.querySelectorAll('[data-stedge]:checked')].map(c => c.dataset.stedge).filter(ip => devs.includes(ip));
    const me = {...(site ? {id:site.id} : {}), name:document.getElementById('stName').value.trim(), city:document.getElementById('fCity').value.trim(), country:document.getElementById('fCc').value.trim(),
      lat:document.getElementById('fLat').value.trim(), lon:document.getElementById('fLon').value.trim(), devices:devs, edge,
      ...(kind === 'nets' ? {kind:'nets', nets:vnets, ifaces:vifs, quiet_min:document.getElementById('stQuiet').checked ? +document.getElementById('stQuietMin').value || 15 : 0} : {})};
    if (!me.name) { formErr('stErr', T('Give the site a name.')); return; }
    if (kind === 'nets' && !vnets.length && !vifs.length) { formErr('stErr', T('Add a network or an interface: that is what the site is.')); return; }
    const list = rest(); if (editing) list.splice((META.sites || []).indexOf(site), 0, me); else list.push(me);
    save(list); });
  const del = document.getElementById('stDel');
  if (del) { del.onclick = () => { document.getElementById('stDelAsk').hidden = false; del.hidden = true; };
    document.getElementById('stDelYes').onclick = () => save(rest()); }
}
function wirePlace(root){
  const $ = id => document.getElementById(id), city = $('fCity'), cc = $('fCc'), lat = $('fLat'), lon = $('fLon'), out = $('fSite');
  if (!city || !out) return;
  const list = document.createElement('div'); list.className = 'plist'; list.id = 'fCityList'; list.hidden = true; root.appendChild(list);
  let seq = 0, tm = 0, offered = [];
  const where = x => `${esc(x.name)}${x.region ? `, ${esc(x.region)}` : ''}`, deg = x => `${x.lat.toFixed(2)}, ${x.lon.toFixed(2)}`;
  const site = async () => {
    const my = ++seq, c = cc.value.trim(), q = city.value.trim();
    lat.placeholder = '52.37'; lon.placeholder = '4.90';
    if (lat.value.trim() && lon.value.trim()) { out.textContent = T('On the map at the latitude and longitude set here.'); return; }
    if (!q || c.length !== 2) { out.textContent = T('Enter City and Country code, or Latitude and Longitude, to put the device on the map.'); return; }
    const r = await placeAsk(c, q, 30);
    if (my !== seq) return;
    const hit = r.places.find(x => placeFold(x.name) === placeFold(q));
    if (hit) { lat.placeholder = hit.lat.toFixed(4); lon.placeholder = hit.lon.toFixed(4);
      out.innerHTML = T('On the map at {place} ({ll}) — from City + Country. Latitude and Longitude, if set, take priority.', {place: where(hit), ll: deg(hit)}); }
    else out.textContent = r.ready ? T('No place «{city}» in the GeoIP data for {cc} — check the name or set Latitude and Longitude.', {city: q, cc: c.toUpperCase()})
      : T('The place list is not ready yet (it is made with the GeoIP databases) — set Latitude and Longitude, or try again later.');
  };
  const hide = () => { list.hidden = true; };
  const show = async () => {
    const my = ++seq, c = cc.value.trim(), q = city.value.trim();
    if (q.length < 2 || c.length !== 2) { hide(); site(); return; }
    const r = await placeAsk(c, q, 8);
    if (my !== seq) return;
    offered = r.places;
    if (!offered.length || (offered.length === 1 && offered[0].name === q)) { hide(); site(); return; }
    // under the field, or above it when the window has more room there
    const b = city.getBoundingClientRect(), below = innerHeight - b.bottom - 12, up = below < 200 && b.top > below;
    Object.assign(list.style, {left:`${b.left}px`, width:`${Math.max(b.width, 260)}px`, maxHeight:`${Math.min(280, up ? b.top - 12 : below)}px`,
      top:up ? 'auto' : `${b.bottom + 4}px`, bottom:up ? `${innerHeight - b.top + 4}px` : 'auto'});
    list.innerHTML = offered.map((x, i) => `<button type="button" data-i="${i}">${esc(x.name)}<span class="nat">${x.region ? esc(x.region) + ' · ' : ''}${deg(x)}</span></button>`).join('');
    list.hidden = false; site();
  };
  list.addEventListener('mousedown', e => { const b = e.target.closest('button'); if (!b) return; e.preventDefault();
    const x = offered[+b.dataset.i]; city.value = x.name;
    // a name used twice in the country (Springfield): the one picked is kept by its coordinates
    const twice = offered.filter(y => placeFold(y.name) === placeFold(x.name)).length > 1;
    lat.value = twice ? String(x.lat) : ''; lon.value = twice ? String(x.lon) : '';
    hide(); site(); });
  city.addEventListener('input', () => { clearTimeout(tm); tm = setTimeout(show, 150); });
  city.addEventListener('blur', () => setTimeout(hide, 100));
  city.addEventListener('keydown', e => { if (e.key === 'Escape' && !list.hidden) { e.stopPropagation(); hide(); } });
  root.querySelector('.modal')?.addEventListener('scroll', hide);
  [cc, lat, lon].forEach(el => el.addEventListener('input', () => { clearTimeout(tm); tm = setTimeout(site, 150); }));
  site();
}
function openDevice(dev){
  const c = dev ? dev.config || {} : {}, editing = !!dev, st = (dev && dev.snmp) || {};
  // (2.13.0, Yegor 30.11) the device's site: one of its own, else «Default» (a new device too, when none is chosen)
  const sites = META.sites || [], siteNow = ((editing && sites.find(x => !x.default && x.devices.includes(dev.ip))) || sites.find(x => x.default) || {}).id || 'default';
  const siteWire = () => { const sel = document.getElementById('fSiteSel'); if (!sel) return;
    const flip = () => { const n = sel.value === '__new'; document.getElementById('fSiteNewL').hidden = !n; document.getElementById('fSiteNote').hidden = !n; };
    sel.onchange = () => { flip(); if (sel.value === '__new') document.getElementById('fSiteNew').focus(); }; flip(); };
  const siteBody = () => { const sel = document.getElementById('fSiteSel'); if (!sel) return {};
    if (sel.value === '__new') return {site:{new:document.getElementById('fSiteNew').value.trim()}};
    return sel.value !== siteNow ? {site:{id:sel.value}} : {}; };
  let vendor = VENDOR_LIST().includes(c.vendor) ? c.vendor : c.vendor ? 'Other' : 'Fortinet';
  // the protocol: as described, else what the device sends now, else the vendor's recommended one
  const fitProto = p => vendorProtos(vendor).includes(p) ? p : vendorProtos(vendor)[0];
  let proto = fitProto(c.protocol || (dev && dev.detected) || '');
  const [me, nfPort, sfPort] = collectorTarget();
  // SNMP in the form; the secrets the server keeps never come back (has_* says one is stored: empty = keep it)
  const sn = {enabled:!!st.enabled, version:st.version || '2c', host:st.host || '', port:st.port || 161, community:'', user:st.user || '', level:st.level || 'authPriv',
              auth_proto:st.auth_proto || snmpDefaults(vendor)[0], auth_pass:'', priv_proto:st.priv_proto || snmpDefaults(vendor)[1], priv_pass:''};
  let picked = !!st.auth_proto;           // stored or chosen by hand: a vendor tab no longer resets the protocols
  // the interfaces the device configuration names: ticked from what SNMP found (with SNMP on), else typed by hand
  let ifSel = [...(c.export_ifs || [])], snIfs = st.ok && st.ifs ? st.ifs : null;
  const exportIfs = () => ifSel;
  // (2.6.0) never a dynamic interface by default (a MikroTik VPN session «<sstp-user>»: gone with the session, the command would fail)
  const pickIfs = () => { if (!ifSel.length && snIfs) ifSel = snIfs.filter(i => i.up && i.addrs.length && !/^(lo|loopback)/i.test(i.name) && !/^<.+>$/.test(i.name)).map(i => i.name); };
  pickIfs();
  const wanIdx = () => new Set(String((document.getElementById('fWan') || {}).value ?? (c.wan_ifs || []).join(',')).split(',').map(x => parseInt(x, 10)));
  const IF_EXAMPLE = {Fortinet:'wan1, internal', Cisco:'GigabitEthernet0/0/0', MikroTik:'ether1, bridge', Juniper:'ge-0/0/0.0', Huawei:'GigabitEthernet0/0/1',
                      Arista:'Ethernet1', 'HPE Aruba':'1/1/1'};
  const ifBox = () => {
    const list = sn.enabled && snIfs && snIfs.length ? snIfs : null;
    if (!list) return `<label>${T('Interfaces in the configuration (names on the device, comma-separated)')}<input id="fIfsTxt" value="${esc(ifSel.join(', '))}" placeholder="${esc(IF_EXAMPLE[vendor] || 'eth0')}"></label>`
      + (sn.enabled ? `<p class="note">${T('Test SNMP to choose from the interfaces of the device.')}</p>` : '');
    const wan = wanIdx(), have = new Set(list.map(i => i.name));
    const row = (n, i) => `<label class="chk"><input type="checkbox" data-n="${esc(n)}"${ifSel.includes(n) ? ' checked' : ''}> <b class="mono">${esc(n)}</b>`
      + (i && wan.has(i.index) ? ' <span class="tag">WAN</span>' : '') + `<span class="nat"> ${esc(i ? [i.alias, ...i.addrs].filter(Boolean).join(' · ') : T('not on the device'))}${i && !i.up ? ' · ' + T('down') : ''}</span></label>`;
    return `<span class="lbl">${T('Interfaces in the configuration (from SNMP)')}</span><div class="iflist">${list.map(i => row(i.name, i)).join('')}${ifSel.filter(n => !have.has(n)).map(n => row(n, null)).join('')}</div>`;
  };
  const SN_IDS = {sHost:'host', sPort:'port', sComm:'community', sUser:'user', sAuthP:'auth_pass', sPrivP:'priv_pass', sVer:'version', sLevel:'level', sAuth:'auth_proto', sPriv:'priv_proto'};
  const syncSn = () => { const on = document.getElementById('sOn'); if (!on) return; sn.enabled = on.checked;
    Object.entries(SN_IDS).forEach(([id, k]) => { const el = document.getElementById(id); if (el) sn[k] = k.endsWith('pass') || k === 'community' ? el.value : el.value.trim(); }); };
  const code = () => { const rem = ['Cisco', 'Arista', 'HPE Aruba'].includes(vendor) ? '!' : '#';
    const el = document.getElementById('fSamp'), o = {rate: sampleRate(el ? el.value : c.sampling), ifs: exportIfs()}, f = VENDORS[vendor][proto];
    return f(me, proto === 'sflow' ? sfPort : nfPort, o)
      + (o.ifs.length && !f.named ? `\n${rem} ${T('interfaces to watch: {names}', {names: o.ifs.join(', ')})}` : '')
      + (sn.enabled ? `\n\n${rem} ---- SNMP ${sn.version === '3' ? 'v3' : 'v2c'} ----\n` + (SNMP_VENDORS[vendor] || SNMP_VENDORS.Other)(me, sn) : ''); };
  const protoNote = () => !editing || !dev.detected ? '' : dev.detected === proto ? `<span class="nat">${T('the device sends it now')}</span>`
    : `<span class="pill warn">${T('the device sends {proto} now', {proto: PROTO_NAME[dev.detected] || dev.detected})}</span>`;
  const protoSeg = () => `<div class="protos"><span class="nat">${T('Export protocol')}</span><div class="seg" id="protoSeg" role="group">${vendorProtos(vendor).map((p, i) =>
    `<button type="button" data-v="${p}" aria-pressed="${p === proto}"${i ? '' : ` title="${T('recommended for this vendor')}"`}>${PROTO_NAME[p]}${i ? '' : ' ★'}</button>`).join('')}</div> <span id="protoNote">${protoNote()}</span></div>`;
  const opt = (list, cur) => list.map(([k, l]) => `<option value="${esc(k)}"${k === cur ? ' selected' : ''}>${esc(l)}</option>`).join('');
  const kept = T('stored — leave empty to keep');
  const pw = (id, k, label) => `<label>${label}<input id="${id}" type="password" autocomplete="new-password" value="${esc(sn[k])}" placeholder="${st['has_' + k] ? kept : ''}"></label>`;
  const snmpBox = () => `
      <div class="two"><label>${T('Version')}<select id="sVer">${opt([['2c', 'v2c'], ['3', 'v3']], sn.version)}</select></label><label>${T('UDP port')}<input id="sPort" value="${esc(String(sn.port))}" inputmode="numeric"></label></div>
      <label>${T('Address to poll (empty = the export IP)')}<input id="sHost" value="${esc(sn.host)}" placeholder="${esc(editing ? dev.ip : T('the export IP'))}"></label>
      ${sn.version === '3' ? `<div class="two"><label>${T('User')}<input id="sUser" value="${esc(sn.user)}" autocomplete="off"></label><label>${T('Security level')}<select id="sLevel">${opt(Object.entries(SNMP_LEVELS), sn.level)}</select></label></div>
        ${sn.level !== 'noAuthNoPriv' ? `<div class="two"><label>${T('Authentication')}<select id="sAuth">${opt(snmpChoices(vendor, 'auth').map(x => [x, SNMP_LABEL[x] || x]), sn.auth_proto)}</select></label>${pw('sAuthP', 'auth_pass', T('Authentication password'))}</div>` : ''}
        ${sn.level === 'authPriv' ? `<div class="two"><label>${T('Privacy')}<select id="sPriv">${opt(snmpChoices(vendor, 'priv').map(x => [x, SNMP_LABEL[x] || x]), sn.priv_proto)}</select></label>${pw('sPrivP', 'priv_pass', T('Privacy password'))}</div>` : ''}`
        : pw('sComm', 'community', 'Community')}
      <div class="snmptest"><button class="btn" type="button" id="sTest">${T('Test SNMP')}</button><span class="nat" id="sMsg" role="status"></span></div>
      ${window.__snmpTools === false ? `<p class="err">${T('The server has no net-snmp tools (package snmp) yet: run sudo flowsphera upgrade.')}</p>` : ''}
      <p class="note">${T('FlowSphera polls the device when you save and then every hour. Names and addresses entered by hand under Interfaces take priority.')}</p>`;
  let drawIfs = () => {};
  const draw = () => {
    if (!picked) [sn.auth_proto, sn.priv_proto] = snmpDefaults(VENDORS[vendor] ? vendor : 'Fortinet');
    snmpFit(VENDORS[vendor] ? vendor : 'Fortinet', sn);
    const m = openModal(editing ? T('Device {name}', {name: dev.name}) : T('Connect a device'), editing ? esc(dev.ip) : T('Set up export on the device and describe it here'), `
      <div class="vendors" role="group">${VENDOR_LIST().map(k => `<button type="button" data-v="${esc(k)}" aria-pressed="${k === vendor}">${esc(vendorLabel(k))}</button>`).join('')}</div>
      ${protoSeg()}
      <div class="cols"><div><h4>${T('1. Configuration on the device')}</h4>${codeBox(code(), 'devCode')}</div>
      <form class="form" id="devForm" autocomplete="off"><h4 style="margin:0">${T('2. Description for FlowSphera')}</h4>
        <div class="two" style="align-items:start"><label>${T('IP the export comes from')}<input id="fIp" required value="${esc(editing ? dev.ip : '')}" ${editing ? 'readonly' : ''} placeholder="192.0.2.1">${editing && dev.configured ? `<button type="button" class="lnk" id="fMove" style="justify-self:start">${T('Change address…')}</button>` : ''}</label><label>${T('Name')}<input id="fName" value="${esc(c.name || '')}" placeholder="branch-fw01"></label></div>
        ${editing && dev.configured ? `<div class="moverow" id="fMoveBox" hidden><label>${T('New address')}<input id="fNewIp" placeholder="192.0.2.2"></label>
          <button type="button" class="btn primary" id="fMoveOk">${T('Move')}</button><p class="nat">${T('Everything set here moves to the new address; the records from the old one stay this device\'s.')}</p></div>` : ''}
        <div class="two"><label>${T('Model')}<input id="fModel" value="${esc(c.model || '')}" placeholder="FortiGate 60F"></label><label>${T('form::Sampling')}<input id="fSamp" value="${esc(c.sampling || '1:1')}"></label></div>
        <p class="note warn" id="fSampNote" hidden></p>
        <div class="two"><label>${T('snmp-index of WAN interfaces (comma-separated)')}<input id="fWan" value="${esc((c.wan_ifs || []).join(', '))}" placeholder="1"></label><label>${T('Index of «the device itself» (empty = 0)')}<input id="fLocal" value="${c.local_if ?? ''}" placeholder="0"></label></div>
        <div id="fIfs">${ifBox()}</div>
        <label>${T('Public IPs of the device (comma-separated)')}<input id="fPub" value="${esc((c.public_ips || []).join(', '))}" placeholder="198.51.100.10"></label>
        <div class="two"><label>${T('City')}<input id="fCity" value="${esc(c.city || '')}" placeholder="Amsterdam"></label><label>${T('Country code')}<input id="fCc" value="${esc(c.country || '')}" maxlength="2" placeholder="NL"></label></div>
        <div class="two"><label>${T('Latitude')}<input id="fLat" value="${c.lat ?? ''}" placeholder="52.37"></label><label>${T('Longitude')}<input id="fLon" value="${c.lon ?? ''}" placeholder="4.90"></label></div>
        <p class="nat" id="fSite" role="status"></p>
        <div class="two"><label>${T('Site')}<select id="fSiteSel">${(META.sites || []).filter(x => x.kind !== 'nets').map(x => `<option value="${esc(x.id)}"${x.id === siteNow ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="__new">${T('+ New site…')}</option></select></label>
          <label id="fSiteNewL" hidden>${T('Name of the new site')}<input id="fSiteNew" maxlength="40" placeholder="${T('Kyiv office')}"></label></div>
        <p class="nat" id="fSiteNote" hidden>${T('The new site stands at this device\'s City and Country; change its place in Settings → Devices → Sites.')}</p>
        <label class="chk"><input type="checkbox" id="sOn"${sn.enabled ? ' checked' : ''}> ${T('Read interface names and IP addresses over SNMP')}</label>
        <div class="snmpbox" id="sBox"${sn.enabled ? '' : ' hidden'}>${snmpBox()}</div>
        <p class="err" id="fErr" hidden></p>
        <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" type="submit">${editing ? T('Save') : T('Add device')}</button>${editing && dev.configured ? `<button class="btn" type="button" id="fDel">${T('Delete description')}</button>` : ''}<span class="nat" id="fDelAsk" hidden>${T('Really delete?')} <button class="btn" type="button" id="fDelYes">${T('Yes, delete')}</button></span></div></form></div>`, true);
    m.root.querySelectorAll('.vendors button').forEach(b => b.onclick = () => { vendor = b.dataset.v; proto = fitProto(proto); keep(); draw(); restore(); siteWire(); redraw(); });
    m.root.querySelectorAll('#protoSeg button').forEach(b => b.onclick = () => { proto = b.dataset.v;
      m.root.querySelectorAll('#protoSeg button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      document.getElementById('protoNote').innerHTML = protoNote(); redraw(); });
    const list = id => document.getElementById(id).value.split(',').map(x => x.trim()).filter(Boolean);
    // SNMP: the version, level and checkbox change the fields; every change updates the device configuration
    // a device whose configuration sets no sampling sends every flow: a rate here would multiply its volumes
    const sampNote = () => { const el = document.getElementById('fSampNote'), n = sampleRate(document.getElementById('fSamp').value);
      const show = n > 1 && !VENDORS[vendor][proto].rated; el.hidden = !show;
      el.textContent = show ? T('{vendor} ({proto}) has no sampling setting: it sends every flow. Set 1:1 here — with 1:{n} FlowSphera would multiply its volumes by {n}.', {vendor: vendorLabel(vendor), proto: PROTO_NAME[proto], n}) : ''; };
    const box = document.getElementById('sBox'), redraw = () => { document.getElementById('devCode').textContent = code(); sampNote(); };
    sampNote();
    const wireSnmp = () => {
      box.querySelectorAll('select').forEach(el => el.onchange = () => { if (el.id === 'sAuth' || el.id === 'sPriv') picked = true; syncSn(); box.innerHTML = snmpBox(); wireSnmp(); redraw(); });
      box.querySelectorAll('input').forEach(el => el.oninput = () => { syncSn(); redraw(); });
      document.getElementById('sTest').onclick = async () => { syncSn(); const msg = document.getElementById('sMsg'), ip = document.getElementById('fIp').value.trim();
        if (!ip) { msg.textContent = T('Enter the export IP first'); msg.style.color = 'var(--crit)'; return; }
        msg.textContent = T('Polling…'); msg.style.color = '';
        try { const r = await apiPost('devices/snmp_test', {ip, snmp:sn});
          if (r.ok) { snIfs = r.ifs || []; pickIfs(); drawIfs(); redraw(); msg.textContent = `✓ ${r.sys.name || ''} · ${T('{ifs} interfaces, {addrs} addresses', {ifs: r.interfaces, addrs: r.addresses})}`; msg.style.color = 'var(--ok)'; msg.title = r.sys.descr || ''; }
          else { msg.textContent = r.error_text; msg.style.color = 'var(--crit)'; msg.title = r.detail || ''; }
        } catch (err) { msg.textContent = err.message; msg.style.color = 'var(--crit)'; } };
    };
    const wireIfs = () => { const b = document.getElementById('fIfs');
      b.querySelectorAll('input[type=checkbox]').forEach(el => el.onchange = () => { ifSel = [...b.querySelectorAll('input[type=checkbox]:checked')].map(x => x.dataset.n); redraw(); });
      const t = document.getElementById('fIfsTxt'); if (t) t.oninput = () => { ifSel = t.value.split(',').map(x => x.trim()).filter(Boolean); redraw(); }; };
    drawIfs = () => { document.getElementById('fIfs').innerHTML = ifBox(); wireIfs(); };
    wireSnmp(); wireIfs(); wirePlace(m.root); siteWire();
    document.getElementById('fSamp').oninput = redraw;
    document.getElementById('fWan').addEventListener('input', () => drawIfs());
    document.getElementById('sOn').onchange = e => { syncSn(); box.hidden = !e.target.checked; drawIfs(); redraw(); };
    document.getElementById('devForm').addEventListener('submit', async e => { e.preventDefault(); formErr('fErr'); syncSn();
      try {
        await apiPost('devices/save', {ip:document.getElementById('fIp').value.trim(), name:document.getElementById('fName').value, vendor, protocol:proto, model:document.getElementById('fModel').value,
          sampling:document.getElementById('fSamp').value, export_ifs:ifSel, wan_ifs:list('fWan'), local_if:document.getElementById('fLocal').value.trim(), public_ips:list('fPub'),
          city:document.getElementById('fCity').value, country:document.getElementById('fCc').value, lat:document.getElementById('fLat').value.trim(), lon:document.getElementById('fLon').value.trim(),
          snmp:sn, ...siteBody()});
        m.close(); META = await fetch('api/meta').then(r => r.json()); render();
      } catch (err) { formErr('fErr', err.message); } });
    // (2.4.0) the export now comes from another address: the description moves, the old address becomes an alias
    const mv = document.getElementById('fMove');
    if (mv) { mv.onclick = () => { document.getElementById('fMoveBox').hidden = false; mv.hidden = true; document.getElementById('fNewIp').focus(); };
      document.getElementById('fMoveOk').onclick = async () => { formErr('fErr');
        try { await apiPost('devices/move', {ip:dev.ip, new_ip:document.getElementById('fNewIp').value.trim()}); m.close(); META = await fetch('api/meta').then(r => r.json()); render(); }
        catch (err) { formErr('fErr', err.message); } }; }
    const del = document.getElementById('fDel');
    if (del) { del.onclick = () => { document.getElementById('fDelAsk').hidden = false; del.hidden = true; };
      document.getElementById('fDelYes').onclick = async () => { try { await apiPost('devices/delete', {ip:dev.ip}); m.close(); render(); } catch (err) { formErr('fErr', err.message); } }; }
  };
  // keep typed values when switching vendor tabs (the SNMP fields live in `sn`)
  let saved = null;
  const ids = ['fIp', 'fName', 'fModel', 'fSamp', 'fWan', 'fLocal', 'fPub', 'fCity', 'fCc', 'fLat', 'fLon', 'fSiteSel', 'fSiteNew'];
  const keep = () => { syncSn(); saved = Object.fromEntries(ids.map(id => [id, (document.getElementById(id) || {}).value])); };
  const restore = () => { if (saved) ids.forEach(id => { const el = document.getElementById(id); if (el && saved[id] != null) el.value = saved[id]; }); };
  draw();
}

// ===================== users (admin) =====================
const ROLE_LABEL = {admin:T('Administrator'), viewer:T('Viewer')};
function vUsers(){
  const v = document.getElementById('setBody');
  v.innerHTML = `<div class="grid"><section class="glass panel s12">${ph('users', T('Users'), T('an administrator manages everything; «Viewer» is read-only, no changes to devices or users'), `<button class="btn primary" id="addUser">${T('+ New user')}</button>`)}<div id="uBox" class="loading"></div></section>
    <section class="glass panel s12" id="ldapBox">${ph('M9 2l6 3v4c0 4-3 6.5-6 7.5C6 15.5 3 13 3 9V5zM6.5 9l2 2 3.5-4', T('Sign-in through the directory'), T('Active Directory or LDAP · the sign-in page then offers «Local account» or the directory'))}<div id="ldapBody" class="loading"></div></section></div>`;
  ldapPanel(document.getElementById('ldapBody'));
  document.getElementById('addUser').onclick = () => openUser(null);
  section('uBox', async () => { const r = await fetch('api/users'); if (!r.ok) throw new Error((await r.json()).error || r.status); const users = (await r.json()).users;
    setTimeout(() => document.querySelectorAll('[data-user]').forEach(b => b.onclick = () => openUser(users.find(u => u.name === b.dataset.user))));
    const when = t => t ? new Date(t * 1000).toLocaleString(LOC, {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'}) : T('never signed in');
    return `<div class="tw"><table><thead><tr><th>${T('Username')}</th><th>${T('Role')}</th><th>${T('Created')}</th><th>${T('Last sign-in')}</th><th>${T('Signs out when idle')}</th><th></th></tr></thead><tbody>
      ${users.map(u => `<tr><td><b class="mono">${esc(u.display || u.name)}</b>${u.source === 'ldap' ? ` <span class="tag" title="${T('signs in through the directory')}">LDAP</span>` : ''}${u.name === ME.name ? ` <span class="tag">${T('you')}</span>` : ''}${u.default_password ? ` <span class="pill warn">${T('default password')}</span>` : ''}</td><td>${u.role === 'admin' ? `<span class="pill info">${T('Administrator')}</span>` : `<span class="tag">${T('Viewer')}</span>`}</td>
        <td class="nat">${when(u.created)}</td><td class="nat">${when(u.last_login)}</td><td class="nat">${u.source === 'ldap' ? T('after 12 hours') : u.session_ttl === 0 ? `<span class="pill warn">${ttlLabel(0)}</span>` : ttlLabel(u.session_ttl)}</td><td><button class="btn" data-user="${esc(u.name)}">${T('Edit')}</button></td></tr>`).join('')}</tbody></table></div>`; });
}
// (2.12.7, forum #118) each local user's sign-out after inactivity; «never» for a wall screen (its session renews itself)
const SESSION_TTLS = () => [[3600, T('after 1 hour')], [8 * 3600, T('after 8 hours')], [86400, T('after 1 day')], [7 * 86400, T('after 7 days')], [30 * 86400, T('after 30 days')], [90 * 86400, T('after 90 days')], [0, T('never (a wall screen)')]];
const ttlLabel = t => (SESSION_TTLS().find(x => x[0] === t) || SESSION_TTLS()[3])[1];
function genPassword(){ const a = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const b = new Uint32Array(14); crypto.getRandomValues(b); return [...b].map(x => a[x % a.length]).join(''); }
function openUser(u){
  if (u && u.source === 'ldap') return openDirUser(u);
  const editing = !!u, self = editing && u.name === ME.name;
  const m = openModal(editing ? T('User {name}', {name: u.name}) : T('New user'), '', `<form class="form" id="uForm">
    <label>${T('Username')}<input id="uName" ${editing ? `value="${esc(u.name)}" readonly` : 'required placeholder="olena"'} autocomplete="off"></label>
    <label>${T('Role')}<select id="uRole" ${self ? 'disabled' : ''}><option value="viewer">${T('Viewer — read-only')}</option><option value="admin">${T('Administrator — full access')}</option></select></label>
    <label>${editing ? T('New password (leave empty to keep it)') : T('Password')}<input id="uPass" type="text" autocomplete="new-password" ${editing ? '' : 'required'} minlength="8" placeholder="${T('at least 8 characters')}"></label>
    <button class="lnk" type="button" id="uGen" style="justify-self:start">${T('Generate a password')}</button>
    <label>${T('Sign out when idle')}<select id="uTtl">${SESSION_TTLS().map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
    <p class="note" id="uTtlNote" style="margin:0" hidden>${T('Never: the browser stays signed in while it opens FlowSphera at least once a year — for a NOC or wall screen. Better give such a screen a Viewer of its own.')}</p>
    <p class="err" id="uErr" hidden></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" type="submit">${editing ? T('Save') : T('Create')}</button>${editing && !self ? `<button class="btn" type="button" id="uDel">${T('Delete user')}</button><span class="nat" id="uDelAsk" hidden>${T('Sure?')} <button class="btn" type="button" id="uDelYes">${T('Yes, delete')}</button></span>` : ''}</div>
    ${self ? `<p class="note" style="margin:0">${T('Change your own password in the user menu — it asks for the current password.')}</p>` : ''}</form>`);
  document.getElementById('uRole').value = editing ? u.role : 'viewer';
  const ttlSel = document.getElementById('uTtl'), ttlNote = () => { document.getElementById('uTtlNote').hidden = ttlSel.value !== '0'; };
  ttlSel.value = String(editing && u.session_ttl != null ? u.session_ttl : 7 * 86400); ttlSel.onchange = ttlNote; ttlNote();
  document.getElementById('uGen').onclick = () => { document.getElementById('uPass').value = genPassword(); };
  document.getElementById('uForm').addEventListener('submit', async e => { e.preventDefault(); formErr('uErr');
    const pass = document.getElementById('uPass').value, role = document.getElementById('uRole').value, ttl = +ttlSel.value;
    try {
      if (editing) await apiPost('users/update', {name:u.name, role:self ? undefined : role, password:pass || undefined, session_ttl:ttl !== (u.session_ttl ?? 7 * 86400) ? ttl : undefined});
      else await apiPost('users', {name:document.getElementById('uName').value.trim(), role, password:pass, session_ttl:ttl});
      m.close(); render();
    } catch (err) { formErr('uErr', err.message); } });
  const del = document.getElementById('uDel');
  if (del) { del.onclick = () => { document.getElementById('uDelAsk').hidden = false; del.hidden = true; };
    document.getElementById('uDelYes').onclick = async () => { try { await apiPost('users/delete', {name:u.name}); m.close(); render(); } catch (err) { formErr('uErr', err.message); } }; }
}

// (1.12.0) a directory user: the role comes from the groups at each sign-in, the password from the directory; only
// removing the entry here (it comes back at the next sign-in, while the groups allow it)
function openDirUser(u){
  const self = u.name === ME.name;
  const m = openModal(T('User {name}', {name:u.display || u.name}), T('signs in through the directory'), `<div class="form" style="padding:4px 2px">
    <div class="about"><div><span>${T('Role')}</span><b>${u.role === 'admin' ? T('Administrator') : T('Viewer')}</b><span class="nat">${T('from the directory groups, at each sign-in')}</span></div>
      <div><span>${T('Last sign-in')}</span><b>${u.last_login ? new Date(u.last_login * 1000).toLocaleString(LOC) : T('never signed in')}</b></div></div>
    <p class="note" style="margin:0">${T('To change the role, move the user to another group in the directory; the password is changed in the directory too.')}</p>
    <p class="err" id="duErr" hidden></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap">${self ? '' : `<button class="btn" type="button" id="duDel">${T('Remove from FlowSphera')}</button>`}<button class="btn" type="button" id="duNo">${T('Close')}</button></div></div>`);
  document.getElementById('duNo').onclick = m.close;
  const del = document.getElementById('duDel');
  if (del) del.onclick = async () => { try { await apiPost('users/delete', {name:u.name}); m.close(); render(); } catch (e) { formErr('duErr', e.message); } };
}
// the directory settings + a check that shows what FlowSphera finds for a user (groups, role) before anyone relies on it
function ldapPanel(el){
  let d = null;
  const $ = id => document.getElementById(id);
  const lines = a => (a || []).join('\n');
  const draw = () => {
    el.classList.remove('loading');
    const sec = [['ldaps', T('LDAPS (port 636)')], ['starttls', T('STARTTLS (port 389)')], ['none', T('none — test networks only')]];
    el.innerHTML = `<form class="form" id="ldForm" novalidate>
      <label class="chk"><input type="checkbox" id="ldOn" ${d.on ? 'checked' : ''}>${T('Offer sign-in through the directory')}</label>
      <div class="two"><label>${T('Directory type')}<select id="ldKind"><option value="ad" ${d.kind === 'ad' ? 'selected' : ''}>Active Directory</option><option value="ldap" ${d.kind === 'ldap' ? 'selected' : ''}>${T('LDAP (OpenLDAP, FreeIPA, …)')}</option></select></label>
        <label>${T('Name on the sign-in page')}<input id="ldLabel" maxlength="40" value="${esc(d.label)}" placeholder="${d.kind === 'ad' ? 'CORP' : 'LDAP'}"></label></div>
      <div class="two"><label>${T('Server')}<input id="ldHost" value="${esc(d.host)}" placeholder="dc1.corp.example.com" autocomplete="off"></label>
        <div class="two"><label>${T('Encryption')}<select id="ldSec">${sec.map(([k, l]) => `<option value="${k}" ${d.security === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <label>${T('Port')}<input id="ldPort" type="number" min="1" max="65535" value="${esc(d.port)}"></label></div></div>
      <label class="chk"><input type="checkbox" id="ldVerify" ${d.verify ? 'checked' : ''}>${T('Verify the certificate of the server')}</label>
      <label>${T('CA certificate of the directory (optional, PEM)')}<textarea id="ldCa" rows="2" class="mono" placeholder="-----BEGIN CERTIFICATE-----">${esc(d.ca)}</textarea></label>
      <div class="two"><label>${T('Service account (bind DN)')}<input id="ldBind" value="${esc(d.bind_dn)}" placeholder="${d.kind === 'ad' ? 'svc-flowsphera@corp.example.com' : 'cn=flowsphera,ou=services,dc=example,dc=org'}" autocomplete="off"></label>
        <label>${T('Its password')}<input id="ldBindPw" type="password" autocomplete="new-password" placeholder="${d.bind_password_set ? T('saved — leave empty to keep') : ''}"></label></div>
      <div class="two"><label>${T('Where users are (base DN)')}<input id="ldBase" value="${esc(d.base_dn)}" placeholder="${d.kind === 'ad' ? 'DC=corp,DC=example,DC=com' : 'dc=example,dc=org'}"></label>
        <label>${T('User filter (optional)')}<input id="ldFilter" class="mono" value="${esc(d.user_filter)}" placeholder="${esc(d.default_filters[d.kind])}"></label></div>
      <div class="two"><label>${T('Administrator groups (one per line: name or DN)')}<textarea id="ldAdm" rows="2" class="mono" placeholder="FT-Admins">${esc(lines(d.admin_groups))}</textarea></label>
        <label>${T('Viewer groups')}<textarea id="ldView" rows="2" class="mono" placeholder="FT-Viewers">${esc(lines(d.viewer_groups))}</textarea></label></div>
      <label class="chk"><input type="checkbox" id="ldAll" ${d.everyone_viewer ? 'checked' : ''}>${T('Anyone else who signs in through the directory gets the viewer role')}</label>
      <p class="note" style="margin:0">${T('Nested groups count in Active Directory. Local users keep signing in with «Local account»; at least one local administrator always remains — your way in when the directory is unreachable.')}</p>
      <div class="ldtest"><h4 style="margin:4px 0 6px">${T('Check before switching it on')}</h4>
        <div class="two"><label>${T('A user to look up (optional)')}<input id="ldTU" autocomplete="off" placeholder="anna"></label>
          <label>${T('Their password (optional — also checks it)')}<input id="ldTP" type="password" autocomplete="new-password"></label></div>
        <div><button class="btn" type="button" id="ldTest">${T('Check')}</button></div><div id="ldOut"></div></div>
      <p class="err" id="ldErr" hidden></p><p class="note" id="ldOk" hidden></p>
      <div><button class="btn primary" type="submit">${T('Save')}</button></div></form>`;
    const tls = () => { $('ldVerify').disabled = $('ldSec').value === 'none'; $('ldCa').disabled = $('ldSec').value === 'none'; };
    $('ldSec').onchange = () => { const p = $('ldPort'); if (['389', '636'].includes(p.value)) p.value = $('ldSec').value === 'ldaps' ? '636' : '389'; tls(); };
    $('ldKind').onchange = () => { $('ldFilter').placeholder = d.default_filters[$('ldKind').value]; }; tls();
    const body = () => ({on:$('ldOn').checked, kind:$('ldKind').value, label:$('ldLabel').value.trim(), host:$('ldHost').value.trim(), security:$('ldSec').value,
      port:$('ldPort').value, verify:$('ldVerify').checked, ca:$('ldCa').value.trim(), bind_dn:$('ldBind').value.trim(), bind_password:$('ldBindPw').value,
      base_dn:$('ldBase').value.trim(), user_filter:$('ldFilter').value.trim(), admin_groups:$('ldAdm').value, viewer_groups:$('ldView').value, everyone_viewer:$('ldAll').checked});
    const say = (ok, msg) => { formErr('ldErr', ok ? '' : msg); const n = $('ldOk'); n.textContent = ok ? msg : ''; n.hidden = !ok; };
    $('ldTest').onclick = async e => { const b = e.target, old = b.textContent; b.disabled = true; b.textContent = T('Checking…'); say(true, ''); $('ldOut').innerHTML = '';
      try { const r = await apiPost('ldap/test', Object.assign(body(), {test_user:$('ldTU').value.trim(), test_password:$('ldTP').value}));
        const u = r.user, role = x => x === 'admin' ? T('Administrator') : x === 'viewer' ? T('Viewer') : '';
        $('ldOut').innerHTML = `<div class="about" style="margin-top:8px"><div><span>${T('Service account')}</span><b style="color:var(--ok)">✓ ${T('signed in, base DN found')}</b></div>
          ${!u ? '' : !u.found ? `<div><span>${T('User')}</span><b style="color:var(--warn)">${T('not found with this filter')}</b></div>`
          : `<div><span>${T('User')}</span><b class="mono">${esc(u.name)}</b><span class="nat mono" style="word-break:break-all">${esc(u.dn)}</span></div>
             <div><span>${T('Groups')}</span><b class="mono" style="font-weight:500;font-size:12px;white-space:normal">${u.groups.length ? u.groups.map(g => esc(g.split(',')[0].split('=')[1] || g)).join(', ') : '—'}</b></div>
             <div><span>${T('Role in FlowSphera')}</span><b style="color:${u.role ? 'var(--ok)' : 'var(--crit)'}">${u.role ? role(u.role) : T('none — would not get in')}</b>${u.admin_match.length || u.viewer_match.length ? `<span class="nat">${T('by')} ${esc([...u.admin_match, ...u.viewer_match].join(', '))}</span>` : ''}</div>
             ${'password_ok' in u ? `<div><span>${T('Password')}</span><b style="color:${u.password_ok ? 'var(--ok)' : 'var(--crit)'}">${u.password_ok ? '✓ ' + T('right') : '✕ ' + T('wrong')}</b></div>` : ''}`}</div>`; }
      catch (x) { say(false, x.message); } finally { b.disabled = false; b.textContent = old; } };
    $('ldForm').onsubmit = async e => { e.preventDefault(); say(true, '');
      try { d = await apiPost('ldap', body()); draw(); say(true, T('Saved.') + (d.on ? ' ' + T('The sign-in page now offers «{label}».', {label:d.label || (d.kind === 'ad' ? 'Active Directory' : 'LDAP')}) : '')); }
      catch (x) { say(false, x.message); } };
  };
  fetch('api/ldap').then(r => r.json()).then(j => { d = j; draw(); }).catch(e => { el.classList.remove('loading'); el.innerHTML = `<p class="err">${esc(e.message)}</p>`; });
}

// ===================== session: login, user menu, password =====================
function renderUser(){
  const w = document.getElementById('userWrap'); if (!w || !ME) return;
  w.innerHTML = `${ME.default_password ? `<button class="pill warn" id="pwWarn" style="border:0;cursor:pointer" title="${T('Change the default password')}">${T('change password')}</button>` : ''}
    <button class="user" id="userBtn" aria-haspopup="menu" aria-expanded="false"><span class="avatar">${esc((ME.display || ME.name)[0].toUpperCase())}</span><span class="who"><b>${esc(ME.display || ME.name)}</b><small>${ROLE_LABEL[ME.role]}</small></span></button>
    <div class="menu glass" id="userMenu" role="menu" hidden>${ME.source === 'ldap' ? '' : `<button role="menuitem" id="miPass">${T('Change password')}</button>`}${isAdmin() ? `<button role="menuitem" id="miUsers">${T('Users')}</button>` : ''}${glSeason() && (ME.prefs || {}).garland_off >= glSeason() && META.garland !== false ? `<button role="menuitem" id="miGl">${T('Show the New Year garland')}</button>` : ''}<button role="menuitem" id="miOut">${T('Sign out')}</button></div>`;
  const btn = document.getElementById('userBtn'), menu = document.getElementById('userMenu');
  btn.onclick = e => { e.stopPropagation(); menu.hidden = !menu.hidden; btn.setAttribute('aria-expanded', String(!menu.hidden)); };
  menu.addEventListener('click', () => closeUserMenu());
  const mi = document.getElementById('miPass'); if (mi) mi.onclick = openPassword;      // a directory user's password is the directory's
  const pw = document.getElementById('pwWarn'); if (pw) pw.onclick = openPassword;
  const mu = document.getElementById('miUsers'); if (mu) mu.onclick = () => { state.view = 'settings'; state.setTab = 'users'; render(); };
  const mg = document.getElementById('miGl'); if (mg) mg.onclick = async () => { ME = await apiPost('me/prefs', {prefs:{garland_off:0}}); renderUser(); garland(); };     // (2.14.1)
  document.getElementById('miOut').onclick = async () => { try { await apiPost('logout', {}); } catch (e) {} ME = null; showLogin(); };
}
function closeUserMenu(){ const m = document.getElementById('userMenu'), b = document.getElementById('userBtn'); if (m) m.hidden = true; if (b) b.setAttribute('aria-expanded', 'false'); }
// one global listener: any click outside the user menu, or Esc, closes it
document.addEventListener('click', e => { if (!e.target.closest || !e.target.closest('#userWrap')) closeUserMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeUserMenu(); });
function openPassword(){
  const m = openModal(T('Change password'), ME.default_password ? T('The default password is in use now') : '', `<form class="form" id="pForm">
    <label>${T('Current password')}<input id="pCur" type="password" required autocomplete="current-password"></label>
    <label>${T('New password')}<input id="pNew" type="password" required minlength="8" autocomplete="new-password" placeholder="${T('at least 8 characters')}"></label>
    <label>${T('Repeat the new password')}<input id="pNew2" type="password" required minlength="8" autocomplete="new-password"></label>
    <p class="err" id="pErr" hidden></p><p class="note" id="pOk" hidden style="color:var(--ok)">${T('Password changed. Other sessions of this user were signed out.')}</p>
    <div><button class="btn primary" type="submit">${T('Change password')}</button></div></form>`);
  document.getElementById('pCur').focus();
  document.getElementById('pForm').addEventListener('submit', async e => { e.preventDefault(); formErr('pErr');
    const n1 = document.getElementById('pNew').value, n2 = document.getElementById('pNew2').value;
    if (n1 !== n2) return formErr('pErr', T('The new passwords do not match'));
    try { ME = await apiPost('me/password', {current:document.getElementById('pCur').value, new:n1}); document.getElementById('pOk').hidden = false; renderUser(); setTimeout(m.close, 1400); }
    catch (err) { formErr('pErr', err.message); } });
}
let loginShown = false;
function showLogin(msg){
  if (loginShown) return; loginShown = true;
  cleanup(); document.getElementById('drawerRoot').innerHTML = '';
  document.querySelector('.app').hidden = true;
  const box = document.createElement('div'); box.className = 'login-wrap'; box.id = 'loginWrap';
  box.innerHTML = `<form class="glass login" id="loginForm">
    <div class="brand" style="padding:0"><canvas class="logo" data-logo aria-hidden="true"></canvas><div><b>FlowSphera</b><small><span class="by">by TELESPHERA</span></small></div></div>
    <h2 class="login-h">${T('Sign in')}</h2>
    ${msg ? `<p class="note" style="margin:0">${esc(msg)}</p>` : ''}
    <label>${T('Username')}<input id="lUser" required autocomplete="username" autofocus></label>
    <label>${T('Password')}<input id="lPass" type="password" required autocomplete="current-password"></label>
    <label id="lMethodL" hidden>${T('Sign in with')}<select id="lMethod"></select></label>
    <p class="err" id="lErr" hidden></p>
    <button class="btn primary" type="submit" style="justify-self:stretch;text-align:center;padding:9px">${T('button::Sign in')}</button></form>`;
  document.body.appendChild(box);
  document.getElementById('lUser').focus();
  // (1.12.0) the directory, when one is set up: the person chooses how to sign in (a local "admin" and the
  // directory's "admin" are two accounts); the browser remembers the last choice
  fetch('api/login/methods').then(r => r.json()).then(j => { const ms = j.methods || []; if (ms.length < 2) return;
    let last = 'ldap'; try { last = localStorage.getItem('ft-login-method') || 'ldap'; } catch (e) {}
    const sel = document.getElementById('lMethod'); if (!sel) return;
    sel.innerHTML = ms.map(m => `<option value="${esc(m.id)}" ${m.id === last ? 'selected' : ''}>${m.id === 'local' ? T('Local account') : esc(m.label)}</option>`).join('');
    document.getElementById('lMethodL').hidden = false; }).catch(() => {});
  document.getElementById('loginForm').addEventListener('submit', async e => { e.preventDefault(); formErr('lErr');
    try {
      const sel = document.getElementById('lMethod'), method = sel && !document.getElementById('lMethodL').hidden ? sel.value : 'local';
      ME = await apiPost('login', {username:document.getElementById('lUser').value.trim(), password:document.getElementById('lPass').value, method});
      try { if (method) localStorage.setItem('ft-login-method', method); } catch (e) {}
      box.remove(); loginShown = false; document.querySelector('.app').hidden = false;
      META = await fetch('api/meta').then(r => r.json()); render(); health();
    } catch (err) { formErr('lErr', err.message); document.getElementById('lPass').select(); } });
}

// (2.14.0, GitHub #22) an administrator names the host right here (and its comment): the same rows as Settings → Names
// → Host names; the page behind is drawn again when the card closes, so its lists show the new name
async function openHost(ip, edit = false){
  maxLeave();
  const root = document.getElementById('drawerRoot');
  root.innerHTML = `<div class="scrim" id="scrim"></div><aside class="drawer glass" role="dialog" aria-modal="true" aria-label="${T('Host')} ${esc(ip)}"><div class="loading" style="min-height:200px"></div></aside>`;
  let named = false;
  const close = () => { if (hc) { hc.dispose(); const i = charts.indexOf(hc); if (i >= 0) charts.splice(i, 1); } root.innerHTML = ''; document.removeEventListener('keydown', onKey);
    if (named) { API_SHARED.clear(); render(); } };
  const onKey = e => { if (e.key === 'Escape' && !e.target.closest('.hnform')) close(); };
  let hc = null; document.addEventListener('keydown', onKey); document.getElementById('scrim').onclick = close;
  let d; try { d = await api('host', {ip}); } catch (e) { root.querySelector('.drawer').innerHTML = errBox(e); return; }
  const s = d.summary;
  root.querySelector('.drawer').innerHTML = `<header><div><h3 id="dName">${esc(d.host.name || ip)}</h3><div class="ipl" style="color:var(--ink2)">${esc(ip)} · ${d.host.private ? T('inside address') : T('public address')}${d.host.net ? ` · ${T('network')} <b>${esc(d.host.net)}</b>` : ''}</div><div id="dNote">${d.host.note ? `<div class="hostnote">${esc(d.host.note)}</div>` : ''}</div>${isAdmin() ? '<div id="dNameEd"></div>' : ''}</div><button class="btn x" id="dx">${T('Close')}</button></header>
    <div class="dk"><div><span>↓ ${T('download')}</span><b class="d">${fmtB(s.down)}</b></div><div><span>↑ ${T('upload')}</span><b class="u">${fmtB(s.up)}</b></div><div><span>${T('flows')}</span><b>${fmtN(s.flows)}</b></div></div>
    <div><h4>${T('Traffic')} · ${rangeLabel()}</h4><div class="chart short" id="cHost"></div></div>
    <div><h4>${T('Services')}</h4><div class="tagrow">${d.services.rows.map(g => `<span class="tag">${esc(dv(g.k))} · ${fmtB(tot(g))}</span>`).join('') || '—'}</div></div>
    <div><h4>${T('Protocols')}</h4><div class="tagrow">${d.ports.rows.map(g => `<span class="tag mono">${esc(dv(g.k))} · ${fmtB(tot(g))}</span>`).join('') || '—'}</div></div>
    <div><h4>${T('Where it goes')}</h4><div class="blist">${d.dests.rows.map(g => `<div class="brow" style="cursor:default"><span class="n"><span class="idot ext"></span>${esc(g.k)} <span class="nat">${esc([g.service, g.city || ccName(g.country)].filter(Boolean).join(' · '))}</span></span><span class="t">${fmtB(tot(g))}</span><span class="p"></span></div>`).join('')}</div></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="dfilter">${T('Filter everything by this host')}</button>${netOf(ip) ? `<button class="btn" id="dnet" title="${esc(netOf(ip))}">${T('The whole network {net}', {net:'/' + netOf(ip).split('/')[1]})}</button>` : ''}${d.host.net ? `<button class="btn" id="dnetn">${T('Network «{name}»', {name:esc(d.host.net)})}</button>` : ''}</div>`;
  const before = charts.length; trendChart(document.getElementById('cHost'), d.series, true); hc = charts[before];
  document.getElementById('dx').onclick = close;
  document.getElementById('dfilter').onclick = () => { close(); addFilter('ip', ip); };
  const dnn = document.getElementById('dnetn'); if (dnn) dnn.onclick = () => { close(); addFilter('net', d.host.net); };
  const dn = document.getElementById('dnet'); if (dn) dn.onclick = () => { close(); addFilter(d.host.private ? 'ip' : 'dst', netOf(ip)); };
  const host = d.host;
  // the name: a button «Name this host» / «Edit name» → a small form (name, comment, Save / Cancel / Remove my name)
  const nameEd = open => { const box = document.getElementById('dNameEd'); if (!box) return;
    if (!open) { box.innerHTML = `<button class="lnk hnbtn" id="dNameBtn">${icon(ICO.edit, 14)} ${host.own ? T('Edit name') : T('Name this host')}</button>`;
      document.getElementById('dNameBtn').onclick = () => nameEd(true); return; }
    box.innerHTML = `<div class="hnform form"><label>${T('Own name')}<input id="dNameIn" maxlength="64" value="${esc(host.own || host.name || '')}" placeholder="${T('e.g. Accounting printer')}"></label>
      <label>${T('Comment (optional)')}<input id="dNoteIn" maxlength="200" value="${esc(host.note || '')}"></label>
      <div class="hnacts"><button class="btn primary" id="dNameOk">${T('Save')}</button> <button class="btn" id="dNameNo">${T('Cancel')}</button>${host.own ? ` <button class="btn danger" id="dNameDel">${T('Remove my name')}</button>` : ''}</div>
      <p class="note">${host.own ? '' : host.name ? T('Now it is named «{name}» by DNS or the device; your name replaces it everywhere.', {name:esc(host.name)}) + ' ' : ''}${T('All names are in Settings → Flow configuration → Host names.')}</p><div class="err" id="dNameErr" hidden></div></div>`;
    const inp = document.getElementById('dNameIn'), note = document.getElementById('dNoteIn'), err = document.getElementById('dNameErr');
    const done = (own, name, nt) => { host.own = own; host.name = name; host.note = nt; named = true;
      fill('dName', esc(name || ip)); fill('dNote', nt ? `<div class="hostnote">${esc(nt)}</div>` : ''); nameEd(false); };
    const run = async (fn, btn) => { btn.disabled = true; err.hidden = true;
      try { await fn(); } catch (e) { err.textContent = e.message; err.hidden = false; btn.disabled = false; } };
    const save = () => { const name = inp.value.trim().replace(/\s+/g, ' '), nt = note.value.trim().replace(/\s+/g, ' ');
      if (!name) { err.textContent = T('Give a name.'); err.hidden = false; inp.focus(); return; }
      run(async () => { await apiPost('hosts/names/add', {items:[{ip, name, note:nt}]}); done(name, name, nt); }, document.getElementById('dNameOk')); };
    document.getElementById('dNameOk').onclick = save;
    document.getElementById('dNameNo').onclick = () => nameEd(false);
    const del = document.getElementById('dNameDel');
    if (del) del.onclick = () => run(async () => { await apiPost('hosts/names/delete', {items:[ip]});
      const h = await apiFetch(`api/host?${new URLSearchParams({...periodParams(), t:state.traffic, f:'[]', ip, n:Date.now()})}`); done('', h.host.name || '', ''); }, del);
    [inp, note].forEach(x => x.addEventListener('keydown', e => { if (e.key === 'Enter') save(); else if (e.key === 'Escape') { e.stopPropagation(); nameEd(false); } }));
    inp.focus(); inp.select(); };
  nameEd(edit && isAdmin());
  if (!(edit && isAdmin())) document.getElementById('dx').focus();
}

// ===================== dashboards (2.14.0, GitHub #21) =====================
// Own boards of widgets on a 12×6 grid that always fits the screen (no scroll bars): a widget keeps the cells it was
// dragged to; at most 12. Wave 1 = the Overview's elements and the most asked cheap ones, drawn by the same builders as
// their pages. Points (boards.py, measured in the Lab: 1 point = 0.1 s of server time at a day / 7 / 30 days) are shown,
// never refused: a request is paid once per board (widgets asking the same share it), × the server's data factor; the
// server carries about per_core points per CPU core for three people at once — above that the board says what to add.
// Boards live in the user's prefs (`boards`); an administrator saves a board as a ready-made one for everyone.
const BD_SIZE = {tile:[2, 1], tile3:[3, 1], small:[3, 2], medium:[4, 2], tall:[4, 3], large:[6, 3], wide:[8, 3]};
const BD_FORMS = ['tile', 'tile3', 'small', 'medium', 'tall', 'large', 'wide'];
const BD_GROUPS = () => [['num', T('Numbers')], ['charts', T('Charts')], ['lists', T('Lists')], ['events', T('Events')], ['live', T('Live')]];
// widget -> group, title, what it shows (the forms and requests come from the server: /api/boards)
const BD_W = () => ({
  traffic:['num', T('Total traffic'), T('volume over the period and how it changed')], flowsn:['num', T('Flows processed'), T('flow records')],
  uniq:['num', T('Unique IPs'), T('how many addresses talked')], topsvc1:['num', T('Top service'), T('what carries most of the traffic')],
  topsrc:['num', T('Top source'), T('the inside host with most traffic')], topdst:['num', T('Top destination'), T('the outside address with most traffic')],
  trend:['charts', T('Traffic trend'), T('download and upload over time')], map:['charts', T('Map over the period'), T('where the traffic goes')],
  river:['charts', T('Exchange graph'), T('who exchanges with whom over the period')],
  svc:['lists', T('Top services'), T('the share of each service')], hosts:['lists', T('Top hosts'), T('inside addresses')],
  cc:['lists', T('Countries'), T('by destination address')], asn:['lists', T('Autonomous systems'), T('who actually serves the traffic')],
  conv:['lists', T('Top conversations'), T('inside → outside address')], recent:['lists', T('Recent flows'), T('new network activity')],
  l7:['lists', T('Protocols'), T('HTTPS, QUIC, DNS …')],
  evtile:['events', T('Critical events'), T('how many over the period')], events:['events', T('Latest events'), T('what happened and where')],
  sites:['events', T('Sites'), T('on air or silent, traffic, events')], ingest:['events', T('Records/s received'), T('what the server takes in')],
  maplive:['live', T('Live map'), T('the last 2 minutes, arcs of the connections')], riverlive:['live', T('Live graph'), T('the last 2 minutes of the exchange')],
  net:['live', T('Network traffic'), T('the Overview\'s map, graph or 3D globe: live or over the period, with its cards')],
});
// ready-made boards by purpose: each fills the 12×6 screen exactly (tests/test_boards_2140 checks it)
const BOARD_TEMPLATES = () => [
  {id:'noc', name:T('Duty NOC'), for:T('the duty wall: what is on air, what is silent, what happened'), items:[['evtile','tile',0,0],['ingest','tile',0,2],['traffic','tile',0,4],['flowsn','tile',0,6],['uniq','tile',0,8],['topsvc1','tile',0,10],['sites','large',1,0],['maplive','large',1,6],['events','medium',4,0],['trend','medium',4,4],['hosts','medium',4,8]]},
  {id:'sec', name:T('Security'), for:T('events, where the traffic goes and who comes from outside'), items:[['evtile','tile',0,0],['topdst','tile',0,2],['topsrc','tile',0,4],['uniq','tile',0,6],['flowsn','tile',0,8],['ingest','tile',0,10],['events','tall',1,0],['maplive','wide',1,4],['cc','medium',4,0],['asn','medium',4,4],['conv','medium',4,8]]},
  {id:'isp', name:T('Internet uplink'), for:T('the load of the link, services, protocols, operators'), items:[['traffic','tile',0,0],['flowsn','tile',0,2],['uniq','tile',0,4],['topsvc1','tile',0,6],['topdst','tile',0,8],['ingest','tile',0,10],['trend','large',1,0],['river','large',1,6],['svc','medium',4,0],['l7','medium',4,4],['asn','medium',4,8]]},
  {id:'who', name:T('Who eats the link'), for:T('for the help desk: who loads the network, with whom and with what'), items:[['topsrc','tile',0,0],['topdst','tile',0,2],['topsvc1','tile',0,4],['traffic','tile',0,6],['flowsn','tile',0,8],['uniq','tile',0,10],['hosts','tall',1,0],['conv','tall',1,4],['svc','tall',1,8],['trend','medium',4,0],['l7','medium',4,4],['recent','medium',4,8]]},
  {id:'boss', name:T('For the manager'), for:T('a calm overview: volume, services, sites, countries — no technical detail'), items:[['traffic','tile',0,0],['uniq','tile',0,2],['topsvc1','tile',0,4],['evtile','tile',0,6],['flowsn','tile',0,8],['topsrc','tile',0,10],['net','wide',1,0],['svc','tall',1,8],['trend','medium',4,0],['sites','medium',4,4],['cc','medium',4,8]]},
];
let BD = null;            // /api/boards: widgets {forms, reqs}, costs, server, templates (the company's)
const bdList = () => (ME && ME.prefs && ME.prefs.boards) || [];
// (2.14.0, Yegor 14.12) the user's own Overview (ov: true) is drawn by the page Overview instead of the standard one; the
// other boards are the ones of the tabs
const bdOv = () => bdList().find(b => b.ov) || null;
const bdMine = () => bdList().filter(b => !b.ov);
const bdCur = () => state.view === 'overview' ? bdOv() : bdMine().find(b => b.id === state.board) || bdMine()[0] || null;
const BD_TILE_ICON = {traffic:ICO.pulse, flowsn:ICO.nodes, uniq:ICO.ip, topsvc1:ICO.grid, topsrc:ICO.users, topdst:ICO.globe, evtile:ICO.shield, ingest:ICO.chart};
// the Overview as a board: its own widgets — the four KPI cards, Network traffic and the five panels the user chose there
const OV_WIDGET = {services:'svc', hosts:'hosts', trend:'trend', conv:'conv', recent:'recent', countries:'cc', asn:'asn', sites:'sites'};
function ovBoardItems(){ const sl = ovSlots().map(k => OV_WIDGET[k] || k);
  return [['traffic', 'tile3', 0, 0], ['flowsn', 'tile3', 0, 3], ['uniq', 'tile3', 0, 6], ['topsvc1', 'tile3', 0, 9], ['net', 'wide', 1, 0],
    [sl[0], 'tall', 1, 8], [sl[1], 'small', 4, 0], [sl[2], 'small', 4, 3], [sl[3], 'small', 4, 6], [sl[4], 'small', 4, 9]]; }
const bdPer = () => { const s = rangeSecs(); return s <= 1.5 * 86400 ? 0 : s <= 10 * 86400 ? 1 : 2; };
const bdFactor = () => BD ? Math.max(1, (BD.server.rps || 0) / BD.server.rps_base) : 1;
const bdCost = reqs => Math.round(reqs.reduce((a, r) => a + BD.costs[r][bdPer()], 0) * bdFactor());
const bdPts = items => bdCost([...new Set(items.flatMap(([w]) => BD.widgets[w].reqs))]);
const bdCap = () => Math.floor(BD.server.per_core * BD.server.cores);
const bdLevel = (p, c) => p <= c * 0.8 ? 'ok' : p <= c ? 'warn' : 'crit';
const bdCoresFor = p => Math.ceil(p / BD.server.per_core);
// each request is paid once: by the first widget of the board that asks it; the others ride along («shared»)
function bdOwn(items){ const seen = new Set(); return items.map(([w]) => { const mine = BD.widgets[w].reqs.filter(r => !seen.has(r)); mine.forEach(r => seen.add(r));
  return {p:bdCost(mine), shared:mine.length < BD.widgets[w].reqs.length}; }); }
// the grid: free / mark / first free place; a widget whose place is taken (a new form, an old board) goes to the first free one
const bdGrid = () => Array.from({length:6}, () => Array(12).fill(-1));
function bdFree(g, r, c, w, h, skip){ if (r < 0 || c < 0 || r + h > 6 || c + w > 12) return false;
  for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) if (g[y][x] !== -1 && g[y][x] !== skip) return false; return true; }
function bdMark(g, r, c, w, h, i){ for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) g[y][x] = i; }
function bdPlace(items){ const g = bdGrid(), out = items.map(() => null);
  items.forEach(([, f, r, c], i) => { const [w, h] = BD_SIZE[f]; if (Number.isInteger(r) && bdFree(g, r, c, w, h)) { bdMark(g, r, c, w, h, i); out[i] = [r, c]; } });
  for (let i = 0; i < items.length; i++) { if (out[i]) continue; const [w, h] = BD_SIZE[items[i][1]]; let at = null;
    for (let r = 0; r + h <= 6 && !at; r++) for (let c = 0; c + w <= 12 && !at; c++) if (bdFree(g, r, c, w, h)) at = [r, c];
    if (!at) return null; bdMark(g, at[0], at[1], w, h, i); out[i] = at; }
  return items.map(([w, f], i) => [w, f, ...out[i]]); }
function bdNote(text, kind){ const d = document.createElement('div'); d.className = 'bdtoast' + (kind ? ' ' + kind : ''); d.setAttribute('role', 'status'); d.textContent = text;
  document.body.appendChild(d); setTimeout(() => d.remove(), 4000); }
async function bdStore(list){ try { ME = await apiPost('me/prefs', {prefs:{boards:list}}); return true; } catch (e) { bdNote(e.message, 'bad'); return false; } }
// change the current board: refused (with a word why) when it does not fit; kept otherwise
async function bdChange(fn){ const b = bdCur(); if (!b) return false;
  const items = b.items.map(x => x.slice()); fn(items);
  const placed = items.length <= 12 && bdPlace(items);
  if (!placed) { bdNote(items.length > 12 ? T('A board holds 12 widgets.') : T('It does not fit the screen: make a widget smaller or take one away.'), 'bad'); return false; }
  const list = bdList().map(x => x.id === b.id ? {...x, items:placed} : x);
  if (await bdStore(list)) render(); return true; }
const bdId = () => Math.random().toString(36).slice(2, 10);
const cores = n => Tn(n, '{n} core', '{n} cores');

// ---- the widgets: each draws into its body from the same requests as its page (the browser shares equal requests)
function bdTile(v, sub, spark, col){ return `<span class="v">${v}</span>${sub || '<span></span>'}${spark ? sparkSvg(spark, col) : ''}`; }
// the trend as the Overview's card says it; a tile without one shows its short text in the same place, in the label's colour
const bdSub = t => t ? `<span class="tr" style="color:var(--ink2)">${t}</span>` : '';
const bdTrend = (s, a, b) => !s.has_prev || !b ? `<span class="tr nodata" style="color:var(--ink3)">${s.oldest ? T('data since ') + hhmm(s.oldest) : T('no data')}</span>`
  : `<span class="tr ${a < b ? 'dn' : ''}" title="${T('compared to the previous equal period')}">${a >= b ? '↑' : '↓'} ${Math.abs(100 * (a - b) / b).toFixed(1)}%</span>`;
const bdRows = el => Math.max(3, Math.floor((el.clientHeight - 34) / 34));
document.addEventListener('click', e => { if (e.target.closest('[data-to-events]')) { state.view = 'threats'; render(); } });
// rows that do not fit the widget's box are dropped after drawing: never a scroll bar, never a half row
// a tile's number never loses its end (a long address or name): the font steps down until it fits the tile
function bdShrink(el){ const v = el.closest('.kcard') && el.querySelector('.v'); if (!v) return; const card = el.closest('.kcard');
  // (16.12) the text's own width against the box's, both to the fraction of a pixel: scrollWidth and clientWidth round (a box of
  // 75.67 px is «76»), and the Ukrainian «0 rec/s», 76 px, got its «…»
  const wide = () => { const m = document.createElement('span'); m.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;font:inherit';
    m.textContent = v.textContent; v.appendChild(m); const w = m.getBoundingClientRect().width; m.remove(); return w > v.getBoundingClientRect().width + 0.1; };
  const fit = () => { let px = 25; v.style.fontSize = ''; while (wide() && px > 12) { px -= 1; v.style.fontSize = px + 'px'; } };
  card.classList.remove('trdown'); v.classList.remove('vwrap'); fit();
  // (2.14.0, Yegor 16.12: a laptop) still too wide beside its trend: the trend takes a row of its own under the value
  if (wide() && card.querySelector('.tr') && !card.closest('.bdpage.editing')) { card.classList.add('trdown'); fit(); }     // (review) no trend while editing
  // (impact map 16.12: «Microsoft Office 365 Exchange Online» at 1366 px) a NAME still too wide at the smallest size takes two lines
  if (wide() && v.querySelector('.link')) v.classList.add('vwrap'); }
// (Yegor 14.12: «Top services» cut at the bottom in a 1920×940 window) a donut's list asks as many rows as its box holds
// (a row 27.8 px, one for «Others»): the shares stay whole — trimming rows afterwards would lose them from «Others»
const bdDlRows = (el, most) => Math.max(3, Math.min(most, Math.floor((el.clientHeight - 6) / 27.8) - 1));
function bdTrim(el){ const rows = [...el.querySelectorAll('tbody tr, .brow, .alert, .bdev')];
  if (el.querySelector('.dl')) return;
  while (rows.length > 1 && el.scrollHeight > el.clientHeight + 1) rows.pop().remove(); }
const BD_DRAW = {
  net:async el => `<div class="empty">${T('Network traffic: map, graph or 3D globe with its switches — shown when you press «Done»')}</div>`,
  traffic:async el => { const [s, ser] = await Promise.all([api('summary'), api('series')]); return bdTile(fmtB(s.bytes), bdTrend(s, s.bytes, s.p_bytes), ser.rows.map(r => r[1] + r[2] + r[3]), C.down); },
  flowsn:async el => { const [s, ser] = await Promise.all([api('summary'), api('series')]); return bdTile(fmtN(s.flows), bdTrend(s, s.flows, s.p_flows), ser.rows.map(r => r[4]), C.ext); },
  uniq:async el => { const [s, ser] = await Promise.all([api('summary'), api('series')]); return bdTile(fmtN(s.ips), bdTrend(s, s.ips, s.p_ips), ser.rows.map(r => Math.sqrt(r[4])), '#4C93FF'); },
  // as the Overview's «Top service» card: the name, its share, the traffic's sparkline (square root, the card's own colour)
  topsvc1:async el => { const [t, ser] = await Promise.all([api('top', {dim:'service', limit:5}), api('series')]), r = t.rows[0];
    return bdTile(r ? `<button class="link" data-f="service" data-v="${esc(r.k)}">${esc(dv(r.k))}</button>` : '—', bdSub(r ? pct(tot(r), t.total) : ''), ser.rows.map(x => Math.sqrt(x[1] + x[2] + x[3])), C.int); },
  topsrc:async el => { const t = await api('top', {dim:'int_ip', limit:5}), r = t.rows[0]; return bdTile(r ? `<button class="link" data-host="${esc(r.k)}" title="${esc(r.name ? r.k : '')}">${esc(r.name || r.k)}</button>` : '—', bdSub(r ? fmtB(tot(r)) : '')); },
  topdst:async el => { const t = await api('top', {dim:'ext_ip', limit:1}), r = t.rows[0]; return bdTile(r ? `<button class="link" data-f="dst" data-v="${esc(r.k)}" title="${esc([r.service, r.city || ccName(r.country)].filter(Boolean).join(' · '))}">${esc(r.k)}</button>` : '—', bdSub(r ? fmtB(tot(r)) : '')); },
  evtile:async el => { const d = await api('alerts', {limit:0}), sv = (d.stats && d.stats.sev) || {};
    return bdTile(`<span style="color:${(sv.crit || 0) ? 'var(--crit)' : 'inherit'}">${fmtN(sv.crit || 0)}</span>`, bdSub(T('{w} warnings', {w:fmtN(sv.warn || 0)}))); },
  ingest:async (el, form) => { const d = await api('ingest');
    if (form !== 'tile') { setTimeout(() => { const c = el.querySelector('.chart'); if (c) ingestChart(c, d); }); return '<div class="chart bdfill"></div>'; }
    const by = new Map(); for (const [t, , r] of d.rows) by.set(t, (by.get(t) || 0) + r); const ts = [...by.keys()].sort((a, b) => a - b), last = ts.length ? by.get(ts[ts.length - 1]) : 0;
    return bdTile(T('{n} rec/s', {n:fmtN(Math.round(last))}), bdSub(T('peak {n}', {n:fmtN(Math.round(Math.max(0, ...d.peak.map(x => x[1]))))})), ts.map(t => by.get(t)), C.down); },
  trend:async el => { const s = await api('series'); setTimeout(() => { const c = el.querySelector('.chart'); if (c) trendChart(c, s, true); }); return '<div class="chart bdfill"></div>'; },
  map:async el => { const geo = await api('geo'); setTimeout(() => { const c = el.querySelector('.chart'); if (c) flatMap(c, geo, null, false); }); return '<div class="chart bdfill"></div>'; },
  maplive:async (el, form, w) => { const load = () => api('geo', {live:1, win:120}); const geo = await load();
    setTimeout(() => { const c = el.querySelector('.chart'); if (!c) return; const update = flatMap(c, geo, null, true);
      if (update && !isCustom()) every(15000, () => load().then(d => { if (c.isConnected) update(d); }).catch(() => {})); });
    return '<div class="chart bdfill"></div>'; },
  river:async el => { setTimeout(() => { const c = el.querySelector('.bdriver'); if (c) createRiver(c, {compact:true, refreshMs:0, fitTop:riverFit, fetchData:top => api('river', {top:top || 10, live:0, metric:state.metric})}); }); return '<div class="river bdriver bdfill"></div>'; },
  riverlive:async el => { setTimeout(() => { const c = el.querySelector('.bdriver'); if (c) createRiver(c, {compact:true, refreshMs:isCustom() ? 0 : 10000, fitTop:riverFit, fetchData:top => api('river', {top:top || 10, live:1, win:120, metric:state.metric})}); }); return '<div class="river bdriver bdfill"></div>'; },
  svc:async (el, form, w) => svcHtml(await api('top', {dim:'service', limit:bdDlRows(el, form === 'medium' ? 5 : 12)}), 'bdDonut' + w),
  l7:async (el, form, w) => { const t = await api('top', {dim:'l7', limit:bdDlRows(el, form === 'medium' ? 6 : 10)}), rows = t.rows.filter(r => r.k);
    setTimeout(() => { const c = document.getElementById('bdL7' + w); if (c) donut(c, rows, keyColor, [fmtB(t.total), T('total traffic')]); });
    return `<div class="donut-wrap"><div class="chart donut" id="bdL7${w}"></div><div class="dl">${rows.map(r => `<i class="idot" style="background:${keyColor(r.k)}"></i><button class="link" data-f="l7" data-v="${esc(r.k)}">${esc(r.k)}</button><span class="p">${pct(tot(r), t.total)}</span><span class="t">${fmtB(tot(r))}</span>`).join('')}</div></div>`; },
  hosts:async el => hostTable(await api('top', {dim:'int_ip', limit:bdRows(el)})),
  cc:async el => ccList(await api('top', {dim:'country', limit:bdRows(el)})),
  asn:async el => asTable(await api('top', {dim:'asn', limit:bdRows(el)})),
  conv:async el => { const t = await api('top', {dim:'conv', limit:bdRows(el)}); return convRows(t.rows, t.total); },
  recent:async el => recentTable(await api('flows', {limit:bdRows(el)})),
  // a widget-sized row of its own (the Events page's row with its buttons does not fit 4 columns): priority, title, site,
  // time; a click opens the Events page with the same period and filters
  events:async el => { const d = await api('alerts', {limit:bdRows(el)}), sevs = SEV();
    return d.alerts && d.alerts.length ? '<div class="bdevs">' + d.alerts.map(x => `<button type="button" class="bdev" data-to-events title="${esc(x.title)}"><span class="pill ${x.sev}">${sevs[x.sev] || x.sev}</span><b>${esc(x.title)}</b>${x.site ? `<span class="site">${esc(x.site)}</span>` : '<span></span>'}<span class="mono">${esc(evTime(x.when))}</span></button>`).join('') + '</div>'
      : `<div class="empty">${T('No events over this period')}</div>`; },
  sites:async el => { const d = await apiFetch(`api/sites/summary?${new URLSearchParams({...periodParams(), t:state.traffic, f:JSON.stringify(state.filters)})}`);
    return d.sites.some(x => !x.default) ? sitesList(d, bdRows(el)) : `<div class="empty">${T('No sites yet: make them in Settings → Devices → Sites.')}</div>`; },
};
async function bdDraw(body, w, form, i, quiet){
  if (!quiet) body.classList.add('loading');
  try { const html = await BD_DRAW[w](body, form, i); if (!body.isConnected) return; body.classList.remove('loading'); body.innerHTML = html; body.querySelectorAll('table').forEach(t => { if ((t.querySelector('th') || {}).textContent === '#') t.classList.add('numfirst'); if (w === 'recent') t.classList.add('timefirst'); }); bdShrink(body); if (document.fonts) document.fonts.ready.then(() => body.isConnected && bdShrink(body)); wireFilters(body); wireEvActs && body.querySelector('.alert') && wireEvActs(body, () => bdDraw(body, w, form, i, true)); bdTrim(body); }
  catch (e) { if (body.isConnected) { body.classList.remove('loading'); body.innerHTML = errBox(e); } }
}

// ---- the page
async function bdLoad(){ if (BD && Date.now() - BD.at <= 60000) return true;
  try { BD = {...await apiFetch('api/boards'), at:Date.now()}; return true; } catch (e) { bdNote(e.message, 'bad'); return false; } }
async function vBoards(){
  const v = document.getElementById('view'), asOv = state.view === 'overview';
  // what the server carries is read again after a minute (its records/s move); the page in between reuses it
  if (!BD || Date.now() - BD.at > 60000) { if (!BD) v.innerHTML = `<div class="glass panel loading" style="min-height:300px"></div>`;
    try { BD = {...await apiFetch('api/boards'), at:Date.now()}; } catch (e) { v.innerHTML = errBox(e); return; } if (state.view !== (asOv ? 'overview' : 'boards')) return; }
  // (2.14.0, Yegor 14.12) the Overview is the main board: no board of one's own (or it was deleted) = the Overview
  if (!bdCur()) { state.view = 'overview'; state.board = null; render(); return; }
  const b = bdCur(); if (!asOv) { state.board = b.id; saveUrl(); }
  const edit = !!state.boardEdit && !KIOSK.on, p = bdPts(b.items), c = bdCap(), lv = bdLevel(p, c);
  v.innerHTML = `<div class="bdpage${edit ? ' editing' : ''}">
    ${KIOSK.on ? '' : `<div class="bdtop"><div class="bdtabs" role="tablist"><button role="tab" aria-selected="${asOv}" data-bdov>${T('Overview')}</button>${bdMine().map(x => `<button role="tab" aria-selected="${!asOv && x.id === b.id}" data-bd="${esc(x.id)}">${esc(x.name)}</button>`).join('')}
        <button class="bdadd" id="bdNew">+ ${T('New board')}</button></div><span class="sp"></span>
      ${edit ? `<button class="btn bdlibbtn" id="bdLibBtn" aria-controls="bdLib" aria-expanded="${!!state.bdLibOpen}">${T('Widget library')}</button>` : ''}${edit && !asOv ? `<button class="btn" id="bdRename">${T('Rename')}</button><button class="btn" id="bdDel">${T('Delete board')}</button>` : ''}${edit && asOv ? `<button class="btn" id="bdOvStd">${T('Restore the standard Overview')}</button>` : ''}
      ${edit ? '' : `<button class="btn" id="bdKiosk" title="${T('This board alone on a wall screen: no menu, the whole screen; the link opens it so')}">${T('Screen mode')}</button>`}<button class="btn${edit ? ' primary' : ''}" id="bdEdit">${edit ? T('Done') : T('Change board')}</button></div>`}
    ${edit ? bdMeter(b, p, c, lv) : ''}
    <div class="bdwork"><div class="bdboard" id="bdBoard"></div>${edit ? `<aside class="glass bdlib${state.bdLibOpen ? ' open' : ''}" id="bdLib"></aside>` : ''}</div></div>`;
  const own = bdOwn(b.items), board = document.getElementById('bdBoard'), titles = BD_W();
  board.innerHTML = b.items.map(([w, f, r, cc], i) => { const [cw, ch] = BD_SIZE[f], live = titles[w][0] === 'live';
    const pts = !edit ? '' : `<span class="pts" title="${own[i].shared ? T('A neighbour already pays for some of its requests: they count once') : T('Points this widget adds to the board')}">${own[i].p ? T('{n} pt', {n:own[i].p}) : T('shared')}</span>`;
    const tools = edit ? `<div class="bdtools">${BD.widgets[w].forms.length > 1 ? BD.widgets[w].forms.map(x => `<button data-form="${x}" aria-pressed="${x === f}" title="${T('Size')}">${BD_SIZE[x].join('×')}</button>`).join('') : ''}<span class="grip" title="${T('drag')}">⠿<span class="gw"> ${T('drag')}</span></span><button class="x" data-x title="${T('Remove')}">✕</button></div>` : '';
    // (2.14.0, Yegor 14.12) a tile reads as the Overview's KPI card: the same classes (.k .v .tr, the sparkline), so the same
    // fonts, sizes and colours; laid out for 2 columns by named areas (label, value + trend, sparkline) — nothing over anything,
    // no icon (on 2 of 12 columns it would take the label's room)
    if (f === 'tile3') return `<section class="glass panel bdw tile3 kcard" data-i="${i}" style="grid-row:${r + 1} / span ${ch};grid-column:${cc + 1} / span ${cw}">
      <span class="ico">${icon(BD_TILE_ICON[w] || ICO.pulse, 22)}</span><span class="k" title="${esc(titles[w][1])}">${esc(titles[w][1])}</span>${pts || '<span></span>'}${tools}<div class="bdbody" id="bdB${i}"></div></section>`;
    if (w === 'net' && !edit) return `<section class="glass panel bdw ${f} hero" id="heroSec" data-i="${i}" style="grid-row:${r + 1} / span ${ch};grid-column:${cc + 1} / span ${cw}"></section>`;
    if (f === 'tile') return `<section class="glass panel bdw tile kcard" data-i="${i}" style="grid-row:${r + 1} / span ${ch};grid-column:${cc + 1} / span ${cw}">
      <span class="k" title="${esc(titles[w][1])}">${esc(titles[w][1])}</span>${pts}${tools}<div class="bdbody" id="bdB${i}"></div></section>`;
    return `<section class="glass panel bdw ${f}" data-i="${i}" style="grid-row:${r + 1} / span ${ch};grid-column:${cc + 1} / span ${cw}">
      <h4><span class="tt" title="${esc(titles[w][1])}">${esc(titles[w][1])}</span>${live ? `<span class="pill ok">${T('live')}</span>` : ''}${pts}</h4>
      ${edit ? `<div class="bdtools">${BD.widgets[w].forms.length > 1 ? BD.widgets[w].forms.map(x => `<button data-form="${x}" aria-pressed="${x === f}" title="${T('Size')}">${BD_SIZE[x].join('×')}</button>`).join('') : ''}<span class="grip" title="${T('drag')}">⠿<span class="gw"> ${T('drag')}</span></span><button class="x" data-x title="${T('Remove')}">✕</button></div>` : ''}
      <div class="bdbody" id="bdB${i}"></div></section>`; }).join('')
    || `<section class="glass panel bdempty" style="grid-row:1 / span 6;grid-column:1 / span 12">${T('An empty board: add widgets from the library on the right.')}</section>`;
  // the footer close under the board BEFORE the board takes the height that is left (Lab 14.12: added after, 87 px stayed)
  document.body.classList.add('bdmode'); onCleanup(() => document.body.classList.remove('bdmode'));
  bdFit();
  b.items.forEach(([w, f], i) => { const el = document.getElementById('bdB' + i); if (el) bdDraw(el, w, f, i); });
  if (!edit && b.items.some(([w]) => w === 'net')) mountHero();          // the Overview's own panel, its own switches and pace
  // the data moves on with the time as on the Overview (live widgets have their own pace)
  if (!isCustom() && !edit) every(periodMs(), () => b.items.forEach(([w, f], i) => { if (BD_W()[w][0] !== 'live') { const el = document.getElementById('bdB' + i); if (el) bdDraw(el, w, f, i, true); } }));
  if (KIOSK.on) return;
  const ks = document.getElementById('bdKiosk');     // (Yegor 14.12) a board on a wall screen: this page + kiosk=1 in a new tab
  if (ks) ks.onclick = () => { const q = new URLSearchParams(location.hash.slice(1)); ['kiosk', 'max', 'spin'].forEach(k => q.delete(k)); q.set('kiosk', '1');
    open(location.origin + location.pathname + '#' + q, '_blank', 'noopener'); };
  v.querySelectorAll('[data-bd]').forEach(x => x.onclick = () => { state.view = 'boards'; state.board = x.dataset.bd; state.boardEdit = false; render(); });
  v.querySelectorAll('[data-bdov]').forEach(x => x.onclick = () => { state.view = 'overview'; state.boardEdit = false; render(); });
  const std = document.getElementById('bdOvStd');      // the user's Overview goes; the standard one is drawn again
  if (std) std.onclick = async () => { if (!confirm(T('Restore the standard Overview? Your changes of the Overview go; your other boards stay.'))) return;
    if (await bdStore(bdList().filter(x => !x.ov))) { state.boardEdit = false; render(); } };
  document.getElementById('bdNew').onclick = () => bdNewBoard('std');
  document.getElementById('bdEdit').onclick = () => { state.boardEdit = !edit; state.bdLibOpen = false; render(); };
  if (!edit) return;
  const rn = document.getElementById('bdRename'); if (rn) rn.onclick = async () => { const n = prompt(T('Board name'), b.name); if (n === null) return; const name = n.trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!name) return; if (await bdStore(bdList().map(x => x.id === b.id ? {...x, name} : x))) render(); };
  const dl = document.getElementById('bdDel'); if (dl) dl.onclick = async () => { if (!confirm(T('Delete the board «{name}»? Only yours: ready-made boards stay.', {name:b.name}))) return;
    if (await bdStore(bdList().filter(x => x.id !== b.id))) { state.board = null; if (!bdList().length) state.view = 'overview'; render(); } };
  // (2.14.0, Yegor 16.12: boards on a laptop) under 1700 px the library is a panel over the board, opened by this button, so the
  // board keeps the whole width; the choice stays while the board is changed
  const lb = document.getElementById('bdLibBtn'), lib = document.getElementById('bdLib'), libSet = on => { state.bdLibOpen = on;
    // (review 16.12) the panel starts under the toolbar wherever a banner above has put it
    const t = document.querySelector('.bdtop'); if (t) lib.style.top = Math.max(16, Math.round(t.getBoundingClientRect().bottom + 8)) + 'px';
    lib.classList.toggle('open', on); lb.setAttribute('aria-expanded', on);
    if (on) bdLibrary(b); };      // (re-review) its pages are measured once it is seen (closed, it measured nothing: a cut list, no pager)
  lb.onclick = () => libSet(!state.bdLibOpen);
  if (state.bdLibOpen) libSet(true);
  lib.addEventListener('click', e => { if (e.target.closest('[data-libclose]')) libSet(false); });     // on the panel: gone with it
  const st = document.getElementById('bdSaveTpl'); if (st) st.onclick = () => bdSaveTemplate(b);
  const hw = document.getElementById('bdHow'); if (hw) hw.onclick = e => { e.stopPropagation(); bdHow(e.currentTarget); };
  board.querySelectorAll('.bdw').forEach(sec => { const i = +sec.dataset.i;
    sec.querySelectorAll('[data-form]').forEach(x => x.onclick = () => bdChange(items => { items[i][1] = x.dataset.form; }));
    sec.querySelector('[data-x]').onclick = () => bdChange(items => { items.splice(i, 1); });
    sec.addEventListener('pointerdown', ev => { if (ev.button !== 0 || ev.target.closest('button, a, input, select')) return; ev.preventDefault();
      const m = bdCell(ev), [, f, r, cc] = b.items[i]; bdDrag(ev, i, b.items[i][0], f, [m.r - r, m.c - cc]); }); });
  bdLibrary(b);
}
function bdMeter(b, p, c, lv){
  const most = Math.max(p, c) * 1.25, need = bdCoresFor(p), rps = BD.server.rps;
  const msg = lv === 'ok' ? T('The server carries this board with room to spare: it opens quickly even when three people watch it at once.')
    : lv === 'warn' ? T('The board is close to what the server carries. It works, but one more heavy widget and it opens slower when several people watch it.')
    : T('The board asks {p} points and the server carries about {c} ({cores}, {rps} records/s). It works, but opens slower when several people watch it at once. To have it all fly, give the server {need} (that is {more} more) or take heavy widgets away. A star from the sky together with the singularity we do not promise — only cores.',
      {p, c, cores:cores(BD.server.cores), rps:fmtN(rps), need:cores(need), more:need - BD.server.cores});
  return `<section class="glass bdmeter"><div class="big">${p}<small>${T('of ≈{c} points', {c})}</small></div>
    <div class="bar"><i class="${lv}" style="width:${(100 * p / most).toFixed(1)}%"></i><span class="cap" style="left:${(100 * c / most).toFixed(1)}%"></span><span class="capl" style="left:${(100 * c / most).toFixed(1)}%">${T('what this server carries')}</span></div>
    <div class="srv">${T('Widgets: {n}/12', {n:b.items.length})} · ${cores(BD.server.cores)} · ${T('{n} rec/s', {n:fmtN(rps)})} <button class="btn" id="bdHow">${T('How is it counted?')}</button>${isAdmin() ? ` <button class="btn" id="bdSaveTpl">${T('Save as ready-made for everyone')}</button>` : ''}</div>
    <p class="msg"><span class="sdot ${lv}"></span>${esc(msg)}</p></section>`; }
function bdHow(anchor){
  document.querySelectorAll('.bdpop').forEach(x => x.remove());
  const pop = document.createElement('div'), r = anchor.getBoundingClientRect(); pop.className = 'glass bdpop';
  pop.innerHTML = `<h4>${T('How the points are counted')}</h4><p>${T('1 point is 0.1 s of server work to show a widget for 7 days, measured in our lab on a network like a customer\'s.')}</p>
    <p>${T('Widgets that ask the same count once: Total traffic, Flows and Unique IPs together cost as one.')}</p>
    <p>${T('A server carries about {k} points per CPU core so that a board opens within a few seconds while three people watch it. This one: {cores} → about {c} points.', {k:String(BD.server.per_core).replace('.', LOC.startsWith('uk') ? ',' : '.'), cores:cores(BD.server.cores), c:bdCap()})}</p>
    <p>${T('More data makes widgets dearer: at {rps} records/s the points are ×{f}. A longer period costs more for events and sites. Live widgets are always 1 point.', {rps:fmtN(BD.server.rps), f:bdFactor().toFixed(1)})}</p>
    <p>${T('You may go over: FlowSphera refuses nothing, it only says honestly what to add.')}</p>`;
  document.body.appendChild(pop); pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8)) + 'px'; pop.style.top = Math.min(r.bottom + 8, innerHeight - pop.offsetHeight - 8) + 'px';
  const out = e => { if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('pointerdown', out, true); } }; document.addEventListener('pointerdown', out, true);
}
// the board fills the window to its bottom: 6 rows that never scroll (a phone: one column, rows as tall as they need)
function bdFit(){ const w = document.querySelector('.bdwork'); if (!w) return;
  // (2.14.0, Yegor 16.12: a laptop) while a board is changed its rows keep room for the label, the tools and the value (6 × 90 px
  // + gaps; an outage banner above took it below that): a short window then scrolls while editing; a shown board still fits
  const least = document.querySelector('.bdpage.editing') ? 6 * 90 + 5 * 12 : 480;
  const fit = () => { if (!w.isConnected || innerWidth <= 900) return; w.style.height = Math.max(least, innerHeight - w.getBoundingClientRect().top - 16) + 'px';
    const over = document.scrollingElement.scrollHeight - innerHeight;      // whatever the page keeps below it (its padding)
    if (over > 0) w.style.height = Math.max(least, w.offsetHeight - over) + 'px'
    clearTimeout(fit.t); fit.t = setTimeout(() => { document.querySelectorAll('.bdw.kcard .bdbody').forEach(bdShrink);
      if (document.getElementById('bdLib') && bdCur()) bdLibrary(bdCur()); }, 150); };     // (re-review nit) the library's pages follow the window too     // (16.12) a tile's width follows the window: fit its value again (once the window rests)
  fit(); addEventListener('resize', fit); onCleanup(() => removeEventListener('resize', fit)); }
// ---- drag with the mouse (edit mode): a widget on the board, or a form from the library
function bdCell(ev){ const b = document.getElementById('bdBoard').getBoundingClientRect(), gap = 12, cw = (b.width - 11 * gap) / 12, rh = (b.height - 5 * gap) / 6;
  return {c:Math.floor((ev.clientX - b.left + gap / 2) / (cw + gap)), r:Math.floor((ev.clientY - b.top + gap / 2) / (rh + gap)), cw, rh, gap}; }
function bdGhost(r, c, w, h, ok){ let g = document.getElementById('bdGhost'); const m = bdCell({clientX:0, clientY:0});
  if (!g) { g = document.createElement('div'); g.id = 'bdGhost'; document.getElementById('bdBoard').appendChild(g); }
  g.className = ok ? 'ok' : 'bad';
  Object.assign(g.style, {left:c * (m.cw + m.gap) + 'px', top:r * (m.rh + m.gap) + 'px', width:w * m.cw + (w - 1) * m.gap + 'px', height:h * m.rh + (h - 1) * m.gap + 'px'}); }
// a drop at (r, c): 'put' (free there) or 'swap' (one widget there, and each fits where the other was)
function bdPlan(items, idx, form, r, c){ const [w, h] = BD_SIZE[form], g = bdGrid();
  items.forEach(([, f, rr, cc], i) => { const [ww, hh] = BD_SIZE[f]; bdMark(g, rr, cc, ww, hh, i); });
  if (bdFree(g, r, c, w, h, idx)) return {kind:'put'};
  if (idx < 0) return null;
  const hit = new Set(); for (let y = Math.max(0, r); y < Math.min(6, r + h); y++) for (let x = Math.max(0, c); x < Math.min(12, c + w); x++) if (g[y][x] !== -1 && g[y][x] !== idx) hit.add(g[y][x]);
  if (hit.size !== 1) return null;
  const j = [...hit][0], t = items.map(x => x.slice()); [t[idx][2], t[idx][3], t[j][2], t[j][3]] = [items[j][2], items[j][3], items[idx][2], items[idx][3]];
  const g2 = bdGrid(); for (let i = 0; i < t.length; i++) { const [ww, hh] = BD_SIZE[t[i][1]]; if (!bdFree(g2, t[i][2], t[i][3], ww, hh)) return null; bdMark(g2, t[i][2], t[i][3], ww, hh, i); }
  return {kind:'swap', items:t}; }
function bdDrag(ev, idx, w, form, grab){
  const b = bdCur(), [cw, ch] = BD_SIZE[form], x0 = ev.clientX, y0 = ev.clientY; let on = false, plan = null, at = null;
  const src = idx >= 0 ? document.querySelector(`.bdw[data-i="${idx}"]`) : null;
  const move = e => { if (!on && Math.hypot(e.clientX - x0, e.clientY - y0) < 6) return;
    on = true; if (src) src.classList.add('dragging'); document.body.classList.add('bddragging');
    const m = bdCell(e); at = [Math.max(0, Math.min(6 - ch, m.r - grab[0])), Math.max(0, Math.min(12 - cw, m.c - grab[1]))];
    plan = idx < 0 && b.items.length >= 12 ? null : bdPlan(b.items, idx, form, at[0], at[1]); bdGhost(at[0], at[1], cw, ch, !!plan); };
  const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up);
    document.body.classList.remove('bddragging'); if (src) src.classList.remove('dragging'); const g = document.getElementById('bdGhost'); if (g) g.remove();
    if (!on) { if (idx < 0) bdChange(items => items.push([w, form, null, null])); return; }       // a click on a library form: the first free place
    if (!plan) { bdNote(idx < 0 && b.items.length >= 12 ? T('A board holds 12 widgets.') : T('No room here: drop it on free cells or on a widget it can change places with.'), 'bad'); return; }
    bdChange(items => { if (plan.kind === 'swap') items.splice(0, items.length, ...plan.items); else if (idx < 0) items.push([w, form, at[0], at[1]]); else { items[idx][2] = at[0]; items[idx][3] = at[1]; } }); };
  addEventListener('pointermove', move); addEventListener('pointerup', up); }
// ---- the library: tabs instead of a scroll bar; each form shows the points it adds to THIS board
function bdLibrary(b){
  const lib = document.getElementById('bdLib'), W = BD_W(), on = new Set(b.items.map(x => x[0])), have = new Set(b.items.flatMap(([w]) => BD.widgets[w].reqs));
  const tab = state.boardTab || 'num', room = (w, f) => b.items.length < 12 && !!bdPlace([...b.items, [w, f, null, null]]);
  const shown = Object.keys(W).filter(w => W[w][0] === tab && BD.widgets[w]);
  lib.innerHTML = `<h3>${T('Widget library')}<button type="button" class="btn bdlibx" data-libclose>${T('Close')}</button></h3><p class="hint">${T('Click: the first free place. Or drag a form onto the board. Beside the name: the points it adds (shared requests already counted).')}</p>
    <div class="seg bdgroups" role="tablist">${BD_GROUPS().map(([k, l]) => `<button type="button" aria-pressed="${k === tab}" data-g="${k}">${l}</button>`).join('')}</div>
    <div class="bditems">${shown.map(w => { const add = bdCost(BD.widgets[w].reqs.filter(r => !have.has(r)));
      return `<div class="bdit${on.has(w) ? ' on' : ''}"><b>${esc(W[w][1])}</b><span class="tag">${on.has(w) ? T('on the board') : add ? T('+{n} pt', {n:add}) : T('free beside')}</span><small>${esc(W[w][2])}</small>
        <div class="forms">${BD_FORMS.filter(f => BD.widgets[w].forms.includes(f)).map(f => `<button type="button" data-add="${w}" data-f="${f}" ${on.has(w) || !room(w, f) ? 'disabled' : ''} title="${on.has(w) ? T('on the board') : room(w, f) ? T('Add') : T('No room on the screen for this size')}">+ ${BD_SIZE[f].join('×')}</button>`).join('')}</div></div>`; }).join('')}</div>
    <p class="hint">${T('{n} of 72 cells of the screen · {w} of 12 widgets · a size with no room is not offered.', {n:b.items.reduce((a, [, f]) => a + BD_SIZE[f][0] * BD_SIZE[f][1], 0), w:b.items.length})}</p>`;
  lib.querySelectorAll('[data-g]').forEach(x => x.onclick = () => { state.boardTab = x.dataset.g; state.boardLibPage = 0; bdLibrary(b); });
  // what does not fit the library's height goes to the next page (never a scroll bar, never a cut item)
  const box = lib.querySelector('.bditems'), its = [...box.children], over = () => its.length && its[its.length - 1].getBoundingClientRect().bottom > box.getBoundingClientRect().bottom + 1;
  if (over()) {        // the pager first (it takes its own height), then as many whole items per page as fit above it
    box.insertAdjacentHTML('afterend', `<div class="bdlibpg"><button type="button" class="btn" id="bdLibPrev" aria-label="${T('Previous page')}">‹</button><span id="bdLibN"></span><button type="button" class="btn" id="bdLibNext" aria-label="${T('Next page')}">›</button></div>`);
    const bottom = box.getBoundingClientRect().bottom + 1, per = Math.max(1, its.findIndex(x => x.getBoundingClientRect().bottom > bottom));
    const pages = Math.ceil(its.length / per), pg = Math.min(state.boardLibPage || 0, pages - 1);
    its.forEach((x, i) => { x.hidden = Math.floor(i / per) !== pg; });
    lib.querySelector('#bdLibN').textContent = `${pg + 1} / ${pages}`;
    const pv = lib.querySelector('#bdLibPrev'), nx = lib.querySelector('#bdLibNext'); pv.disabled = !pg; nx.disabled = pg + 1 >= pages;
    pv.onclick = () => { state.boardLibPage = pg - 1; bdLibrary(b); }; nx.onclick = () => { state.boardLibPage = pg + 1; bdLibrary(b); }; }
  lib.querySelectorAll('[data-add]').forEach(x => x.addEventListener('pointerdown', ev => { if (x.disabled || ev.button !== 0) return; ev.preventDefault(); bdDrag(ev, -1, x.dataset.add, x.dataset.f, [0, 0]); }));
}
// ---- a new board: empty, a standard ready-made one, or one of the company's
function bdThumb(items){ const col = {num:'#2F7BFF', charts:'#27D3F5', lists:'#8B5CFF', events:'#FF5C7A', live:'#2EE59D'}, W = BD_W();
  return `<svg viewBox="0 0 120 60" class="bdthumb" aria-hidden="true">${items.map(([w, f, r, c]) => { const [ww, hh] = BD_SIZE[f]; return `<rect x="${c * 10 + .8}" y="${r * 10 + .8}" width="${ww * 10 - 1.6}" height="${hh * 10 - 1.6}" rx="1.6" fill="${col[W[w][0]]}" fill-opacity=".55"/>`; }).join('')}</svg>`; }
function bdNewBoard(tab){
  document.querySelectorAll('.bdmodal').forEach(x => x.remove());
  const c = bdCap(), own = BD.templates || [], page = +(state.boardTplPage || 0), PER = 6;
  const all = tab === 'own' ? own : [{id:'', name:T('Empty'), for:T('build it yourself from the library'), items:[]}, ...BOARD_TEMPLATES()];
  const list = tab === 'own' ? all.slice(page * PER, page * PER + PER) : all, pages = Math.ceil(all.length / PER);
  const card = t => { const p = bdPts(t.items), lv = bdLevel(p, c);
    return `<div class="bdtpl" role="button" tabindex="0" data-tpl="${esc(t.id)}">${t.items.length ? bdThumb(t.items) : '<div class="bdthumb empty">+</div>'}<b>${esc(t.name)}</b><small>${esc(t.for || '')}</small>
      <span class="tp">${t.items.length ? `<span class="sdot ${lv}"></span>${T('{p} of ≈{c} points', {p, c})} · ${Tn(t.items.length, '{n} widget', '{n} widgets')}${lv === 'crit' ? ' · ' + T('better {cores}', {cores:cores(bdCoresFor(p))}) : ''}` : T('0 points')}</span>
      ${t.by ? `<span class="tp by">${T('saved by {who} · {date}', {who:esc(t.by), date:dmy(t.at)})}${isAdmin() ? ` <button class="lnk del" data-del="${esc(t.id)}" title="${T('Take it off the ready-made boards (boards already taken from it stay)')}">${T('Delete')}</button>` : ''}</span>` : ''}</div>`; };
  const m = document.createElement('div'); m.className = 'bdmodal';
  m.innerHTML = `<div class="glass bdmbox" role="dialog" aria-modal="true" aria-label="${T('New board')}"><div class="mhead"><h3>${T('New board')}</h3>
      <div class="seg"><button type="button" data-tt="std" aria-pressed="${tab === 'std'}">${T('Standard')}</button><button type="button" data-tt="own" aria-pressed="${tab === 'own'}">${T('Your company')} · ${own.length}</button></div></div>
    <p class="hint">${T('A ready-made board is a copy you can change as you like. Points: for this server ({cores}, {rps} records/s) and this period.', {cores:cores(BD.server.cores), rps:fmtN(BD.server.rps)})}</p>
    <div class="bdtpls">${list.map(card).join('') || `<p class="hint">${T('None yet. An administrator saves a board here with «Save as ready-made for everyone» while changing it.')}</p>`}</div>
    <div class="mfoot"><span class="hint">${tab === 'own' ? T('Everyone on this server sees these boards; an administrator saves and deletes them.') : T('An administrator can save any of their boards as a ready-made one for everyone.')}</span>
      <span>${tab === 'own' && pages > 1 ? `<button class="btn" id="bdPrev" ${page ? '' : 'disabled'}>‹</button> ${page + 1}/${pages} <button class="btn" id="bdNext" ${page + 1 < pages ? '' : 'disabled'}>›</button> ` : ''}<button class="btn" id="bdClose">${T('Cancel')}</button></span></div></div>`;
  document.body.appendChild(m);
  const close = () => { m.remove(); document.removeEventListener('keydown', key); }, key = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', key); m.addEventListener('pointerdown', e => { if (e.target === m) close(); });
  m.querySelector('#bdClose').onclick = close;
  m.querySelectorAll('[data-tt]').forEach(x => x.onclick = () => { state.boardTplPage = 0; close(); bdNewBoard(x.dataset.tt); });
  const pv = m.querySelector('#bdPrev'), nx = m.querySelector('#bdNext');
  if (pv) pv.onclick = () => { state.boardTplPage = page - 1; close(); bdNewBoard('own'); }; if (nx) nx.onclick = () => { state.boardTplPage = page + 1; close(); bdNewBoard('own'); };
  m.querySelectorAll('[data-del]').forEach(x => x.onclick = async e => { e.stopPropagation(); const t = own.find(y => y.id === x.dataset.del);
    if (!t || !confirm(T('Take «{name}» off the ready-made boards? Boards already taken from it stay with their people.', {name:t.name}))) return;
    try { BD.templates = (await apiPost('boards/templates/delete', {id:t.id})).templates; close(); bdNewBoard('own'); } catch (err) { bdNote(err.message, 'bad'); } });
  const take = async id => { const t = [...BOARD_TEMPLATES(), ...own].find(x => x.id === id);
    if (bdList().length >= 20) { bdNote(T('At most 20 boards: delete one first.'), 'bad'); return; }
    const nb = {id:bdId(), name:(t ? t.name : T('Board {n}', {n:bdList().length + 1})).slice(0, 40), items:t ? t.items.map(x => x.slice()) : []};
    if (await bdStore([...bdList(), nb])) { close(); state.view = 'boards'; state.board = nb.id; state.boardEdit = !t; render(); } };
  m.querySelectorAll('[data-tpl]').forEach(x => { x.onclick = () => take(x.dataset.tpl); x.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); take(x.dataset.tpl); } }; });
}
// ---- «Save as ready-made for everyone» (administrator, while changing a board)
function bdSaveTemplate(b){
  if (!b.items.length) { bdNote(T('An empty board makes no ready-made one.'), 'bad'); return; }
  document.querySelectorAll('.bdmodal').forEach(x => x.remove());
  const m = document.createElement('div'); m.className = 'bdmodal';
  m.innerHTML = `<div class="glass bdmbox small" role="dialog" aria-modal="true" aria-label="${T('Save as ready-made for everyone')}"><h3>${T('Save as ready-made for everyone')}</h3>
    <p class="hint">${T('Everyone on this server will see it in «New board → Your company» and can take a copy. Your own board stays as it is.')}</p>
    <div class="mrow">${bdThumb(b.items)}<div class="form"><label>${T('Name')}<input id="bdTName" maxlength="40" value="${esc(b.name)}"></label>
      <label>${T('What it is for (one sentence)')}<input id="bdTFor" maxlength="90" placeholder="${T('e.g. the wall in the Lviv office: the site\'s traffic and events')}"></label>
      <p class="hint">${T('{p} points on this server · {n} widgets. The widgets and their places are saved; passwords and keys are never in a board.', {p:bdPts(b.items), n:b.items.length})}</p></div></div>
    <div class="err" id="bdTErr" hidden></div>
    <div class="mfoot"><span></span><span><button class="btn" id="bdTNo">${T('Cancel')}</button> <button class="btn primary" id="bdTOk">${T('Save for everyone')}</button></span></div></div>`;
  document.body.appendChild(m);
  const name = m.querySelector('#bdTName'), fr = m.querySelector('#bdTFor'), err = m.querySelector('#bdTErr'), close = () => m.remove();
  name.focus(); name.select();
  m.querySelector('#bdTNo').onclick = close;
  m.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  const send = async replace => { const n = name.value.trim().replace(/\s+/g, ' ');
    if (!n) { err.textContent = T('Give the board a name.'); err.hidden = false; name.focus(); return; }
    try { const r = await apiPost('boards/templates/save', {name:n, for:fr.value.trim(), items:b.items, replace});
      BD.templates = r.templates; close(); bdNote(T('«{name}» is now everyone\'s: New board → Your company.', {name:n}), 'ok'); }
    catch (e) { if (!replace && (BD.templates || []).some(t => t.name.toLowerCase() === n.toLowerCase())) { if (confirm(T('A ready-made board «{name}» already exists. Replace it with this one?', {name:n}))) send(true); return; }
      err.textContent = e.message; err.hidden = false; } };
  m.querySelector('#bdTOk').onclick = () => send(false);
}

// ===================== shell =====================
// (1.18.0) Conversations: who talks to whom over the period — cards, the graph (Flow = hosts → services → owners /
// countries / addresses, Chord, Matrix; each user's own default view: the lamp), the biggest pairs over time, the new
// ones (an inside host talking to an owner it never talked to in the 7 days before) and all the pairs
const CONV_HOST_COL = ['#8B5CFF', '#2F7BFF', '#FF4FA0', '#FF9F43', '#27D3F5', '#FFD166'];
const CONV_VIEWS = () => [['flow', T('Flow')], ['chord', T('Chord')], ['matrix', T('Matrix')]];
const CONV_RIGHT = () => [['owner', T('Owners')], ['country', T('Countries')], ['addr', T('Addresses')]];
const convPair = r => { putFilter({k:'ip', v:r.int_ip, neg:false}); putFilter({k:'dst', v:r.ext_ip, neg:false}); state.sel = null; render(); };
const convOwner = r => r.owner || (r.asn ? 'AS' + r.asn : '') || r.ext_name || '';
function vConversations(){
  const v = document.getElementById('view'), internal = isInternal();
  const right = internal ? 'addr' : (state.convRight || 'owner'), only = state.convOnly || 'all';
  const defView = () => ((ME && ME.prefs) || {}).conv_view || 'flow', curView = () => state.convView || defView();
  v.innerHTML = `<div class="grid">
    <div id="cvKpi" style="display:contents"></div>
    <section class="glass panel s12" id="cvSec">${ph('conv', T('Who talks to whom'), `<span id="cvSub"></span>`, `<span class="cvtools"><span id="cvViews" class="netviews"></span>${internal ? '' : seg('cvRight', CONV_RIGHT(), right)}</span>`, false, maxBtn())}
      <div id="cvGraph" class="chart cvgraph loading" data-wait="${{flow:'flow', chord:'chord', matrix:'heat'}[curView()] || 'flow'}"></div><div class="legend" id="cvLeg"></div></section>
    <section class="glass panel s8">${ph('chart', T('The biggest pairs over time'), T('the 5 biggest pairs · drag across the chart to choose a stretch of time'))}<div id="cvSeries" class="chart cvseries loading" data-wait="line"></div><div class="legend" id="cvSerLeg"></div></section>
    <section class="glass panel s4">${ph('pulse', T('New conversations'), `<span id="cvNewSub"></span>`)}<div id="cvNew" class="loading"></div></section>
    <section class="glass panel s12">${ph('list', T('All conversations'), `<span id="cvAllSub"></span>`, `<span class="cvtbar">${seg('cvOnly', [['all', T('All')], ['new', T('Only new')]], only)}<input type="search" id="cvQ" class="cvq" placeholder="${T('host, address, owner, service, country')}" aria-label="${T('Search the conversations')}"><a class="btn" id="cvCsv" href="#">${T('Download CSV')}</a></span>`)}<div id="cvTable" class="loading"></div></section></div>`;
  const seq = renderSeq, done = (id, html) => { const el = fill(id, html); if (el) el.classList.remove('loading'); return el; };
  const LAMP = 'M9 2.2a5 5 0 0 0-3 9c.6.5.9 1.1.9 1.8h4.2c0-.7.3-1.3.9-1.8a5 5 0 0 0-3-9M7 15.2h4M7.6 17h2.8';
  let d = null, chart = null;
  const drawViews = () => { const box = document.getElementById('cvViews'); if (!box) return; const cur = curView(), def = defView();
    box.innerHTML = `<div class="seg">${CONV_VIEWS().map(([k, l]) => `<button type="button" data-cv="${k}" aria-pressed="${k === cur}"${k === def ? ` title="${T('Your default view')}"` : ''}>${k === def ? `<span class="lamp on" aria-hidden="true">${icon(LAMP, 13)}</span>` : ''}${l}</button>`).join('')}</div>
      <button type="button" class="btn lampbtn" id="cvDef" ${cur === def ? 'disabled' : ''}><span class="lamp${cur === def ? ' on' : ''}" aria-hidden="true">${icon(LAMP, 14)}</span>${cur === def ? T('Your default view') : T('Make it my default')}</button>`;
    box.querySelectorAll('[data-cv]').forEach(b => b.onclick = () => { if (b.dataset.cv === curView()) return; state.convView = b.dataset.cv; drawViews(); drawGraph(); });
    document.getElementById('cvDef').onclick = async () => { const b = document.getElementById('cvDef'); b.disabled = true;
      try { ME = await apiPost('me/prefs', {prefs:{conv_view:curView()}}); } catch (e) { b.disabled = false; alert(e.message); return; } drawViews(); }; };
  drawViews();
  wireSeg('cvRight', k => { if (k === right) return; state.convRight = k; render(); });
  // names of the graph's nodes and what a click on them filters by
  const hostName = (k, nm) => k === '__other' ? T('Other hosts') : nm || k;
  const peerName = p => p.k === '__other' ? (right === 'owner' ? T('Other owners') : right === 'country' ? T('Other countries') : T('Other addresses'))
    : right === 'owner' ? (p.label || (p.k === '0' ? T('No owner (local or unknown)') : 'AS' + p.k)) : right === 'country' ? ccName(p.k) : (p.name || p.k);
  const peerFilter = k => right === 'owner' ? (k !== '0' && ['asn', k]) : right === 'country' ? ['country', k] : ['dst', k];
  const nodeFilter = id => { const [kind, ...rest] = id.split(':'), k = rest.join(':'); if (k === '__other' || !k) return null;
    return kind === 'h' ? ['ip', k] : kind === 's' ? ['service', k] : peerFilter(k); };
  const pick = id => { const f = nodeFilter(id); if (f) setTimeout(() => addFilter(f[0], f[1]), 0); };
  const graphModel = () => { const g = d.graph, hn = new Map(g.hosts.map(h => [h.k, h.name])), pn = new Map(g.peers.map(p => [p.k, p]));
    const hs = new Map(), sp = new Map(), hp = new Map();
    for (const [l, s, r, up, dn] of g.links) { const b = up + dn;
      hs.set(l + '\u0001' + s, (hs.get(l + '\u0001' + s) || 0) + b); sp.set(s + '\u0001' + r, (sp.get(s + '\u0001' + r) || 0) + b); hp.set(l + '\u0001' + r, (hp.get(l + '\u0001' + r) || 0) + b); }
    const hostKeys = [...g.hosts.map(h => h.k), ...(g.links.some(x => x[0] === '__other') ? ['__other'] : [])];
    const svcKeys = [...g.services.map(s => s.k), ...(g.links.some(x => x[1] === '__other') ? ['__other'] : [])];
    const peerKeys = [...g.peers.map(p => p.k), ...(g.links.some(x => x[2] === '__other') ? ['__other'] : [])];
    return {hn, pn, hs, sp, hp, hostKeys, svcKeys, peerKeys, peerLabel:k => peerName(pn.get(k) || {k}), hostLabel:k => hostName(k, hn.get(k))}; };
  const svcCol = k => k === '__other' ? C.other : keyColor(k);
  const tipNode = (name, b) => `<b>${esc(name)}</b><br>${fmtB(b)}`;
  const drawGraph = () => {
    const el = document.getElementById('cvGraph'); if (!el || !d) return;
    if (chart) { chart.dispose(); chart = null; }
    el.classList.remove('loading'); el.innerHTML = '';
    if (!d.graph.links.length) { el.innerHTML = `<div class="empty">${T('No traffic under this filter')}</div>`; fill('cvLeg', ''); return; }
    const m = graphModel(), view = curView();
    fill('cvLeg', `<span><i style="background:${C.int}"></i>${internal ? T('clients') : T('our hosts')}</span><span><i style="background:${C.ext}"></i>${internal ? T('servers') : right === 'owner' ? T('owners outside') : right === 'country' ? T('countries') : T('outside addresses')}</span>`
      + (view === 'flow' ? `<span>${T('the colour of a band is the service · width = bytes · click a node to filter by it')}</span>` : view === 'chord' ? `<span>${T('each band is a pair · width = bytes · point at the narrow ones for their names · click to filter')}</span>` : `<span>${T('brighter = more bytes · click a cell to filter by the pair')}</span>`));
    if (view === 'matrix') { el.classList.add('cvmatrix'); el.innerHTML = matrixHtml(m); el.querySelectorAll('[data-mh]').forEach(c => c.onclick = () => {
      const h = c.dataset.mh, r = c.dataset.mr, f = peerFilter(r); if (h !== '__other') putFilter({k:'ip', v:h, neg:false}); if (r !== '__other' && f) putFilter({k:f[0], v:f[1], neg:false}); state.sel = null; render(); }); return; }
    el.classList.remove('cvmatrix');
    chart = mkChart(el);
    if (view === 'chord') {
      const total = new Map(); for (const [k, b] of m.hp) { const [h, r] = k.split('\u0001'); total.set('h:' + h, (total.get('h:' + h) || 0) + b); total.set('r:' + r, (total.get('r:' + r) || 0) + b); }
      const node = (id, name, col) => ({name:id, value:total.get(id) || 0, itemStyle:{color:col}, label:{formatter:() => name.length > 26 ? name.slice(0, 25) + '…' : name}, _n:name});
      // peers on the right from the top, our hosts on the left (clockwise from 12 o'clock)
      // an empty gap at the bottom between them: the smallest of both sides end there and their names would collide
      const gap = {name:'__gap', value:Math.max(...total.values(), 0) * .5, itemStyle:{color:'rgba(0,0,0,0)'}, label:{show:false}, emphasis:{disabled:true}, tooltip:{show:false}, _n:''};
      const data = [...m.peerKeys.map(k => node('r:' + k, m.peerLabel(k), k === '__other' ? C.other : C.ext)), gap,
                    ...[...m.hostKeys].reverse().map(k => node('h:' + k, m.hostLabel(k), k === '__other' ? C.other : CONV_HOST_COL[m.hostKeys.indexOf(k) % CONV_HOST_COL.length]))];
      const names = new Map(data.map(x => [x.name, x._n])), all = data.reduce((a, x) => a + x.value, 0) || 1;
      data.forEach(x => { if (x.name !== '__gap' && 360 * x.value / all < 8) x.label = {...x.label, show:false}; });      // too narrow to name: the tooltip does
      chart.setOption({animation:true, tooltip:{...tipBase(), formatter:p => p.dataType === 'edge' ? `${esc(names.get(p.data.source))} ↔ ${esc(names.get(p.data.target))}<br>${fmtB(p.data.value)}` : tipNode(names.get(p.name), p.value)},
        series:[{type:'chord', radius:['70%', '76%'], padAngle:2, minAngle:6, data:data.map(({_n, ...x}) => x),
          links:[...m.hp].map(([k, b]) => { const [h, r] = k.split('\u0001'); return {source:'h:' + h, target:'r:' + r, value:b}; }),
          label:{color:C.ink, fontFamily:'Manrope', fontSize:12}, lineStyle:{color:'source', opacity:.32}, emphasis:{focus:'adjacency', lineStyle:{opacity:.65}}}]});
      chart.on('click', p => { if (p.dataType === 'node') pick(p.name); else if (p.dataType === 'edge') { const a = nodeFilter(p.data.source), b = nodeFilter(p.data.target);
        setTimeout(() => { if (a) putFilter({k:a[0], v:a[1], neg:false}); if (b) putFilter({k:b[0], v:b[1], neg:false}); state.sel = null; render(); }, 0); } });
      return;
    }
    // Flow: hosts → services → peers; the bands take the service's colour
    const names = new Map(), data = [];
    const add = (id, name, col, depth, pos) => { names.set(id, name); data.push({name:id, depth, itemStyle:{color:col, borderWidth:0}, label:{position:pos, formatter:() => name.length > 28 ? name.slice(0, 27) + '…' : name}}); };
    m.hostKeys.forEach(k => add('h:' + k, m.hostLabel(k), k === '__other' ? C.other : C.int, 0, 'left'));
    m.svcKeys.forEach(k => add('s:' + k, k === '__other' ? T('Other services') : dv(k), svcCol(k), 1, 'right'));
    m.peerKeys.forEach(k => add('r:' + k, m.peerLabel(k), k === '__other' ? C.other : C.ext, 2, 'right'));
    const links = [...[...m.hs].map(([k, b]) => { const [h, s] = k.split('\u0001'); return {source:'h:' + h, target:'s:' + s, value:b, lineStyle:{color:svcCol(s)}}; }),
                   ...[...m.sp].map(([k, b]) => { const [s, r] = k.split('\u0001'); return {source:'s:' + s, target:'r:' + r, value:b, lineStyle:{color:svcCol(s)}}; })];
    chart.setOption({animation:true, tooltip:{...tipBase(), formatter:p => p.dataType === 'edge' ? `${esc(names.get(p.data.source))} → ${esc(names.get(p.data.target))}<br>${fmtB(p.data.value)}` : tipNode(names.get(p.name), p.value)},
      series:[{type:'sankey', left:150, right:170, top:8, bottom:8, nodeWidth:12, nodeGap:10, layoutIterations:0, draggable:false, data, links,
        label:{color:C.ink, fontFamily:'Manrope', fontSize:12}, lineStyle:{curveness:.5, opacity:.36}, emphasis:{focus:'adjacency', lineStyle:{opacity:.6}}}]});
    chart.on('click', p => { if (p.dataType === 'node') pick(p.name); });
  };
  const matrixHtml = m => {
    const max = Math.max(1, ...m.hp.values()), rowT = k => m.peerKeys.reduce((a, r) => a + (m.hp.get(k + '\u0001' + r) || 0), 0), colT = r => m.hostKeys.reduce((a, k) => a + (m.hp.get(k + '\u0001' + r) || 0), 0);
    const all = m.hostKeys.reduce((a, k) => a + rowT(k), 0);
    return `<div class="cvmx" style="grid-template-columns:minmax(120px,170px) repeat(${m.peerKeys.length}, minmax(64px,1fr)) 84px"><div></div>${m.peerKeys.map(r => `<div class="h" title="${esc(m.peerLabel(r))}">${esc(m.peerLabel(r))}</div>`).join('')}<div class="h r">${T('in all')}</div>`
      + m.hostKeys.map(k => `<div class="rh" title="${esc(k)}">${esc(m.hostLabel(k))}${m.hn.get(k) ? `<span class="mono">${esc(k)}</span>` : ''}</div>` + m.peerKeys.map(r => { const b = m.hp.get(k + '\u0001' + r) || 0;
        return b ? `<button type="button" class="c" data-mh="${esc(k)}" data-mr="${esc(r)}" style="background:${hexA('#2F7BFF', .1 + .85 * Math.sqrt(b / max))}" title="${esc(m.hostLabel(k))} ↔ ${esc(m.peerLabel(r))}: ${fmtB(b)}">${fmtB(b)}</button>` : '<div class="c z">·</div>'; }).join('')
        + `<div class="t">${fmtB(rowT(k))}</div>`).join('')
      + `<div></div>${m.peerKeys.map(r => `<div class="t c2">${fmtB(colT(r))}</div>`).join('')}<div class="t c2 all">${fmtB(all)}</div></div>`;
  };
  (async () => {
    try { d = await api('conversations', {right, limit:200}); } catch (e) { done('cvGraph', errBox(e)); ['cvSeries', 'cvNew', 'cvTable'].forEach(id => done(id, '')); return; }
    if (seq !== renderSeq) return;
    const t = d.total, all = t.bytes, big = d.pairs[0];
    const kc = (ic, k, val, sub, warn) => `<section class="glass panel kcard s3${warn ? ' cvwarn' : ''}" style="grid-template-columns:auto 1fr"><span class="ico">${icon(ICO[ic] || ic, 22)}</span><span class="k">${k}</span><span class="v">${val}</span><span class="nat" style="grid-column:2">${sub}</span></section>`;
    const nd = d.new_days ? Math.round(d.new_days) : 0;
    fill('cvKpi', kc('conv', T('Conversations'), `${t.pairs.toLocaleString(LOC)} ${usageDelta(t.pairs, t.prev_pairs, true)}`, t.prev_pairs != null ? T('pairs · against the period before') : T('pairs · no period before to compare with'))
      + kc('pie', T('The biggest pair'), big && all ? Math.round(100 * tot(big) / all) + '%' : '—', big ? `${esc(big.name || big.int_ip)} ↔ ${esc(convOwner(big) || big.ext_ip)}` : T('No traffic under this filter'))
      + kc('pulse', T('New conversations'), t.new_owners == null ? '—' : t.new_owners.toLocaleString(LOC), t.new_owners == null ? T('needs the history of a few days before the period')
          : T('hosts that talked to an owner for the first time in {n} days · {b}', {n:nd, b:fmtB(t.new_bytes)}), t.new_owners > 0)
      + (internal ? kc('users', T('Between inside hosts'), t.pairs.toLocaleString(LOC), T('client → server pairs'))
          : kc('globe', T('Countries outside'), t.countries.toLocaleString(LOC), t.top_countries.length ? T('the most: {list}', {list:t.top_countries.join(', ')}) : '—')));
    fill('cvSub', right === 'owner' ? T('our hosts → services → who owns the addresses outside · the {n} busiest of each, the rest together', {n:8})
      : right === 'country' ? T('our hosts → services → countries · the {n} busiest of each, the rest together', {n:8})
      : internal ? T('clients → services → servers · the {n} busiest of each, the rest together', {n:8}) : T('our hosts → services → outside addresses · the {n} busiest of each, the rest together', {n:8}));
    drawGraph();
    document.getElementById('cvSec')._reload = () => { if (chart) chart.resize(); };
    // the biggest pairs over time
    const sel = document.getElementById('cvSeries');
    if (sel) {
      sel.classList.remove('loading');
      const keys = Object.entries(d.series.keys);
      if (!keys.length) sel.innerHTML = `<div class="empty">${T('No traffic under this filter')}</div>`;
      else {
        const step = d.series.step, t0 = Math.floor(d.from / step) * step, ts = []; for (let x = t0; x < d.to; x += step) ts.push(x);
        const by = new Map(keys.map(([h]) => [h, new Map()])); for (const [x, h, b] of d.series.rows) if (by.has(h)) by.get(h).set(x, b);
        const info = new Map(d.pairs.map(r => [r.int_ip + '|' + r.ext_ip, r])), cols = [C.up, '#2F7BFF', '#FF4FA0', C.down, '#8B5CFF'];
        const twice = new Set(), seen = new Set(); keys.forEach(([, pk]) => { const r = info.get(pk) || {}, o = (r.name || r.int_ip) + '|' + convOwner(r); if (seen.has(o)) twice.add(o); seen.add(o); });
        const lab = pk => { const r = info.get(pk) || {}; const [a, b] = pk.split('|'), o = convOwner(r); return `${r.name || a} ↔ ${o ? o + (twice.has((r.name || r.int_ip) + '|' + o) ? ' ' + b : '') : b}`; };
        const c2 = zoomable(mkChart(sel));
        c2.setOption({animation:false, grid:{left:14, right:10, top:12, bottom:4, containLabel:true}, tooltip:{...tipBase(), trigger:'axis', valueFormatter:v => fmtR(v)},
          xAxis:axisX(ts), yAxis:axisY(v => fmtR(v)), toolbox:{show:false},
          series:keys.map(([h, pk], i) => { const r = info.get(pk) || {}, col = r.new ? '#FFC34D' : cols[i % cols.length];
            return {name:lab(pk), type:'line', smooth:.25, showSymbol:false, lineStyle:{width:2, color:col, type:r.new ? 'dashed' : 'solid'}, itemStyle:{color:col},
              data:ts.map(x => [x * 1000, (by.get(h).get(x) || 0) * 8 / step])}; })});
        fill('cvSerLeg', keys.map(([h, pk], i) => { const r = info.get(pk) || {}; return `<button type="button" class="link" data-pair="${esc(pk)}"><i style="background:${r.new ? '#FFC34D' : cols[i % cols.length]}"></i>${esc(lab(pk))}${r.new ? ` <span class="pill warn">${T('new')}</span>` : ''}</button>`; }).join(''));
        document.querySelectorAll('#cvSerLeg [data-pair]').forEach(b => b.onclick = () => { const [a, z] = b.dataset.pair.split('|'); convPair({int_ip:a, ext_ip:z}); });
      }
    }
    // the new ones
    fill('cvNewSub', d.new_days ? T('hosts that talked to an owner they had not talked to in the {n} days before · the biggest', {n:nd}) : T('needs the history of a few days before the period'));
    const nl = d.new.slice(0, 7);
    done('cvNew', !d.new_days ? `<div class="empty">${T('FlowSphera has collected data only since {date}: new conversations show once there are a few days before the period.', {date:d.since ? dmy(d.since) : '—'})}</div>`
      : !nl.length ? `<div class="empty">${T('Nobody started talking to someone new — every conversation of the period was there in the days before.')}</div>`
      : `<div class="cvnew">${nl.map((r, i) => `<button type="button" class="cvn" data-i="${i}"><span class="a">${esc(r.name || r.int_ip)} → ${esc(r.ext_ip)}</span><span class="b mono">${fmtB(tot(r))}</span>
          <span class="c">${[convOwner(r), r.country, dv(r.service) !== convOwner(r) && dv(r.service)].filter(Boolean).map(esc).join(' · ')} · ${T('first at {t}', {t:(Date.now() / 1000 - r.first > 86400 ? dmy(r.first) + ' ' : '') + hhmm(r.first)})}${r.up > 3 * r.dn && r.up > 1e6 ? ` · ${T('↑ mostly sent')}` : ''}</span><span class="pill warn">${T('new')}</span></button>`).join('')}
        ${t.new_pairs > nl.length ? `<button type="button" class="link cvmore" id="cvAllNew">${T('all {n} new pairs → in the table', {n:t.new_pairs.toLocaleString(LOC)})}</button>` : ''}</div>`);
    document.querySelectorAll('#cvNew [data-i]').forEach(b => b.onclick = () => convPair(nl[+b.dataset.i]));
    const an = document.getElementById('cvAllNew'); if (an) an.onclick = () => { state.convOnly = 'new'; setPressed('cvOnly', 'new'); table(); document.getElementById('cvTable').scrollIntoView({behavior:'smooth', block:'start'}); };
    // all of them
    let showAll = false;
    const rowsNow = () => { const q = (document.getElementById('cvQ') || {}).value || '', ql = q.trim().toLowerCase();
      const src = (state.convOnly || 'all') === 'new' ? d.new : d.pairs;
      return !ql ? src : src.filter(r => [r.int_ip, r.name, r.ext_ip, r.ext_name, r.owner, r.service, dv(r.service), r.country, ccName(r.country), r.asn ? 'as' + r.asn : ''].some(x => String(x || '').toLowerCase().includes(ql))); };
    const change = r => { if (r.prev == null) return '<span class="nat">—</span>'; if (!r.prev) return `<span class="nat">${T('quiet before')}</span>`; const c = Math.round(100 * (tot(r) - r.prev) / r.prev);
      return `<span style="color:${Math.abs(c) < 5 ? 'var(--ink2)' : c > 0 ? 'var(--up)' : 'var(--down)'}">${c > 999 ? '×' + Math.round(tot(r) / r.prev).toLocaleString(LOC) : (c > 0 ? '+' : '') + c + '%'}</span>`; };
    const when = x => (Date.now() / 1000 - x > 86400 ? dmy(x) + ' ' : '') + hhmm(x);
    const table = () => {
      const rows = rowsNow(), shown = showAll ? rows : rows.slice(0, 25), cap = (state.convOnly || 'all') === 'new' ? t.new_pairs : t.pairs;
      fill('cvAllSub', T('{n} of {all} pairs · the biggest first · click a row to filter every page by the pair', {n:rows.length.toLocaleString(LOC), all:(cap || 0).toLocaleString(LOC)}));
      done('cvTable', !rows.length ? `<div class="empty">${T('No conversations match')}</div>` : `<div class="tw"><table class="compact cvt"><thead><tr><th>${internal ? T('Client') : T('Our host')}</th><th>${internal ? T('Server') : T('Outside')}</th><th>${T('Service')}</th>${internal ? '' : `<th>${T('Country')}</th>`}
        <th class="num">↓ ${T('received')}</th><th class="num">↑ ${T('sent')}</th><th class="num">${T('Flows')}</th><th>${T('First in the period')}</th><th>${T('Last hour')}</th><th class="num">${T('col::Change')}</th></tr></thead><tbody>${shown.map((r, i) => `<tr class="click${r.new ? ' cvnewrow' : ''}" data-r="${i}" title="${T('Filter every page by this conversation')}">
        <td>${hostCell(r.int_ip, r.name)}</td><td><span class="mono">${esc(r.ext_ip)}</span>${convOwner(r) ? ` <span class="nat">${esc(convOwner(r))}</span>` : ''}${r.new ? ` <span class="pill warn">${T('new')}</span>` : ''}</td><td>${svcBadge(r.service)}</td>${internal ? '' : `<td>${esc(r.country || '—')}</td>`}
        <td class="num mono">${fmtB(r.dn)}</td><td class="num mono">${fmtB(r.up)}</td><td class="num mono">${fmtN(r.fl)}</td><td>${when(r.first)}</td><td>${when(r.last)}</td><td class="num mono">${change(r)}</td></tr>`).join('')}</tbody></table></div>
        ${rows.length > shown.length ? `<button type="button" class="btn cvmore" id="cvShowAll">${T('Show all {n}', {n:rows.length.toLocaleString(LOC)})}</button>` : ''}
        ${cap > rows.length && !document.getElementById('cvQ').value ? `<p class="note">${T('The {n} biggest are listed: narrow the period or the filters to see the rest.', {n:rows.length})}</p>` : ''}`);
      document.querySelectorAll('#cvTable tr[data-r]').forEach(tr => tr.onclick = () => convPair(shown[+tr.dataset.r]));
      const sa = document.getElementById('cvShowAll'); if (sa) sa.onclick = () => { showAll = true; table(); };
    };
    wireSeg('cvOnly', k => { state.convOnly = k; setPressed('cvOnly', k); showAll = false; table(); });
    const qb = document.getElementById('cvQ'); if (qb) qb.oninput = () => { showAll = false; table(); };
    document.getElementById('cvCsv').onclick = e => { e.preventDefault(); const q = s => `"${String(s ?? '').replace(/"/g, '""')}"`;
      const lines = [['inside', 'inside_name', 'outside', 'owner', 'asn', 'service', 'country', 'received_bytes', 'sent_bytes', 'flows', 'first', 'last', 'bytes_period_before', 'new'].join(',')]
        .concat(rowsNow().map(r => [r.int_ip, r.name, r.ext_ip, r.owner, r.asn || '', r.service, r.country, r.dn, r.up, r.fl, new Date(r.first * 1000).toISOString(), new Date(r.last * 1000).toISOString(), r.prev ?? '', r.new ? 1 : 0].map(q).join(',')));
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], {type:'text/csv'})); a.download = `flowsphera-conversations-${new Date(d.to * 1000).toISOString().slice(0, 10)}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };
    table();
  })();
}

const VIEWS = {overview:vOverview, boards:vBoards, sites:vSites, flows:vFlows, conversations:vConversations, paths:vPaths, network:vNetwork, capacity:vCapacity, usage:vUsage, qos:vQos, talkers:vTalkers, apps:vApps, applications:vApplications, ports:vPorts, geo:vGeo, threats:vThreats, events:vEvents, settings:vSettings};
function renderShell(){
  document.getElementById('nav').innerHTML = NAV.filter(n => (n[3] !== 'admin' || isAdmin()) && (n[3] !== 'apps' || (META && META.apps)) && (n[3] !== 'sites' || (META && (META.sites || []).length))).map(([k, l, d]) => `<button data-view="${k}" ${state.view === k || (k === 'threats' && state.view === 'events') || (k === 'overview' && state.view === 'boards') ? 'aria-current="page"' : ''}>${icon(d)}${l}</button>`).join('');
  document.querySelectorAll('#nav button').forEach(b => b.onclick = () => { state.view = b.dataset.view; state.sel = null; state.openFlow = null; render(); });
  // on narrow screens the menu is a scrolling row: keep the current page in sight
  const cur = document.querySelector('#nav [aria-current="page"]'), navEl = document.getElementById('nav');
  if (cur && navEl.scrollWidth > navEl.clientWidth) navEl.scrollLeft += cur.getBoundingClientRect().left - navEl.getBoundingClientRect().left - (navEl.clientWidth - cur.offsetWidth) / 2;
  document.getElementById('chips').innerHTML = (isCustom() ? `<span class="fchip period"><span class="k">${T('period')}:</span><button class="lnk" id="periodEdit" title="${T('Change the period')}">${esc(rangeLabel())}</button><button aria-label="${T('Back to')} ${esc(presetLabel(state.prevRange))}" title="${T('Back to')}: ${esc(presetLabel(state.prevRange))}" id="periodX">×</button></span>` : '') + state.filters.map((f, i) => `<span class="fchip ${f.neg ? 'neg' : ''}" title="${esc(chipKey(f) + (f.neg ? ' ≠ ' : ': ') + f.v)}"><span class="k">${f.neg ? '-' : ''}${f.k}:</span>${esc(f.k === 'device' ? devName(f.v) : (f.k === 'in_if' || f.k === 'out_if' || f.k === 'iface') && /^\d+$/.test(f.v) ? (ifLabel(pathDevice(), +f.v) === String(f.v) ? 'if ' + f.v : ifLabel(pathDevice(), +f.v)) : f.v)}<button class="flip" aria-label="${f.neg ? T('Show only this instead') : T('Leave this out instead')}" title="${f.neg ? T('Show only this instead') : T('Leave this out instead')}" data-n="${i}">${f.neg ? '=' : '≠'}</button><button aria-label="${T('Remove filter')}" data-i="${i}">×</button></span>`).join('')
    + (state.filters.length ? `<button class="lnk" id="clearF">${T('Clear all')}</button>` : '');
  document.querySelectorAll('#chips button[data-i]').forEach(b => b.onclick = () => { state.filters.splice(+b.dataset.i, 1); render(); });
  // (2.12.6, forum #112) ≠ turns a filter into its exclusion (a big item clicked into a filter, then left out to see the
  // rest); = turns it back. Another positive filter of the key stays (add): flipping one must not drop the others
  document.querySelectorAll('#chips button[data-n]').forEach(b => b.onclick = () => { const f = state.filters[+b.dataset.n]; if (!f) return;
    state.filters.splice(+b.dataset.n, 1); putFilter({k:f.k, v:f.v, neg:!f.neg}, true); state.sel = null; render(); });
  const cf = document.getElementById('clearF'); if (cf) cf.onclick = () => { state.filters = []; render(); };
  const px = document.getElementById('periodX'); if (px) px.onclick = () => { state.range = state.prevRange || '24h'; render(); };
  const pe = document.getElementById('periodEdit'); if (pe) pe.onclick = openPeriod;
  // (2.13.0) sites first, each with its devices under it (a site = the filter site:, the records of its edge devices);
  // devices in no site after them
  const ds = document.getElementById('devSel'), dfs = state.filters.filter(f => (f.k === 'device' || f.k === 'site') && !f.neg);
  const devOpt = d => `<option value="${esc(d.ip)}">${esc(d.name)}${d.vendor ? ' · ' + esc(d.vendor) : ''}</option>`;
  const sites = (META.sites || []).filter(x => !x.default || x.devices.length), inSite = new Set(sites.flatMap(x => x.devices));
  ds.innerHTML = `<option value="">${T('All devices ({n})', {n: META.devices.length})}</option>` + (dfs.length > 1 ? `<option value="*" disabled>${T('{n} devices', {n: dfs.length})}</option>` : '')
    + sites.map(x => `<optgroup label="${esc(x.name)}"><option value="site:${esc(x.name)}">${esc(T('Whole site {name} ({n})', {name:x.name, n:x.devices.length}))}</option>${META.devices.filter(d => x.devices.includes(d.ip)).map(devOpt).join('')}</optgroup>`).join('')
    + (sites.length ? `<optgroup label="${esc(T('Not in a site'))}">${META.devices.filter(d => !inSite.has(d.ip)).map(devOpt).join('')}</optgroup>` : META.devices.map(devOpt).join(''));
  ds.value = dfs.length > 1 ? '*' : dfs.length ? (dfs[0].k === 'site' ? 'site:' + dfs[0].v : dfs[0].v) : '';
  editionBadge();
  const fv = document.getElementById('ftVer'); if (fv && META.version) fv.textContent = 'FlowSphera ' + verText(META.version, META.build);
  const rs = document.getElementById('rangeSel');
  rs.querySelectorAll('option[data-x]').forEach(o => o.remove());
  if (isCustom()) rs.insertAdjacentHTML('beforeend', `<option data-x value="custom">${esc(rangeLabel())}</option>`);
  rs.insertAdjacentHTML('beforeend', `<option data-x value="pick">${T('Custom period…')}</option>`);
  rs.value = state.range;
  document.getElementById('trafSel').value = state.traffic;
}
function saveUrl(){ const p = new URLSearchParams({v:state.view, r:state.range}); if (state.view === 'settings') p.set('tab', state.setTab || 'general'); if (isCustom()) { p.set('from', state.from); p.set('to', state.to); } if (state.traffic !== 'internet') p.set('t', state.traffic); if (state.filters.length) p.set('f', JSON.stringify(state.filters)); if (state.view === 'talkers' && state.talkersBy === 'net') p.set('by', 'net'); if (state.view === 'overview' && ovSlots().join() !== OV_DEFAULT.join()) p.set('ov', ovSlots().join()); if (state.view === 'boards' && state.board) p.set('b', state.board); kioskParams(p); history.replaceState(null, '', '#' + p); }
function loadUrl(){ try { const p = new URLSearchParams(location.hash.slice(1)); if (p.get('v') === 'devices' || p.get('v') === 'users') { state.view = 'settings'; state.setTab = p.get('v'); } else if (p.get('v') && VIEWS[p.get('v')]) state.view = p.get('v'); if (p.get('tab')) state.setTab = p.get('tab'); if (p.get('r') === 'custom') { const a = +p.get('from'), b = +p.get('to'); if (a > 0 && b - a >= 60) Object.assign(state, {range:'custom', from:a, to:b}); } else if (p.get('r')) state.range = p.get('r'); if (['internet', 'internal', 'all'].includes(p.get('t'))) state.traffic = p.get('t'); if (p.get('by') === 'net') state.talkersBy = 'net'; if (p.get('ov')) state.ovPanels = p.get('ov').split(','); if (p.get('b')) state.board = p.get('b').replace(/[^\w-]/g, '').slice(0, 16); if (p.get('f')) { state.filters = []; JSON.parse(p.get('f')).forEach(putFilter); } } catch (e) {} }
// (1.8.4) unsaved changes: a settings form sets state.dirty; leaving it (another page, tab, filter …) asks first
const SHOWN_KEYS = ['view', 'setTab', 'filters', 'range', 'from', 'to', 'traffic', 'prevRange'];
let SHOWN = null;
function dirtyGuard(collect){ let snap = null; const now = () => { try { return JSON.stringify(collect()); } catch (e) { return null; } };
  state.dirty = () => snap !== null && now() !== null && now() !== snap;
  return () => { snap = now(); }; }
window.addEventListener('beforeunload', e => { if (state.dirty && state.dirty()) { e.preventDefault(); e.returnValue = ''; } });
// (2.9.1) kiosk mode for a wall screen (forum #55, a NOC that starts every screen by itself after a reboot): a link with
// kiosk=1 hides the menu, the top bar and the filters; max=<panel> opens that panel over the whole window (the browser's
// own full screen needs a click: start the browser in its kiosk mode, e.g. chromium --kiosk); spin=0 stops the 3D
// globe turning. The data refreshes as on a normal page; the 7-day session slides while the screen is on.
const KIOSK = (() => { try { const p = new URLSearchParams(location.hash.slice(1)); return {on:p.get('kiosk') === '1', max:(p.get('max') || '').replace(/[^\w-]/g, ''), still:p.get('spin') === '0'}; } catch (e) { return {}; } })();
if (KIOSK.on) document.documentElement.classList.add('kiosk');
function kioskParams(p){ if (KIOSK.on) p.set('kiosk', '1'); if (KIOSK.max) p.set('max', KIOSK.max); if (KIOSK.still) p.set('spin', '0'); }
function kioskMax(){
  if (!KIOSK.max) return;
  const el = document.getElementById(KIOSK.max), sec = el && el.closest('section');
  if (sec && !sec.classList.contains('is-max')) { sec.classList.add('is-max', 'kiosk-max'); maxMark(); if (sec._reload) sec._reload(); }
}
// the link a full-screen panel offers: this page, period, traffic and filters + kiosk=1 + max=<the panel>
function kioskLink(sec){
  const id = sec.id || (sec.querySelector('[id]') || {}).id; if (!id) return '';
  const p = new URLSearchParams(location.hash.slice(1)); ['kiosk', 'max', 'spin'].forEach(k => p.delete(k));
  p.set('kiosk', '1'); p.set('max', id);
  return location.origin + location.pathname + '#' + p;
}
function render(){ if (state.view === 'devices' || state.view === 'users') { state.setTab = state.view; state.view = 'settings'; }
  if (state.dirty && SHOWN && state.dirty()) {
    if (!confirm(T('Leave without saving? The changes on this page are lost.'))) { SHOWN_KEYS.forEach(k => { state[k] = SHOWN[k]; }); renderShell(); saveUrl(); return; } }
  state.dirty = null; SHOWN = Object.fromEntries(SHOWN_KEYS.map(k => [k, Array.isArray(state[k]) ? state[k].slice() : state[k]]));
  renderSeq++;
  PAGE_ID = Math.random().toString(36).slice(2, 12);     // a new view: the server cancels what the old one still runs
  waitReset();
  PAGE_AC.abort(); PAGE_AC = new AbortController();       // and the browser stops waiting for it
  for (const [k, v] of API_SHARED) if (!v.done) API_SHARED.delete(k);     // nor is a cancelled answer shared with it
  const vw = document.getElementById('view'); vw.style.visibility = ''; vw.style.minHeight = ''; vw.classList.remove('quiet');     // (2.12.1) a quiet reload cut short
  cleanup(); renderShell(); renderUser(); saveUrl(); VIEWS[state.view](); kioskMax(); autoRefresh(); }

// (2.12.1, GitHub #16) every data page reloads by itself like the Overview: each minute for periods up to 24 hours,
// every 5 minutes for 7 and 30 days, never a custom period or a hidden tab. Quietly: the page is drawn again under the
// old picture, which stays on screen (ids taken off, charts still drawn) until the new one has no panel left waiting
// (at most 20 s), then the old one and its charts and timers go; the scroll stays. A tick is skipped while someone is
// busy on the page: typing, a dialog or host card open, a panel full screen (not a kiosk), a dragged zoom, text selected.
// Pages with their own refresh (Overview, Events) and the long-period ones (Usage, Capacity, Settings) are not in it;
// pages with a live or animated map (Flows, Through device, Path analysis, Geolocation) reload their parts in place
// (pageEvery): drawing them again would restart the map, its particles and the Live connections list.
const SOFT_VIEWS = new Set(['sites', 'conversations', 'qos', 'talkers', 'apps', 'applications', 'ports']);
let SOFT_BUSY = false, MOUSE_DOWN = false;
// (2.12.2) a press counts only while the browser says a button is held: it does not always tell the release (a right-click
// menu, the scrollbar, a release outside the window) — any move without a button, leaving the window or 15 s end it
addEventListener('mousedown', () => { MOUSE_DOWN = Date.now(); }, true);
['mouseup', 'pointerup', 'pointercancel', 'dragend', 'contextmenu'].forEach(k => addEventListener(k, () => { MOUSE_DOWN = false; }, true));
addEventListener('blur', e => { if (e.target === window) MOUSE_DOWN = false; });     // the window, not a field inside it
addEventListener('mousemove', e => { if (MOUSE_DOWN && !e.buttons) MOUSE_DOWN = false; }, true);
function autoRefresh(){ if (SOFT_VIEWS.has(state.view) && !isCustom()) softEvery(periodMs(), softRender); }
// (2.12.2) 'hard' = a dialog, a host card, the period picker, typing, a full-screen panel, unsaved changes, a reload
// under way: the page waits as long as it lasts; 'soft' = a held button, selected text, an open fold: at most 1 minute
function softBusy(){
  const v = document.getElementById('view'), a = document.activeElement, sel = getSelection && getSelection();
  if (SOFT_BUSY || state.dirty || document.getElementById('drawerRoot').childElementCount > 0 || document.getElementById('periodPop')
    || (a && v.contains(a) && a.matches('input, select, textarea, [contenteditable]')) || (!KIOSK.max && v.querySelector('.is-max'))) return 'hard';
  if ((MOUSE_DOWN && Date.now() - MOUSE_DOWN < 15000) || (sel && !sel.isCollapsed && v.contains(sel.anchorNode)) || v.querySelector('details[open], .alert.open')) return 'soft';
  return '';
}
function softRender(){
  const view = document.getElementById('view'), host = view.parentElement;
  const old = rootScope.splice(0);                     // the old page's charts and timers live until the swap
  const scrolls = [...view.querySelectorAll('[id]')].filter(e => e.scrollTop > 0 || e.scrollLeft > 0).map(e => [e.id, e.scrollTop, e.scrollLeft]);
  if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
  const ghost = document.createElement('div'), h = view.offsetHeight;
  ghost.className = 'soft-ghost'; ghost.setAttribute('aria-hidden', 'true');
  ghost.style.cssText = `position:absolute;left:${view.offsetLeft}px;top:${view.offsetTop}px;width:${view.offsetWidth}px;pointer-events:none`;
  while (view.firstChild) ghost.appendChild(view.firstChild);
  ghost.querySelectorAll('[id]').forEach(e => e.removeAttribute('id'));
  host.appendChild(ghost);
  view.style.minHeight = h + 'px'; view.style.visibility = 'hidden';
  SOFT_BUSY = true;
  renderSeq++; PAGE_ID = Math.random().toString(36).slice(2, 12); waitReset();
  PAGE_AC.abort(); PAGE_AC = new AbortController();
  for (const [k, v] of API_SHARED) if (!v.done) API_SHARED.delete(k);
  const seq = renderSeq, t0 = Date.now();
  view.classList.add('quiet');
  try { VIEWS[state.view](); kioskMax(); autoRefresh(); } catch (e) { console.error(e); }
  const done = () => {
    ghost.remove(); runScope(old);
    view.style.visibility = ''; view.style.minHeight = '';
    for (const [id, st, sl] of scrolls) { const e = document.getElementById(id); if (e) { e.scrollTop = st; e.scrollLeft = sl; } }
    SOFT_BUSY = false;
  };
  const check = () => {
    if (seq !== renderSeq) { ghost.remove(); runScope(old); SOFT_BUSY = false; return; }     // a real render came first (it showed the view)
    if (!view.querySelector('.loading') || Date.now() - t0 > 20000) done(); else setTimeout(check, 200);
  };
  setTimeout(check, 200);
}

document.getElementById('devSel').onchange = e => { const v = e.target.value; state.filters = state.filters.filter(f => f.k !== 'device' && f.k !== 'site');
  if (v.startsWith('site:')) putFilter({k:'site', v:v.slice(5), neg:false}); else if (v) putFilter({k:'device', v, neg:false}); render(); };
// (2.13.0) many devices (an MSP: sites of clients, dozens of devices): the list opens as a panel with a search box —
// a site, a device by name, address or vendor; arrows, Enter, Esc. Up to PICK_MIN devices the plain list stays.
const PICK_MIN = 12;
function devPicker(){
  const sel = document.getElementById('devSel'), lbl = document.getElementById('devLbl'), r = lbl.getBoundingClientRect();
  document.querySelectorAll('.devpick').forEach(x => x.remove());
  const items = [...sel.querySelectorAll('option')].filter(o => !o.disabled).map(o => ({v:o.value, t:o.textContent, g:o.parentNode.tagName === 'OPTGROUP' ? o.parentNode.label : '', site:o.value.startsWith('site:')}));
  const m = document.createElement('div'); m.className = 'devpick glass'; m.setAttribute('role', 'dialog'); m.setAttribute('aria-label', T('Device'));
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - 380)) + 'px'; m.style.top = (r.bottom + 6) + 'px';
  m.innerHTML = `<input type="search" placeholder="${T('Find a site or device: name, address, vendor')}" autocomplete="off" aria-label="${T('Find a site or device: name, address, vendor')}"><div class="dplist" role="listbox"></div>`;
  document.body.appendChild(m);
  const inp = m.querySelector('input'), list = m.querySelector('.dplist'); let shown = [], at = 0;
  const draw = () => { const w = inp.value.trim().toLowerCase();
    shown = items.filter(x => !w || `${x.t} ${x.v} ${x.g}`.toLowerCase().includes(w));
    at = Math.min(at, Math.max(0, shown.length - 1)); let g = null;
    list.innerHTML = shown.map((x, i) => { const head = x.g !== g && x.g ? `<p class="nat">${esc(x.g)}</p>` : ''; g = x.g;
      return `${head}<button type="button" role="option" data-i="${i}" aria-selected="${i === at}" class="${x.site ? 'site' : ''}${x.v === sel.value ? ' cur' : ''}">${x.site ? icon(SITE_ICON, 13) : ''}<span>${esc(x.t)}</span>${x.v && !x.site ? `<small class="mono">${esc(x.v)}</small>` : ''}</button>`; }).join('')
      || `<div class="empty">${T('Nothing found')}</div>`;
    list.querySelectorAll('[data-i]').forEach(b => b.onclick = () => pick(+b.dataset.i)); };
  const close = () => { m.remove(); document.removeEventListener('mousedown', out, true); };
  const pick = i => { const x = shown[i]; close(); if (!x) return; sel.value = x.v; sel.dispatchEvent(new Event('change')); };
  const out = e => { if (!m.contains(e.target) && !lbl.contains(e.target)) close(); };
  inp.oninput = () => { at = 0; draw(); };
  inp.onkeydown = e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at = Math.max(0, Math.min(shown.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))); draw();
      const b = list.querySelector(`[data-i="${at}"]`); if (b) b.scrollIntoView({block:'nearest'}); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(at); } else if (e.key === 'Escape') { close(); sel.focus(); } };
  document.addEventListener('mousedown', out, true);
  draw(); inp.focus();
}
document.getElementById('devSel').addEventListener('mousedown', e => { if ((META.devices || []).length <= PICK_MIN) return; e.preventDefault(); devPicker(); });
document.getElementById('devSel').addEventListener('keydown', e => { if ((META.devices || []).length <= PICK_MIN || !['Enter', ' ', 'ArrowDown'].includes(e.key)) return; e.preventDefault(); devPicker(); });
document.getElementById('rangeSel').onchange = e => { const v = e.target.value; if (v === 'pick') { e.target.value = state.range; openPeriod(); return; } if (v !== 'custom') { state.range = v; render(); } };
const presetLabel = r => ({'15m':T('Last 15 minutes'), '1h':T('Last hour'), '6h':T('Last 6 hours'), '24h':T('Last 24 hours'), '7d':T('Last 7 days'), '30d':T('Last 30 days')})[r] || r;
// the custom period dialog: from / to to the minute, within the 30 days of detailed data
function openPeriod(){
  closePeriod();
  const now = Math.floor(Date.now() / 1000), t1 = isCustom() ? state.to : now, t0 = isCustom() ? state.from : now - rangeSecs();
  const loc = t => { const d = new Date(t * 1000 - new Date(t * 1000).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
  const keep = (META.edition || {}).view_days || (META.edition || {}).retention_days || 30, min = loc(now - keep * 86400), max = loc(now + 60);
  const el = document.createElement('div'); el.className = 'glass period-pop'; el.id = 'periodPop'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', T('Custom period'));
  el.innerHTML = `<h3>${T('Custom period')}</h3>
    <label>${T('From')}<input type="datetime-local" id="pFrom" step="60" min="${min}" max="${max}" value="${loc(t0)}"></label>
    <label>${T('To')}<input type="datetime-local" id="pTo" step="60" min="${min}" max="${max}" value="${loc(t1)}"></label>
    <div class="quick">${[[15, T('15 min')], [60, T('1 hour')], [240, T('4 hours')]].map(([m, l]) => `<button class="btn" data-m="${m}" title="${T('this long, ending at «To»')}">${l}</button>`).join('')}</div>
    <p class="note" id="pErr" role="alert"></p>
    <p class="note">${T('Detailed data is kept for {keep} days. Tip: drag across any traffic chart to zoom in.', {keep})}</p>
    <div class="acts"><button class="btn" id="pCancel">${T('Cancel')}</button><button class="btn primary" id="pApply">${T('Show')}</button></div>`;
  document.body.appendChild(el);
  const r = document.getElementById('rangeLbl').getBoundingClientRect();
  el.style.top = (r.bottom + 8) + 'px'; el.style.left = Math.max(8, Math.min(r.left, innerWidth - el.offsetWidth - 8)) + 'px';
  const val = id => { const v = document.getElementById(id).value; return v ? Math.floor(new Date(v).getTime() / 1000) : NaN; };
  el.querySelectorAll('[data-m]').forEach(b => b.onclick = () => { const e1 = val('pTo'); if (!isNaN(e1)) document.getElementById('pFrom').value = loc(e1 - b.dataset.m * 60); });
  document.getElementById('pCancel').onclick = closePeriod;
  document.getElementById('pApply').onclick = () => {
    const a = val('pFrom'), b = val('pTo'), err = document.getElementById('pErr');
    if (isNaN(a) || isNaN(b)) { err.textContent = T('Enter both dates.'); return; }
    if (b - a < 60) { err.textContent = T('«To» must be at least a minute after «From».'); return; }
    if (b - a > (keep + 1) * 86400) { err.textContent = T('The period can be at most {days} days long.', {days: keep + 1}); return; }
    closePeriod(); setPeriod(a, Math.min(b, now + 60));
  };
  el.addEventListener('keydown', e => { if (e.key === 'Escape') closePeriod(); if (e.key === 'Enter') document.getElementById('pApply').click(); });
  setTimeout(() => document.addEventListener('mousedown', periodOutside), 0);
  document.getElementById('pFrom').focus();
}
function periodOutside(e){ const el = document.getElementById('periodPop'); if (el && !el.contains(e.target)) closePeriod(); }
function closePeriod(){ const el = document.getElementById('periodPop'); if (el) el.remove(); document.removeEventListener('mousedown', periodOutside); }
document.getElementById('trafSel').onchange = e => { state.traffic = e.target.value; state.sel = null; render(); };
// ===================== the search box: filters typed, with a guide (1.8.6) =====================
// Typed: key:value (-key:value leaves out), or a bare value whose kind is guessed (an address, a network, AS…, a
// country code, else a service). On focus a panel lists every filter with an example; while typing it suggests what
// the word can be (↑ ↓ to pick, Enter or Tab to take) and says what is wrong with a value before it is applied.
const q = document.getElementById('q');
const DSCP_NAME = n => Object.keys(DSCP_BY_NAME).find(k => DSCP_BY_NAME[k] === n && !['BE', 'DEFAULT'].includes(k)) || `DSCP ${n}`;
const DSCP_BY_NAME = {BE:0, DEFAULT:0, CS0:0, CS1:8, AF11:10, AF12:12, AF13:14, CS2:16, AF21:18, AF22:20, AF23:22, CS3:24, AF31:26, AF32:28, AF33:30, CS4:32, AF41:34, AF42:36, AF43:38, CS5:40, VA:44, EF:46, CS6:48, CS7:56};
const QHELP = () => [
  [T('Who'), [['ip', T('inside host or network'), '10.0.0.5 · 172.16.0.0/24'], ['net', T('named network'), (META.networks || []).slice(0, 2).map(n => netTyped(n.name)).join(' · ') || T('Office')], ['dst', T('outside address or network'), '8.8.8.8 · 203.0.113.0/24'],
    ['asn', T('network owner: AS number or name'), 'AS15169 · Google'], ['country', T('country: two letters'), 'US · UA'], ['city', T('city'), 'Kyiv'],
    ['user', T('user named by the firewall (Palo Alto User-ID)'), 'corp\\anna']]],
  [T('What'), [['service', T('service by address'), 'Telegram · YouTube'], ['l7', T('protocol by port'), 'HTTPS · DNS'], ['port', T('port of the server'), '443 · 3389'],
    ['proto', T('L4 protocol number'), T('6 = TCP · 17 = UDP · 1 = ICMP')], ['dscp', T('QoS class: name or number'), 'EF · AF41 · 46'],
    ['app', T('application named by the firewall (Palo Alto App-ID)'), 'ssl · ms-teams']]],
  [T('Where'), [['site', T('site: its devices together'), (META.sites || []).slice(0, 2).map(x => netTyped(x.name)).join(' · ') || T('Kyiv office')], ['device', T('device: name or address'), (META.devices && META.devices[0] || {}).name || 'fw-main'], ['iface', T('interface: name or number, in or out'), 'wan'],
    ['in_if', T('input interface number'), '5'], ['out_if', T('output interface number'), '1'], ['dir', T('direction: up · down · internal'), 'up']]]];
const QKEY_INFO = () => Object.fromEntries(QHELP().flatMap(([, rows]) => rows.map(r => [r[0], r])));
// (1.8.7) a named network as typed: spaces of its name as _ (a word of the box has none), any case
const netTyped = name => name.replace(/ /g, '_');
const netFind = v => { const w = v.toLowerCase(); return (META.networks || []).find(n => n.name.toLowerCase() === w || n.name.toLowerCase() === w.replace(/_/g, ' ')); };
const netNames = () => [...new Set((META.networks || []).map(n => n.name))];
// (2.13.0) a site as typed: like a named network, spaces as _, any case
const siteFind = v => { const w = String(v).toLowerCase(); return (META.sites || []).find(x => x.name.toLowerCase() === w || x.name.toLowerCase() === w.replace(/_/g, ' ')); };
const isPrivate = v => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][0-9a-f]{2}:)/i.test(v);
// an address or a network as typed -> {ok, v (normalised), net, msg}
function addrCheck(v){
  const [a, pre, more] = v.split('/');
  if (more !== undefined) return {ok:false, msg:T('Not an address or network: {v}', {v})};
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) {
    const o = a.split('.').map(Number); if (o.some(x => x > 255)) return {ok:false, msg:T('Not an address or network: {v}', {v})};
    if (pre === undefined) return {ok:true, v:a};
    if (!/^\d{1,2}$/.test(pre) || +pre > 32) return {ok:false, msg:T('A network mask is /0 … /32: {v}', {v})};
    const n = ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3], m = +pre ? (0xffffffff << (32 - pre)) >>> 0 : 0, b = (n & m) >>> 0;
    const net = [b >>> 24, (b >>> 16) & 255, (b >>> 8) & 255, b & 255].join('.') + '/' + pre;
    return {ok:true, v:net, net:true, size:2 ** (32 - pre)};
  }
  if (a.includes(':') && /^[0-9a-f:.]+$/i.test(a) && (a.match(/::/g) || []).length <= 1) {
    if (pre === undefined) return {ok:true, v:a.toLowerCase()};
    if (!/^\d{1,3}$/.test(pre) || +pre > 128) return {ok:false, msg:T('A network mask is /0 … /128: {v}', {v})};
    return {ok:true, v:a.toLowerCase() + '/' + pre, net:true};
  }
  return {ok:false, msg:T('Not an address or network: {v}', {v})};
}
const netOf = ip => { const c = addrCheck(ip + (ip.includes(':') ? '/64' : '/24')); return c.ok ? c.v : ''; };
// (1.18.0) a chip shows its filter as it is typed in the search (l7:STUN, -ip:10.0.0.5); this human name is its tooltip
const chipKey = f => (f.k === 'ip' || f.k === 'dst') && String(f.v).includes('/') ? (f.k === 'ip' ? T('network') : T('ext. network')) : FILTER_LABEL[f.k] || f.k;
// one typed word -> a filter, or an error to show
function qParse(t){
  const neg = t.startsWith('-'); if (neg) t = t.slice(1); const i = t.indexOf(':');
  const key = i > 0 ? t.slice(0, i).toLowerCase() : '';
  if (key && FILTER_KEYS.includes(key) && t.slice(i + 1)) { let v = t.slice(i + 1);
    if (key === 'device') { const d = (META.devices || []).find(x => x.ip === v || (x.name || '').toLowerCase() === v.toLowerCase()); if (d) v = d.ip; }   // by name too
    if (key === 'ip' || key === 'dst') { const c = addrCheck(v); if (!c.ok) return {err:c.msg}; v = c.v; }
    if (key === 'net' && !netFind(v) && v.includes('/')) { const c = addrCheck(v); if (!c.ok) return {err:c.msg}; return {f:{k:key, v:c.v, neg}}; }   // (2.6.0) a network nobody named
    if (key === 'site') { const st = siteFind(v); if (!st) return {err:(META.sites || []).length ? T('No site named {v}', {v}) : T('No sites yet: make them in Settings → Devices → Sites')}; v = st.name; }
    if (key === 'net') { const n = netFind(v); if (!n) return {err:(META.networks || []).length ? T('No network named {v}: name networks in Settings → Flow configuration', {v}) : T('No named networks yet: name them in Settings → Flow configuration')}; v = n.name; }
    if (['port', 'proto', 'in_if', 'out_if'].includes(key) && !/^\d+$/.test(v)) return {err:T('{key} takes a number: {v}', {key, v})};
    if (key === 'iface' && !/^\d+$/.test(v) && !/^[\w.\/:-]{1,60}$/.test(v)) return {err:T('{key} takes a number or a name: {v}', {key, v})};      // (1.13.0) iface:wan
    if (key === 'dscp') { const n = /^\d+$/.test(v) ? +v : DSCP_BY_NAME[v.toUpperCase()]; if (n == null || (n > 63 && n !== 255)) return {err:T('Not a DSCP class: {v} (EF, AF41, CS1 … or 0–63)', {v})}; v = /^\d+$/.test(v) ? v : v.toUpperCase(); }      // (1.16.0)
    return {f:{k:key, v, neg}}; }
  if (/^[\d.]+(\/\d+)?$/.test(t) && t.split('.').length === 4 || /^[0-9a-f]*:[0-9a-f:.]*(\/\d+)?$/i.test(t) && !FILTER_KEYS.includes(key)) { const c = addrCheck(t); if (!c.ok) return {err:c.msg};
    return {f:{k:isPrivate(c.v) ? 'ip' : 'dst', v:c.v, neg}}; }
  if (/^AS\d+$/i.test(t)) return {f:{k:'asn', v:t, neg}};
  if (!key && netFind(t)) return {f:{k:'net', v:netFind(t).name, neg}};
  // (1.18.0) a protocol's name (STUN, quic) is a protocol, not a service: «STUN» as a service matched nothing
  const l7 = !key && (META.l7 || []).find(x => x.toLowerCase() === t.toLowerCase());
  if (l7) return {f:{k:'l7', v:l7, neg}};
  if (/^[A-Za-z]{2}$/.test(t)) return {f:{k:'country', v:t.toUpperCase(), neg}};
  return t ? {f:{k:'service', v:t, neg}} : {};
}
function qApply(){
  const bad = []; let n = 0;
  for (const t of q.value.trim().split(/\s+/).filter(Boolean)) { const r = qParse(t); if (r.err) bad.push(t); else if (r.f) { putFilter(r.f, true); n++; } }
  q.value = bad.join(' ');            // what could not be applied stays, with the reason in the guide
  if (n) render();
  if (n && !bad.length) qBox.hidden = true; else qGuide();      // applied: the page shows again; a click or a key brings the guide back
}
// the guide under the search box
let qSel = -1, qItems = [];
const qBox = (() => { const el = document.createElement('div'); el.id = 'qGuide'; el.className = 'qguide'; el.hidden = true; el.setAttribute('role', 'listbox');
  q.closest('.search').append(el); q.setAttribute('aria-controls', 'qGuide'); q.setAttribute('aria-autocomplete', 'list');
  el.addEventListener('mousedown', e => e.preventDefault());        // keep the focus in the box
  el.addEventListener('click', e => { const b = e.target.closest('[data-qi]'); if (b) qTake(qItems[+b.dataset.qi]); });
  return el; })();
function qWord(){ const m = q.value.match(/(\S*)$/); return m ? m[1] : ''; }
// (2.5.0) hosts by name for the search box: the server is asked as a word is typed (each word kept a minute) and the
// box is drawn again when the answer comes; a suggestion applies ip:<address>, so every page and report follows it
const hostHits = new Map(), hostSrc = x => x === 'dns' ? T('reverse DNS') : x === 'device' ? T('device address') : T('host name');
let hostAsk = null;
function hostFind(w, redraw){
  const k = w.trim().toLowerCase();
  if (k.length < 2 || /[:\s]/.test(k)) return [];
  const hit = hostHits.get(k);
  if (hit && Date.now() - hit.t < 60000) return hit.list || [];
  clearTimeout(hostAsk);
  hostAsk = setTimeout(async () => {
    hostHits.set(k, {t:Date.now(), list:null});
    try { const r = await fetch(`api/hosts/find?q=${encodeURIComponent(k)}&limit=6`).then(x => x.ok ? x.json() : {hosts:[]}); hostHits.set(k, {t:Date.now(), list:r.hosts || []}); }
    catch (e) { hostHits.delete(k); return; }
    if (hostHits.size > 200) hostHits.delete(hostHits.keys().next().value);
    if (redraw) redraw();
  }, 150);
  return [];
}
// (2.7.1, issue #14) user names (User-ID) by a part of the name, asked from the server as host names are
const userHits = new Map();
let userAsk = null;
function userFind(w, redraw){
  const k = w.trim().toLowerCase();
  if (k.length < 2 || /\s/.test(k)) return [];
  const hit = userHits.get(k);
  if (hit && Date.now() - hit.t < 60000) return hit.list || [];
  clearTimeout(userAsk);
  userAsk = setTimeout(async () => {
    userHits.set(k, {t:Date.now(), list:null});
    try { const r = await fetch(`api/users/find?q=${encodeURIComponent(k)}&limit=6`).then(x => x.ok ? x.json() : {users:[]}); userHits.set(k, {t:Date.now(), list:r.users || []}); }
    catch (e) { userHits.delete(k); return; }
    if (userHits.size > 200) userHits.delete(userHits.keys().next().value);
    if (redraw) redraw();
  }, 150);
  return [];
}
function qSuggest(word, redraw){
  const neg = word.startsWith('-'), w = neg ? word.slice(1) : word, pre = neg ? '-' : '', info = QKEY_INFO(), out = [];
  const i = w.indexOf(':'), key = i > 0 ? w.slice(0, i).toLowerCase() : '', val = i > 0 ? w.slice(i + 1) : '';
  if (key && info[key]) {                               // key typed: its help and values
    if (key === 'device') (META.devices || []).filter(d => !val || (d.name || '').toLowerCase().includes(val.toLowerCase()) || d.ip.startsWith(val)).slice(0, 6)
      .forEach(d => out.push({text:`${pre}device:${d.name}`, label:d.name, note:d.ip, apply:true}));
    else if (key === 'dir') [['up', T('to the internet')], ['down', T('from the internet')], ['internal', T('between inside hosts')]].filter(([v]) => v.startsWith(val))
      .forEach(([v, l]) => out.push({text:`${pre}dir:${v}`, label:`dir:${v}`, note:l, apply:true}));
    else if (key === 'site') (META.sites || []).filter(x => !val || x.name.toLowerCase().includes(val.replace(/_/g, ' ').toLowerCase())).slice(0, 8)
      .forEach(x => out.push({text:`${pre}site:${netTyped(x.name)}`, label:`${pre}site:${netTyped(x.name)}`, note:Tn(x.devices.length, '{n} device', '{n} devices'), apply:true}));
    else if (key === 'net') netNames().filter(n => !val || n.toLowerCase().includes(val.replace(/_/g, ' ').toLowerCase())).slice(0, 8)
      .forEach(n => out.push({text:`${pre}net:${netTyped(n)}`, label:`${pre}net:${netTyped(n)}`, note:(META.networks || []).filter(x => x.name === n).map(x => x.net).join(', '), apply:true}));
    if (key === 'net' && !out.length && (val || !netNames().length)) out.push({err:qParse(`net:${val || '?'}`).err});
    if (key === 'site' && !out.length) out.push({err:qParse(`site:${val || '?'}`).err});
    else if (key === 'user' && val) { userFind(val, redraw).forEach(u => out.push({text:`${pre}user:${u}`, label:`${pre}user:${u}`, note:info[key][1], apply:true}));
      if (!userHits.get(val.trim().toLowerCase())?.list?.some(u => u.toLowerCase() === val.trim().toLowerCase())) out.push({text:word, label:`${pre}user:${val}`, note:T('exactly this name'), apply:true}); }
    else if (key === 'proto') [['6', 'TCP'], ['17', 'UDP'], ['1', 'ICMP'], ['47', 'GRE'], ['50', 'ESP']].filter(([v]) => v.startsWith(val))
      .forEach(([v, l]) => out.push({text:`${pre}proto:${v}`, label:`proto:${v}`, note:l, apply:true}));
    else if (val) { const r = qParse(word); if (r.err) out.push({err:r.err});
      else if (r.f) out.push({text:word, label:`${pre}${key}:${r.f.v}`, note:r.f.v.includes('/') ? T('network') + (addrCheck(r.f.v).size ? ' · ' + T('{n} addresses', {n:addrCheck(r.f.v).size.toLocaleString(LOC)}) : '') : info[key][1], apply:true}); }
    if (!val) out.push({text:'', label:`${key}:`, note:`${info[key][1]} · ${T('e.g.')} ${info[key][2]}`, hint:true});
    return out;
  }
  if (!w) return null;                                  // empty: the whole guide
  const hosts = hostFind(w, redraw);
  hosts.forEach(h => out.push({text:`${pre}ip:${h.ip}`, label:h.name, note:`${h.ip} · ${hostSrc(h.src)}`, apply:true}));
  const users = userFind(w, redraw);       // (2.7.1) and users whose name holds the word
  users.forEach(u => out.push({text:`${pre}user:${u}`, label:u, note:info.user ? info.user[1] : T('user'), apply:true}));
  // (2.2.0) the whole key typed («app», «ip») still offers «app:» — it used to vanish just when it was spelled out
  Object.keys(info).filter(k => k.startsWith(w.toLowerCase())).forEach(k => out.push({text:`${pre}${k}:`, label:`${pre}${k}:`, note:info[k][1], key:true}));
  const r = qParse(word);
  if (r.err) { if (!hosts.length && !users.length) out.push({err:r.err}); }      // (2.5.0) a host found by name: no error for the word
  else if (r.f) {
    const addr = r.f.k === 'ip' || r.f.k === 'dst', alt = addr ? (r.f.k === 'ip' ? 'dst' : 'ip') : null;
    const note = f => f.v.includes('/') ? (f.k === 'ip' ? T('inside network') : T('outside network')) : info[f.k][1];
    const tv = r.f.k === 'net' ? netTyped(r.f.v) : r.f.v;
    out.push({text:`${pre}${r.f.k}:${tv}`, label:`${pre}${r.f.k}:${tv}`, note:note(r.f), apply:true});
    if (alt) out.push({text:`${pre}${alt}:${r.f.v}`, label:`${pre}${alt}:${r.f.v}`, note:note({k:alt, v:r.f.v}), apply:true});
    if (r.f.k === 'service') { netNames().filter(n => n.toLowerCase().includes(w.replace(/_/g, ' ').toLowerCase())).slice(0, 3).forEach(n => out.push({text:`${pre}net:${netTyped(n)}`, label:`${pre}net:${netTyped(n)}`, note:T('named network'), apply:true}));
      (META.sites || []).filter(x => x.name.toLowerCase().includes(w.replace(/_/g, ' ').toLowerCase())).slice(0, 3).forEach(x => out.push({text:`${pre}site:${netTyped(x.name)}`, label:`${pre}site:${netTyped(x.name)}`, note:T('site'), apply:true}));
      (META.devices || []).filter(d => (d.name || '').toLowerCase().includes(w.toLowerCase())).slice(0, 3).forEach(d => out.push({text:`${pre}device:${d.name}`, label:`${pre}device:${d.name}`, note:T('device'), apply:true}));
      // (2.13.0, forum #133) app: too when a device names applications (FortiGate / Palo Alto App-ID)
      ['l7', ...(META && META.apps && info.app ? ['app'] : []), 'city', 'asn'].forEach(k => out.push({text:`${pre}${k}:${w}`, label:`${pre}${k}:${w}`, note:info[k][1], apply:true})); }
    if (r.f.k === 'l7') out.push({text:`${pre}service:${w}`, label:`${pre}service:${w}`, note:info.service[1], apply:true});
  }
  return out;
}
// the guide's HTML for a list of suggestions (null: every key with an example); fills `items` with what can be taken
function guideHtml(list, items, tips){
  if (list === null) return `<div class="qgrid">${QHELP().map(([g, rows]) => `<div><h5>${g}</h5>${rows.map(([k, d, ex]) => { items.push({text:`${k}:`, key:true});
    return `<button type="button" class="qrow" data-qi="${items.length - 1}" role="option"><code>${k}:</code><span>${d}<small>${esc(ex)}</small></span></button>`; }).join('')}</div>`).join('')}</div>
    <p class="qtips">${tips}</p>`;
  return list.map(it => { if (it.err) return `<div class="qerr" role="alert">${esc(it.err)}</div>`;
    items.push(it); return `<button type="button" class="qrow${it.hint ? ' hint' : ''}" data-qi="${items.length - 1}" role="option"><code>${esc(it.label)}</code><span>${esc(it.note || '')}</span></button>`; }).join('');
}
function qGuide(){
  if (document.activeElement !== q) { qBox.hidden = true; return; }
  const word = qWord(), list = qSuggest(word, qGuide);
  qItems = [];
  if (list && !list.length) { qBox.hidden = true; return; }
  // (2.12.6, forum #112) the empty box first offers the filters used last; one not in use now is applied by a click
  const rec = list === null ? recentFilters().filter(f => !state.filters.some(x => x.k === f.k && String(x.v) === String(f.v) && !!x.neg === !!f.neg))
    .map(f => ({text:filterText(f), label:f.k === 'device' ? `${f.neg ? '-' : ''}device:${devName(f.v)}` : filterText(f), note:chipKey(f), apply:true})) : [];
  // (2.12.7) the saved sets first, then one row to save the filters in use / manage the sets
  const sets = list === null ? savedSets().map(st => ({label:st.n, note:setLabel(st), run:() => useSet(st)})) : [];
  const manage = list === null && (sets.length || state.filters.length) ? [{label:state.filters.length ? T('☆ Save these filters…') : T('Manage saved filters…'), note:'', run:openSets}] : [];
  qBox.innerHTML = (sets.length || manage.length ? `<h5 class="qrecent">${T('Saved filters')}</h5>${guideHtml([...sets, ...manage], qItems, '')}` : '')
    + (rec.length ? `<h5 class="qrecent">${T('Recent filters')}</h5>${guideHtml(rec, qItems, '')}` : '') + guideHtml(list, qItems, T('<b>-</b>key:value leaves out · two values of one key: either of them · <b>Enter</b> applies · <b>Backspace</b> in an empty box removes the last filter · <b>/</b> opens the search'));
  qBox.hidden = false; qSel = Math.min(qSel, qItems.length - 1); qMark();
}
// (1.11.1) the same guide for the filter fields of forms (reports): a suggestion completes the word — nothing is
// applied — and a space follows a complete filter, so the next one can be typed; every word's error shows at once.
// It floats over the window (fixed, on <body>: a scrolling modal would cut or stretch it), under the field or above
// it when there is more room there, and follows the field when the window scrolls.
function filterGuide(input){
  const box = document.createElement('div'), items = [];
  let sel = -1;
  box.className = 'qguide float'; box.hidden = true; box.setAttribute('role', 'listbox'); box.id = `${input.id}Guide`;
  input.setAttribute('aria-controls', box.id);
  document.body.append(box);
  const place = () => {
    if (box.hidden) return;
    const r = input.getBoundingClientRect(), below = innerHeight - r.bottom - 12, above = r.top - 12, w = Math.min(Math.max(r.width, 320), innerWidth - 16);
    box.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`; box.style.width = `${w}px`;
    // down, over what follows the field; up only when there is little room below
    if (below >= 220 || below >= above) { box.style.top = `${r.bottom + 6}px`; box.style.bottom = 'auto'; box.style.maxHeight = `${Math.max(120, below - 6)}px`; }
    else { box.style.top = 'auto'; box.style.bottom = `${innerHeight - r.top + 6}px`; box.style.maxHeight = `${Math.max(120, above - 6)}px`; }
  };
  addEventListener('scroll', place, true); addEventListener('resize', place);
  const gone = new MutationObserver(() => { if (!input.isConnected) { box.remove(); gone.disconnect(); removeEventListener('scroll', place, true); removeEventListener('resize', place); } });
  gone.observe(document.body, {childList:true, subtree:true});
  input.setAttribute('aria-autocomplete', 'list'); input.setAttribute('autocomplete', 'off'); input.spellcheck = false;
  const word = () => (input.value.slice(0, input.selectionStart ?? input.value.length).match(/(\S*)$/) || ['', ''])[1];
  const mark = () => box.querySelectorAll('[data-qi]').forEach(b => { const on = +b.dataset.qi === sel; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); if (on) b.scrollIntoView({block:'nearest'}); });
  const show = () => {
    if (document.activeElement !== input) { box.hidden = true; return; }
    const w = word(), list = qSuggest(w, show);
    // the words before this one: what is wrong with them, so the form is not refused later without a reason
    const errs = input.value.trim().split(/\s+/).filter(t => t && t !== w).map(t => [t, qParse(t).err]).filter(([, e]) => e);
    items.length = 0;
    const html = errs.map(([t, e]) => `<div class="qerr" role="alert"><code>${esc(t)}</code> — ${esc(e)}</div>`).join('') + (list && !list.length ? '' :
      guideHtml(list, items, T('words separated by spaces · <b>-</b>key:value leaves out · two values of one key: either of them · <b>↑ ↓</b> and <b>Tab</b> take a suggestion')));
    box.innerHTML = html; box.hidden = !html; sel = Math.min(sel, items.length - 1); place(); mark();
  };
  const take = it => {
    if (!it || it.hint) return;
    const at = input.selectionStart ?? input.value.length, before = input.value.slice(0, at).replace(/(\S*)$/, it.text), after = input.value.slice(at).replace(/^\S*/, '');
    const add = it.key ? '' : (after.startsWith(' ') ? '' : ' ');
    input.value = before + add + after; const c = (before + add).length; input.setSelectionRange(c, c);
    sel = -1; input.focus(); show(); input.dispatchEvent(new Event('change'));
  };
  box.addEventListener('mousedown', e => e.preventDefault());
  box.addEventListener('click', e => { const b = e.target.closest('[data-qi]'); if (b) take(items[+b.dataset.qi]); });
  input.addEventListener('focus', () => { sel = -1; show(); });
  input.addEventListener('click', show);
  input.addEventListener('input', () => { sel = -1; show(); });
  input.addEventListener('blur', () => { box.hidden = true; });
  input.addEventListener('keydown', e => {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !box.hidden && items.length) { e.preventDefault();
      sel = (sel + (e.key === 'ArrowDown' ? 1 : items.length - 1 + (sel < 0 ? 1 : 0))) % items.length; mark(); }
    else if ((e.key === 'Tab' && word() || e.key === 'Enter' && sel >= 0) && !box.hidden && items.length) { e.preventDefault(); take(items[Math.max(0, sel)]); }
    else if (e.key === 'Escape' && !box.hidden) { e.stopPropagation(); box.hidden = true; }      // the guide closes, not the window
  });
}
function qMark(){ qBox.querySelectorAll('[data-qi]').forEach(b => { const on = +b.dataset.qi === qSel; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); if (on) b.scrollIntoView({block:'nearest'}); }); }
function qTake(it){
  if (!it) return;
  if (it.hint) { q.focus(); return; }
  if (it.run) { qSel = -1; qBox.hidden = true; q.blur(); it.run(); return; }      // (2.12.7) a saved set / the sets dialog
  q.value = q.value.replace(/(\S*)$/, it.text); qSel = -1;
  if (it.apply) qApply(); else { q.focus(); qGuide(); }
}
q.addEventListener('focus', () => { qSel = -1; qGuide(); });
q.addEventListener('click', () => { if (qBox.hidden) qGuide(); });
q.addEventListener('blur', () => { qBox.hidden = true; });
q.addEventListener('input', () => { qSel = -1; qGuide(); });
q.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { if (qBox.hidden || !qItems.length) return; e.preventDefault();
    qSel = (qSel + (e.key === 'ArrowDown' ? 1 : qItems.length - 1 + (qSel < 0 ? 1 : 0))) % qItems.length; qMark(); }
  else if (e.key === 'Tab' && !qBox.hidden && qItems.length && qWord()) { e.preventDefault(); qTake(qItems[Math.max(0, qSel)]); }
  else if (e.key === 'Enter') { e.preventDefault(); if (qSel >= 0 && !qBox.hidden) qTake(qItems[qSel]); else qApply(); }
  else if (e.key === 'Escape') { qBox.hidden = true; q.blur(); }
  else if (e.key === 'Backspace' && !q.value && state.filters.length) { state.filters.pop(); render(); }
});
document.addEventListener('keydown', e => { if (e.key === '/' && document.activeElement !== q && !/input|textarea|select/i.test(document.activeElement.tagName)) { e.preventDefault(); q.focus(); } });
// (2.9.1) when this browser last showed the Events page (unix s; per browser: a NOC screen and a desk differ)
function evSeen(mark){ try { if (mark) localStorage.setItem('ft-ev-seen', String(Math.floor(Date.now() / 1000))); return +localStorage.getItem('ft-ev-seen') || 0; } catch (e) { return 0; } }
document.getElementById('bell').onclick = () => { state.view = 'threats'; evSeen(true); document.getElementById('bellBadge').hidden = true; render(); };
document.getElementById('updBtn').onclick = () => { if (UPD) openUpdate(); };      // (2.11.0)
document.getElementById('repBtn').onclick = openPeriodReport;      // (1.10.0) a PDF of the period and filters on screen

// sidebar health: real collector ingest rate
const ingHist = [];
// (2.12.7, forum #84) ONE banner over the page when something under it stops — the server does not answer, the database
// (ClickHouse) or the collector is down, no records for 10 minutes, the disk nearly full — instead of every panel
// failing on its own; checked with the minute's health() and every 10 s while the server is lost. When it answers
// again the page is drawn again by itself.
let SRV = {lost:0, problems:[], st:null}, srvTimer = 0;
const SRV_TEXT = () => ({lost:T('The FlowSphera server does not answer. The page tries again every 10 seconds and comes back by itself.'),
  clickhouse:T('The database (ClickHouse) does not answer: pages cannot show data now. The collector keeps what arrives once the database is back.'),
  collector:T('The collector is stopped: records from the devices are not received now.'),
  no_data:T('No records from any device for more than 10 minutes.'),
  disk:T('The disk with the data is nearly full.')});
function srvBanner(){
  let el = document.getElementById('srvBanner');
  const key = SRV.lost ? 'lost' : SRV.problems[0];
  if (!key) { if (el) el.remove(); document.documentElement.classList.remove('srvdown'); return; }
  if (!el) { el = document.createElement('div'); el.id = 'srvBanner'; el.className = 'srvbanner'; el.setAttribute('role', 'alert'); document.getElementById('chips').before(el); }
  const since = SRV.lost ? ` <span class="nat">${T('since {t}', {t:hm(SRV.lost)})}</span>` : '';
  el.className = 'srvbanner ' + (key === 'no_data' || key === 'disk' ? 'warn' : 'crit');
  el.innerHTML = `<b>${esc(SRV_TEXT()[key])}</b>${since}${isAdmin() && !SRV.lost ? ` <button type="button" class="lnk" id="srvMore">${T('Server state')} →</button>` : ''}`;
  document.documentElement.classList.toggle('srvdown', key === 'lost' || key === 'clickhouse');
  const m = document.getElementById('srvMore'); if (m) m.onclick = () => { state.view = 'settings'; state.setTab = 'general'; render(); };
}
async function srvCheck(){
  let st = null; try { const r = await fetch('api/status'); if (r.status === 401) return; st = await r.json(); if (!r.ok) st = null; } catch (e) { st = null; }
  if (!st) { srvLost(); return; }
  const was = SRV.lost || SRV.problems.includes('clickhouse');
  SRV = {lost:0, problems:st.problems || [], st};
  clearTimeout(srvTimer); srvTimer = 0;
  srvBanner();
  if (was && !SRV.problems.includes('clickhouse') && ME) { API_SHARED.clear(); render(); }      // back: the page again, with data
  else if (SRV.problems.includes('clickhouse')) srvTimer = setTimeout(srvCheck, 10000);
  const card = document.getElementById('srvBody'); if (card) srvCard(card, st);
}
function srvLost(){ if (!SRV.lost) SRV.lost = Math.floor(Date.now() / 1000); srvBanner(); if (!srvTimer) srvTimer = setTimeout(() => { srvTimer = 0; srvCheck(); }, 10000); }
const hm = t => new Date(t * 1000).toLocaleTimeString(LOC, {hour:'2-digit', minute:'2-digit'});
const agoT = t => { const d = Math.max(0, Math.floor(Date.now() / 1000) - t); return d < 90 ? T('{n} s ago', {n:d}) : d < 5400 ? T('{n} min ago', {n:Math.round(d / 60)}) : d < 172800 ? T('{n} h ago', {n:Math.round(d / 3600)}) : T('{n} days ago', {n:Math.round(d / 86400)}); };
// the card in Settings → General: each part of the server with its state, green / amber / red
function srvCard(el, st){
  el.classList.remove('loading');
  const dot = c => `<span class="sdot ${c}"></span>`, c = st.clickhouse || {}, col = st.collector, h = st.host || {}, b = st.backup;
  const pct = (used, total) => total ? Math.round(100 * used / total) : null;
  const diskP = c.disk_total ? pct(c.disk_total - c.disk_free, c.disk_total) : null, memP = h.mem_total ? pct(h.mem_total - h.mem_free, h.mem_total) : null;
  const rows = [
    [dot('ok'), T('Web interface'), `FlowSphera ${esc(st.web.version)}`, T('started {t}', {t:agoT(st.web.since)})],
    [dot(c.ok ? 'ok' : 'crit'), T('Database (ClickHouse)'), c.ok ? `${esc(c.version)} · ${T('answers in {n} ms', {n:c.ms})}` : `<span class="err">${esc(c.error || T('does not answer'))}</span>`, c.ok ? T('started {t}', {t:agoT(c.since)}) : ''],
    [dot(!col ? 'off' : col.active ? (st.problems.includes('no_data') ? 'warn' : 'ok') : 'crit'), T('Collector'), !col ? T('no collector service here') : col.active ? esc(({'receiving flows':T('receiving flows'), 'waiting for ClickHouse':T('waiting for ClickHouse')})[col.status] || col.status || col.state) : `<span class="err">${esc(col.state)}</span>`,
      col ? [col.since ? T('started {t}', {t:agoT(col.since)}) : '', col.restarts ? Tn(col.restarts, 'restarted {n} time', 'restarted {n} times') : ''].filter(Boolean).join(' · ') : ''],
    [dot(!st.last_record ? 'warn' : st.now - st.last_record > 600 ? 'warn' : 'ok'), T('Last record'), st.last_record ? agoT(st.last_record) : T('none in the last 24 hours'), ''],
    [dot(diskP == null ? 'off' : diskP >= 90 ? 'crit' : diskP >= 80 ? 'warn' : 'ok'), T('Disk with the data'), diskP == null ? '—' : T('{p}% used · {free} free of {total}', {p:diskP, free:fmtB(c.disk_free), total:fmtB(c.disk_total)}), ''],
    [dot(memP == null ? 'off' : memP >= 92 ? 'warn' : 'ok'), T('Memory'), memP == null ? '—' : T('{p}% used of {total}', {p:memP, total:fmtB(h.mem_total)}), h.load != null ? T('load {l} on {n} CPU', {l:h.load, n:h.cpus}) : ''],
    [dot(!b ? 'off' : b.ok ? (st.now - b.t > 8 * 86400 ? 'warn' : 'ok') : 'crit'), T('Last backup'), !b ? T('none yet') : `${b.ok ? T('done') : `<span class="err">${T('failed')}</span>`} · ${agoT(b.t)}`, ''],
    [dot('ok'), T('Server'), h.up_since ? T('started {t}', {t:agoT(h.up_since)}) : '—', '']];
  el.innerHTML = `<div class="srvgrid">${rows.map(([d, k, v, sub]) => `<div class="srvrow">${d}<span class="k">${k}</span><span class="v">${v}</span><span class="nat">${sub}</span></div>`).join('')}</div>`;
}
async function srvPanel(){ const el = document.getElementById('srvBody'); if (!el) return;
  try { const r = await fetch('api/status'); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); srvCard(el, j); }
  catch (e) { el.classList.remove('loading'); el.innerHTML = `<p class="err">${esc(e.message)}</p>`; } }
// ===================== (2.14.1, Yegor 16.12) the New Year garland: a thin string of lights over the top bar =====================
// Its lights blink with the records/s the collector receives now (health(): faster with more traffic, slow and dim when the
// devices are silent). In season only (20 December – 7 January, the browser's date); never on a kiosk screen, in an embedded
// frame, on paper or for prefers-reduced-motion; no sound, no fireworks. A user hides it until next season, an administrator
// for everyone (Settings → General). CSS animations only (opacity: the compositor), ~0 CPU; built again on resize.
const GL_COLORS = ['#FFC34D', '#FF5C7A', '#4FD1FF', '#3DDC97', '#A78BFA', '#2F7BFF'];
function glSeason(d = new Date()){ const m = d.getMonth(), day = d.getDate();
  return m === 11 && day >= 20 ? d.getFullYear() : m === 0 && day <= 7 ? d.getFullYear() - 1 : 0; }      // the season's year, 0 = none
function glWanted(){ const y = glSeason();
  return !!(y && ME && META && META.garland !== false && !KIOSK.on && window.top === window && !matchMedia('(prefers-reduced-motion: reduce)').matches
    && !((ME.prefs || {}).garland_off >= y)); }
let glRate = null;
function garland(rps){
  if (rps != null) glRate = rps;
  const main = document.querySelector('main'), old = document.getElementById('garland');
  if (!glWanted()) { if (old) old.remove(); return; }
  const el = old || Object.assign(document.createElement('div'), {id:'garland', className:'garland'});
  if (!old) { main.prepend(el); garlandBuild(el); }
  // blink: 2.8 s with nothing coming in, about 1 s at 1,000 records/s, 0.6 s at 10,000 and more
  const r = glRate || 0, dur = Math.max(0.6, Math.min(2.8, 2.8 - 0.6 * Math.log10(r + 1)));
  el.style.setProperty('--gld', dur.toFixed(2) + 's'); el.classList.toggle('quiet', glRate != null && r < 0.05);
  el.querySelector('.glbtn').title = glRate == null ? T('Happy New Year!') : T('Happy New Year! The lights blink with the records the collector receives: {rps} a second now.', {rps:fmtN(r)});
}
function garlandBuild(el){
  const W = Math.max(300, el.clientWidth || el.parentNode.clientWidth), step = 46, n = Math.floor((W - 40) / step), sag = 5;
  // the wire hangs between hooks every two lights; a light sits on the wire where it is
  const span = 2 * step, y = x => 2 + sag * Math.sin(Math.PI * ((x % span) / span));
  let path = `M0 ${y(0).toFixed(1)}`; for (let x = 4; x <= W; x += 4) path += `L${x} ${y(x).toFixed(1)}`;
  const bulbs = Array.from({length:n}, (_, i) => { const x = 20 + i * step + step / 2, c = GL_COLORS[i % GL_COLORS.length];
    return `<i style="left:${x}px;top:${(y(x) + 1).toFixed(1)}px;--glc:${c};animation-delay:${(-((i * 7) % 11) / 11 * 2.8).toFixed(2)}s;transform:rotate(${((i % 3) - 1) * 9}deg)"></i>`; }).join('');
  el.innerHTML = `<svg width="${W}" height="16" aria-hidden="true"><path d="${path}" fill="none" stroke="rgba(170,190,230,.35)" stroke-width="1"/></svg>${bulbs}
    <button type="button" class="glbtn" aria-haspopup="menu">✶</button><div class="menu glmenu glass" role="menu" hidden>
    <button role="menuitem" data-gl="me">${T('Hide the garland until next year')}</button>${isAdmin() ? `<button role="menuitem" data-gl="all">${T('Turn it off for everyone')}</button>` : ''}</div>`;
  const btn = el.querySelector('.glbtn'), menu = el.querySelector('.glmenu');
  btn.onclick = e => { e.stopPropagation(); menu.hidden = !menu.hidden; };
  menu.onclick = async e => { const b = e.target.closest('[data-gl]'); if (!b) return; e.stopPropagation();
    try { if (b.dataset.gl === 'me') ME = await apiPost('me/prefs', {prefs:{garland_off:glSeason()}});
      else { await apiPost('garland', {off:true}); META.garland = false; }
      garland(); renderUser(); }
    catch (err) { let m = menu.querySelector('.err'); if (!m) menu.append(m = Object.assign(document.createElement('p'), {className:'err'})); m.textContent = err.message; } };
}
document.addEventListener('click', e => { const g = document.getElementById('garland'); if (g && !g.contains(e.target)) g.querySelector('.glmenu').hidden = true; });
let glW = 0;
window.addEventListener('resize', () => { const el = document.getElementById('garland'); if (!el || Math.abs(el.clientWidth - glW) < 40) return;
  glW = el.clientWidth; garlandBuild(el); garland(); });

async function health(){
  if (!ME) return;
  srvCheck();
  try {
    const dd = await fetch('api/devices').then(r => r.json()), d = dd.devices || [];
    const rps = d.reduce((s, x) => s + x.rps, 0), online = d.filter(x => srvNow(dd) - x.last < 180).length;
    document.getElementById('collState').textContent = d.length ? (online ? T('Collector online') : T('No data')) : T('Waiting for export');
    document.getElementById('collDot').className = 'dot' + (online ? '' : ' crit');
    document.getElementById('expCount').textContent = Tn(d.length, '{online}/{n} exporter', '{online}/{n} exporters', {online});
    ingHist.push(rps); if (ingHist.length > 40) ingHist.shift();
    document.getElementById('ingV').innerHTML = T('{rps} <small>rec/s</small>', {rps: rps.toFixed(1)});
    garland(rps);           // (2.14.1) the New Year garland blinks with them
    document.getElementById('ingM').style.width = Math.max(2, Math.min(100, 100 * rps / 2000)).toFixed(1) + '%';
    const max = Math.max(...ingHist, 1); document.getElementById('ingS').innerHTML = `<polyline points="${ingHist.map((x, i) => `${(i / 39 * 200).toFixed(1)},${(28 - x / max * 24).toFixed(1)}`).join(' ')}" fill="none" stroke="${C.down}" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`;
    // (2.9.1) the bell lights for important events this browser has not shown yet: those since the Events page was
    // last open (within the last 24 hours), and problems going on now (forum #54: looking at them did not clear it)
    if (['threats', 'events'].includes(state.view)) evSeen(true);
    const seen = evSeen(), now = Math.floor(Date.now() / 1000), fresh = seen && now - seen < 86400;
    const sv = fresh && now - seen < 60 ? {} : ((await fetch('api/alerts?' + new URLSearchParams(fresh ? {limit:0, from:seen, to:now} : {limit:0})).then(r => r.json()).then(r => ({stats:{sev:r.open_sev || (r.stats || {}).sev}}))).stats || {}).sev || {};      // (1.17.0) the counts, not every event; (2.13.0) not the acknowledged
    document.getElementById('bellBadge').hidden = !(sv.crit || sv.warn);
  } catch (e) { document.getElementById('collState').textContent = T('API unavailable'); document.getElementById('collDot').className = 'dot crit'; }
}

(async () => {
  loadUrl();
  const r = await fetch('api/me').catch(() => null);
  if (!r || r.status === 401) { showLogin(); setInterval(() => ME && health(), 60000); return; }
  ME = await r.json();
  try { META = await fetch('api/meta').then(x => x.json()); } catch (e) {}
  render(); health(); setInterval(() => ME && health(), 60000);
  updFetch(); setInterval(() => ME && updFetch(), 30 * 60000);      // (2.11.0) a new version: the sign in the top bar
})();
