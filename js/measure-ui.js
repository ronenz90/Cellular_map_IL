/**
 * measure-ui.js - ממשק "מדידה עצמית והשוואה":
 *   מדידת מהירות במיקום המשתמש -> שמירה מקומית -> השוואה (א) לממוצע
 *   משרד התקשורת/Ookla בתא ולשאר המפעילים, (ב) להיסטוריה האישית באזור.
 *
 * תלוי ב: map, showTransientBanner (app.js), SpeedTest, MyMeasurements,
 * MocMeasurements. נטען אחרי app.js ומופעל מ-boot() דרך wireMeasure().
 */

const MEASURE_OPERATOR_KEY = 'measureOperator_v1';
const MEASURE_MODE_KEY = 'measureMode_v1';

let myMeasureLayer = null;
let measureAbort = null;
let measureRunning = false;
const myMeasureMarkers = new Map(); // id -> marker

function mEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function mLtr(s) { return '<span dir="ltr">' + s + '</span>'; }
function mMetrics(dl, ul, lat) {
  return `<div class="mmetrics"><span>⬇️ <b>${mFmt(dl, 0)}</b> Mbps</span><span>⬆️ <b>${mFmt(ul, 0)}</b> Mbps</span><span>⏱️ <b>${lat == null ? '—' : Math.round(lat)}</b> ms</span></div>`;
}
function mTests(n) { return n === 1 ? 'מדידה אחת' : n + ' מדידות'; }
function mFmt(n, d) { return (typeof n === 'number' && isFinite(n)) ? n.toFixed(d == null ? 1 : d) : '—'; }
function mOpLabel(id) {
  const o = MocMeasurements.SELF_OPERATORS.find(x => x.id === id);
  return o ? o.label : (id || 'לא צוין');
}
function mSpeedColor(dl) {
  if (dl >= 100) return '#34d399';
  if (dl >= 30) return '#a3e635';
  if (dl >= 10) return '#fbbf24';
  return '#f87171';
}
function mDate(ts) {
  try { return new Date(ts).toLocaleString('he-IL', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); }
  catch (_) { return ''; }
}
function mStore(key, val) { try { localStorage.setItem(key, val); } catch (_) { /* ignore */ } }
function mLoad(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }

/* ---------- מיקום ---------- */
/** עוצמת אות ודור רשת מהתוסף הנייטיב (רק באפליקציית האנדרואיד, אם התוסף נבנה) */
async function getNativeSignal() {
  try {
    const P = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SignalInfo;
    if (!P || !P.getSignal) return null;
    const r = await P.getSignal();
    return r && r.ok && typeof r.rsrp === 'number' ? { tech: r.tech, rsrp: r.rsrp } : null;
  } catch (e) { return null; }
}

async function getMeasureLocation() {
  try {
    const Geo = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Geolocation;
    if (Geo) {
      try {
        if (Geo.checkPermissions) {
          const st = await Geo.checkPermissions();
          if (st.location !== 'granted' && st.coarseLocation !== 'granted' && Geo.requestPermissions) await Geo.requestPermissions();
        }
      } catch (e) { console.warn('[measure] בדיקת הרשאת מיקום נכשלה', e); }
      const pos = await Geo.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000 });
      return { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy };
    }
  } catch (e) { console.warn('[measure] מיקום דרך Capacitor נכשל, מנסים דפדפן', e); }
  if (!navigator.geolocation) return null;
  return new Promise(resolve => {
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 }
    );
  });
}

/* ---------- הצגת תוצאות והשוואה ---------- */
function measureNumsHtml(m) {
  return `
    <div class="mres-nums" dir="ltr">
      <div><span class="mres-big">${mFmt(m.downloadMbps)}</span><span class="mres-unit">Mbps ⬇️ הורדה</span></div>
      <div><span class="mres-big">${mFmt(m.uploadMbps)}</span><span class="mres-unit">Mbps ⬆️ העלאה</span></div>
      <div><span class="mres-big">${m.latencyMs == null ? '—' : Math.round(m.latencyMs)}</span><span class="mres-unit">ms ⏱️ השהיה</span></div>
    </div>`;
}

function mOperatorBarsHtml(cmp, entry) {
  if (!cmp || !cmp.others.length) return '';
  const rows = cmp.others.map(o => ({ label: o.label, value: o.download, tests: o.tests, low: o.low, mine: o.mine }));
  const maxV = Math.max(entry.downloadMbps, ...rows.map(r => r.value), 1);
  const bar = (label, value, cls, note) => `
    <div class="mbar-row ${cls}">
      <span class="mbar-label">${mEsc(label)}</span>
      <span class="mbar-track"><span class="mbar-fill" style="width:${Math.max(2, Math.round(value / maxV * 100))}%"></span></span>
      <span class="mbar-val">${mFmt(value, 0)}</span>
      <span class="mbar-note">${mEsc(note || '')}</span>
    </div>`;
  const html = rows.map(r => bar(r.label + (r.mine ? ' (שלי)' : ''), r.value, r.mine ? 'mine' : '', `${mTests(r.tests)}${r.low ? ' · מעט' : ''}`)).join('')
    + bar('המדידה שלך', entry.downloadMbps, 'you', 'עכשיו');
  return `<div class="mbar-title">ממוצע הורדה (Mbps) לפי מפעיל באזור, מול המדידה שלך</div>${html}`;
}

function mDeviceSignalHtml(ds, techMatched, tech) {
  if (!ds) return '';
  const q = MocMeasurements.rsrpQuality(ds.rsrp);
  const d = Math.round(ds.diff);
  const rel = Math.abs(d) < 3 ? 'כמו הממוצע באזור' : (d > 0 ? `חזק ב-${d} dB מהממוצע באזור` : `חלש ב-${-d} dB מהממוצע באזור`);
  return `<div class="mres-line"><b>עוצמת האות במכשיר שלך:</b><div class="mchips"><span class="mchip" style="border-color:${q.color};color:${q.color}">${mLtr(`${ds.tech} ${Math.round(ds.rsrp)} dBm`)} · ${q.label}</span></div>
    <div class="mres-sub">${rel}${ds.low ? ' (מעט דגימות)' : ''}${techMatched ? ' · ההשוואה לנתוני אותו דור' : ''}</div></div>`;
}

function mSignalHtml(sig) {
  if (!sig) return '';
  const parts = ['5G', '4G'].filter(t => sig[t]).map(t => {
    const s = sig[t];
    const q = MocMeasurements.rsrpQuality(s.rsrp);
    return `<span class="mchip" style="border-color:${q.color};color:${q.color}">${mLtr(`${t} ${s.kind} ${Math.round(s.rsrp)} dBm`)} · ${q.label}${s.lowConfidence ? ' · מעט דגימות' : ''}</span>`;
  });
  if (!parts.length) return '';
  return `<div class="mres-line"><b>עוצמת אות ממוצעת באזור לרשת של המפעיל שבחרת:</b><div class="mchips">${parts.join('')}</div></div>`;
}

function renderMeasureComparisonHtml(entry, summary) {
  const label = mOpLabel(entry.operator);
  if (entry.connectionType === 'wifi') {
    return `<div class="mres-note warn">המדידה בוצעה על WiFi, ולכן היא לא מושווית לנתוני הסלולר ולא נספרת בהיסטוריה שלך.</div>`;
  }
  if (entry.lat == null) {
    return `<div class="mres-note warn">לא הצלחתי לקבל מיקום, ולכן אי אפשר להשוות לנתוני האזור. אשרו הרשאת מיקום ונסו שוב.</div>`;
  }

  // (א) מול משרד התקשורת
  let mocHtml;
  if (!summary || !summary.ok) {
    mocHtml = `<div class="mres-note warn">לא ניתן לטעון כרגע את נתוני משרד התקשורת. נסו שוב מאוחר יותר.</div>`;
  } else {
    const cmp = MyMeasurements.compareToMoc(entry, summary);
    if (!cmp || !cmp.cell) {
      mocHtml = `<div class="mres-note">אין למשרד התקשורת מספיק מדידות של <b>${mEsc(label)}</b> בנקודה הזו (אזור דליל), ולכן אין ממוצע להשוואה.</div>`
        + (cmp ? mOperatorBarsHtml(cmp, entry) : '') + (cmp ? mSignalHtml(cmp.signal) : '');
    } else {
      const c = cmp.cell, d = cmp.download;
      const res = c.resolution === 8 ? '' : `<div class="mres-note">אין מספיק מדידות בתא הקטן, ולכן ההשוואה היא לאזור גדול יותר (כ-${c.areaKm2} קמ״ר).</div>`;
      const low = c.lowConfidence ? `<div class="mres-note warn">מעט מדידות (${c.tests}), ההשוואה פחות אמינה.</div>` : '';
      const beats = cmp.beatsTotal ? `<div class="mres-line">המהירות שלך גבוהה מהממוצע של <b>${cmp.beatsCount} מתוך ${cmp.beatsTotal}</b> מפעילים אחרים באזור.</div>` : '';
      const ul = cmp.uploadRatio ? `העלאה ${Math.round(cmp.uploadRatio * 100)}% מהממוצע` : '';
      const lat = cmp.latencyDiff != null ? `השהיה ${cmp.latencyDiff >= 0 ? '+' : ''}${Math.round(cmp.latencyDiff)}ms מהממוצע` : '';
      mocHtml = `
        <div class="mres-line"><b>מול הממוצע של ${mEsc(label)} באזור</b> (${mTests(c.tests)}, כ-${c.areaKm2} קמ״ר):${mMetrics(c.download, c.upload, c.latency)}</div>
        ${d ? `<div class="mverdict" style="border-color:${d.color};color:${d.color}">${d.verdict} (${Math.round(d.ratio * 100)}% מהממוצע בהורדה)</div>` : ''}
        <div class="mres-sub">${[ul, lat].filter(Boolean).join(' · ')}</div>
        ${low}${res}${beats}
        ${mOperatorBarsHtml(cmp, entry)}
        ${mDeviceSignalHtml(cmp.deviceSignal, cmp.techMatched, entry.tech)}${mSignalHtml(cmp.signal)}`;
    }
  }

  // (ב) מול ההיסטוריה האישית
  const h = MyMeasurements.compareToHistory(entry);
  const histHtml = h
    ? `<div class="mres-line"><b>מול המדידות הקודמות שלך</b> (${h.count} ב-${h.radiusM} מ'): חציון ${mLtr(mFmt(h.medianDownload, 0) + ' Mbps')}, הטוב ביותר ${mLtr(mFmt(h.bestDownload, 0))}, הנמוך ${mLtr(mFmt(h.worstDownload, 0))}.
         <div class="mverdict" style="border-color:${h.color};color:${h.color}">${h.verdict} (${Math.round(h.ratio * 100)}% מהחציון שלך)</div></div>`
    : `<div class="mres-note">זו המדידה הראשונה שלך (של ${mEsc(label)}) באזור הזה. מדידות עתידיות כאן יושוו אליה.</div>`;

  return mocHtml + histHtml
    + `<div class="mres-disclaimer">נתוני האזור: מדידות Ookla שאסף משרד התקשורת, 1.4.2026-1.10.2026. ההשוואה היא מול "כל הטכנולוגיות" של המפעיל, כי האפליקציה לא יודעת אם היית על 4G או 5G. מדידה בודדת מושפעת מעומס, שעה ושרת הבדיקה, ולכן זו אינדיקציה ולא פסק דין.</div>`;
}

async function showMeasureResult(entry, container) {
  const target = container || document.getElementById('measureResult');
  const head = `<div class="mres-card"><div class="mres-title">${mEsc(mOpLabel(entry.operator))} · ${mDate(entry.ts)}${entry.accuracy != null ? ` · דיוק מיקום ±${entry.accuracy}מ'` : ''}</div>${measureNumsHtml(entry)}`;
  target.innerHTML = head + `<div class="mres-note">⏳ משווה לנתוני האזור...</div></div>`;
  let summary = null;
  if (entry.lat != null && entry.connectionType !== 'wifi') {
    try { summary = await MocMeasurements.fetchAt(entry.lat, entry.lon); } catch (e) { console.warn('[measure] שליפת נתוני משרד התקשורת נכשלה', e); }
  }
  target.innerHTML = head + renderMeasureComparisonHtml(entry, summary) + `</div>`;
}

/* ---------- מפה והיסטוריה ---------- */
function measurePopupHtml(m) {
  return `<div class="popup-title">${mEsc(mOpLabel(m.operator))}</div>
    ${mMetrics(m.downloadMbps, m.uploadMbps, m.latencyMs)}
    <div class="popup-row">${mDate(m.ts)}${m.connectionType === 'wifi' ? ' · WiFi' : ''}</div>
    <button class="adv-coverage-btn measure-popup-compare" data-id="${mEsc(m.id)}">📊 השווה מול נתוני האזור</button>`;
}

function renderMyMeasureMarkers() {
  if (!myMeasureLayer) return;
  myMeasureLayer.clearLayers();
  myMeasureMarkers.clear();
  for (const m of MyMeasurements.getAll()) {
    if (m.lat == null) continue;
    const marker = L.circleMarker([m.lat, m.lon], {
      radius: 9, weight: 2, color: '#ffffff',
      fillColor: m.connectionType === 'wifi' ? '#64748b' : mSpeedColor(m.downloadMbps), fillOpacity: 0.95,
    }).bindPopup(measurePopupHtml(m));
    marker.on('popupopen', (e) => {
      const btn = e.popup.getElement() && e.popup.getElement().querySelector('.measure-popup-compare');
      if (btn) btn.addEventListener('click', () => {
        openSideSection();
        showMeasureResult(m);
      });
    });
    marker.addTo(myMeasureLayer);
    myMeasureMarkers.set(m.id, marker);
  }
}

function openSideSection() {
  const panel = document.getElementById('sidePanel');
  const overlay = document.getElementById('sideOverlay');
  if (panel && !panel.classList.contains('open') && window.matchMedia('(max-width: 860px)').matches) {
    panel.classList.add('open');
    if (overlay) overlay.classList.add('open');
  }
  const sec = document.getElementById('measureSection');
  if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderMeasureHistory() {
  const box = document.getElementById('measureHistory');
  if (!box) return;
  const list = MyMeasurements.getAll().slice().reverse().slice(0, 30);
  if (!list.length) { box.innerHTML = '<div class="mini-empty">עדיין אין מדידות.</div>'; return; }
  box.innerHTML = list.map(m => `
    <div class="mini-item" data-id="${mEsc(m.id)}">
      <span class="mi-label" style="cursor:pointer">
        <span class="mdot" style="background:${m.connectionType === 'wifi' ? '#64748b' : mSpeedColor(m.downloadMbps)}"></span>
        ${mEsc(mOpLabel(m.operator))} · ${mLtr(`⬇️${mFmt(m.downloadMbps, 0)} ⬆️${mFmt(m.uploadMbps, 0)}`)} · ${mDate(m.ts)}${m.connectionType === 'wifi' ? ' · WiFi' : ''}
      </span>
      <button data-del="${mEsc(m.id)}" aria-label="מחק מדידה">✕</button>
    </div>`).join('');
  box.querySelectorAll('.mini-item').forEach(el => {
    el.querySelector('.mi-label').addEventListener('click', () => {
      const m = MyMeasurements.getAll().find(x => x.id === el.dataset.id);
      if (!m) return;
      showMeasureResult(m);
      const marker = myMeasureMarkers.get(m.id);
      if (marker) { map.setView([m.lat, m.lon], Math.max(map.getZoom(), 15)); marker.openPopup(); }
    });
    el.querySelector('button[data-del]').addEventListener('click', (ev) => {
      ev.stopPropagation();
      MyMeasurements.remove(el.dataset.del);
      renderMyMeasureMarkers();
      renderMeasureHistory();
    });
  });
}

/* ---------- הרצת מדידה ---------- */
function setMeasureUi(running) {
  measureRunning = running;
  document.getElementById('measureStartBtn').classList.toggle('hidden', running);
  document.getElementById('measureCancelBtn').classList.toggle('hidden', !running);
  document.getElementById('measureOperator').disabled = running;
  document.getElementById('measureMode').disabled = running;
}

const PHASE_LABEL = { latency: '⏱️ בודק השהיה', download: '⬇️ בודק מהירות הורדה', upload: '⬆️ בודק מהירות העלאה' };

async function runMeasurement(forceWifi) {
  if (measureRunning) return;
  const status = document.getElementById('measureStatus');
  const resultBox = document.getElementById('measureResult');
  const operator = document.getElementById('measureOperator').value;
  const mode = document.getElementById('measureMode').value;
  if (!operator) { status.innerHTML = '<div class="mres-note warn">בחרו קודם את המפעיל שלכם.</div>'; return; }
  mStore(MEASURE_OPERATOR_KEY, operator);
  mStore(MEASURE_MODE_KEY, mode);

  const conn = SpeedTest.connectionInfo();
  if (conn.type === 'wifi' && !forceWifi) {
    status.innerHTML = `<div class="mres-note warn">נראה שאתם מחוברים ל-WiFi, והמדידה תשקף את ה-WiFi ולא את הסלולר. כבו WiFi ונסו שוב, או
      <button class="mlink" id="measureWifiAnyway">המשיכו בכל זאת</button>.</div>`;
    document.getElementById('measureWifiAnyway').addEventListener('click', () => runMeasurement(true));
    return;
  }

  resultBox.innerHTML = '';
  setMeasureUi(true);
  measureAbort = new AbortController();
  try {
    status.innerHTML = '<div class="mres-progress">📍 מאתר מיקום...</div>';
    const loc = await getMeasureLocation();
    if (measureAbort.signal.aborted) throw Object.assign(new Error('בוטל'), { name: 'AbortError' });
    if (!loc) showTransientBanner('לא הצלחתי לקבל מיקום. המדידה תתבצע, אבל בלי השוואה לנתוני האזור.', true, 6000);

    const result = await SpeedTest.run({
      mode,
      signal: measureAbort.signal,
      onProgress: (p) => {
        const pct = Math.round((p.progress || 0) * 100);
        const live = p.liveMbps != null ? ` · ${mFmt(p.liveMbps, 0)} Mbps` : '';
        status.innerHTML = `<div class="mres-progress">${PHASE_LABEL[p.phase] || ''} ${pct}%${live}
          <div class="mprog-track"><div class="mprog-fill" style="width:${pct}%"></div></div></div>`;
      },
    });
    status.innerHTML = '';
    const nativeSig = await getNativeSignal();
    const entry = MyMeasurements.add(result, { ...(loc || {}), operator, ...(nativeSig || {}) });
    renderMyMeasureMarkers();
    renderMeasureHistory();
    showTransientBanner(`✅ המדידה הושלמה: ⬇️ ${mFmt(entry.downloadMbps, 0)} Mbps`, false, 3500);
    await showMeasureResult(entry);
    if (loc) map.setView([loc.lat, loc.lon], Math.max(map.getZoom(), 14));
  } catch (e) {
    if (e && e.name === 'AbortError') {
      status.innerHTML = '<div class="mres-note">המדידה בוטלה.</div>';
    } else {
      console.error('[measure] מדידה נכשלה', e);
      status.innerHTML = `<div class="mres-note warn">המדידה נכשלה: ${mEsc(e && e.message || 'שגיאה לא ידועה')}. בדקו חיבור לאינטרנט ונסו שוב.</div>`;
    }
  } finally {
    setMeasureUi(false);
    measureAbort = null;
  }
}

async function exportMeasurements() {
  const json = MyMeasurements.exportJson();
  const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  try {
    if (isNative || !('download' in document.createElement('a'))) {
      await navigator.clipboard.writeText(json);
      showTransientBanner('📋 המדידות הועתקו ללוח. הדביקו אותן בהודעה/מסמך לשמירה.', false, 5000);
      return;
    }
    const blob = new Blob([json], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'my-measurements.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  } catch (e) {
    console.warn('[measure] ייצוא נכשל', e);
    showTransientBanner('הייצוא נכשל במכשיר הזה.', true, 4000);
  }
}

function wireMeasure() {
  if (!document.getElementById('measureSection')) return;
  const opSel = document.getElementById('measureOperator');
  const modeSel = document.getElementById('measureMode');
  opSel.innerHTML = '<option value="">בחרו מפעיל...</option>' +
    MocMeasurements.SELF_OPERATORS.map(o => `<option value="${o.id}">${o.label}</option>`).join('');
  modeSel.innerHTML = Object.entries(SpeedTest.MODES).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
  const savedOp = mLoad(MEASURE_OPERATOR_KEY), savedMode = mLoad(MEASURE_MODE_KEY);
  if (savedOp && MocMeasurements.SELF_OPERATORS.some(o => o.id === savedOp)) opSel.value = savedOp;
  if (savedMode && SpeedTest.MODES[savedMode]) modeSel.value = savedMode;

  myMeasureLayer = L.layerGroup().addTo(map);
  renderMyMeasureMarkers();
  renderMeasureHistory();

  document.getElementById('measureStartBtn').addEventListener('click', () => runMeasurement(false));
  document.getElementById('measureCancelBtn').addEventListener('click', () => { if (measureAbort) measureAbort.abort(); });
  document.getElementById('measureExportBtn').addEventListener('click', exportMeasurements);
  document.getElementById('measureClearBtn').addEventListener('click', (ev) => {
    const btn = ev.currentTarget;
    if (btn.dataset.armed !== '1') {
      // אישור בשתי לחיצות במקום confirm() (לא תמיד אמין ב-WebView)
      btn.dataset.armed = '1';
      btn.textContent = 'לחצו שוב לאישור מחיקה';
      setTimeout(() => { btn.dataset.armed = ''; btn.textContent = '🗑️ מחק הכל'; }, 4000);
      return;
    }
    btn.dataset.armed = '';
    btn.textContent = '🗑️ מחק הכל';
    MyMeasurements.clear();
    renderMyMeasureMarkers();
    renderMeasureHistory();
    document.getElementById('measureResult').innerHTML = '';
  });
  document.getElementById('toggleMyMeasures').addEventListener('change', (e) => {
    if (e.target.checked) map.addLayer(myMeasureLayer); else map.removeLayer(myMeasureLayer);
  });
}
