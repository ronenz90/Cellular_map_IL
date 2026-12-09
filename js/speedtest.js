/**
 * speedtest.js - מדידת מהירות עצמית מתוך האפליקציה (הורדה, העלאה, השהיה).
 *
 * עובד מול נקודות הקצה הציבוריות של Cloudflare (speed.cloudflare.com),
 * שתומכות ב-CORS. אין כאן שום שרת שלנו.
 *
 * ⚠️ מגבלות שחשוב להבין:
 *  - זו מדידה "ברמת אפליקציה" (HTTP) ולא מדידה הנדסית. היא תלויה גם
 *    בשרת הבדיקה, בעומס ברגע המדידה ובמכשיר, ולכן מתאימה להשוואה
 *    גסה מול הממוצעים באזור, לא להכרעות חדות.
 *  - לא ניתן לדעת מתוך WebView באיזה דור (4G/5G) המכשיר מחובר, או מה
 *    עוצמת האות (RSRP) - זה דורש פלאגין native. לכן ההשוואה היא מול
 *    "כל הטכנולוגיות" של המפעיל שהמשתמש בחר.
 *  - המדידה צורכת חבילת גלישה: מצב רגיל עד ~40MB הורדה + ~10MB העלאה,
 *    מצב מקיף עד ~120MB + ~30MB.
 */
const SpeedTest = (() => {

  const HOST = 'https://speed.cloudflare.com';
  const MODES = {
    regular:  { label: 'רגילה (עד ~50MB)',   downMaxBytes: 40e6,  downMaxMs: 6000,  upMaxBytes: 10e6, upMaxMs: 4500, streams: 4 },
    extended: { label: 'מקיפה (עד ~150MB)', downMaxBytes: 120e6, downMaxMs: 10000, upMaxBytes: 30e6, upMaxMs: 8000, streams: 6 },
  };
  const WARMUP_MS = 1000;       // מתעלמים משנייה ראשונה של ההורדה (slow-start)
  const DOWN_CHUNK = 10e6;      // כל בקשת הורדה = 10MB, חוזרים עד תנאי עצירה
  const UP_CHUNK = 1e6;
  const LATENCY_SAMPLES = 10;

  function median(arr) {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function throwIfAborted(signal) {
    if (signal && signal.aborted) {
      const e = new Error('המדידה בוטלה');
      e.name = 'AbortError';
      throw e;
    }
  }

  async function measureLatency(fetchImpl, signal, onProgress) {
    const times = [];
    for (let i = 0; i < LATENCY_SAMPLES; i++) {
      throwIfAborted(signal);
      const t0 = performance.now();
      const res = await fetchImpl(`${HOST}/__down?bytes=0&r=${Date.now()}_${i}`, { cache: 'no-store', signal });
      await res.arrayBuffer();
      times.push(performance.now() - t0);
      if (onProgress) onProgress({ phase: 'latency', progress: (i + 1) / LATENCY_SAMPLES });
    }
    const usable = times.slice(1); // הראשונה כוללת לחיצת-יד TLS
    let jitter = 0;
    for (let i = 1; i < usable.length; i++) jitter += Math.abs(usable[i] - usable[i - 1]);
    jitter = usable.length > 1 ? jitter / (usable.length - 1) : 0;
    return { latencyMs: median(usable), jitterMs: jitter };
  }

  async function measureDownload(cfg, fetchImpl, signal, onProgress) {
    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort();
    if (signal) signal.addEventListener('abort', onOuterAbort);

    const startedAt = performance.now();
    let received = 0;
    const samples = []; // [ms מתחילת ההורדה, סך בתים]
    let stop = false;

    const stopIfDone = () => {
      const elapsed = performance.now() - startedAt;
      if (elapsed >= cfg.downMaxMs || received >= cfg.downMaxBytes) {
        stop = true;
        ctrl.abort();
      }
    };

    async function worker(idx) {
      while (!stop) {
        try {
          const res = await fetchImpl(`${HOST}/__down?bytes=${DOWN_CHUNK}&r=${Date.now()}_${idx}`, { cache: 'no-store', signal: ctrl.signal });
          const reader = res.body.getReader();
          while (!stop) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.length;
            samples.push([performance.now() - startedAt, received]);
            stopIfDone();
          }
          if (stop) { try { await reader.cancel(); } catch (_) { /* ignore */ } }
        } catch (e) {
          if (stop || (signal && signal.aborted)) return;
          throw e;
        }
      }
    }

    // התקדמות חיה (Mbps בחלון אחרון) כל 250ms
    const ticker = setInterval(() => {
      if (!samples.length || !onProgress) return;
      const [tNow, bNow] = samples[samples.length - 1];
      let i = samples.length - 1;
      while (i > 0 && tNow - samples[i][0] < 1000) i--;
      const [tPrev, bPrev] = samples[i];
      const dt = (tNow - tPrev) / 1000;
      const live = dt > 0.2 ? ((bNow - bPrev) * 8 / 1e6) / dt : null;
      onProgress({ phase: 'download', progress: Math.min(1, Math.max(tNow / cfg.downMaxMs, bNow / cfg.downMaxBytes)), liveMbps: live });
    }, 250);

    try {
      await Promise.all(Array.from({ length: cfg.streams }, (_, i) => worker(i)));
    } finally {
      clearInterval(ticker);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
    throwIfAborted(signal);

    if (!samples.length) throw new Error('לא התקבלו נתונים בהורדה');
    const [tEnd, bEnd] = samples[samples.length - 1];
    // מדידה אחרי תקופת החימום; אם נשארה פחות משנייה - משתמשים בכל החלון
    let startIdx = samples.findIndex(s => s[0] >= WARMUP_MS);
    let mbps;
    if (startIdx >= 0 && (tEnd - samples[startIdx][0]) >= 1000) {
      const [t0, b0] = samples[startIdx];
      mbps = ((bEnd - b0) * 8 / 1e6) / ((tEnd - t0) / 1000);
    } else {
      mbps = (bEnd * 8 / 1e6) / (tEnd / 1000);
    }
    return { downloadMbps: mbps, bytes: bEnd, durationMs: tEnd };
  }

  async function measureUpload(cfg, fetchImpl, signal, onProgress) {
    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort();
    if (signal) signal.addEventListener('abort', onOuterAbort);

    const startedAt = performance.now();
    let sent = 0;
    let lastDoneAt = startedAt;
    let stop = false;
    const payload = new Blob([new Uint8Array(UP_CHUNK)], { type: 'text/plain' }); // text/plain = בקשה "פשוטה", בלי preflight

    async function worker(idx) {
      while (!stop) {
        const elapsed = performance.now() - startedAt;
        if (elapsed >= cfg.upMaxMs || sent >= cfg.upMaxBytes) { stop = true; break; }
        try {
          const res = await fetchImpl(`${HOST}/__up?r=${Date.now()}_${idx}`, { method: 'POST', body: payload, cache: 'no-store', signal: ctrl.signal });
          await res.arrayBuffer();
          sent += UP_CHUNK;
          lastDoneAt = performance.now();
          if (onProgress) onProgress({ phase: 'upload', progress: Math.min(1, Math.max((lastDoneAt - startedAt) / cfg.upMaxMs, sent / cfg.upMaxBytes)) });
        } catch (e) {
          if (stop || (signal && signal.aborted)) return;
          throw e;
        }
      }
    }

    const hardStop = setTimeout(() => { stop = true; ctrl.abort(); }, cfg.upMaxMs + 4000);
    try {
      await Promise.all(Array.from({ length: Math.min(cfg.streams, 3) }, (_, i) => worker(i)));
    } finally {
      clearTimeout(hardStop);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
    throwIfAborted(signal);

    if (!sent) throw new Error('ההעלאה לא הושלמה');
    const sec = (lastDoneAt - startedAt) / 1000;
    return { uploadMbps: (sent * 8 / 1e6) / sec, bytes: sent, durationMs: lastDoneAt - startedAt };
  }

  /** מידע על סוג החיבור (אם הדפדפן/WebView חושף). type='wifi' | 'cellular' | ... */
  function connectionInfo() {
    const c = (typeof navigator !== 'undefined') && (navigator.connection || navigator.mozConnection || navigator.webkitConnection);
    if (!c) return { type: null, effectiveType: null };
    return { type: c.type || null, effectiveType: c.effectiveType || null };
  }

  /**
   * מריץ מדידה מלאה.
   * @param {object} opts
   *   mode: 'regular' | 'extended'
   *   signal: AbortSignal לביטול
   *   onProgress: ({phase, progress, liveMbps}) => void
   *   fetchImpl: להזרקה בבדיקות
   */
  async function run(opts = {}) {
    const cfg = MODES[opts.mode] || MODES.regular;
    const fetchImpl = opts.fetchImpl || ((u, o) => fetch(u, o));
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    const conn = connectionInfo();

    const lat = await measureLatency(fetchImpl, opts.signal, opts.onProgress);
    const down = await measureDownload(cfg, fetchImpl, opts.signal, opts.onProgress);
    let up = null, uploadError = null;
    try {
      up = await measureUpload(cfg, fetchImpl, opts.signal, opts.onProgress);
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      uploadError = e.message || String(e); // העלאה נכשלה - עדיין מחזירים הורדה והשהיה
    }

    return {
      startedAt,
      mode: opts.mode || 'regular',
      downloadMbps: down.downloadMbps,
      uploadMbps: up ? up.uploadMbps : null,
      latencyMs: lat.latencyMs,
      jitterMs: lat.jitterMs,
      bytesDown: down.bytes,
      bytesUp: up ? up.bytes : 0,
      durationMs: performance.now() - t0,
      connectionType: conn.type,
      effectiveType: conn.effectiveType,
      uploadError,
    };
  }

  const api = { run, MODES, connectionInfo, _internal: { median } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
