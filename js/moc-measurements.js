/**
 * moc-measurements.js - מדידות קליטה אמיתיות ממפת קליטת הסלולר של משרד
 * התקשורת (israelmoc.cellmaps.com), בנויה על מדידות Ookla (Speedtest)
 * שנאספו מהשטח, מקובצות לתאי משושה H3.
 *
 * מקור: שירותי ArcGIS ציבוריים שהמפה של משרד התקשורת עצמה מושכת מהם.
 * התקופה שמכוסה כרגע: 1.4.2026-1.10.2026 (מתעדכן בערך אחת לחצי שנה).
 *
 * ⚠️ עקרונות:
 *  - שליפה חיה בלבד, לפי נקודה (בקשה קטנה לכל רזולוציה). לא שומרים עותק
 *    של הנתונים בריפו - אין לנו רישיון מפורש להפצה מחדש.
 *  - אין תיעוד רשמי ל-API, והוא עלול להשתנות. כל קריאה כאן עטופה כך
 *    שכשל = "אין נתוני מדידות" ולא שגיאה שמפילה את המכרז.
 *  - אזורים דלילים (פריפריה) כמעט ואין בהם מדידות; מציגים תמיד את
 *    כמות המדידות ומדרגים רמת ביטחון.
 *
 * מבנה הנתונים (נבדק מול השירות):
 *  - mobile_res{6,7,8}: שורה לכל (תא, מפעיל, טכנולוגיה): download_mbps,
 *    upload_mbps, latency_ms ו-download_count (כמות מדידות).
 *    tech='1G' הוא למעשה "כל הטכנולוגיות יחד" (סכום ה-4G+5G בתא).
 *  - signal_grouped_res{6,7,8}: שורה לכל (תא, קבוצת רשת, טכנולוגיה):
 *    rsrp / ss_rsrp (dBm) וכמות דגימות. הקבוצות: Group A = פרטנר+הוט
 *    (רשת משותפת, אצלנו "PHI"), Group B = סלקום, Group C = פלאפון, Max.
 *  - res8 ≈ 0.74 קמ"ר לתא, res7 ≈ 5.2, res6 ≈ 36.
 */
const MocMeasurements = (() => {

  const BASE = 'https://utility.arcgis.com/usrsvcs/servers/';
  const LAYERS = {
    speed: {
      8: BASE + '16d63809b3f449cf8172b84ba0066a8f/rest/services/israel_moc_mobile_res8/FeatureServer/0',
      7: BASE + 'fad77cf7bacf4a7780c7e2d2b24db832/rest/services/israel_moc_mobile_res7/FeatureServer/0',
      6: BASE + 'cb98a151be184255833f391ed7caabaa/rest/services/israel_moc_mobile_res6/FeatureServer/0',
    },
    signal: {
      8: BASE + '85766c4c26d04cf8a728663364824df5/rest/services/israel_moc_signal_grouped_res8/FeatureServer/0',
      7: BASE + '8db956932b3c4409a845290664f67282/rest/services/israel_moc_signal_grouped_res7/FeatureServer/0',
      6: BASE + 'fbf1b16cde5247a4b2678f740b70858e/rest/services/israel_moc_signal_grouped_res6/FeatureServer/0',
    },
  };
  const RESOLUTIONS = [8, 7, 6]; // מהעדין לגס
  const HEX_AREA_KM2 = { 8: 0.74, 7: 5.2, 6: 36 };

  const MIN_SPEED_TESTS = 10;     // מתחת לכמות הזו - "מעט מדידות"
  const MIN_SIGNAL_SAMPLES = 30;
  const TIMEOUT_MS = 12000;

  const SPEED_FIELDS = 'operator_name,group_name,tech,download_mbps,upload_mbps,latency_ms,download_count,upload_count,latency_count,h3_index';
  const SIGNAL_FIELDS = 'group_name,tech,rsrp,rsrp_count,ss_rsrp,ss_rsrp_count,h3_index';

  // שמות המפעילים בשירות -> עברית
  const OPERATOR_LABEL = {
    'Pelephone': 'פלאפון',
    'Partner': 'פרטנר',
    'Cellcom': 'סלקום',
    'HOT Mobile': 'הוט מובייל',
    'Max': 'מקס',
  };
  const GROUP_LABEL = {
    'Group A': 'רשת משותפת פרטנר+הוט',
    'Group B': 'סלקום',
    'Group C': 'פלאפון',
    'Max': 'מקס',
  };
  const KNOWN_GROUPS = Object.keys(GROUP_LABEL);

  /** שם מפעיל כפי שמופיע במאגר האנטנות שלנו (עברית) -> קבוצת רשת בשירות */
  function groupForOperator(name) {
    const n = String(name || '');
    if (n.includes('פלאפון')) return 'Group C';
    if (n.includes('סלקום')) return 'Group B';
    if (n.includes('PHI') || n.includes('פרטנר') || n.includes('הוט')) return 'Group A';
    if (n.includes('מקס')) return 'Max';
    return null;
  }

  /** שם מפעיל באנגלית בשירות (למדידה עצמית: המשתמש בוחר מפעיל) */
  const SELF_OPERATORS = [
    { id: 'Pelephone', label: 'פלאפון', group: 'Group C' },
    { id: 'Cellcom', label: 'סלקום', group: 'Group B' },
    { id: 'Partner', label: 'פרטנר', group: 'Group A' },
    { id: 'HOT Mobile', label: 'הוט מובייל', group: 'Group A' },
    { id: 'Max', label: 'מקס', group: 'Max' },
  ];

  async function queryPoint(url, lat, lon, outFields, fetchImpl) {
    const f = fetchImpl || fetch;
    const params = new URLSearchParams({
      f: 'json',
      geometry: `${lon},${lat}`,
      geometryType: 'esriGeometryPoint',
      inSR: '4326',
      spatialRel: 'esriSpatialRelIntersects',
      outFields,
      returnGeometry: 'false',
    });
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), TIMEOUT_MS) : null;
    try {
      const res = await f(`${url}/query?${params}`, ctrl ? { signal: ctrl.signal } : undefined);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || 'שגיאת שירות');
      return (json.features || []).map(ft => ft.attributes);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const cache = new Map();

  /**
   * שולף את כל הנתונים הגולמיים לנקודה (3 רזולוציות x מהירות/אות, במקביל).
   * מחזיר { speed: {8:[...],7:[...],6:[...]}, signal: {...}, ok: bool }.
   * ok=false רק אם *כל* הקריאות נכשלו (שירות לא זמין / אין רשת).
   */
  function fetchRaw(lat, lon, fetchImpl) {
    const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
    if (cache.has(key) && !fetchImpl) return cache.get(key);
    const p = (async () => {
      const jobs = [];
      for (const res of RESOLUTIONS) {
        jobs.push(['speed', res, queryPoint(LAYERS.speed[res], lat, lon, SPEED_FIELDS, fetchImpl)]);
        jobs.push(['signal', res, queryPoint(LAYERS.signal[res], lat, lon, SIGNAL_FIELDS, fetchImpl)]);
      }
      const settled = await Promise.allSettled(jobs.map(j => j[2]));
      const out = { speed: {}, signal: {}, ok: false, errors: [] };
      settled.forEach((s, i) => {
        const [kind, res] = jobs[i];
        if (s.status === 'fulfilled') { out[kind][res] = s.value; out.ok = true; }
        else { out[kind][res] = []; out.errors.push(String(s.reason && s.reason.message || s.reason)); }
      });
      return out;
    })();
    if (!fetchImpl) {
      cache.set(key, p);
      // כשל לא נשמר בקאש - שיהיה אפשר לנסות שוב
      p.then(r => { if (!r.ok) cache.delete(key); }).catch(() => cache.delete(key));
    }
    return p;
  }

  /** בוחר לכל (מפעיל, טכנולוגיה) את הרזולוציה העדינה ביותר עם מספיק מדידות */
  function pickSpeedRows(rawSpeed) {
    const byKey = new Map(); // `${op}|${tech}` -> {res: row}
    for (const res of RESOLUTIONS) {
      for (const r of (rawSpeed[res] || [])) {
        if (!r.operator_name) continue;
        const k = `${r.operator_name}|${r.tech}`;
        if (!byKey.has(k)) byKey.set(k, {});
        const slot = byKey.get(k);
        // אם בגלל קצה-תא חזרו שני תאים - שומרים את זה עם יותר מדידות
        if (!slot[res] || (r.download_count || 0) > (slot[res].download_count || 0)) slot[res] = r;
      }
    }
    const ops = new Map();
    for (const [k, slots] of byKey) {
      let chosen = null, resChosen = null;
      for (const res of RESOLUTIONS) {
        const r = slots[res];
        if (r && (r.download_count || 0) >= MIN_SPEED_TESTS) { chosen = r; resChosen = res; break; }
      }
      let low = false;
      if (!chosen) {
        // אין רזולוציה עם מספיק מדידות - לוקחים את זו עם הכי הרבה, ומסמנים "מעט"
        let best = -1;
        for (const res of RESOLUTIONS) {
          const r = slots[res];
          if (r && (r.download_count || 0) > best) { best = r.download_count || 0; chosen = r; resChosen = res; }
        }
        low = true;
      }
      if (!chosen || !(chosen.download_count > 0)) continue;
      const [op, tech] = k.split('|');
      if (!ops.has(op)) {
        ops.set(op, {
          operator: op,
          label: OPERATOR_LABEL[op] || op,
          group: chosen.group_name,
          techs: {},
        });
      }
      const techKey = tech === '1G' ? 'all' : tech;
      ops.get(op).techs[techKey] = {
        download: chosen.download_mbps,
        upload: chosen.upload_mbps,
        latency: chosen.latency_ms,
        tests: Math.round(chosen.download_count || 0),
        resolution: resChosen,
        areaKm2: HEX_AREA_KM2[resChosen],
        lowConfidence: low,
      };
    }
    return [...ops.values()];
  }

  function pickSignalRows(rawSignal) {
    const out = {}; // group -> {tech -> {...}}
    const byKey = new Map();
    for (const res of RESOLUTIONS) {
      for (const r of (rawSignal[res] || [])) {
        if (!KNOWN_GROUPS.includes(r.group_name)) continue; // "x" וכו' - שורות placeholder בעלות דגימה בודדת
        const k = `${r.group_name}|${r.tech}`;
        if (!byKey.has(k)) byKey.set(k, {});
        const slot = byKey.get(k);
        const cnt = (r.tech === '5G' && r.ss_rsrp_count > 0) ? r.ss_rsrp_count : r.rsrp_count;
        if (!slot[res] || cnt > slot[res]._cnt) slot[res] = { ...r, _cnt: cnt || 0 };
      }
    }
    for (const [k, slots] of byKey) {
      let chosen = null, resChosen = null;
      for (const res of RESOLUTIONS) {
        if (slots[res] && slots[res]._cnt >= MIN_SIGNAL_SAMPLES) { chosen = slots[res]; resChosen = res; break; }
      }
      let low = false;
      if (!chosen) {
        let best = -1;
        for (const res of RESOLUTIONS) {
          if (slots[res] && slots[res]._cnt > best) { best = slots[res]._cnt; chosen = slots[res]; resChosen = res; }
        }
        low = true;
      }
      if (!chosen || !(chosen._cnt > 0)) continue;
      const [group, tech] = k.split('|');
      // ב-5G עדיף SS-RSRP (עוצמת NR אמיתית); rsrp בשורת 5G הוא ה-LTE העוגן
      const useNr = tech === '5G' && chosen.ss_rsrp_count > 0 && typeof chosen.ss_rsrp === 'number';
      (out[group] = out[group] || {})[tech] = {
        rsrp: useNr ? chosen.ss_rsrp : chosen.rsrp,
        kind: useNr ? 'SS-RSRP' : 'RSRP',
        samples: Math.round(chosen._cnt),
        resolution: resChosen,
        lowConfidence: low,
      };
    }
    return out;
  }

  /** סיכום מוכן-לתצוגה לנקודה: { ok, operators: [...], signalByGroup: {...} } */
  async function fetchAt(lat, lon, fetchImpl) {
    const raw = await fetchRaw(lat, lon, fetchImpl);
    return {
      ok: raw.ok,
      operators: pickSpeedRows(raw.speed),
      signalByGroup: pickSignalRows(raw.signal),
      errors: raw.errors,
    };
  }

  /** התאמה בין מפעיל מהמאגר שלנו (עברית) לנתוני המדידות */
  function forOurOperator(summary, ourOperatorName) {
    const group = groupForOperator(ourOperatorName);
    if (!group || !summary || !summary.ok) return null;
    const speedOps = summary.operators.filter(o => o.group === group);
    const signal = summary.signalByGroup[group] || null;
    if (!speedOps.length && !signal) return null;
    return { group, groupLabel: GROUP_LABEL[group], speedOps, signal };
  }

  /** מפעילים עם מדידות שאין להם אנטנות במאגר שלנו (למשל מקס) */
  function extraOperators(summary, ourOperatorNames) {
    if (!summary || !summary.ok) return [];
    const ourGroups = new Set(ourOperatorNames.map(groupForOperator).filter(Boolean));
    return summary.operators.filter(o => !ourGroups.has(o.group));
  }

  /** דירוג איכות לפי RSRP (dBm). ערכי סף מקובלים בענף */
  function rsrpQuality(dbm) {
    if (typeof dbm !== 'number' || isNaN(dbm)) return { label: 'לא ידוע', color: '#9ca3af' };
    if (dbm >= -85) return { label: 'מצוין', color: '#34d399' };
    if (dbm >= -100) return { label: 'טוב', color: '#a3e635' };
    if (dbm >= -110) return { label: 'בינוני', color: '#fbbf24' };
    return { label: 'חלש', color: '#f87171' };
  }

  /**
   * משווה מדידה אישית (מהירות הורדה) מול ממוצע התא של אותו מפעיל.
   * מחזיר { ratio, verdict, color } או null אם אין נתוני ייחוס.
   */
  function compareDownload(myMbps, cellMbps) {
    if (!(myMbps > 0) || !(cellMbps > 0)) return null;
    const ratio = myMbps / cellMbps;
    if (ratio >= 1.25) return { ratio, verdict: 'מעל הממוצע באזור', color: '#34d399' };
    if (ratio >= 0.75) return { ratio, verdict: 'בטווח הרגיל באזור', color: '#38bdf8' };
    return { ratio, verdict: 'מתחת לממוצע באזור', color: '#f87171' };
  }

  const api = {
    fetchAt, forOurOperator, extraOperators, groupForOperator,
    rsrpQuality, compareDownload,
    OPERATOR_LABEL, GROUP_LABEL, SELF_OPERATORS, HEX_AREA_KM2,
    MIN_SPEED_TESTS, MIN_SIGNAL_SAMPLES,
    _internal: { pickSpeedRows, pickSignalRows, queryPoint },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
