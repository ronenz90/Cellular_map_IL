/**
 * my-measurements.js - היסטוריית המדידות האישיות של המשתמש (נשמרות
 * מקומית במכשיר בלבד) והלוגיקה של ההשוואות:
 *   1. מול הממוצע של משרד התקשורת/Ookla בתא שבו נמדד (אותו מפעיל)
 *   2. מול ההיסטוריה האישית של המשתמש בסביבה (אותו מפעיל, עד 500 מ')
 *
 * הנתונים לא יוצאים מהמכשיר (אין שרת). הייצוא ל-JSON הוא ידני.
 */
const MyMeasurements = (() => {

  const STORAGE_KEY = 'myMeasurements_v1';
  const MAX_ENTRIES = 300;
  const NEARBY_RADIUS_M = 500;

  function distMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = d => d * Math.PI / 180;
    const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function median(arr) {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function getAll() {
    try {
      const list = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (_) { return []; }
  }

  function saveAll(list) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(-MAX_ENTRIES))); return true; }
    catch (e) { console.warn('שמירת מדידות נכשלה', e); return false; }
  }

  /** result = פלט של SpeedTest.run; extra = {lat, lon, accuracy, operator} */
  function add(result, extra) {
    const entry = {
      id: 'm' + Date.now() + Math.floor(Math.random() * 1000),
      ts: result.startedAt || new Date().toISOString(),
      lat: typeof extra.lat === 'number' ? extra.lat : null,
      lon: typeof extra.lon === 'number' ? extra.lon : null,
      accuracy: typeof extra.accuracy === 'number' ? Math.round(extra.accuracy) : null,
      operator: extra.operator || null,
      downloadMbps: result.downloadMbps,
      uploadMbps: result.uploadMbps,
      latencyMs: result.latencyMs,
      jitterMs: result.jitterMs,
      mode: result.mode,
      connectionType: result.connectionType || null,
      tech: extra.tech === '5G' || extra.tech === '4G' ? extra.tech : null,
      rsrp: typeof extra.rsrp === 'number' ? Math.round(extra.rsrp) : null,
    };
    const list = getAll();
    list.push(entry);
    saveAll(list);
    return entry;
  }

  function remove(id) { saveAll(getAll().filter(m => m.id !== id)); }
  function clear() { saveAll([]); }
  function exportJson() { return JSON.stringify(getAll(), null, 2); }

  /** מדידות קודמות (לא כולל excludeId) של אותו מפעיל בסביבת הנקודה */
  function nearby(entry, radiusM, list) {
    const all = list || getAll();
    if (entry.lat == null) return [];
    if (entry.connectionType === 'wifi') return []; // מדידת WiFi לא משקפת סלולר - לא מושווית
    return all.filter(m =>
      m.id !== entry.id &&
      m.lat != null &&
      m.connectionType !== 'wifi' &&
      m.operator === entry.operator &&
      distMeters(entry.lat, entry.lon, m.lat, m.lon) <= (radiusM || NEARBY_RADIUS_M)
    );
  }

  /** השוואה להיסטוריה האישית באזור. מחזיר null אם אין מדידות קודמות */
  function compareToHistory(entry, list) {
    const past = nearby(entry, NEARBY_RADIUS_M, list).filter(m => m.downloadMbps > 0);
    if (!past.length) return null;
    const downs = past.map(m => m.downloadMbps);
    const med = median(downs);
    const ratio = entry.downloadMbps / med;
    const sorted = [...past].sort((a, b) => a.ts.localeCompare(b.ts));
    let verdict, color;
    if (ratio >= 1.25) { verdict = 'מהיר מהרגיל שלך כאן'; color = '#34d399'; }
    else if (ratio >= 0.75) { verdict = 'דומה למדידות הקודמות שלך כאן'; color = '#38bdf8'; }
    else { verdict = 'איטי מהרגיל שלך כאן'; color = '#f87171'; }
    return {
      count: past.length,
      medianDownload: med,
      bestDownload: Math.max(...downs),
      worstDownload: Math.min(...downs),
      lastTs: sorted[sorted.length - 1].ts,
      firstTs: sorted[0].ts,
      ratio, verdict, color,
      radiusM: NEARBY_RADIUS_M,
    };
  }

  /**
   * השוואה מול נתוני משרד התקשורת (summary מ-MocMeasurements.fetchAt).
   * ההשוואה היא מול שורת "כל הטכנולוגיות" של המפעיל שנבחר, כי מתוך
   * WebView לא ניתן לדעת באיזה דור (4G/5G) המכשיר היה מחובר.
   * מחזיר null אם אין נתוני ייחוס לתא.
   */
  function compareToMoc(entry, summary) {
    if (!summary || !summary.ok || !entry.operator) return null;
    const op = summary.operators.find(o => o.operator === entry.operator);
    const techRef = op && entry.tech && op.techs[entry.tech] && !op.techs[entry.tech].lowConfidence ? op.techs[entry.tech] : null;
    const ref = techRef || (op && (op.techs.all || op.techs['4G'] || op.techs['5G']));
    const out = {
      operator: entry.operator,
      cell: null, techMatched: !!techRef, download: null, uploadRatio: null, latencyDiff: null,
      others: [],
      signal: null,
    };
    if (ref) {
      out.cell = ref;
      out.download = MocMeasurements.compareDownload(entry.downloadMbps, ref.download);
      if (entry.uploadMbps > 0 && ref.upload > 0) out.uploadRatio = entry.uploadMbps / ref.upload;
      if (entry.latencyMs > 0 && ref.latency > 0) out.latencyDiff = entry.latencyMs - ref.latency;
    }
    // כל שאר המפעילים בתא (ממוצע הורדה "כל הטכנולוגיות") - למיקום המדידה ביחס אליהם
    for (const o of summary.operators) {
      const r = o.techs.all;
      if (!r) continue;
      out.others.push({ operator: o.operator, label: o.label, download: r.download, tests: r.tests, low: r.lowConfidence, mine: o.operator === entry.operator });
    }
    out.others.sort((a, b) => b.download - a.download);
    const meaningful = out.others.filter(o => !o.mine && !o.low);
    if (meaningful.length) {
      out.beatsCount = meaningful.filter(o => entry.downloadMbps > o.download).length;
      out.beatsTotal = meaningful.length;
    }
    const sel = MocMeasurements.SELF_OPERATORS.find(s => s.id === entry.operator);
    if (sel && summary.signalByGroup[sel.group]) {
      out.signal = summary.signalByGroup[sel.group];
      const ref = entry.tech && out.signal[entry.tech];
      if (ref && typeof entry.rsrp === 'number') out.deviceSignal = { tech: entry.tech, rsrp: entry.rsrp, areaRsrp: ref.rsrp, diff: entry.rsrp - ref.rsrp, low: !!ref.lowConfidence };
    }
    return out;
  }

  const api = {
    getAll, add, remove, clear, exportJson,
    nearby, compareToHistory, compareToMoc,
    NEARBY_RADIUS_M,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
