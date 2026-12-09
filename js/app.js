/**
 * app.js - לוגיקת המפה והממשק הראשי
 */

const ISRAEL_CENTER = [31.5, 34.9];
const ISRAEL_BOUNDS = L.latLngBounds([29.3, 34.0], [33.4, 35.9]);

// צבעים לפי דור רשת
const GEN_COLORS = { '2G': '#94a3b8', '3G': '#fbbf24', '4G': '#34d399', '5G': '#a855f7', 'אחר': '#475569', 'לא ידוע': '#64748b' };

// רדיוס כיסוי משוער בסיסי (מטרים) לפני התאמת צפיפות - הערכה גסה בלבד,
// ללא נתוני הספק/גובה תורן אמיתיים
const BASE_COVERAGE_RADIUS = { '2G': 1500, '3G': 900, '4G': 700, '5G': 350, 'אחר': 300, 'לא ידוע': 500 };

// --- אינדקס צפיפות מרחבי (grid) להתאמת רדיוס כיסוי לפי עירוני/כפרי ---
// היגיון: הרבה אנטנות קרובות = סביר שאזור עירוני צפוף -> רדיוס קטן יותר.
// מעט אנטנות בסביבה = כנראה אזור כפרי/פתוח -> רדיוס גדול יותר.
// זו עדיין הערכה גסה בלבד (ראו הבהרה בממשק), לא תחזית RF.
const DENSITY_CELL_DEG = 0.01; // ~1 ק"מ

function buildDensityIndex(antennas) {
  const grid = new Map();
  for (const a of antennas) {
    const key = `${Math.floor(a.lat / DENSITY_CELL_DEG)},${Math.floor(a.lon / DENSITY_CELL_DEG)}`;
    if (!grid.has(key)) grid.set(key, 0);
    grid.set(key, grid.get(key) + 1);
  }
  return grid;
}

function densityFactor(grid, lat, lon) {
  const cx = Math.floor(lat / DENSITY_CELL_DEG), cy = Math.floor(lon / DENSITY_CELL_DEG);
  let count = 0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      count += grid.get(`${cx + dx},${cy + dy}`) || 0;
    }
  }
  // count גבוה (עירוני צפוף) -> factor נמוך (רדיוס קטן)
  // count נמוך (כפרי/פתוח) -> factor גבוה (רדיוס גדול)
  if (count >= 15) return 0.6;
  if (count >= 8) return 0.8;
  if (count >= 4) return 1.0;
  if (count >= 2) return 1.3;
  return 1.8;
}

let densityIndex = null;
let medianPowerByGen = {}; // מחושב מהנתונים בפועל לאחר הטעינה - ראו computeMedianPower

function computeMedianPower(antennas) {
  const byGen = {};
  for (const a of antennas) {
    const v = a.props.maxPowerDensity;
    if (typeof v !== 'number' || isNaN(v) || v <= 0) continue;
    const gen = a.props.generation;
    (byGen[gen] = byGen[gen] || []).push(v);
  }
  const medians = {};
  for (const [gen, vals] of Object.entries(byGen)) {
    vals.sort((a, b) => a - b);
    medians[gen] = vals[Math.floor(vals.length / 2)];
  }
  return medians;
}

/**
 * מתאים את הרדיוס הבסיסי (לפי דור רשת + צפיפות) בהתבסס על הספק השידור
 * התיאורטי האמיתי של האנטנה הספציפית הזו (מתוך היתר הקרינה), יחסית
 * לחציון ההספק של אנטנות אחרות מאותו דור רשת בכל הארץ. פיזיקלית: אובדן
 * מרחב חופשי (Free-Space Path Loss) גורם לכך שההספק המתקבל יורד ביחס
 * ל-1/מרחק², כך שעבור סף קליטה קבוע, המרחק המקסימלי גדל ביחס ל-sqrt(הספק).
 * זו עדיין הערכה (חסרים גובה/אזימוט/דגם), אבל מבוססת נתון אמיתי ולא ניחוש.
 */
function powerAdjustedRadius(a, baseRadius) {
  const v = a.props.maxPowerDensity;
  const median = medianPowerByGen[a.props.generation];
  if (typeof v !== 'number' || isNaN(v) || v <= 0 || !median || median <= 0) return baseRadius;
  const factor = Math.sqrt(v / median);
  const clamped = Math.min(Math.max(factor, 0.5), 2.0); // מגבילים קיצוניות של חריגים
  return Math.round(baseRadius * clamped);
}

function coverageRadiusFor(a) {
  const base = BASE_COVERAGE_RADIUS[a.props.generation] || 500;
  const densityAdjusted = densityIndex ? Math.round(base * densityFactor(densityIndex, a.lat, a.lon)) : base;
  return powerAdjustedRadius(a, densityAdjusted);
}

// צבעי ברירת מחדל למפעילים (יעודכן דינמית אם מזוהים מפעילים נוספים בנתונים)
const OPERATOR_COLORS = {
  'סלקום': '#f97316', 'פלאפון': '#3b82f6', 'פרטנר': '#3b82f6',
  'הוט מובייל': '#eab308', 'גולן טלקום': '#ec4899', 'פלאפון-פרטנר': '#3b82f6',
  'PHI': '#22c55e', "פי.אייץ'.איי": '#22c55e', 'לא ידוע': '#9ca3af',
};

let map, clusterGroup, plainLayerGroup, coverageLayer, plannedLayer, reportsLayer, canvasRenderer;
let markersById = new Map();
let visibleFilteredAntennas = [];
let allAntennas = [];
let reportMode = false;
let state = {
  generations: new Set(['2G', '3G', '4G', '5G', 'אחר', 'לא ידוע']),
  operators: new Set(),
  showCoverage: true,
  useCluster: true,
  showPlanned: false,
  showReports: true,
};

function initMap() {
  map = L.map('map', { zoomControl: false, minZoom: 6, maxZoom: 19 })
    .setView(ISRAEL_CENTER, 8);
  L.control.zoom({ position: 'bottomright' }).addTo(map);

  const streets = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors', maxZoom: 19,
  });
  const satellite = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Tiles &copy; Esri', maxZoom: 19,
  });

  streets.addTo(map);
  // "מפה כהה" אינה שכבת אריחים נפרדת (ספקים חיצוניים לזה דרשו לאחרונה
  // מפתח API ונשברו) - במקום זאת מפעילים פילטר CSS שהופך את אריחי
  // מפת הרחובות הרגילה לכהה. אמין לגמרי כי אין תלות בספק שלישי נוסף.
  window._basemaps = { streets, satellite };

  document.querySelectorAll('input[name="basemap"]').forEach(radio => {
    radio.addEventListener('change', (e) => {
      const val = e.target.value;
      const mapEl = document.getElementById('map');
      if (val === 'dark') {
        Object.values(window._basemaps).forEach(l => map.removeLayer(l));
        streets.addTo(map);
        mapEl.classList.add('dark-tiles');
      } else {
        mapEl.classList.remove('dark-tiles');
        Object.values(window._basemaps).forEach(l => map.removeLayer(l));
        window._basemaps[val].addTo(map);
      }
    });
  });

  canvasRenderer = L.canvas({ padding: 0.5 }); // ציור מהיר בהרבה מ-SVG לאלפי מעגלי כיסוי

  clusterGroup = L.markerClusterGroup({ maxClusterRadius: 55, disableClusteringAtZoom: 17 });
  plainLayerGroup = L.layerGroup();
  coverageLayer = L.layerGroup();
  plannedLayer = L.layerGroup();
  reportsLayer = L.layerGroup();

  map.addLayer(clusterGroup);
  map.addLayer(coverageLayer);
  map.addLayer(reportsLayer);

  map.fitBounds(ISRAEL_BOUNDS);

  // בזום/תזוזה - מרעננים רק את מעגלי הכיסוי (לא בונים מחדש את כל
  // המרקרים) כי הם היחידים שתלויים בתצוגה הנוכחית (viewport culling)
  let coverageRefreshTimer = null;
  map.on('moveend zoomend', () => {
    clearTimeout(coverageRefreshTimer);
    coverageRefreshTimer = setTimeout(renderCoverageInViewport, 150);
  });

  // לחיצה על המפה במצב "סיכה" -> נועצים/מזיזים את הסיכה החופשית לשם
  // (לא מריצים מכרז אוטומטית - זו פעולה נפרדת מתוך הפופ-אפ של הסיכה)
  map.on('click', (e) => {
    if (reportMode) { openReportForm(e.latlng); return; }
    // לחיצה רגילה על שטח ריק במפה תמיד נועצת/מזיזה את הסיכה החופשית -
    // בלי צורך "להפעיל מצב" קודם (בדיוק כמו Google Maps). "מצב סיכה"
    // עדיין קיים כאופציה נפרדת רק בשביל המקרה שרוצים לנעוץ בדיוק מעל
    // אנטנה/אשכול קיימים (שאחרת יפתחו את הפופ-אפ שלהם, ראו למטה).
    placeTenderPin(e.latlng.lat, e.latlng.lng);
  });

  // אם המשתמש לוחץ ישירות על אנטנה/אשכול בזמן מצב-סיכה - גם זה אמור
  // לנעוץ את הסיכה (לא לפתוח את הפופ-אפ של האנטנה או לזום לתוך
  // האשכול), אחרת חלק ניכר מהמפה "בולע" קליקים בלי לנעוץ שום דבר
  clusterGroup.on('click', (e) => {
    if (tenderMode) { L.DomEvent.stop(e); placeTenderPin(e.latlng.lat, e.latlng.lng); }
  });
  clusterGroup.on('clusterclick', (e) => {
    if (tenderMode) { placeTenderPin(e.latlng.lat, e.latlng.lng); }
  });
}

/* ================= מכרז ספקים + סיכה חופשית ================= */

let tenderMode = false;
let tenderMarker = null;

function setTenderMode(on) {
  tenderMode = on;
  if (on && reportMode) setReportMode(false);
  if (on) closeSidePanel(); // אחרת בנייד הפאנל/ה-overlay חוסמים את הקליק על המפה
  const btn = document.getElementById('tenderModeBtn');
  btn.classList.toggle('active', on);
  btn.textContent = on ? '❌ בטל (עכשיו קליק על אנטנה ינעץ סיכה שם)' : '🎯 נעץ סיכה גם מעל אנטנות (לא רק בשטח פנוי)';
  document.getElementById('map').style.cursor = on ? 'crosshair' : '';
}

function buildPinPopupContent(latlng) {
  return `
    <div class="popup-title">📍 נקודה נבחרת</div>
    <div class="popup-row" style="color:#6b7280;margin-bottom:8px">${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)}</div>
    <div class="popup-row" style="color:#9ca3af;font-size:11px;margin-bottom:8px">גררו את הסיכה לכל מקום על המפה כדי לכוון בדיוק</div>
    <button class="adv-coverage-btn tender-pin-run-btn">🏆 הרץ מכרז ספקים כאן</button>
    <button class="secondary-btn tender-pin-save-btn" style="margin-top:6px">⭐ שמור ככתובת שמורה</button>
    <button class="tender-pin-remove-btn" style="margin-top:6px;width:100%;background:transparent;border:1px solid #f87171;color:#f87171;border-radius:8px;padding:6px;cursor:pointer;font-size:11.5px">🗑️ הסר סיכה</button>
  `;
}

/** יוצר את הסיכה הנגררת אם היא עוד לא קיימת, או פשוט מזיז אותה למיקום נתון */
function ensureTenderMarker(lat, lon) {
  const latlng = L.latLng(lat, lon);

  if (!tenderMarker) {
    tenderMarker = L.marker(latlng, {
      draggable: true,
      icon: L.divIcon({
        className: '',
        html: `<div style="font-size:30px;line-height:1;filter:drop-shadow(0 2px 3px rgba(0,0,0,.5))">📍</div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 30],
      }),
    }).addTo(map);

    // הפופ-אפ נבנה מחדש בכל פתיחה מתוך המיקום *הנוכחי* של הסיכה (לא
    // מיקום שנתפס ב-closure) - כך שאחרי גרירה הכפתורים תמיד פועלים
    // על המיקום העדכני ביותר, לא הישן
    tenderMarker.on('popupopen', () => {
      const popupEl = tenderMarker.getPopup()._contentNode;
      popupEl.querySelector('.tender-pin-run-btn').addEventListener('click', () => {
        const p = tenderMarker.getLatLng();
        runTenderAt(p.lat, p.lng);
      });
      popupEl.querySelector('.tender-pin-save-btn').addEventListener('click', () => {
        const p = tenderMarker.getLatLng();
        const label = prompt('שם לכתובת השמורה:', 'המיקום שסומן');
        if (label === null) return;
        SavedAddresses.add({ label: label || 'מיקום שמור', lat: p.lat, lon: p.lng, radius: 500 });
        SavedAddresses.requestPermission();
        renderSavedAddresses();
        map.closePopup();
      });
      popupEl.querySelector('.tender-pin-remove-btn').addEventListener('click', () => {
        map.removeLayer(tenderMarker);
        tenderMarker = null;
      });
    });

    // אחרי גרירה - מרעננים את תוכן הפופ-אפ (הקואורדינטות המוצגות) ופותחים
    // אותו מחדש כדי לתת משוב מיידי על המיקום החדש
    tenderMarker.on('dragend', () => {
      tenderMarker.setPopupContent(buildPinPopupContent(tenderMarker.getLatLng()));
      tenderMarker.openPopup();
    });
  } else {
    tenderMarker.setLatLng(latlng);
  }

  tenderMarker.bindPopup(buildPinPopupContent(latlng));
  return tenderMarker;
}

/** נועצים סיכה חופשית ופותחים את הפופ-אפ שלה (בלי להריץ מכרז אוטומטית) */
function placeTenderPin(lat, lon) {
  const marker = ensureTenderMarker(lat, lon);
  marker.openPopup();
}

function tenderGenBadges(entry) {
  const order = ['5G', '4G', '3G', '2G', 'אחר', 'לא ידוע'];
  return order
    .filter(g => entry.byGeneration[g])
    .map(g => `<span class="tender-gen-chip">${g}: ${Math.round(entry.byGeneration[g].score)}</span>`)
    .join('');
}

const TERRAIN_SOURCE_LABEL = {
  precomputed: '✓ מבוסס תבליט+תכסית (מוכן מראש)',
  live: '✓ מבוסס תבליט (חושב עכשיו)',
  fallback: '⚠️ הערכת מרחק בלבד (אין נתוני תבליט זמינים)',
  pending: '⏳ בודק תבליט ותכסית...',
};
const TERRAIN_SOURCE_COLOR = { precomputed: '#34d399', live: '#38bdf8', fallback: '#fbbf24', pending: '#9ca3af' };

/* ---------- מדידות בפועל (משרד התקשורת/Ookla) במכרז ---------- */
// מצב: 'idle' | 'loading' | 'ready' | 'failed'. tenderMoc = סיכום נתונים לנקודה הנוכחית.
let tenderMoc = null;
let tenderMocStatus = 'idle';

function tmEsc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function tmLtr(s) { return '<span dir="ltr">' + s + '</span>'; } // מספרים/אימוג'י בכיוון LTR בתוך טקסט עברי, כדי שהסדר לא יתהפך
function tmMetrics(dl, ul, lat) {
  return `<div class="mmetrics"><span>⬇️ <b>${tmNum(dl)}</b> Mbps</span><span>⬆️ <b>${tmNum(ul)}</b> Mbps</span><span>⏱️ <b>${tmNum(lat)}</b> ms</span></div>`;
}
function tmTests(n) { return n === 1 ? 'מדידה אחת' : n + ' מדידות'; }
function tmNum(n, d) { return (typeof n === 'number' && isFinite(n)) ? n.toFixed(d == null ? 0 : d) : '—'; }

/** ממוצע משוקלל (לפי כמות מדידות) של שורות "כל הטכנולוגיות" של מפעילי הקבוצה (למשל הוט+פרטנר) */
function tenderOpMeasured(moc) {
  if (!moc || !moc.speedOps || !moc.speedOps.length) return null;
  let tests = 0, dl = 0, ul = 0, lat = 0, ulW = 0, latW = 0, res = 8;
  for (const o of moc.speedOps) {
    const r = o.techs.all;
    if (!r || !(r.tests > 0)) continue;
    tests += r.tests; dl += r.download * r.tests;
    if (r.upload > 0) { ul += r.upload * r.tests; ulW += r.tests; }
    if (r.latency > 0) { lat += r.latency * r.tests; latW += r.tests; }
    res = Math.min(res, r.resolution);
  }
  if (!tests) return null;
  return {
    download: dl / tests, upload: ulW ? ul / ulW : null, latency: latW ? lat / latW : null,
    tests, resolution: res, areaKm2: MocMeasurements.HEX_AREA_KM2[res],
    low: tests < MocMeasurements.MIN_SPEED_TESTS,
  };
}

function tenderMeasuredHtml(r) {
  if (tenderMocStatus === 'loading') return '<div class="tender-measured"><div class="tm-note">⏳ טוען מדידות בפועל מהאזור...</div></div>';
  if (tenderMocStatus === 'failed') return '<div class="tender-measured"><div class="tm-note">מדידות בפועל לא זמינות כרגע (שירות משרד התקשורת לא נענה).</div></div>';
  if (tenderMocStatus !== 'ready') return '';
  const moc = MocMeasurements.forOurOperator(tenderMoc, r.operator);
  const m = tenderOpMeasured(moc);
  const sigChips = moc && moc.signal ? ['5G', '4G'].filter(t => moc.signal[t]).map(t => {
    const sg = moc.signal[t], q = MocMeasurements.rsrpQuality(sg.rsrp);
    return `<span class="tm-chip" style="border-color:${q.color};color:${q.color}">${tmLtr(`${t} ${sg.kind} ${tmNum(sg.rsrp)} dBm`)} · ${q.label}${sg.lowConfidence ? ' · מעט דגימות' : ''}</span>`;
  }).join('') : '';
  if (!m && !sigChips) return '<div class="tender-measured"><div class="tm-note">אין מספיק מדידות בפועל לאזור הזה.</div></div>';

  const multi = moc.speedOps.length > 1;
  const techChips = moc.speedOps.flatMap(o => ['5G', '4G'].filter(t => o.techs[t] && o.techs[t].tests > 0)
    .map(t => `<span class="tm-chip">${multi ? tmEsc(o.label) + ' ' : ''}${tmLtr(`${t} ⬇️ ${tmNum(o.techs[t].download)} Mbps`)} · ${tmTests(o.techs[t].tests)}</span>`)).join('');

  const line = m
    ? `<div class="tm-main">${tmMetrics(m.download, m.upload, m.latency)}
         <div class="tm-sub">${tmTests(m.tests)} · תא כ-${m.areaKm2} קמ״ר</div></div>
       ${m.low ? '<div class="tm-note warn">מעט מדידות - פחות אמין.</div>' : ''}
       ${m.resolution < 8 ? '<div class="tm-note">אין מספיק מדידות בתא הקטן, הנתון הוא לאזור רחב יותר.</div>' : ''}`
    : '';
  return `<div class="tender-measured">
      <div class="tm-head">📊 מדידות בפועל באזור</div>
      ${line}
      ${techChips || sigChips ? `<div class="tm-chips">${techChips}${sigChips}</div>` : ''}
    </div>`;
}

/** שורת סיכום: מי המהיר בפועל, והאם זה שונה מהדירוג לפי הערכת האנטנות + מפעילים בלי אנטנות במאגר שלנו */
function tenderMeasuredSummaryHtml(results) {
  if (tenderMocStatus !== 'ready' || !tenderMoc) return '';
  const measured = results
    .map(r => ({ r, m: tenderOpMeasured(MocMeasurements.forOurOperator(tenderMoc, r.operator)) }))
    .filter(x => x.m && !x.m.low);
  let html = '';
  if (measured.length >= 2) {
    measured.sort((a, b) => b.m.download - a.m.download);
    const top = measured[0];
    const diff = top.r.operator !== results[0].operator;
    html += `<div class="tender-measured-top">🏁 לפי מדידות בפועל, <b>${tmEsc(top.r.operator)}</b> המהיר ביותר באזור (${tmLtr(`⬇️ ${tmNum(top.m.download)} Mbps`)}).${diff ? ' זה שונה מהדירוג לפי הערכת האנטנות.' : ' זה תואם את הדירוג לפי הערכת האנטנות.'}</div>`;
  }
  const extras = MocMeasurements.extraOperators(tenderMoc, results.map(r => r.operator));
  if (extras.length) {
    html += `<div class="tm-note">מפעילים נוספים עם מדידות באזור (אין להם אנטנות במאגר שלנו): ` + extras.map(o => {
      const a = o.techs.all || Object.values(o.techs)[0];
      return `${tmEsc(o.label)} ${tmLtr(`⬇️${tmNum(a.download)} Mbps`)} (${tmTests(a.tests)}${a.lowConfidence ? ', מעט' : ''})`;
    }).join(' · ') + `</div>`;
  }
  return html;
}

function renderTenderResults(tender) {
  const content = document.getElementById('infoSheetContent');
  const { results, point, terrainStats, pending } = tender;

  if (!results.length) {
    if (pending) return; // עוד אין שום מועמד לדווח עליו - נשארים על מסך הטעינה
    content.innerHTML = `
      <div class="tender-title">🏆 מכרז ספקים</div>
      <div class="tender-subtitle">${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}</div>
      <div class="tender-empty">לא נמצאו אנטנות בטווח ${(tender.searchRadius / 1000).toFixed(0)} ק"מ מהנקודה הזו</div>
    `;
  } else {
    const rows = results.map((r, i) => {
      const src = r.bestTerrainSource || 'pending';
      return `
      <div class="tender-row ${i === 0 ? 'winner' : ''}">
        <div class="tender-row-head">
          <span class="tender-rank">${i === 0 ? '🏆' : `#${i + 1}`}</span>
          <span class="tender-op-name">${r.operator}</span>
          <span class="tender-score">${Math.round(r.bestScore)}/100</span>
        </div>
        <div class="tender-bar-bg"><div class="tender-bar-fill" style="width:${Math.round(r.bestScore)}%"></div></div>
        <div class="tender-meta">אנטנה מובילה: ${Math.round(r.bestDistance)} מ' (${r.bestGeneration}) · ${r.antennaCount} אנטנות בטווח</div>
        <div class="tender-gen-breakdown">${tenderGenBadges(r)}</div>
        ${tenderMeasuredHtml(r)}
        <div class="tender-los-status" style="color:${TERRAIN_SOURCE_COLOR[src]}">${TERRAIN_SOURCE_LABEL[src]}</div>
      </div>
    `;
    }).join('');

    const liveNote = pending
      ? `<div class="tender-meta" style="margin-bottom:10px;color:#38bdf8">🔄 מדייק תוצאות בזמן אמת... (${terrainStats.precomputed + terrainStats.live + terrainStats.fallback}/${terrainStats.total} אנטנות נבדקו)</div>`
      : '';
    const statsLine = (terrainStats && !pending)
      ? `<div class="tender-meta" style="margin-bottom:10px">מתוך ${terrainStats.total} אנטנות בטווח: ${terrainStats.precomputed} עם תבליט+תכסית מוכנים מראש, ${terrainStats.live} חושבו עכשיו, ${terrainStats.fallback} הערכת מרחק בלבד</div>`
      : '';

    content.innerHTML = `
      <div class="tender-title">🏆 מכרז ספקים</div>
      <div class="tender-subtitle">${point.lat.toFixed(5)}, ${point.lon.toFixed(5)} · טווח חיפוש ${(tender.searchRadius / 1000).toFixed(0)} ק"מ</div>
      ${liveNote}
      ${statsLine}
      ${tenderMeasuredSummaryHtml(results)}
      ${rows}
      <div class="tender-disclaimer">📊 "מדידות בפועל" הן מדידות Ookla שאסף משרד התקשורת (1.4-1.10.2026), לפי תא בגודל כ-0.7 קמ״ר, ולא תחזית: באזורים דלילים יש מעט מדידות. הציון /100 לעומת זאת הוא הערכה, מבוססת על תבליט (קו-ראייה), תכסית (יער/עירוני/מים) כשזמינים, דור רשת, והספק תיאורטי (אם ידוע במאגר). כשיש כמה אנטנות של אותו מפעיל בטווח - הציון משקף את הטובה מביניהן.</div>
    `;
  }

  document.getElementById('infoSheet').classList.remove('hidden');
}

// עוטפים את הרינדור ב-throttle קל: אם יש הרבה אנטנות בטווח (אזור
// עירוני צפוף) ועדכונים מגיעים מהר מאוד זה אחרי זה, לא בונים מחדש את
// כל ה-DOM על כל עדכון בודד (מרצד) - מגבילים לכל היותר לעדכון אחד
// כל ~120ms, אבל תמיד מבטיחים שהעדכון האחרון (הסופי) יוצג.
let tenderRenderTimer = null;
let tenderLatestSnapshot = null;
function scheduleTenderRender(snapshot) {
  tenderLatestSnapshot = snapshot;
  if (tenderRenderTimer) return;
  tenderRenderTimer = setTimeout(() => {
    tenderRenderTimer = null;
    renderTenderResults(tenderLatestSnapshot);
  }, 120);
}

async function runTenderAt(lat, lon, allowedGenerations) {
  lastTenderPoint = { lat, lon };
  // מדידות בפועל (משרד התקשורת) נשלפות במקביל לחישוב התבליט, ומרעננות את
  // התצוגה כשהן מגיעות. כשל לא משפיע על המכרז עצמו.
  tenderMoc = null;
  tenderMocStatus = 'loading';
  tenderLatestSnapshot = null; // שלא יוצג בטעות snapshot של נקודה קודמת
  const mocPoint = { lat, lon };
  MocMeasurements.fetchAt(lat, lon).then(summary => {
    if (!lastTenderPoint || lastTenderPoint.lat !== mocPoint.lat || lastTenderPoint.lon !== mocPoint.lon) return; // המשתמש עבר לנקודה אחרת
    tenderMoc = summary;
    tenderMocStatus = summary.ok ? 'ready' : 'failed';
    if (tenderLatestSnapshot) renderTenderResults(tenderLatestSnapshot);
  }).catch(() => {
    if (lastTenderPoint && lastTenderPoint.lat === mocPoint.lat && lastTenderPoint.lon === mocPoint.lon) {
      tenderMocStatus = 'failed';
      if (tenderLatestSnapshot) renderTenderResults(tenderLatestSnapshot);
    }
  });
  ensureTenderMarker(lat, lon); // מבטיח שהסיכה החופשית קיימת/מוזזת לכאן, בלי לפתוח את הפופ-אפ הקטנה שלה (יש לנו את פאנל התוצאות המלא בהמשך)

  if (!allAntennas.length) {
    document.getElementById('infoSheetContent').innerHTML = '<div class="tender-empty">הנתונים עדיין נטענים, נסה שוב עוד רגע</div>';
    document.getElementById('infoSheet').classList.remove('hidden');
    return;
  }

  renderTenderFilterBar(lat, lon, allowedGenerations);
  document.getElementById('infoSheetContent').innerHTML = '<div class="tender-empty">⏳ מוצא אנטנות בטווח...</div>';
  document.getElementById('infoSheet').classList.remove('hidden');

  const candidateAntennas = allowedGenerations
    ? allAntennas.filter(a => allowedGenerations.has(a.props.generation))
    : allAntennas;

  await OperatorTender.runTender(lat, lon, candidateAntennas, coverageRadiusFor, scheduleTenderRender);
  // ה-await מסתיים אחרי שכל השלבים הושלמו, אבל תוצאות הביניים כבר
  // הוצגו בדרך דרך scheduleTenderRender - אין צורך ברינדור נוסף כאן
}

const TENDER_ALL_GENERATIONS = ['5G', '4G', '3G', '2G', 'אחר', 'לא ידוע'];
let lastTenderPoint = null;

function renderTenderFilterBar(lat, lon, currentlySelected) {
  const bar = document.getElementById('tenderFilterBar');
  const selected = currentlySelected || new Set(TENDER_ALL_GENERATIONS);
  bar.innerHTML = `
    <div class="tender-filter-title">🎯 סנן לפי דור רשת ולהרצה ממוקדת:</div>
    <div class="tender-filter-chips">
      ${TENDER_ALL_GENERATIONS.map(g => `
        <label class="tender-filter-chip">
          <input type="checkbox" value="${g}" ${selected.has(g) ? 'checked' : ''}>${g}
        </label>
      `).join('')}
    </div>
    <button id="tenderRerunBtn" class="secondary-btn tender-rerun-btn">🔄 הרץ מכרז ממוקד עם הסינון שנבחר</button>
  `;
  bar.classList.remove('hidden');
  bar.querySelector('#tenderRerunBtn').addEventListener('click', () => {
    const chosen = new Set([...bar.querySelectorAll('input:checked')].map(i => i.value));
    if (!chosen.size) { showTransientBanner('צריך לבחור לפחות דור רשת אחד', true, 4000); return; }
    runTenderAt(lat, lon, chosen);
  });
}

function openReportForm(latlng) {
  const html = `
    <div class="report-popup-form">
      <b>דיווח נקודת קליטה חלשה</b>
      <select id="rf-operator">
        <option value="">מפעיל (לא חובה)</option>
        <option>סלקום</option><option>פלאפון</option><option>פרטנר</option>
        <option>הוט מובייל</option><option>גולן טלקום</option>
      </select>
      <textarea id="rf-note" rows="2" placeholder="תיאור קצר (למשל: אין קליטה בתוך הבניין)"></textarea>
      <button id="rf-save">שמור דיווח</button>
    </div>`;
  const popup = L.popup().setLatLng(latlng).setContent(html).openOn(map);
  setTimeout(() => {
    const btn = document.getElementById('rf-save');
    if (!btn) return;
    btn.addEventListener('click', () => {
      const operator = document.getElementById('rf-operator').value;
      const note = document.getElementById('rf-note').value;
      Reports.add({ lat: latlng.lat, lon: latlng.lng, operator, note });
      map.closePopup();
      renderReports();
      setReportMode(false);
    });
  }, 0);
}

function renderReports() {
  reportsLayer.clearLayers();
  if (!state.showReports) { renderReportsList(); return; }
  for (const r of Reports.getAll()) {
    const marker = L.marker([r.lat, r.lon], {
      icon: L.divIcon({
        className: '',
        html: `<div style="width:16px;height:16px;border-radius:50% 50% 50% 0;background:#f87171;border:2px solid #fff;transform:rotate(-45deg)"></div>`,
        iconSize: [16, 16],
      }),
    });
    marker.bindPopup(`
      <div class="popup-title">דיווח קליטה חלשה</div>
      ${r.operator ? `<div class="popup-row"><b>מפעיל:</b> ${r.operator}</div>` : ''}
      ${r.note ? `<div class="popup-row">${r.note}</div>` : ''}
      <div class="popup-row" style="color:#6b7280">${new Date(r.createdAt).toLocaleDateString('he-IL')}</div>
    `);
    marker.on('click', () => {
      if (tenderMode) placeTenderPin(r.lat, r.lon);
    });
    reportsLayer.addLayer(marker);
  }
  renderReportsList();
}

function renderReportsList() {
  const list = document.getElementById('reportsList');
  const reports = Reports.getAll();
  if (!reports.length) { list.innerHTML = '<div class="mini-empty">אין דיווחים עדיין</div>'; return; }
  list.innerHTML = '';
  reports.slice().reverse().forEach(r => {
    const row = document.createElement('div');
    row.className = 'mini-item';
    row.innerHTML = `<span class="mi-label">${r.note || r.operator || 'דיווח'} · ${new Date(r.createdAt).toLocaleDateString('he-IL')}</span><button title="מחק">✕</button>`;
    row.querySelector('button').addEventListener('click', () => {
      Reports.remove(r.id);
      renderReports();
    });
    list.appendChild(row);
  });
}

function setReportMode(on) {
  reportMode = on;
  if (on && tenderMode) setTenderMode(false);
  if (on) closeSidePanel(); // אחרת בנייד הפאנל/ה-overlay חוסמים את הקליק על המפה
  const btn = document.getElementById('reportModeBtn');
  btn.classList.toggle('active', on);
  btn.textContent = on ? '❌ בטל מצב דיווח (לחץ על המפה)' : '📍 סמן נקודת קליטה חלשה על המפה';
  document.getElementById('map').style.cursor = on ? 'crosshair' : '';
}

/* ================= כתובות שמורות + התראות ================= */

function renderSavedAddresses() {
  const list = document.getElementById('savedAddressesList');
  const addresses = SavedAddresses.getAll();
  if (!addresses.length) { list.innerHTML = '<div class="mini-empty">אין כתובות שמורות</div>'; return; }
  list.innerHTML = '';
  addresses.forEach(addr => {
    const row = document.createElement('div');
    row.className = 'mini-item';
    row.innerHTML = `<span class="mi-label">⭐ ${addr.label}</span><button title="הסר">✕</button>`;
    row.querySelector('.mi-label').style.cursor = 'pointer';
    row.querySelector('.mi-label').addEventListener('click', () => map.setView([addr.lat, addr.lon], 16));
    row.querySelector('button').addEventListener('click', () => {
      SavedAddresses.remove(addr.id);
      renderSavedAddresses();
    });
    list.appendChild(row);
  });
}

function showAlertBanner(html) {
  const banner = document.getElementById('alertBanner');
  banner.innerHTML = `<button class="close-alert">✕</button>${html}`;
  banner.classList.remove('hidden');
  banner.querySelector('.close-alert').addEventListener('click', () => banner.classList.add('hidden'));
}

function checkAddressAlerts() {
  const addresses = SavedAddresses.getAll();
  if (!addresses.length || !allAntennas.length) return;
  let messages = [];
  for (const addr of addresses) {
    const newOnes = SavedAddresses.checkNewAntennas(addr, allAntennas);
    if (newOnes.length) {
      const gens = newOnes.map(a => a.props.generation).join(', ');
      messages.push(`<div class="popup-row">📡 <b>${newOnes.length}</b> אנטנות חדשות ליד <b>${addr.label}</b> (${gens})</div>`);
      SavedAddresses.notify('אנטנה חדשה בקרבתך!', `${newOnes.length} אנטנות חדשות ליד ${addr.label}`);
    }
  }
  if (messages.length) {
    showAlertBanner(`<div class="popup-title">עדכוני אנטנות</div>${messages.join('')}`);
  }
}

function genDot(gen) {
  return `<span class="gen-badge" style="background:${GEN_COLORS[gen] || '#64748b'}">${gen}</span>`;
}

function makeIcon(color) {
  return L.divIcon({
    className: '',
    html: `<div style="width:14px;height:14px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 0 4px rgba(0,0,0,.5)"></div>`,
    iconSize: [14, 14],
  });
}

function buildPopup(a) {
  const p = a.props;
  const addr = [p.street, p.houseNumber].filter(Boolean).join(' ');
  const powerLine = (typeof p.maxPowerDensity === 'number')
    ? `<div class="popup-row"><b>הספק תיאורטי מרבי:</b> ${p.maxPowerDensity} µW/סמ"ר</div>` : '';
  const healthLine = (typeof p.healthPercent === 'number')
    ? `<div class="popup-row"><b>% מסף בריאות (מדידה):</b> ${p.healthPercent}%</div>` : '';
  return `
    <div class="popup-title">${p.operator || 'מפעיל לא ידוע'}</div>
    <div class="popup-row">${p.allGenerations && p.allGenerations.length > 1 ? p.allGenerations.map(genDot).join(' ') : genDot(p.generation)} ${p.status ? '<span style="color:#9ca3af">(' + p.status + ')</span>' : ''}</div>
    ${addr ? `<div class="popup-row"><b>כתובת:</b> ${addr}</div>` : ''}
    ${p.city ? `<div class="popup-row"><b>יישוב:</b> ${p.city}</div>` : ''}
    ${p.siteType ? `<div class="popup-row"><b>סוג אתר:</b> ${p.siteType}</div>` : ''}
    ${powerLine}
    ${healthLine}
    ${p.id ? `<div class="popup-row"><b>מזהה מוקד:</b> ${p.id}</div>` : ''}
    <div class="popup-row" style="margin-top:6px;color:#6b7280">מיקום: ${a.lat.toFixed(5)}, ${a.lon.toFixed(5)}</div>
    <button class="adv-coverage-btn">🔬 חשב כיסוי מדויק יותר (תבליט+תכסית, בטא)</button>
    <div class="adv-coverage-status"></div>
  `;
}

let advancedCoverageLayer = null;

async function runAdvancedCoverage(a, marker) {
  const popupEl = marker.getPopup()._contentNode;
  const btn = popupEl.querySelector('.adv-coverage-btn');
  const statusEl = popupEl.querySelector('.adv-coverage-status');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ מחשב תבליט + תכסית (עד כמה שניות)...'; }

  try {
    const baseRadius = coverageRadiusFor(a);
    const { polygon, usedClutter, source, computedAt, clutterSource } = await TerrainCoverage.computeCoverage(a, baseRadius);

    if (advancedCoverageLayer) map.removeLayer(advancedCoverageLayer);
    advancedCoverageLayer = L.polygon(polygon, {
      color: '#f97316', weight: 2, dashArray: '6 4',
      fillColor: '#f97316', fillOpacity: 0.15,
    }).addTo(map);

    const clutterNote = usedClutter
      ? ` + תכסית (יער/עירוני/מים${clutterSource === 'live' ? ', ישיר מ-OSM' : ''})`
      : ' (תכסית לא זמינה כרגע - רק תבליט)';
    const sourceNote = source === 'precomputed'
      ? ` <span style="color:#34d399">(מוכן מראש${computedAt ? ', מ-' + new Date(computedAt).toLocaleDateString('he-IL') : ''})</span>`
      : ' <span style="color:#9ca3af">(חושב עכשיו בזמן אמת)</span>';
    if (statusEl) statusEl.innerHTML = `<div class="popup-row" style="color:#f97316">✓ מוצג "ענן" מבוסס תבליט${clutterNote}${sourceNote} - עדיין הערכה, לא מדידת הספק אמיתית</div>`;
    if (btn) { btn.textContent = '🔬 חשב שוב'; btn.disabled = false; }
  } catch (e) {
    console.error(e);
    if (statusEl) statusEl.innerHTML = '<div class="popup-row" style="color:#f87171">שגיאה בחישוב (שירות נתוני חוץ לא זמין כרגע)</div>';
    if (btn) { btn.textContent = '🔬 חשב כיסוי מדויק יותר (תבליט+תכסית, בטא)'; btn.disabled = false; }
  }
}

function passesFilter(a) {
  const p = a.props;
  if (!state.generations.has(p.generation)) return false;
  if (state.operators.size > 0 && !state.operators.has(p.operator)) return false;
  return true;
}

function renderAntennas() {
  clusterGroup.clearLayers();
  plainLayerGroup.clearLayers();
  plannedLayer.clearLayers();

  let visibleCount = 0;
  markersById.clear();
  visibleFilteredAntennas = [];

  const source = state.useCluster ? clusterGroup : plainLayerGroup;
  if (!state.useCluster && !map.hasLayer(plainLayerGroup)) map.addLayer(plainLayerGroup);
  if (state.useCluster && !map.hasLayer(clusterGroup)) map.addLayer(clusterGroup);
  if (state.useCluster && map.hasLayer(plainLayerGroup)) map.removeLayer(plainLayerGroup);
  if (!state.useCluster && map.hasLayer(clusterGroup)) map.removeLayer(clusterGroup);

  // בונים מערך של כל המרקרים ומוסיפים בבת אחת (addLayers) במקום
  // addLayer בלולאה - שיפור ביצועים משמעותי ל-Leaflet.markercluster
  // עם אלפי נקודות (מומלץ רשמית ע"י התיעוד של הספרייה לנתונים גדולים)
  const markersToAdd = [];

  for (const a of allAntennas) {
    if (!passesFilter(a)) continue;
    visibleCount++;
    visibleFilteredAntennas.push(a);
    const color = OPERATOR_COLORS[a.props.operator] || GEN_COLORS[a.props.generation] || '#38bdf8';
    const marker = L.marker([a.lat, a.lon], { icon: makeIcon(color) });
    marker.bindPopup(() => buildPopup(a)); // פונקציה עצלה - בונים HTML רק כשבאמת פותחים פופ-אפ, לא מראש לכל 8000+ מרקרים
    marker.on('popupopen', () => {
      const popupEl = marker.getPopup()._contentNode;
      const btn = popupEl.querySelector('.adv-coverage-btn');
      if (btn) btn.addEventListener('click', () => runAdvancedCoverage(a, marker));
    });
    markersToAdd.push(marker);
  }

  if (state.useCluster) {
    clusterGroup.addLayers(markersToAdd); // batch add - הרבה יותר מהיר מלולאה
  } else {
    markersToAdd.forEach(m => plainLayerGroup.addLayer(m));
  }

  renderCoverageInViewport(); // מעגלי כיסוי - רק מה שבתוך תצוגת המפה כרגע, ראו הפונקציה

  // אנטנות בהקמה (מוצג נפרד, אייקון שונה)
  if (state.showPlanned) {
    const plannedMarkers = (window._plannedAntennas || []).map(a => {
      const marker = L.marker([a.lat, a.lon], {
        icon: L.divIcon({
          className: '',
          html: `<div style="width:12px;height:12px;border-radius:3px;background:#f59e0b;border:2px solid #fff;transform:rotate(45deg)"></div>`,
          iconSize: [12, 12],
        }),
      });
      marker.bindPopup(() => buildPopup(a));
      marker.on('click', () => {
        if (tenderMode) placeTenderPin(a.lat, a.lon);
      });
      return marker;
    });
    plannedMarkers.forEach(m => plannedLayer.addLayer(m));
    plannedLayer.addTo(map);
  } else {
    map.removeLayer(plannedLayer);
  }

  document.getElementById('statsBox').innerHTML =
    `<b>${visibleCount.toLocaleString('he-IL')}</b> אנטנות מוצגות<br>מתוך <b>${allAntennas.length.toLocaleString('he-IL')}</b> סה"כ`;

  const unknownCount = allAntennas.filter(a => a.props.generation === 'לא ידוע').length;
  if (unknownCount > 0) {
    const samples = [...new Set(
      allAntennas
        .filter(a => a.props.generation === 'לא ידוע')
        .map(a => a.props.raw && a.props.raw['טכנולוגיית שידור'])
        .filter(Boolean)
    )].slice(0, 8);
    document.getElementById('statsBox').innerHTML += `
      <div style="margin-top:6px;color:#fbbf24;font-size:11.5px">
        ⚠️ ${unknownCount.toLocaleString('he-IL')} אנטנות בדור רשת לא מזוהה (עדיין מוצגות).
        ${samples.length ? 'ערכים גולמיים שנמצאו: ' + samples.map(s => `"${s}"`).join(', ') : ''}
      </div>`;
    console.info('[antenna-map] ערכי "טכנולוגיית שידור" לא מזוהים:', samples);
  }
}

/**
 * מצייר מעגלי כיסוי רק לאנטנות שבתוך תצוגת המפה הנוכחית (+ מרווח קטן),
 * ורק מזום מסוים ומעלה. בזום ארצי, אלפי מעגלים חופפים ממילא לא ניתנים
 * לפענוח ויזואלית - וזה בזבוז עיבוד עצום. משתמשים ב-canvas renderer
 * (הרבה יותר מהיר מ-SVG לכמויות גדולות של צורות).
 */
const MIN_ZOOM_FOR_COVERAGE = 10;

function renderCoverageInViewport() {
  coverageLayer.clearLayers();
  if (!state.showCoverage) return;
  if (map.getZoom() < MIN_ZOOM_FOR_COVERAGE) return;

  const bounds = map.getBounds().pad(0.2);
  const circles = [];
  for (const a of visibleFilteredAntennas) {
    if (!bounds.contains([a.lat, a.lon])) continue;
    const color = OPERATOR_COLORS[a.props.operator] || GEN_COLORS[a.props.generation] || '#38bdf8';
    const radius = coverageRadiusFor(a);
    circles.push(L.circle([a.lat, a.lon], {
      radius, color, weight: 1, fillColor: color, fillOpacity: 0.08, opacity: 0.35,
      renderer: canvasRenderer,
      interactive: false, // חשוב: בלי זה, המעגלים "בולעים" קליקים ומונעים
                          // מהם להגיע למפה עצמה (שבר, בין השאר, את נעיצת
                          // הסיכה החופשית - רוב המפה מכוסה במעגלים חופפים)
    }));
  }
  circles.forEach(c => coverageLayer.addLayer(c));
}

function buildOperatorFilters() {
  const operators = [...new Set(allAntennas.map(a => a.props.operator))].sort();
  const container = document.getElementById('operatorFilters');
  container.innerHTML = '';
  operators.forEach(op => {
    state.operators.add(op); // ברירת מחדל: הכל מסומן (סט ריק = הכל מוצג, אז נשאיר ריק בפועל)
    const color = OPERATOR_COLORS[op] || '#38bdf8';
    const label = document.createElement('label');
    label.className = 'checkbox-row';
    label.innerHTML = `<input type="checkbox" value="${op}" checked><span class="op-swatch" style="background:${color}"></span>${op}`;
    container.appendChild(label);
  });
  state.operators.clear(); // סט ריק = ללא סינון מפעיל (מציג הכל) - ברירת מחדל

  container.querySelectorAll('input').forEach(cb => {
    cb.addEventListener('change', () => {
      const checked = [...container.querySelectorAll('input:checked')].map(i => i.value);
      const total = container.querySelectorAll('input').length;
      state.operators = checked.length === total ? new Set() : new Set(checked);
      scheduleRenderAntennas();
    });
  });
}

// עוטפים את renderAntennas ב-debounce+setTimeout: הצ'קבוקס עצמו מגיב
// מיד (הדפדפן מצייר את שינוי המצב שלו לפני שהקוד הכבד מתחיל לרוץ),
// וטוגלים מהירים ברצף (למשל כמה מפעילים אחד אחרי השני) גורמים לרינדור
// אחד בלבד במקום אחד לכל קליק.
let renderDebounceTimer = null;
function scheduleRenderAntennas() {
  clearTimeout(renderDebounceTimer);
  renderDebounceTimer = setTimeout(renderAntennas, 80);
}

function wireFilters() {
  document.getElementById('genFilters').querySelectorAll('input').forEach(cb => {
    cb.addEventListener('change', () => {
      state.generations = new Set(
        [...document.getElementById('genFilters').querySelectorAll('input:checked')].map(i => i.value)
      );
      scheduleRenderAntennas();
    });
  });

  document.getElementById('toggleCoverage').addEventListener('change', (e) => {
    state.showCoverage = e.target.checked;
    scheduleRenderAntennas();
  });
  document.getElementById('toggleCluster').addEventListener('change', (e) => {
    state.useCluster = e.target.checked;
    scheduleRenderAntennas();
  });
  document.getElementById('toggleHakama').addEventListener('change', (e) => {
    state.showPlanned = e.target.checked;
    scheduleRenderAntennas();
  });
  document.getElementById('toggleReports').addEventListener('change', (e) => {
    state.showReports = e.target.checked;
    renderReports();
  });
}

function wireReportsAndSaved() {
  document.getElementById('reportModeBtn').addEventListener('click', () => setReportMode(!reportMode));

  document.getElementById('saveCurrentAddressBtn').addEventListener('click', () => {
    const center = map.getCenter();
    const label = prompt('שם לכתובת השמורה (למשל: הבית שלי):', 'המיקום שנבחר');
    if (label === null) return;
    SavedAddresses.add({ label: label || 'מיקום שמור', lat: center.lat, lon: center.lng, radius: 500 });
    SavedAddresses.requestPermission();
    renderSavedAddresses();
    if (allAntennas.length) checkAddressAlerts();
  });
}

function wireTender() {
  document.getElementById('tenderModeBtn').addEventListener('click', () => setTenderMode(!tenderMode));
  document.getElementById('tenderRunPinBtn').addEventListener('click', () => {
    if (!tenderMarker) {
      showTransientBanner('אין עדיין סיכה על המפה - פשוט הקישו על כל מקום במפה כדי לנעוץ אחת', true, 6000);
      return;
    }
    const p = tenderMarker.getLatLng();
    runTenderAt(p.lat, p.lng);
  });
  document.getElementById('infoSheetClose').addEventListener('click', () => {
    document.getElementById('infoSheet').classList.add('hidden');
  });
}

function wireOfflineBadge() {
  const badge = document.getElementById('offlineBadge');
  const update = () => badge.classList.toggle('hidden', navigator.onLine);
  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  update();
}

async function loadPrecomputeStatus() {
  const box = document.getElementById('precomputeStatusBox');
  try {
    const res = await fetch('data/coverage-precompute-state.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('no state file yet');
    const state = await res.json();
    const total = state.total_antennas || allAntennas.length;
    const pct = total ? Math.min(100, Math.round((state.offset / total) * 100)) : 0;
    const lastRun = state.last_run ? new Date(state.last_run).toLocaleDateString('he-IL') : 'טרם רץ';
    box.innerHTML = `
      <div>סבב נוכחי: <b>${pct}%</b> מהאנטנות חושבו מראש</div>
      <div style="font-size:11px;color:#9ca3af;margin-top:2px">ריצה אחרונה: ${lastRun}${state.cycles_completed ? ' · סבבים שהושלמו: ' + state.cycles_completed : ''}</div>
      <div style="font-size:11px;color:#9ca3af;margin-top:4px">אנטנות שעוד לא הגיע תורן יחושבו בזמן אמת בלחיצה (איטי יותר)</div>
    `;
  } catch {
    box.innerHTML = '<div class="mini-empty">החישוב הלילי טרם רץ - כל לחיצה על "כיסוי מדויק" תיפול לחישוב חי</div>';
  }
}

function closeSidePanel() {
  document.getElementById('sidePanel').classList.remove('open');
  document.getElementById('sideOverlay').classList.remove('open');
}

function wireSidePanel() {
  const panel = document.getElementById('sidePanel');
  const overlay = document.getElementById('sideOverlay');
  const toggle = document.getElementById('menuToggle');
  const open = () => { panel.classList.add('open'); overlay.classList.add('open'); };
  toggle.addEventListener('click', () => panel.classList.contains('open') ? closeSidePanel() : open());
  overlay.addEventListener('click', closeSidePanel);
}

function wireSearch() {
  const input = document.getElementById('addressInput');
  const resultsBox = document.getElementById('searchResults');
  const btn = document.getElementById('searchBtn');
  let debounceTimer;

  async function runSearch() {
    const q = input.value.trim();
    if (q.length < 2) { resultsBox.classList.add('hidden'); return; }
    resultsBox.innerHTML = '<div class="search-empty">מחפש...</div>';
    resultsBox.classList.remove('hidden');
    const results = await DataLoader.searchAddress(q);
    if (!results.length) {
      resultsBox.innerHTML = '<div class="search-empty">לא נמצאו תוצאות</div>';
      return;
    }
    resultsBox.innerHTML = '';
    results.forEach(r => {
      const item = document.createElement('div');
      item.className = 'search-item';
      item.title = r.fullLabel || r.label;
      item.innerHTML = `<span class="search-item-label">${r.label}</span><button class="search-item-tender" title="בדוק מכרז ספקים כאן">🏆</button>`;
      item.querySelector('.search-item-label').addEventListener('click', () => {
        map.setView([r.lat, r.lon], 16);
        resultsBox.classList.add('hidden');
        input.value = r.label;
        document.getElementById('sidePanel').classList.remove('open');
        document.getElementById('sideOverlay').classList.remove('open');
      });
      item.querySelector('.search-item-tender').addEventListener('click', (ev) => {
        ev.stopPropagation();
        map.setView([r.lat, r.lon], 16);
        resultsBox.classList.add('hidden');
        input.value = r.label;
        document.getElementById('sidePanel').classList.remove('open');
        document.getElementById('sideOverlay').classList.remove('open');
        runTenderAt(r.lat, r.lon);
      });
      resultsBox.appendChild(item);
    });
  }

  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runSearch, 400);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(debounceTimer); runSearch(); } });
  btn.addEventListener('click', runSearch);
  document.addEventListener('click', (e) => {
    if (!document.getElementById('searchBox').contains(e.target)) resultsBox.classList.add('hidden');
  });
}

function showTransientBanner(msg, isError, durationMs) {
  const banner = document.getElementById('errorBanner');
  banner.textContent = msg;
  banner.style.borderColor = isError ? '' : '#38bdf8';
  banner.style.color = isError ? '' : '#e5e7eb';
  banner.classList.remove('hidden');
  clearTimeout(banner._hideTimer);
  banner._hideTimer = setTimeout(() => banner.classList.add('hidden'), durationMs || 6000);
}

function wireMisc() {
  document.getElementById('fitIsraelBtn').addEventListener('click', () => map.fitBounds(ISRAEL_BOUNDS));
  document.getElementById('locateBtn').addEventListener('click', async () => {
    console.info('[antenna-map] locate: Capacitor זמין?', !!window.Capacitor,
      '| פלאגין Geolocation זמין?', !!(window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Geolocation));
    const onSuccess = (lat, lon) => {
      map.setView([lat, lon], 15);
      L.circleMarker([lat, lon], { radius: 7, color: '#38bdf8', fillColor: '#38bdf8', fillOpacity: 0.8 }).addTo(map);
      showTransientBanner('📍 המיקום שלך נמצא', false, 2500);
    };

    const onError = (err) => {
      console.error('geolocation error', err);
      let msg = 'לא ניתן היה לקבל את המיקום שלך.';
      const code = err && err.code;
      if (code === 1) msg += ' ההרשאה נדחתה - בדוק בהגדרות הדפדפן/האפליקציה שהרשאת המיקום מאושרת עבור האתר/האפליקציה הזו.';
      else if (code === 2) msg += ' המיקום לא זמין כרגע (נסה לוודא ש-GPS/מיקום מופעל במכשיר, או לצאת לשטח פתוח).';
      else if (code === 3) msg += ' הבקשה נכשלה עקב פסק זמן - נסה שוב, לפעמים לוקח כמה שניות למכשיר "לתפוס" מיקום בפעם הראשונה.';
      else if (err && err.message) msg += ' (' + err.message + ')';
      // באנר גלוי במקום alert() - בחלק מה-WebView-ים של אפליקציות מותקנות
      // alert() לא תמיד מוצג באמינות, ואז המשתמש חושב "שלא קרה כלום"
      showTransientBanner(msg, true, 9000);
    };

    // באפליקציית האנדרואיד (Capacitor) - navigator.geolocation הרגיל של
    // הדפדפן לא תמיד עובד באמינות בתוך WebView בלי הרשאות אנדרואיד
    // שנרשמות ע"י פלאגין Capacitor ייעודי. אם הפלאגין @capacitor/geolocation
    // מותקן וזמין (ראו package.json), עדיף להשתמש בו; אחרת נופלים
    // ל-navigator.geolocation הרגיל (מספיק טוב בדפדפן/PWA).
    try {
      if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Geolocation) {
        const Geo = window.Capacitor.Plugins.Geolocation;
        // מבקשים הרשאה במפורש - לא מסתמכים על כך ש-getCurrentPosition
        // בהכרח יבקש אותה לבד בצורה אמינה בכל גרסת אנדרואיד
        try {
          if (Geo.checkPermissions) {
            const status = await Geo.checkPermissions();
            if (status.location !== 'granted' && status.coarseLocation !== 'granted' && Geo.requestPermissions) {
              const req = await Geo.requestPermissions();
              console.info('[antenna-map] תוצאת בקשת הרשאת מיקום:', req);
            }
          }
        } catch (permErr) {
          console.warn('[antenna-map] שגיאה בבדיקת/בקשת הרשאת מיקום (ממשיכים לנסות בכל זאת)', permErr);
        }
        const pos = await Geo.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000 });
        onSuccess(pos.coords.latitude, pos.coords.longitude);
        return;
      }
    } catch (err) {
      console.error('[antenna-map] שגיאת Geolocation דרך פלאגין Capacitor:', err);
      onError(err);
      return;
    }

    if (!navigator.geolocation) {
      showTransientBanner('הדפדפן הזה לא תומך באיתור מיקום.', true, 6000);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => onSuccess(pos.coords.latitude, pos.coords.longitude),
      onError,
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
    );
  });
}

async function boot() {
  initMap();
  wireFilters();
  wireSidePanel();
  wireSearch();
  wireMisc();
  wireReportsAndSaved();
  wireTender();
  if (typeof wireMeasure === 'function') wireMeasure(); // מדידה עצמית (measure-ui.js)
  wireOfflineBadge();
  renderSavedAddresses();
  renderReports();

  const loadingBanner = document.getElementById('loadingBanner');
  const errorBanner = document.getElementById('errorBanner');
  loadingBanner.classList.remove('hidden');

  try {
    const data = await DataLoader.loadAntennas();
    allAntennas = data.active;
    window._plannedAntennas = data.planned;
    densityIndex = buildDensityIndex(allAntennas);
    medianPowerByGen = computeMedianPower(allAntennas);

    buildOperatorFilters();
    renderAntennas();
    checkAddressAlerts();

    if (allAntennas.length === 0) {
      errorBanner.textContent = 'נטען קובץ נתונים תקין אך ללא אנטנות בפועל (0 רשומות). כנראה בעיה במבנה הנתונים במקור - ראו לוגים של scripts/fetch_data.py.';
      errorBanner.classList.remove('hidden');
    }

    const meta = await DataLoader.loadMeta();
    const updatedEl = document.getElementById('lastUpdated');
    if (meta && meta.updated_at) {
      const d = new Date(meta.updated_at);
      updatedEl.textContent = `עודכן לאחרונה: ${d.toLocaleDateString('he-IL')} ${d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })}`;
    } else {
      updatedEl.textContent = '';
    }

    const history = await HistoryTrend.load();
    HistoryTrend.renderInto(document.getElementById('historyBox'), history, null);

    loadPrecomputeStatus();
  } catch (err) {
    console.error(err);
    errorBanner.textContent = 'שגיאה בטעינת נתוני האנטנות. בדוק את חיבור האינטרנט ונסה שוב.';
    errorBanner.classList.remove('hidden');
    document.getElementById('statsBox').textContent = 'טעינת הנתונים נכשלה.';
  } finally {
    loadingBanner.classList.add('hidden');
  }
}

document.addEventListener('DOMContentLoaded', boot);
