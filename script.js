/* CA Notes Workspace — Exact Single-Unit Byte-Range Isolation + Multi-Tier LRU Cache
 *
 * Architecture:
 *   - Whole papers live as 1 single .md file each: data/papers/{level}-P{code}.md
 *   - JSON manifest maps each exact unit ID (e.g. FND-P2C3U4 / P2C3U4) to start_byte..end_byte + hash
 *   - Clicking a unit fetches ONLY that unit's exact bytes (HTTP 206 Range request; safe stream-slice fallback on 200)
 *   - Multi-tier LRU cache keeps your active 3-12+ study notes instantaneously ready (0 ms L1, ~1-3 ms L2 IndexedDB)
 */
(() => {
  const CFG = window.CAFORGE_CONFIG || {};
  const hasSb = Boolean(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && window.supabase);
  const sb = hasSb ? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY) : null;

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* ==================== EFFICIENT CACHE RULES ==================== */
  const CACHE_RULES = {
    L1_MAX_UNITS: 12,               // Hot RAM LRU: switch among last 12 opened notes in 0 ms
    L1_MAX_BYTES: 3 * 1024 * 1024,  // 3 MB RAM cap (lightweight even on low-RAM laptops)
    L2_MAX_UNITS: 40,               // Persistent IndexedDB LRU: survives reloads & browser restarts
    L2_MAX_BYTES: 12 * 1024 * 1024, // 12 MB disk cache cap (avoids localStorage 5 MB ceiling)
    L2_TTL_MS: 7 * 24 * 60 * 60 * 1000, // 7 days (auto-invalidated immediately if unit hash changes)
    PREFETCH_HOVER_MS: 220,         // Hovering a tree row >220ms warms ONLY that unit's range
    PREFETCH_NEIGHBORS: 1,          // Idle prefetch immediate prev/next unit only (if Range 206 supported)
    PREFETCH_MAX_INFLIGHT: 2,       // Never flood requests or RAM
    IDB_NAME: "ca_unit_cache_v1",
    IDB_STORE: "units",
  };

  const STORE_STATUS_KEY = "ca_notes_status_v1";
  const STORE_NOTES_KEY = "ca_notes_personal_v1";
  const STORE_PURCH_KEY = "caforge_local_purchases";
  const STORE_LAST_KEY = "openstudy_last_unit_v1";
  const STORE_MOCK_KEY = "openstudy_mock_results_v1";

  const state = {
    view: "home",          // home | exam | study
    activeExamId: "ca",    // ca | gseb | cbse | ...
    activeStream: "science", // science | commerce | arts (for GSEB / CBSE Class 11-12)
    lastUnit: null,        // { unitId, code, title, level, paperCode, ts }
    mockResults: {},       // unitId -> { unitId, code, title, level, paperCode, score, total, pct, correct, partial, wrong, attempts, lastTs }
    mockDrafts: {},        // unitId -> { mcq:{}, tf:{}, desc:{}, submitted:false, grade:null }
    level: "foundation",   // roadmap | foundation | intermediate | final
    paperCode: "1",
    filter: "ALL",
    rightTab: "textbook",  // textbook | concise | questions
    lastTextTab: "textbook",
    selectedUnitId: null,
    selectedRmpUnitId: "rmp-what-is-ca",
    selectedPage: 1,
    collapsedChapters: new Set(),
    statuses: {},
    personalNotes: {},
    purchases: new Set(),
    user: null,
    examsCatalog: window.OPENSTUDY_CATALOG || null,
    caDataLoaded: false,
    caDataPromise: null,
    caLoadError: "",
    searchDebounceTimer: null,
    searchIndex: null,
    unitManifest: null,
    tbManifest: null,
    conciseManifest: null,
    questionsManifest: null,
    roadmapGuide: null,
    liveDates: null,
    liveDatesLoading: false,
    liveDatesError: "",
    catalog: null,
    patterns: null,
    guides: null,
    p1ConciseMap: {},
    p1MdCache: {},
    cacheDrawerOpen: false,
    renderSeq: 0,
    rangeSupport: null,    // null = unknown, true = server returns 206, false = server returned 200
    hoverTimer: null,
    idleTimer: null,
    scrollByUnit: new Map(),
    inflight: new Map(),   // cacheKey -> Promise
    prefetchInflight: 0,
    lastFetchInfo: null,   // { unitId, source, ms, bytes, rangeLabel, hash }
    cacheStats: { l1Hits: 0, l2Hits: 0, range206: 0, streamSlice: 0, prefetches: 0 },
  };

  const fmtKB = (bytes) => (bytes >= 1024 ? `${(bytes / 1024).toFixed(bytes >= 102400 ? 0 : 1)} KB` : `${bytes} B`);
  const utf8Decoder = new TextDecoder("utf-8");

  /* ==================== L1 MEMORY LRU CACHE ==================== */
  class LRUCache {
    constructor(maxUnits, maxBytes) {
      this.maxUnits = maxUnits;
      this.maxBytes = maxBytes;
      this.map = new Map(); // oldest -> newest
      this.bytes = 0;
    }
    get(key) {
      const entry = this.map.get(key);
      if (!entry) return null;
      entry.lastUsed = Date.now();
      entry.hits = (entry.hits || 0) + 1;
      // Refresh recency (delete + re-insert moves to end)
      this.map.delete(key);
      this.map.set(key, entry);
      return entry;
    }
    set(key, val) {
      if (this.map.has(key)) {
        this.bytes -= this.map.get(key).bytes;
        this.map.delete(key);
      }
      this.map.set(key, val);
      this.bytes += val.bytes;
      while (this.map.size > this.maxUnits || this.bytes > this.maxBytes) {
        const oldestKey = this.map.keys().next().value;
        if (oldestKey === undefined || oldestKey === key) break;
        const oldest = this.map.get(oldestKey);
        this.bytes -= oldest.bytes;
        this.map.delete(oldestKey);
      }
    }
    delete(key) {
      const entry = this.map.get(key);
      if (!entry) return;
      this.bytes -= entry.bytes;
      this.map.delete(key);
    }
    clear() {
      this.map.clear();
      this.bytes = 0;
    }
    entriesNewestFirst() {
      return [...this.map.values()].reverse();
    }
  }

  const l1Cache = new LRUCache(CACHE_RULES.L1_MAX_UNITS, CACHE_RULES.L1_MAX_BYTES);
  const tbL1Cache = new LRUCache(CACHE_RULES.L1_MAX_UNITS, 5 * 1024 * 1024);
  const conciseL1Cache = new LRUCache(CACHE_RULES.L1_MAX_UNITS, 2 * 1024 * 1024);
  const questionsL1Cache = new LRUCache(CACHE_RULES.L1_MAX_UNITS, 3 * 1024 * 1024);

  /* ==================== L2 PERSISTENT INDEXEDDB LRU CACHE ==================== */
  let idbPromise = null;
  function openIdb() {
    if (!window.indexedDB) return Promise.resolve(null);
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(CACHE_RULES.IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(CACHE_RULES.IDB_STORE)) {
            db.createObjectStore(CACHE_RULES.IDB_STORE, { keyPath: "key" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return idbPromise;
  }

  async function idbGet(key, expectedHash) {
    const db = await openIdb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(CACHE_RULES.IDB_STORE, "readwrite");
        const store = tx.objectStore(CACHE_RULES.IDB_STORE);
        const req = store.get(key);
        req.onsuccess = () => {
          const rec = req.result;
          if (!rec) return resolve(null);
          const expired = (Date.now() - rec.ts) > CACHE_RULES.L2_TTL_MS;
          if (expired || (expectedHash && rec.hash !== expectedHash)) {
            store.delete(key);
            return resolve(null);
          }
          rec.ts = Date.now();
          store.put(rec);
          resolve(rec);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function idbPut(rec) {
    const db = await openIdb();
    if (!db) return;
    try {
      const tx = db.transaction(CACHE_RULES.IDB_STORE, "readwrite");
      const store = tx.objectStore(CACHE_RULES.IDB_STORE);
      store.put(rec);
      const allReq = store.getAll();
      allReq.onsuccess = () => {
        const rows = allReq.result || [];
        let total = rows.reduce((s, r) => s + (r.bytes || 0), 0);
        if (rows.length <= CACHE_RULES.L2_MAX_UNITS && total <= CACHE_RULES.L2_MAX_BYTES) return;
        rows.sort((a, b) => a.ts - b.ts); // oldest first
        for (const old of rows) {
          if (rows.length <= CACHE_RULES.L2_MAX_UNITS && total <= CACHE_RULES.L2_MAX_BYTES) break;
          if (old.key === rec.key) continue;
          store.delete(old.key);
          total -= (old.bytes || 0);
          rows.splice(rows.indexOf(old), 1);
        }
      };
    } catch {}
  }

  async function idbClear() {
    const db = await openIdb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(CACHE_RULES.IDB_STORE, "readwrite");
        tx.objectStore(CACHE_RULES.IDB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch { resolve(); }
    });
  }

  /* ==================== LOCAL PREFERENCES ==================== */
  function loadLocal() {
    try { state.statuses = JSON.parse(localStorage.getItem(STORE_STATUS_KEY) || "{}"); } catch {}
    try { state.personalNotes = JSON.parse(localStorage.getItem(STORE_NOTES_KEY) || "{}"); } catch {}
    try { JSON.parse(localStorage.getItem(STORE_PURCH_KEY) || "[]").forEach((x) => state.purchases.add(x)); } catch {}
    try { state.mockResults = JSON.parse(localStorage.getItem(STORE_MOCK_KEY) || "{}"); } catch {}
    if (localStorage.getItem("ca_notes_theme") === "dark") document.body.classList.add("theme-dark");
  }

  function saveMockResult(unit, summary) {
    const prev = state.mockResults[unit.id];
    state.mockResults[unit.id] = {
      unitId: unit.id,
      code: unit.code,
      title: unit.title,
      level: unit.level,
      paperCode: unit.paper_code,
      score: summary.score,
      total: summary.total,
      pct: summary.pct,
      correct: summary.correct,
      partial: summary.partial,
      wrong: summary.wrong,
      attempts: (prev?.attempts || 0) + 1,
      lastTs: Date.now(),
    };
    try { localStorage.setItem(STORE_MOCK_KEY, JSON.stringify(state.mockResults)); } catch {}
  }

  function saveStatus(uid, val) {
    if (!val) delete state.statuses[uid];
    else state.statuses[uid] = val;
    localStorage.setItem(STORE_STATUS_KEY, JSON.stringify(state.statuses));
    flashSaved("[SAVED LOCAL]");
  }

  function savePersonalNote(uid, text) {
    if (!text.trim()) delete state.personalNotes[uid];
    else state.personalNotes[uid] = text;
    localStorage.setItem(STORE_NOTES_KEY, JSON.stringify(state.personalNotes));
    flashSaved("[SAVED LOCAL]");
  }

  function flashSaved() { /* [SAVED LOCAL] badge removed from top bar per minimal UI */ }

  /* ==================== DATA LOOKUPS ==================== */
  function pdfUrl(unit, page = 1) {
    const base = CFG.PREFER_LOCAL_PDFS ? `../${unit.local_pdf}` : unit.pdf_url;
    return `${base}#page=${Math.max(1, page)}`;
  }

  function allUnits() {
    return state.searchIndex?.units || [];
  }

  function papersForLevel(lvl) {
    const codes = new Set(allUnits().filter((u) => u.level === lvl).map((u) => u.paper_code));
    return [...codes].sort((a, b) => {
      const na = parseInt(a, 10) || 0, nb = parseInt(b, 10) || 0;
      if (na !== nb) return na - nb;
      return a.localeCompare(b);
    });
  }

  function selectedUnit() {
    return allUnits().find((u) => u.id === state.selectedUnitId) || null;
  }

  function unitsForCurrentPaper() {
    return allUnits()
      .filter((u) => u.level === state.level && u.paper_code === state.paperCode)
      .sort((a, b) =>
        String(a.module || "").localeCompare(String(b.module || ""), undefined, { numeric: true })
        || (a.chapter - b.chapter)
        || (a.unit - b.unit)
        || a.id.localeCompare(b.id)
      );
  }

  function matchesFilter(u) {
    if (state.filter === "ALL") return true;
    const st = state.statuses[u.id] || "";
    if (state.filter === "BOTH") return st === "BOTH";
    if (state.filter === "READ") return st === "READ" || st === "BOTH";
    if (state.filter === "IMP") return st === "IMP" || st === "BOTH";
    return true;
  }

  function cycleStatus(uid) {
    const order = ["", "READ", "IMP", "BOTH"];
    const cur = state.statuses[uid] || "";
    const next = order[(order.indexOf(cur) + 1) % order.length];
    saveStatus(uid, next);
    renderTree();
    renderSubbarStatus();
  }

  function dotClass(uid) {
    const st = state.statuses[uid] || "";
    if (st === "READ") return "dot-read";
    if (st === "IMP") return "dot-imp";
    if (st === "BOTH") return "dot-both";
    return "dot-none";
  }

  function hasConciseFor() {
    return false;
  }

  /* ==================== EXACT SINGLE-UNIT MARKDOWN PARSER + RANGE FETCH ==================== */
  function stripUnitMarkers(raw) {
    return raw
      .replace(/^<!--\s*UNIT_START[^>]*-->\s*\n?/, "")
      .replace(/\n?<!--\s*UNIT_END[^>]*-->\s*$/, "");
  }

  function renderMarkdownWithMath(mdText, enablePageJumpButtons = false) {
    if (!window.marked) return `<pre class="raw-md-box">${esc(mdText)}</pre>`;
    const mathSpans = [];
    const shielded = mdText
      .replace(/\[LINK\s*->\s*([^\]]+)\]/g, "→ *See:* **$1**")
      .replace(/\$\$[\s\S]*?\$\$|\$[^$\n]+\$/g, (m) => {
        mathSpans.push(m);
        return `@@MATH_${mathSpans.length - 1}@@`;
      });
    let html = window.marked
      .parse(shielded)
      .replace(/@@MATH_(\d+)@@/g, (_m, i) => mathSpans[Number(i)]);
    if (enablePageJumpButtons) {
      html = html.replace(
        /<h3>Page (\d+)<\/h3>/g,
        '<h3>Page $1 <button type="button" class="page-jump-inline" data-jump-pdf="$1">PDF p.$1 ↗</button></h3>'
      );
    }
    return html;
  }

  async function sliceExactRangeFromStream(res, startByte, endByte) {
    const needed = endByte - startByte + 1;
    const out = new Uint8Array(needed);
    let fileCursor = 0;
    let written = 0;
    if (!res.body || !res.body.getReader) {
      const buf = new Uint8Array(await res.arrayBuffer());
      return buf.subarray(startByte, endByte + 1);
    }
    const reader = res.body.getReader();
    while (written < needed) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunkStart = fileCursor;
      const chunkEnd = fileCursor + value.byteLength - 1;
      fileCursor += value.byteLength;
      if (chunkEnd < startByte) continue;
      const copyFrom = Math.max(0, startByte - chunkStart);
      const copyTo = Math.min(value.byteLength, endByte - chunkStart + 1);
      if (copyTo > copyFrom) {
        out.set(value.subarray(copyFrom, copyTo), written);
        written += (copyTo - copyFrom);
      }
      if (chunkEnd >= endByte) {
        try { await reader.cancel(); } catch {}
        break;
      }
    }
    return out.subarray(0, written);
  }

  async function fetchUnitFromSinglePaperMd(unitId, { isPrefetch = false } = {}) {
    const entry = state.unitManifest?.units?.[unitId];
    if (!entry) return null;

    const t0 = performance.now();
    const cacheKey = `${state.unitManifest.version}:${unitId}`;

    // 1. L1 HOT MEMORY LRU (0 ms)
    const l1 = l1Cache.get(cacheKey);
    if (l1 && l1.hash === entry.hash) {
      if (!isPrefetch) {
        state.cacheStats.l1Hits += 1;
        state.lastFetchInfo = { unitId, source: "L1 HIT", ms: Math.round(performance.now() - t0), bytes: l1.bytes, entry };
        updateCachePill();
      }
      return l1;
    }

    // 2. L2 PERSISTENT INDEXEDDB LRU (~1-3 ms across reloads)
    const l2 = await idbGet(cacheKey, entry.hash);
    if (l2) {
      const parsedHtml = renderMarkdownWithMath(l2.cleanMd, true);
      const rec = {
        key: cacheKey,
        unitId,
        code: entry.code,
        hash: entry.hash,
        bytes: l2.bytes,
        rawMd: l2.rawMd,
        cleanMd: l2.cleanMd,
        parsedHtml,
        lastUsed: Date.now(),
        hits: 1,
      };
      l1Cache.set(cacheKey, rec);
      if (!isPrefetch) {
        state.cacheStats.l2Hits += 1;
        state.lastFetchInfo = { unitId, source: "IDB HIT", ms: Math.round(performance.now() - t0), bytes: rec.bytes, entry };
        updateCachePill();
      }
      return rec;
    }

    // 3. Deduplicate in-flight requests
    if (state.inflight.has(cacheKey)) {
      return state.inflight.get(cacheKey);
    }

    // 4. EXACT BYTE-RANGE FETCH from single-paper .md file
    const work = (async () => {
      if (isPrefetch) state.prefetchInflight += 1;
      try {
        const res = await fetch(entry.file, {
          headers: { Range: `bytes=${entry.start_byte}-${entry.end_byte}` },
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${entry.file}`);

        let sliceBytes;
        let sourceLabel;
        if (res.status === 206) {
          state.rangeSupport = true;
          sliceBytes = new Uint8Array(await res.arrayBuffer());
          sourceLabel = "RANGE 206";
          if (!isPrefetch) state.cacheStats.range206 += 1;
        } else {
          // Server ignored Range header (e.g. plain python -m http.server):
          // immediately stream-cancel after end_byte and decode ONLY this unit!
          state.rangeSupport = false;
          sliceBytes = await sliceExactRangeFromStream(res, entry.start_byte, entry.end_byte);
          sourceLabel = "STREAM SLICE";
          if (!isPrefetch) state.cacheStats.streamSlice += 1;
        }

        const rawMd = utf8Decoder.decode(sliceBytes);
        const cleanMd = stripUnitMarkers(rawMd);
        const parsedHtml = renderMarkdownWithMath(cleanMd, true);
        const rec = {
          key: cacheKey,
          unitId,
          code: entry.code,
          hash: entry.hash,
          bytes: sliceBytes.byteLength,
          rawMd,
          cleanMd,
          parsedHtml,
          lastUsed: Date.now(),
          hits: 1,
        };
        l1Cache.set(cacheKey, rec);
        idbPut({
          key: cacheKey,
          unitId,
          code: entry.code,
          hash: entry.hash,
          bytes: rec.bytes,
          rawMd,
          cleanMd,
          ts: Date.now(),
        });
        if (isPrefetch) {
          state.cacheStats.prefetches += 1;
        } else {
          state.lastFetchInfo = { unitId, source: sourceLabel, ms: Math.round(performance.now() - t0), bytes: rec.bytes, entry };
        }
        updateCachePill();
        return rec;
      } finally {
        if (isPrefetch) state.prefetchInflight = Math.max(0, state.prefetchInflight - 1);
        state.inflight.delete(cacheKey);
      }
    })();

    state.inflight.set(cacheKey, work);
    return work;
  }

  function schedulePrefetch(unitId) {
    if (!unitId || state.rangeSupport === false) return; // avoid full-paper reads when server lacks 206
    if (state.prefetchInflight >= CACHE_RULES.PREFETCH_MAX_INFLIGHT) return;
    fetchUnitFromSinglePaperMd(unitId, { isPrefetch: true }).catch(() => {});
  }

  function scheduleNeighborPrefetch(unit) {
    clearTimeout(state.idleTimer);
    if (!unit || state.rangeSupport === false) return;
    state.idleTimer = setTimeout(() => {
      const siblings = unitsForCurrentPaper();
      const idx = siblings.findIndex((x) => x.id === unit.id);
      if (idx < 0) return;
      for (let d = 1; d <= CACHE_RULES.PREFETCH_NEIGHBORS; d++) {
        if (siblings[idx + d]) schedulePrefetch(siblings[idx + d].id);
        if (siblings[idx - d]) schedulePrefetch(siblings[idx - d].id);
      }
    }, 350);
  }

  function updateCachePill() {
    const pill = $("#btn-cache-toggle");
    if (!pill) return;
    const warm = l1Cache.map.size;
    const info = state.lastFetchInfo;
    pill.classList.remove("is-hit", "is-net");
    if (info) {
      const isHit = info.source.includes("HIT");
      pill.classList.add(isHit ? "is-hit" : "is-net");
      pill.textContent = `${info.source} · ${info.ms}ms · ${warm}/${CACHE_RULES.L1_MAX_UNITS}`;
    } else {
      pill.textContent = `CACHE ${warm}/${CACHE_RULES.L1_MAX_UNITS}`;
    }
    if (state.cacheDrawerOpen) renderCacheDrawer();
  }

  function renderCacheDrawer() {
    const el = $("#cache-drawer");
    if (!el) return;
    const warm = l1Cache.entriesNewestFirst();
    const info = state.lastFetchInfo;
    const rangeTxt = state.rangeSupport === true
      ? "HTTP 206 ON (only requested unit bytes transfer)"
      : state.rangeSupport === false
        ? "HTTP 200 fallback (stream-sliced; run python3 scripts/serve_range.py for true 206)"
        : "Auto-detecting on first unit fetch";
    el.innerHTML = `
      <div class="cache-drawer-head">
        <div>
          <strong>L1 Hot RAM:</strong> ${warm.length}/${CACHE_RULES.L1_MAX_UNITS} units (${fmtKB(l1Cache.bytes)} / ${fmtKB(CACHE_RULES.L1_MAX_BYTES)})
          · <strong>L2 IDB Cap:</strong> ${CACHE_RULES.L2_MAX_UNITS} units / ${fmtKB(CACHE_RULES.L2_MAX_BYTES)}
          · <strong>Range:</strong> ${esc(rangeTxt)}
        </div>
        <div style="display:flex;gap:6px;align-items:center;">
          <span>Hits L1:${state.cacheStats.l1Hits} IDB:${state.cacheStats.l2Hits} · Net 206:${state.cacheStats.range206} Slice:${state.cacheStats.streamSlice} Pre:${state.cacheStats.prefetches}</span>
          <button type="button" class="btn-outline" id="btn-cache-clear" style="height:24px;padding:0 8px;font-size:10px;">Clear Cache</button>
        </div>
      </div>
      ${info ? `<div><strong>Active Unit:</strong> ${esc(info.unitId)} · ${esc(info.entry.file)} · <code>bytes ${info.entry.start_byte}–${info.entry.end_byte}</code> (${fmtKB(info.bytes)}) · lines ${info.entry.start_line}–${info.entry.end_line} · hash <code>${esc(info.entry.hash)}</code></div>` : ""}
      <div class="cache-slots">
        ${warm.length
          ? warm.map((w) => `<button type="button" class="cache-slot-btn ${w.unitId === state.selectedUnitId ? "is-current" : ""}" data-jump-unit="${esc(w.unitId)}">${esc(w.code)} · ${fmtKB(w.bytes)} · ×${w.hits || 1}</button>`).join("")
          : `<span style="color:var(--ink-muted);">No warm units yet — click any unit in the tree.</span>`}
      </div>`;
    $("#btn-cache-clear")?.addEventListener("click", async () => {
      l1Cache.clear();
      tbL1Cache.clear();
      conciseL1Cache.clear();
      questionsL1Cache.clear();
      state.p1MdCache = {};
      state.lastFetchInfo = null;
      await idbClear();
      updateCachePill();
      renderCacheDrawer();
    });
    el.querySelectorAll("[data-jump-unit]").forEach((b) => {
      b.onclick = () => jumpToUnitById(b.dataset.jumpUnit, 1, false);
    });
  }

  function saveLastUnit(u) {
    if (!u) return;
    state.lastUnit = { unitId: u.id, code: u.code, title: u.title, level: u.level, paperCode: u.paper_code, ts: Date.now() };
    try { localStorage.setItem(STORE_LAST_KEY, JSON.stringify(state.lastUnit)); } catch {}
  }

  function jumpToUnitById(unitId, page = 1, openSplit = false) {
    const u = allUnits().find((x) => x.id === unitId);
    if (!u) return false;
    saveCurrentScroll();
    state.view = "study";
    state.activeExamId = "ca";
    state.level = u.level;
    state.paperCode = u.paper_code;
    state.filter = "ALL";
    state.selectedUnitId = u.id;
    state.selectedPage = page;
    saveLastUnit(u);
    if (openSplit) state.rightTab = "split";
    else if (["patterns", "guide", "store"].includes(state.rightTab)) state.rightTab = state.lastTextTab || "textbook";
    else if (state.rightTab === "concise" && !hasConciseFor(u)) state.rightTab = "textbook";
    pushRouteHash();
    renderAll();
    return true;
  }

  /* ==================== 3-TIER PLATFORM ROUTER (HOME → EXAM PAGE → STUDY) ==================== */
  function pushRouteHash() {
    let target = "#/";
    if (state.view === "exam") target = `#/exam/${state.activeExamId}`;
    else if (state.view === "study") {
      if (state.level === "roadmap") target = "#/roadmap/ca";
      else target = `#/study/ca/${state.level}/${encodeURIComponent(state.paperCode)}`;
    }
    if (location.hash !== target) history.replaceState(null, "", target);
  }

  function goHome() {
    saveCurrentScroll();
    state.view = "home";
    pushRouteHash();
    renderAll();
  }

  function goExam(examId) {
    saveCurrentScroll();
    if (!state.examsCatalog?.exams?.[examId]) return goHome();
    state.activeExamId = examId;
    state.view = "exam";
    pushRouteHash();
    renderAll();
  }

  function goStudyCa(level, paperCode = null, unitId = null) {
    saveCurrentScroll();
    state.activeExamId = "ca";
    state.view = "study";
    state.level = level;
    if (level === "roadmap") {
      state.rightTab = "notes";
      if (!state.selectedRmpUnitId) state.selectedRmpUnitId = "rmp-what-is-ca";
      pushRouteHash();
      renderAll();
      fetchLiveIcaiDates();
      return;
    }
    const papers = papersForLevel(level);
    state.paperCode = (paperCode && papers.includes(paperCode)) ? paperCode : (papers[0] || "1");
    if (unitId && allUnits().some((x) => x.id === unitId)) {
      state.selectedUnitId = unitId;
    } else {
      const first = unitsForCurrentPaper()[0];
      if (first) state.selectedUnitId = first.id;
    }
    state.selectedPage = 1;
    const u = selectedUnit();
    if (u) saveLastUnit(u);
    if (["patterns", "guide", "store"].includes(state.rightTab)) state.rightTab = state.lastTextTab || "textbook";
    if (state.rightTab === "concise" && !hasConciseFor(u)) state.rightTab = "textbook";
    pushRouteHash();
    renderAll();
  }

  /* ==================== RENDER: VIEW 1 — PLATFORM HOME & DASHBOARD ==================== */
  function renderHomeView() {
    const el = $("#home-view");
    const cat = state.examsCatalog || window.OPENSTUDY_CATALOG;
    if (!cat) {
      el.innerHTML = `<div class="plat-wrap"><div class="concept-card is-summary"><div class="concept-term">Could not load exam catalog</div><div class="concept-body">${location.protocol === "file:" ? "You opened this page over <code>file://</code>. Run <code>cd /home/dhaumya/27072027/CA &amp;&amp; python3 scripts/serve_range.py</code> and open <strong>http://127.0.0.1:8000/web/</strong>." : "Check that <code>data/exams_catalog.json</code> and <code>data/exams_catalog.js</code> exist and hard-refresh (Ctrl+Shift+R)."}</div></div></div>`;
      return;
    }
    state.examsCatalog = cat;
    const statusVals = Object.values(state.statuses);
    const readCnt = statusVals.filter((x) => x === "READ" || x === "BOTH").length;
    const impCnt = statusVals.filter((x) => x === "IMP" || x === "BOTH").length;
    const notesCnt = Object.keys(state.personalNotes).length;
    const warmAll = [...tbL1Cache.entriesNewestFirst(), ...conciseL1Cache.entriesNewestFirst(), ...questionsL1Cache.entriesNewestFirst()];
    const totalCaUnits = allUnits().length || 371;
    const last = state.lastUnit;
    const mockRows = Object.values(state.mockResults).sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
    const avgPct = mockRows.length ? Math.round(mockRows.reduce((s, r) => s + (r.pct || 0), 0) / mockRows.length) : 0;

    el.innerHTML = `<div class="plat-wrap">
      ${location.protocol === "file:" ? `
        <div class="rmp-live-banner" style="margin-bottom:0;">
          <div class="rmp-live-head" style="margin-bottom:4px;">
            <strong>You opened this via <code>file://</code> — switch to the local server for CA notes &amp; live dates</strong>
            <a href="http://127.0.0.1:8000/web/" class="btn-solid" style="text-decoration:none;display:inline-flex;align-items:center;">Open http://127.0.0.1:8000/web/ ↗</a>
          </div>
          <div style="font-size:12px;color:var(--ink-2);">Browsers block <code>fetch()</code> &amp; HTTP 206 byte-range slices over <code>file://</code>. Start the server once with <code>cd /home/dhaumya/27072027/CA &amp;&amp; python3 scripts/serve_range.py</code> (or run <code>./open_site.sh</code>).</div>
        </div>` : ""}
      <section class="plat-hero">
        <div class="plat-hero-copy">
          <div class="plat-kicker">${esc(cat.brand)} · FREE STRUCTURED CURRICULUM PLATFORM</div>
          <h1 class="plat-title">Official syllabi, clean directory tree &amp; textbook reading — zero clutter.</h1>
          <p class="plat-sub">${esc(cat.tagline)} <span style="color:var(--ink-muted);">${esc(cat.plan_note)}</span></p>
        </div>
        <div class="plat-hero-actions">
          <button type="button" class="btn-solid" data-open-exam="ca">Open CA Workspace →</button>
          <button type="button" class="btn-outline" data-open-exam="gseb">Explore GSEB (1–12)</button>
        </div>
      </section>

      <section aria-label="Student Dashboard">
        <div class="genre-head" style="margin-bottom:10px;">
          <h2>Student Dashboard</h2>
          <span>Unit-wise progress &amp; mock test tracker saved locally</span>
        </div>
        <div class="dash-grid">
          <div class="dash-card is-clickable" id="dash-continue">
            <div class="dash-label">Continue Reading</div>
            <div class="dash-val">${last ? esc(last.code) : "Start CA P1"}</div>
            <div class="dash-meta">${last ? esc(last.title) : "Open Foundation Accounting"}</div>
          </div>
          <div class="dash-card">
            <div class="dash-label">Progress (Local)</div>
            <div class="dash-val">${readCnt} READ · ${impCnt} IMP</div>
            <div class="dash-meta">${totalCaUnits} live CA units</div>
          </div>
          <div class="dash-card is-clickable" id="dash-ca-live">
            <div class="dash-label">Live Exam Dates</div>
            <div class="dash-val">CA RMP + ICAI</div>
            <div class="dash-meta">Pulls live from icai.org on open →</div>
          </div>
          <div class="dash-card">
            <div class="dash-label">Mock Test Track</div>
            <div class="dash-val">${mockRows.length ? `${mockRows.length} units · ${avgPct}%` : "0 attempted"}</div>
            <div class="dash-meta">${mockRows.length ? `Avg accuracy across attempts` : "Open any unit → Questions tab"}</div>
          </div>
        </div>

        <div style="margin-top:12px;">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;gap:8px;flex-wrap:wrap;">
            <strong style="font-family:var(--mono);font-size:11px;text-transform:uppercase;letter-spacing:0.05em;">Unit-Wise Mock Test Tracker</strong>
            ${mockRows.length ? `<button type="button" class="btn-outline" id="btn-clear-mock-history" style="height:24px;padding:0 8px;font-size:10px;">Clear Track</button>` : ""}
          </div>
          ${mockRows.length ? `
            <div style="overflow-x:auto;">
              <table class="dash-mock-table">
                <thead><tr><th>Unit</th><th>Score</th><th>Accuracy</th><th>C / P / W</th><th>Attempts</th><th>Action</th></tr></thead>
                <tbody>
                  ${mockRows.map((r) => `
                    <tr>
                      <td><code style="font-weight:700;color:var(--orange);">${esc(r.code)}</code> <b>${esc(r.title)}</b></td>
                      <td><b>${r.score} / ${r.total}</b></td>
                      <td><span class="mock-score-pill ${r.pct >= 50 ? "is-pass" : "is-warn"}">${r.pct}%</span></td>
                      <td style="font-family:var(--mono);font-size:11.5px;">${r.correct} / ${r.partial} / ${r.wrong}</td>
                      <td style="font-family:var(--mono);font-size:11.5px;">×${r.attempts}</td>
                      <td><button type="button" class="btn-outline" data-open-mock-unit="${esc(r.unitId)}" style="height:24px;padding:0 8px;font-size:10.5px;">Retake →</button></td>
                    </tr>`).join("")}
                </tbody>
              </table>
            </div>` : `
            <div class="concept-card" style="margin-bottom:0;font-size:12.5px;color:var(--ink-2);">
              No mock tests submitted yet. Open any unit in <b>CA</b>, switch to the <b>Questions</b> tab, tick MCQs / True-False or write theory/numerical answers, and press <b>Submit Test</b> to track unit-wise accuracy here.
            </div>`}
        </div>
      </section>

      ${(cat.genres || []).map((g) => `
        <section class="genre-block">
          <div class="genre-head">
            <h2>${esc(g.label)}</h2>
            <span>${esc(g.desc)}</span>
          </div>
          <div class="exam-grid">
            ${(g.exams || []).map((eid) => {
              const ex = cat.exams?.[eid];
              if (!ex) return "";
              const cardCls = ex.status === "LIVE" ? "is-live" : ex.status === "BLUEPRINT" ? "is-blueprint" : "";
              const stCls = ex.status === "LIVE" ? "is-live" : ex.status === "BLUEPRINT" ? "is-blueprint" : "";
              return `
                <button type="button" class="exam-card ${cardCls}" data-open-exam="${esc(ex.id)}">
                  <div class="exam-card-top">
                    <span class="exam-code">${esc(ex.code)}</span>
                    <span class="exam-status ${stCls}">${esc(ex.status_label)}</span>
                  </div>
                  <div class="exam-name">${esc(ex.name)}</div>
                  <div class="exam-body">${esc(ex.body)}</div>
                  <div class="exam-desc">${esc(ex.short)}</div>
                </button>`;
            }).join("")}
          </div>
        </section>`).join("")}
    </div>`;

    el.querySelectorAll("[data-open-exam]").forEach((b) => {
      b.onclick = () => goExam(b.dataset.openExam);
    });
    el.querySelector("#dash-continue")?.addEventListener("click", async () => {
      await ensureCaDataLoaded();
      if (last && allUnits().some((u) => u.id === last.unitId)) jumpToUnitById(last.unitId, 1, false);
      else goStudyCa("foundation", "1");
    });
    el.querySelector("#dash-ca-live")?.addEventListener("click", async () => {
      await ensureCaDataLoaded();
      goStudyCa("roadmap");
    });
    el.querySelector("#btn-clear-mock-history")?.addEventListener("click", () => {
      state.mockResults = {};
      try { localStorage.removeItem(STORE_MOCK_KEY); } catch {}
      renderHomeView();
    });
    el.querySelectorAll("[data-open-mock-unit]").forEach((b) => {
      b.onclick = async () => {
        await ensureCaDataLoaded();
        state.rightTab = "questions";
        jumpToUnitById(b.dataset.openMockUnit, 1, false);
      };
    });
  }

  /* ==================== RENDER: VIEW 2 — DEDICATED EXAM SELECTION PAGE (RMP + LEVELS/CLASSES/STREAMS) ==================== */
  function renderExamView() {
    const el = $("#exam-view");
    const ex = state.examsCatalog?.exams?.[state.activeExamId];
    if (!ex) { goHome(); return; }

    const rmpCard = ex.id === "ca"
      ? `<div class="rmp-banner-card">
           <div>
             <div class="plat-kicker">RMP · START HERE BEFORE FND / INT / FIN</div>
             <h3>${esc(ex.roadmap.title)}</h3>
             <p>${esc(ex.roadmap.desc)}</p>
           </div>
           <button type="button" class="btn-solid" id="btn-open-ca-rmp">Open RMP + Live Dates →</button>
         </div>`
      : `<div class="rmp-banner-card">
           <div style="width:100%;">
             <div class="plat-kicker">RMP · ${esc(ex.code)} ROADMAP &amp; STRUCTURE</div>
             <h3>${esc(ex.roadmap.title)}</h3>
             <p>${esc(ex.roadmap.desc)}</p>
             ${(ex.roadmap.points || []).length ? `<ul class="rmp-chk-list" style="margin-top:8px;">${ex.roadmap.points.map((pt) => `<li>${esc(pt)}</li>`).join("")}</ul>` : ""}
           </div>
         </div>`;

    let bodyBlocks = "";

    if (ex.id === "ca") {
      bodyBlocks = `
        <section class="genre-block">
          <div class="genre-head"><h2>Choose Your CA Level</h2><span>Opens focused study workspace with directory tree &amp; word-for-word Textbook HTML</span></div>
          <div class="level-select-grid">
            ${(ex.levels || []).map((lv) => `
              <button type="button" class="level-select-card is-live" data-open-ca-level="${esc(lv.id)}">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <span class="level-select-code">${esc(lv.code)}</span>
                  <span class="exam-status is-live">LIVE</span>
                </div>
                <div class="level-select-name">${esc(lv.name)}</div>
                <div class="level-select-meta">${esc(lv.meta)}</div>
                <div class="level-select-hint">${esc(lv.papers_hint)}</div>
                <div style="font-family:var(--mono);font-size:11px;font-weight:700;color:var(--ink);">Open ${esc(lv.code)} Papers →</div>
              </button>`).join("")}
          </div>
        </section>`;
    } else if (ex.classes && ex.streams) {
      // School boards: GSEB & CBSE (Class 1–10 + Class 11–12 Science / Commerce / Arts streams!)
      const activeStreamObj = ex.streams.find((s) => s.id === state.activeStream) || ex.streams[0];
      const byBand = new Map();
      for (const c of ex.classes) {
        if (!byBand.has(c.band)) byBand.set(c.band, []);
        byBand.get(c.band).push(c);
      }
      bodyBlocks = `
        <section class="genre-block">
          <div class="genre-head"><h2>Higher Secondary (Class 11–12) — Choose Stream</h2><span>Switch between Science, Commerce &amp; Arts subjects</span></div>
          <div class="stream-tabs" role="tablist">
            ${ex.streams.map((s) => `<button type="button" class="stream-tab ${s.id === activeStreamObj.id ? "is-active" : ""}" data-stream="${esc(s.id)}">${esc(s.name)}</button>`).join("")}
          </div>
          <div class="level-select-grid">
            ${(ex.hsc_classes || []).map((hc) => `
              <div class="level-select-card">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <span class="level-select-code">${esc(hc.code)} · ${esc(activeStreamObj.name.toUpperCase())}</span>
                  <span class="exam-status is-blueprint">CURRICULUM MAP</span>
                </div>
                <div class="level-select-name">${esc(hc.name)} — ${esc(activeStreamObj.name)}</div>
                <div class="level-select-hint">${esc(activeStreamObj.meta)}</div>
                <div class="subj-chips">${activeStreamObj.subjects.map((sub) => `<span class="subj-chip">${esc(sub)}</span>`).join("")}</div>
              </div>`).join("")}
          </div>
        </section>

        ${[...byBand.entries()].map(([band, clsList]) => `
          <section class="genre-block">
            <div class="genre-head"><h2>${esc(band)}</h2><span>Official textbooks linked on ${esc(ex.body)}</span></div>
            <div class="class-grid">
              ${clsList.map((c) => `
                <div class="class-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;">
                    <span class="level-select-code">${esc(c.code)}</span>
                    <span class="exam-status">BLUEPRINT</span>
                  </div>
                  <div class="exam-name">${esc(c.name)}</div>
                  <div class="subj-chips">${c.subjects.map((sub) => `<span class="subj-chip">${esc(sub)}</span>`).join("")}</div>
                </div>`).join("")}
            </div>
          </section>`).join("")}`;
    } else {
      bodyBlocks = `
        <section class="genre-block">
          <div class="genre-head"><h2>Levels &amp; Stages</h2><span>Blueprint ready — plug in parsed content as each exam launches</span></div>
          <div class="level-select-grid">
            ${(ex.levels || []).map((lv) => `
              <div class="level-select-card">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <span class="level-select-code">${esc(lv.code)}</span>
                  <span class="exam-status">${esc(lv.status || "SOON")}</span>
                </div>
                <div class="level-select-name">${esc(lv.name)}</div>
                <div class="level-select-meta">${esc(lv.meta)}</div>
                <div class="level-select-hint">${esc(lv.papers_hint)}</div>
              </div>`).join("")}
          </div>
        </section>`;
    }

    el.innerHTML = `<div class="plat-wrap">
      <div class="exam-top-nav">
        <button type="button" class="back-chip" id="btn-exam-back-home">← All Exams</button>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <a href="${esc(ex.portal_url)}" target="_blank" rel="noopener" class="m-chip m-chip-btn" style="text-decoration:none;">Official Curriculum Portal ↗</a>
          <a href="${esc(ex.official_exam_url)}" target="_blank" rel="noopener" class="m-chip m-chip-btn" style="text-decoration:none;">Official Exam Board ↗</a>
        </div>
      </div>

      <section class="plat-hero">
        <div class="plat-hero-copy">
          <div class="plat-kicker">${esc(ex.code)} · ${esc(ex.body)}</div>
          <h1 class="plat-title">${esc(ex.name)}</h1>
          <p class="plat-sub">${esc(ex.short)}</p>
        </div>
        <div class="m-chip">${esc(ex.legal_tier)}</div>
      </section>

      ${rmpCard}
      ${bodyBlocks}
    </div>`;

    el.querySelector("#btn-exam-back-home")?.addEventListener("click", goHome);
    el.querySelector("#btn-open-ca-rmp")?.addEventListener("click", async () => {
      await ensureCaDataLoaded();
      goStudyCa("roadmap");
    });
    el.querySelectorAll("[data-open-ca-level]").forEach((b) => {
      b.onclick = async () => {
        const lvl = b.dataset.openCaLevel;
        await ensureCaDataLoaded();
        goStudyCa(lvl);
      };
    });
    el.querySelectorAll("[data-stream]").forEach((b) => {
      b.onclick = () => { state.activeStream = b.dataset.stream; renderExamView(); };
    });
  }

  function saveCurrentScroll() {
    const rc = $("#reader-content");
    if (rc && state.selectedUnitId) {
      state.scrollByUnit.set(state.selectedUnitId, rc.scrollTop);
    }
  }

  /* ==================== LIVE ICAI DATES (FETCHED ON RMP CLICK) ==================== */
  async function fetchLiveIcaiDates() {
    state.liveDatesLoading = true;
    state.liveDatesError = "";
    if (state.level === "roadmap") renderReader();
    try {
      // Hits serve_range.py live route which runs CA/scripts/fetch_icai_live_dates.py right now!
      const res = await fetch("/api/live-icai-dates?t=" + Date.now(), { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.liveDates = data;
    } catch (err) {
      // Graceful fallback to last saved snapshot if opened without serve_range.py
      try {
        const snap = await fetch("data/live_icai_dates.json", { cache: "no-store" }).then((r) => r.ok ? r.json() : null);
        if (snap) {
          state.liveDates = { ...snap, status: "cached_fallback", live_error: `Live server API unavailable (${err.message}). Run python3 scripts/serve_range.py for live fetches.` };
        } else {
          state.liveDatesError = `Could not reach live ICAI endpoint (${err.message}). Run python3 scripts/serve_range.py.`;
        }
      } catch {
        state.liveDatesError = `Could not reach live ICAI endpoint (${err.message}).`;
      }
    } finally {
      state.liveDatesLoading = false;
      if (state.level === "roadmap") renderReader();
    }
  }

  function rmpAllUnits() {
    const out = [];
    for (const ch of (state.roadmapGuide?.chapters || [])) {
      for (const u of (ch.units || [])) out.push({ ...u, chapterLabel: ch.label, chapterId: ch.id });
    }
    return out;
  }

  /* ==================== STRUCTURED TEXTBOOK BLOCK JSONL FETCHER + RENDERER ==================== */
  function renderTextbookBlocksHtml(unitObj) {
    const blocks = unitObj?.blocks || [];
    const parts = [];
    for (const b of blocks) {
      if (b.type === "page_break") {
        parts.push(`<div class="tb-page-marker"><button type="button" data-jump-pdf="${b.pdf_page}">Page ${b.pdf_page} · Open PDF ↗</button></div>`);
      } else if (b.type === "heading") {
        const lvl = b.level === 1 ? 1 : b.level === 2 ? 2 : 3;
        parts.push(`<h${lvl} class="tb-h${lvl}">${esc(b.text)}</h${lvl}>`);
      } else if (b.type === "callout_header") {
        parts.push(`<div class="tb-callout-head is-${esc(b.kind || "note")}">${esc(b.text)}</div>`);
      } else if (b.type === "list") {
        parts.push(`<ul class="tb-list">${(b.items || []).map((it) => `<li>${esc(it)}</li>`).join("")}</ul>`);
      } else if (b.type === "pre_block") {
        parts.push(`<pre class="tb-pre">${esc(b.text)}</pre>`);
      } else {
        const secCls = b.section ? ` sec-${esc(b.section)}` : "";
        parts.push(`<p class="tb-p${secCls}">${esc(b.text)}</p>`);
      }
    }
    return `<div class="tb-doc">${parts.join("")}</div>`;
  }

  async function fetchTextbookUnit(unitId) {
    const entry = state.tbManifest?.units?.[unitId];
    if (!entry) return null;
    const t0 = performance.now();
    const cacheKey = `tb:${state.tbManifest.version}:${unitId}`;

    const l1 = tbL1Cache.get(cacheKey);
    if (l1 && l1.hash === entry.hash) {
      state.cacheStats.l1Hits += 1;
      state.lastFetchInfo = { unitId, source: "L1 HIT", ms: Math.round(performance.now() - t0), bytes: l1.bytes, entry };
      updateCachePill();
      return l1;
    }

    const l2 = await idbGet(cacheKey, entry.hash);
    if (l2) {
      const unitObj = JSON.parse(l2.rawJson);
      const renderedHtml = renderTextbookBlocksHtml(unitObj);
      const rec = { key: cacheKey, unitId, code: entry.code, hash: entry.hash, bytes: l2.bytes, unitObj, renderedHtml, lastUsed: Date.now(), hits: 1 };
      tbL1Cache.set(cacheKey, rec);
      state.cacheStats.l2Hits += 1;
      state.lastFetchInfo = { unitId, source: "IDB HIT", ms: Math.round(performance.now() - t0), bytes: rec.bytes, entry };
      updateCachePill();
      return rec;
    }

    if (state.inflight.has(cacheKey)) return state.inflight.get(cacheKey);

    const work = (async () => {
      try {
        const res = await fetch(entry.file, {
          headers: { Range: `bytes=${entry.start_byte}-${entry.end_byte}` },
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${entry.file}`);
        let sliceBytes;
        let sourceLabel;
        if (res.status === 206) {
          state.rangeSupport = true;
          sliceBytes = new Uint8Array(await res.arrayBuffer());
          sourceLabel = "RANGE 206";
          state.cacheStats.range206 += 1;
        } else {
          state.rangeSupport = false;
          sliceBytes = await sliceExactRangeFromStream(res, entry.start_byte, entry.end_byte);
          sourceLabel = "STREAM SLICE";
          state.cacheStats.streamSlice += 1;
        }
        const rawJson = utf8Decoder.decode(sliceBytes).trim();
        const unitObj = JSON.parse(rawJson);
        const renderedHtml = renderTextbookBlocksHtml(unitObj);
        const rec = { key: cacheKey, unitId, code: entry.code, hash: entry.hash, bytes: sliceBytes.byteLength, unitObj, renderedHtml, lastUsed: Date.now(), hits: 1 };
        tbL1Cache.set(cacheKey, rec);
        idbPut({ key: cacheKey, unitId, code: entry.code, hash: entry.hash, bytes: rec.bytes, rawJson, ts: Date.now() });
        state.lastFetchInfo = { unitId, source: sourceLabel, ms: Math.round(performance.now() - t0), bytes: rec.bytes, entry };
        updateCachePill();
        return rec;
      } finally {
        state.inflight.delete(cacheKey);
      }
    })();

    state.inflight.set(cacheKey, work);
    return work;
  }

  /* ==================== RENDER: TOP BAR & LEFT TREE ==================== */
  function renderTopCrumb() {
    const pEl = $("#crumb-paper"), cEl = $("#crumb-chapter"), uEl = $("#crumb-unit");
    if (state.view === "home") {
      pEl.textContent = "OPENSTUDY";
      cEl.textContent = "Home";
      uEl.textContent = "Dashboard & Exams";
      return;
    }
    if (state.view === "exam") {
      const ex = state.examsCatalog?.exams?.[state.activeExamId];
      pEl.textContent = ex ? ex.code : "EXAM";
      cEl.textContent = ex ? ex.body : "Select";
      uEl.textContent = "RMP & Levels";
      return;
    }
    if (state.level === "roadmap") {
      const ru = rmpAllUnits().find((x) => x.id === state.selectedRmpUnitId) || rmpAllUnits()[0];
      pEl.textContent = "CA · RMP";
      cEl.textContent = ru ? ru.chapterLabel : "Zero → CA Final";
      uEl.textContent = ru ? ru.label : "Complete Roadmap";
      return;
    }
    const u = selectedUnit();
    if (!u) {
      pEl.textContent = `CA · P${state.paperCode}`;
      cEl.textContent = state.level.toUpperCase();
      uEl.textContent = "Select a unit";
      return;
    }
    pEl.textContent = `P${u.paper_code}`;
    cEl.textContent = `Chapter ${u.chapter}`;
    uEl.textContent = u.unit > 0 ? `Unit ${u.unit}: ${u.title}` : u.title;
  }

  function renderPapers() {
    const row = $("#paper-row");
    if (state.level === "roadmap") {
      row.style.gridTemplateColumns = "repeat(4, 1fr)";
      row.innerHTML = `
        <button type="button" class="paper-btn" data-jump-level="foundation" title="Go study CA Foundation">FND→</button>
        <button type="button" class="paper-btn" data-jump-level="intermediate" title="Go study CA Intermediate">INT→</button>
        <button type="button" class="paper-btn" data-jump-level="final" title="Go study CA Final">FIN→</button>
        <button type="button" class="paper-btn is-active" id="btn-rmp-refresh-side" title="Re-fetch live exam dates from icai.org now">LIVE↻</button>`;
      row.querySelectorAll("[data-jump-level]").forEach((b) => {
        b.onclick = () => switchLevel(b.dataset.jumpLevel);
      });
      row.querySelector("#btn-rmp-refresh-side")?.addEventListener("click", () => fetchLiveIcaiDates());
      return;
    }
    const papers = papersForLevel(state.level);
    if (!papers.includes(state.paperCode) && papers.length) state.paperCode = papers[0];
    const cols = Math.min(4, Math.max(1, papers.length));
    row.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    const paperMeta = new Map();
    for (const u of allUnits().filter((x) => x.level === state.level)) {
      if (!paperMeta.has(u.paper_code)) paperMeta.set(u.paper_code, u.paper_title);
    }
    row.innerHTML = papers.map((pc) =>
      `<button type="button" class="paper-btn ${pc === state.paperCode ? "is-active" : ""}" data-paper="${esc(pc)}" title="${esc(paperMeta.get(pc) || "Paper " + pc)}">P${esc(pc)}</button>`
    ).join("");
    row.querySelectorAll(".paper-btn").forEach((b) => {
      b.onclick = () => {
        saveCurrentScroll();
        state.paperCode = b.dataset.paper;
        const first = unitsForCurrentPaper()[0];
        if (first) {
          state.selectedUnitId = first.id;
          state.selectedPage = 1;
          if (state.rightTab === "concise" && !hasConciseFor(first)) state.rightTab = "notes";
        }
        renderAll();
      };
    });
  }

  function renderRoadmapTree() {
    const wrap = $("#tree-scroll");
    const chapters = state.roadmapGuide?.chapters || [];
    if (!chapters.length) {
      wrap.innerHTML = `<div style="padding:18px 8px;font-family:var(--mono);font-size:11px;color:var(--ink-muted);">Roadmap guide failed to load.</div>`;
      return;
    }
    let html = "";
    for (const ch of chapters) {
      const units = (ch.units || []).filter((u) => {
        if (state.filter === "ALL") return true;
        const st = state.statuses[u.id] || "";
        if (state.filter === "BOTH") return st === "BOTH";
        if (state.filter === "READ") return st === "READ" || st === "BOTH";
        if (state.filter === "IMP") return st === "IMP" || st === "BOTH";
        return true;
      });
      if (!units.length) continue;
      const collapsed = state.collapsedChapters.has(ch.id);
      html += `
        <div class="ch-group ${collapsed ? "is-collapsed" : ""}" data-ch="${esc(ch.id)}">
          <button type="button" class="ch-header" data-toggle-ch="${esc(ch.id)}" title="${esc(ch.label)}">
            <span class="ch-label-text">${esc(ch.label)}</span>
            <span class="ch-caret">${collapsed ? "▸" : "▾"}</span>
          </button>
          <div class="ch-units">
            ${units.map((u) => `
              <div class="unit-item ${u.id === state.selectedRmpUnitId ? "is-selected" : ""}" data-rmp-unit="${esc(u.id)}" title="${esc(u.label)}">
                <span class="tree-branch">└─</span>
                <span class="unit-label">${esc(u.label)}</span>
                <button type="button" class="status-dot-btn" data-cycle-status="${esc(u.id)}" title="Click to toggle: READ / IMP / BOTH">
                  <span class="dot ${dotClass(u.id)}"></span>
                </button>
              </div>`).join("")}
          </div>
        </div>`;
    }
    wrap.innerHTML = html || `<div style="padding:18px 8px;font-family:var(--mono);font-size:11px;color:var(--ink-muted);">No guide topics match "${esc(state.filter)}".</div>`;
    wrap.querySelectorAll("[data-toggle-ch]").forEach((btn) => {
      btn.onclick = () => {
        const k = btn.dataset.toggleCh;
        if (state.collapsedChapters.has(k)) state.collapsedChapters.delete(k);
        else state.collapsedChapters.add(k);
        renderTree();
      };
    });
    wrap.querySelectorAll("[data-cycle-status]").forEach((btn) => {
      btn.onclick = (e) => { e.stopPropagation(); cycleStatus(btn.dataset.cycleStatus); };
    });
    wrap.querySelectorAll("[data-rmp-unit]").forEach((row) => {
      row.onclick = () => {
        state.selectedRmpUnitId = row.dataset.rmpUnit;
        if (["patterns", "guide", "store"].includes(state.rightTab)) state.rightTab = "notes";
        renderTopCrumb();
        renderSubbarStatus();
        renderTree();
        const target = document.getElementById(state.selectedRmpUnitId);
        if (target) {
          document.querySelectorAll(".rmp-section-card").forEach((c) => c.classList.remove("is-focus"));
          target.classList.add("is-focus");
          target.scrollIntoView({ behavior: "smooth", block: "start" });
        } else {
          renderReader();
        }
      };
    });
  }

  function renderTree() {
    if (state.level === "roadmap") { renderRoadmapTree(); return; }
    const list = unitsForCurrentPaper().filter(matchesFilter);
    const modulesSet = new Set(list.map((u) => u.module || ""));
    const showModuleHeaders = modulesSet.size > 1;
    const byModCh = new Map();
    for (const u of list) {
      const mod = u.module || "";
      const key = `${mod}::C${u.chapter}`;
      if (!byModCh.has(key)) byModCh.set(key, { mod, ch: u.chapter, units: [] });
      byModCh.get(key).units.push(u);
    }

    const wrap = $("#tree-scroll");
    if (!list.length) {
      wrap.innerHTML = `<div style="padding:18px 8px;font-family:var(--mono);font-size:11px;color:var(--ink-muted);">No units match filter "${esc(state.filter)}".</div>`;
      return;
    }

    let html = "";
    let lastMod = null;
    for (const { mod, ch, units } of byModCh.values()) {
      if (showModuleHeaders && mod !== lastMod) {
        lastMod = mod;
        html += `<div class="mod-divider">${esc(mod)}</div>`;
      }
      const chKey = `${state.level}-P${state.paperCode}-${mod}-C${ch}`;
      const collapsed = state.collapsedChapters.has(chKey);
      const chTitle = units.length === 1 && units[0].unit === 0 ? units[0].title : `Chapter ${ch}`;
      const label = units.length === 1 && units[0].unit === 0 ? `Chapter ${ch}: ${chTitle}` : `Chapter ${ch} (${units.length} units)`;
      html += `
        <div class="ch-group ${collapsed ? "is-collapsed" : ""}" data-ch="${esc(chKey)}">
          <button type="button" class="ch-header" data-toggle-ch="${esc(chKey)}" title="${esc(label)}">
            <span class="ch-label-text">${esc(label)}</span>
            <span class="ch-caret">${collapsed ? "▸" : "▾"}</span>
          </button>
          <div class="ch-units">
            ${units.map((u) => {
              const sel = u.id === state.selectedUnitId;
              const uName = u.unit > 0 ? `Unit ${u.unit}: ${u.title}` : u.title;
              return `
                <div class="unit-item ${sel ? "is-selected" : ""}" data-unit="${esc(u.id)}" title="${esc(u.code + ' — ' + u.title)}">
                  <span class="tree-branch">└─</span>
                  <span class="unit-label">${esc(uName)}</span>
                  <button type="button" class="status-dot-btn" data-cycle-status="${esc(u.id)}" title="Click to toggle: READ / IMP / BOTH">
                    <span class="dot ${dotClass(u.id)}"></span>
                  </button>
                </div>`;
            }).join("")}
          </div>
        </div>`;
    }
    wrap.innerHTML = html;

    wrap.querySelectorAll("[data-toggle-ch]").forEach((btn) => {
      btn.onclick = () => {
        const k = btn.dataset.toggleCh;
        if (state.collapsedChapters.has(k)) state.collapsedChapters.delete(k);
        else state.collapsedChapters.add(k);
        renderTree();
      };
    });
    wrap.querySelectorAll("[data-cycle-status]").forEach((btn) => {
      btn.onclick = (e) => { e.stopPropagation(); cycleStatus(btn.dataset.cycleStatus); };
    });
    wrap.querySelectorAll("[data-unit]").forEach((row) => {
      row.onmouseenter = () => {
        clearTimeout(state.hoverTimer);
        state.hoverTimer = setTimeout(() => schedulePrefetch(row.dataset.unit), CACHE_RULES.PREFETCH_HOVER_MS);
      };
      row.onmouseleave = () => clearTimeout(state.hoverTimer);
      row.onclick = () => {
        const uid = row.dataset.unit;
        saveCurrentScroll();
        state.selectedUnitId = uid;
        state.selectedPage = 1;
        const u = allUnits().find((x) => x.id === uid);
        if (["patterns", "guide", "store"].includes(state.rightTab)) state.rightTab = "notes";
        if (state.rightTab === "concise" && !hasConciseFor(u)) state.rightTab = "notes";
        renderAll();
      };
    });
  }

  function renderSubbarStatus() {
    const isRmp = state.level === "roadmap";
    const u = isRmp ? null : selectedUnit();
    document.querySelectorAll(".sub-tab").forEach((t) => {
      t.hidden = isRmp;
      t.classList.toggle("is-active", t.dataset.rtab === state.rightTab);
    });
    const el = $("#subbar-status");
    const targetId = isRmp ? state.selectedRmpUnitId : u?.id;
    if (!targetId) { el.innerHTML = ""; return; }
    const st = state.statuses[targetId] || "";
    el.innerHTML = ["READ", "IMP", "BOTH"].map((k) => {
      const cls = k === "READ" ? "dot-read" : k === "IMP" ? "dot-imp" : "dot-both";
      return `<button type="button" class="mark-btn ${st === k ? "is-on" : ""}" data-mark="${k}"><span class="dot ${cls}"></span>${k}</button>`;
    }).join("");
    el.querySelectorAll("[data-mark]").forEach((b) => {
      b.onclick = () => {
        const nxt = state.statuses[targetId] === b.dataset.mark ? "" : b.dataset.mark;
        saveStatus(targetId, nxt);
        renderTree();
        renderSubbarStatus();
      };
    });
  }

  /* ==================== CONCISE BULLETS & MOCK QUESTIONS FETCHER + GRADER ==================== */
  async function fetchJsonlRange(manifest, cache, prefix, unitId) {
    const entry = manifest?.units?.[unitId];
    if (!entry) return null;
    const t0 = performance.now();
    const cacheKey = `${prefix}:${manifest.version}:${unitId}`;
    const l1 = cache.get(cacheKey);
    if (l1 && l1.hash === entry.hash) {
      state.cacheStats.l1Hits += 1;
      state.lastFetchInfo = { unitId, source: "L1 HIT", ms: Math.round(performance.now() - t0), bytes: l1.bytes, entry };
      updateCachePill();
      return l1;
    }
    const l2 = await idbGet(cacheKey, entry.hash);
    if (l2) {
      const obj = JSON.parse(l2.rawJson);
      const rec = { key: cacheKey, unitId, code: entry.code, hash: entry.hash, bytes: l2.bytes, obj, lastUsed: Date.now(), hits: 1 };
      cache.set(cacheKey, rec);
      state.cacheStats.l2Hits += 1;
      state.lastFetchInfo = { unitId, source: "IDB HIT", ms: Math.round(performance.now() - t0), bytes: rec.bytes, entry };
      updateCachePill();
      return rec;
    }
    const res = await fetch(new URL(entry.file, location.href).href, {
      headers: { Range: `bytes=${entry.start_byte}-${entry.end_byte}` },
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${entry.file}`);
    let sliceBytes;
    let sourceLabel;
    if (res.status === 206) {
      state.rangeSupport = true;
      sliceBytes = new Uint8Array(await res.arrayBuffer());
      sourceLabel = "RANGE 206";
      state.cacheStats.range206 += 1;
    } else {
      state.rangeSupport = false;
      sliceBytes = await sliceExactRangeFromStream(res, entry.start_byte, entry.end_byte);
      sourceLabel = "STREAM SLICE";
      state.cacheStats.streamSlice += 1;
    }
    const rawJson = utf8Decoder.decode(sliceBytes).trim();
    const obj = JSON.parse(rawJson);
    const rec = { key: cacheKey, unitId, code: entry.code, hash: entry.hash, bytes: sliceBytes.byteLength, obj, lastUsed: Date.now(), hits: 1 };
    cache.set(cacheKey, rec);
    idbPut({ key: cacheKey, unitId, code: entry.code, hash: entry.hash, bytes: rec.bytes, rawJson, ts: Date.now() });
    state.lastFetchInfo = { unitId, source: sourceLabel, ms: Math.round(performance.now() - t0), bytes: rec.bytes, entry };
    updateCachePill();
    return rec;
  }

  function renderConciseBulletsHtml(u, cObj, entry) {
    const refs = cObj.refs || {};
    const hasRefs = (refs.standards?.length || refs.sections?.length || refs.cases?.length);
    return `<div class="notes-container">
      <div class="unit-hero">
        <div class="unit-kicker">${esc(u.id)} · ${esc(u.code)} · ${esc(u.paper_title)}</div>
        <h1 class="unit-h1">${esc(u.title)}</h1>
        <div class="unit-provenance">
          <span>Format: <b>Concise Bullet Notes</b></span>
          <span>Bullets: <b>${cObj.bullet_count}</b></span>
          <span>Pages: <b>${cObj.pages}</b></span>
          ${entry ? `<span>Slice: <b>${fmtKB(entry.length_bytes)}</b></span>` : ""}
        </div>
      </div>
      ${cObj.overview?.length ? `
        <section class="concise-sec is-overview">
          <h3><span>Unit Overview / Learning Outcomes</span></h3>
          <ul class="concise-bullets">${cObj.overview.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>
        </section>` : ""}
      ${hasRefs ? `
        <section class="concise-sec">
          <h3><span>Sections, Standards &amp; Cases</span></h3>
          <div class="meta-chips">
            ${(refs.standards || []).map((x) => `<span class="m-chip">${esc(x)}</span>`).join("")}
            ${(refs.sections || []).map((x) => `<span class="m-chip">${esc(x)}</span>`).join("")}
            ${(refs.cases || []).map((x) => `<span class="m-chip">${esc(x)}</span>`).join("")}
          </div>
        </section>` : ""}
      ${(cObj.sections || []).map((s) => `
        <section class="concise-sec">
          <h3><span>${esc(s.heading)}</span><span class="m-chip">p.${s.pdf_page}</span></h3>
          <ul class="concise-bullets">${s.bullets.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>
        </section>`).join("")}
      ${cObj.summary?.length ? `
        <section class="concise-sec is-summary">
          <h3><span>Summary Points</span></h3>
          <ul class="concise-bullets">${cObj.summary.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>
        </section>` : ""}
    </div>`;
  }

  function getMockDraft(uid) {
    if (!state.mockDrafts[uid]) {
      state.mockDrafts[uid] = { mcq: {}, tf: {}, desc: {}, submitted: false, grade: null };
    }
    return state.mockDrafts[uid];
  }

  function gradeDescriptiveAnswer(userText, q) {
    const raw = (userText || "").trim();
    if (!raw) return { status: "wrong", score: 0, matchedTerms: [], matchedNums: [], missingTerms: q.key_terms || [], missingNums: q.key_numbers || [] };
    const low = raw.toLowerCase();
    const normNumsText = raw.replace(/,/g, "");
    const terms = q.key_terms || [];
    const nums = q.key_numbers || [];
    const matchedTerms = terms.filter((t) => low.includes(t) || (t.length >= 5 && low.includes(t.slice(0, 5))));
    const missingTerms = terms.filter((t) => !matchedTerms.includes(t));
    const matchedNums = nums.filter((n) => normNumsText.includes(n));
    const missingNums = nums.filter((n) => !matchedNums.includes(n));

    const totalChecks = terms.length + nums.length;
    if (totalChecks === 0) {
      const status = raw.length >= 40 ? "correct" : raw.length >= 15 ? "partial" : "wrong";
      return { status, score: status === "correct" ? 1 : status === "partial" ? 0.5 : 0, matchedTerms, matchedNums, missingTerms, missingNums };
    }
    // Weight numeric values slightly higher in accounting/maths answers
    const numWeight = nums.length ? 0.45 : 0;
    const termWeight = 1 - numWeight;
    const numRatio = nums.length ? (matchedNums.length / nums.length) : 0;
    const termRatio = terms.length ? (matchedTerms.length / terms.length) : 0;
    const ratio = (numWeight * numRatio) + (termWeight * termRatio);
    if (ratio >= 0.65) return { status: "correct", score: 1, matchedTerms, matchedNums, missingTerms, missingNums };
    if (ratio >= 0.25) return { status: "partial", score: 0.5, matchedTerms, matchedNums, missingTerms, missingNums };
    return { status: "wrong", score: 0, matchedTerms, matchedNums, missingTerms, missingNums };
  }

  function gradeMockTest(u, qObj, draft) {
    let score = 0;
    let total = 0;
    let correct = 0;
    let partial = 0;
    let wrong = 0;
    const details = {};

    for (const m of (qObj.mcqs || [])) {
      if (!m.answer) continue;
      total += 1;
      const picked = draft.mcq[m.id] || "";
      if (picked === m.answer) { score += 1; correct += 1; details[m.id] = { status: "correct", picked, expected: m.answer }; }
      else { wrong += 1; details[m.id] = { status: "wrong", picked, expected: m.answer }; }
    }
    for (const t of (qObj.tf || [])) {
      if (!t.answer) continue;
      total += 1;
      const picked = draft.tf[t.id] || "";
      if (picked === t.answer) { score += 1; correct += 1; details[t.id] = { status: "correct", picked, expected: t.answer }; }
      else { wrong += 1; details[t.id] = { status: "wrong", picked, expected: t.answer }; }
    }
    for (const d of (qObj.descriptive || [])) {
      if (!d.answer_text) continue;
      total += 1;
      const res = gradeDescriptiveAnswer(draft.desc[d.id] || "", d);
      score += res.score;
      if (res.status === "correct") correct += 1;
      else if (res.status === "partial") partial += 1;
      else wrong += 1;
      details[d.id] = res;
    }

    const pct = total ? Math.round((score / total) * 100) : 0;
    const summary = { score: Number(score.toFixed(1)), total, pct, correct, partial, wrong, details };
    draft.submitted = true;
    draft.grade = summary;
    saveMockResult(u, summary);
    return summary;
  }

  function renderQuestionsHtml(u, qObj, draft) {
    const g = draft.submitted ? draft.grade : null;
    const prev = state.mockResults[u.id];
    if (!qObj.total) {
      return `<div class="notes-container">
        <div class="unit-hero"><div class="unit-kicker">${esc(u.id)} · END-OF-UNIT QUESTIONS</div><h1 class="unit-h1">${esc(u.title)}</h1></div>
        <div class="concept-card is-summary"><div class="concept-term">No standalone Test Your Knowledge section in this unit PDF</div><div class="concept-body">Some ICAI intro/split units place combined chapter questions at the end of the final unit of the chapter. Check the next unit in this chapter!</div></div>
      </div>`;
    }

    const renderMcq = (m) => {
      const picked = draft.mcq[m.id] || "";
      const res = g?.details?.[m.id];
      const cardCls = res ? (res.status === "correct" ? "is-correct" : "is-wrong") : "";
      return `<div class="q-card ${cardCls}" data-qcard="${esc(m.id)}">
        <div class="q-stem-row"><span class="q-num">Q${esc(m.qno)}</span><div class="q-stem">${esc(m.text)}</div></div>
        <div class="q-opts">
          ${Object.entries(m.options).map(([k, val]) => {
            let optCls = picked === k ? "is-picked" : "";
            if (g && m.answer) {
              if (k === m.answer) optCls = "is-right";
              else if (picked === k && picked !== m.answer) optCls = "is-bad";
            }
            return `<label class="q-opt ${optCls}">
              <input type="radio" name="mcq-${esc(m.id)}" value="${esc(k)}" ${picked === k ? "checked" : ""} ${g ? "disabled" : ""} data-mcq-id="${esc(m.id)}">
              <span><b>(${esc(k)})</b> ${esc(val)}</span>
            </label>`;
          }).join("")}
        </div>
        ${g ? (m.answer
          ? `<div class="q-feedback ${res.status === "correct" ? "is-correct" : "is-wrong"}"><span class="q-verdict ${res.status === "correct" ? "is-correct" : "is-wrong"}">${res.status === "correct" ? "✓ Correct" : "✗ Incorrect"}</span>Official Answer: <b>(${esc(m.answer)})</b>${m.explanation ? ` — ${esc(m.explanation)}` : ""}</div>`
          : `<div class="q-feedback">Answer key not listed separately in this unit PDF.</div>`) : ""}
      </div>`;
    };

    const renderTf = (t) => {
      const picked = draft.tf[t.id] || "";
      const res = g?.details?.[t.id];
      const cardCls = res ? (res.status === "correct" ? "is-correct" : "is-wrong") : "";
      return `<div class="q-card ${cardCls}">
        <div class="q-stem-row"><span class="q-num">TF ${esc(t.qno)}</span><div class="q-stem">${esc(t.text)}</div></div>
        <div class="q-tf-row">
          ${["True", "False"].map((val) => {
            let optCls = picked === val ? "is-picked" : "";
            if (g && t.answer) {
              if (val === t.answer) optCls = "is-right";
              else if (picked === val && picked !== t.answer) optCls = "is-bad";
            }
            return `<label class="q-opt ${optCls}" style="flex:1;justify-content:center;">
              <input type="radio" name="tf-${esc(t.id)}" value="${val}" ${picked === val ? "checked" : ""} ${g ? "disabled" : ""} data-tf-id="${esc(t.id)}">
              <span>${val}</span>
            </label>`;
          }).join("")}
        </div>
        ${g ? (t.answer
          ? `<div class="q-feedback ${res.status === "correct" ? "is-correct" : "is-wrong"}"><span class="q-verdict ${res.status === "correct" ? "is-correct" : "is-wrong"}">${res.status === "correct" ? "✓ Correct" : "✗ Incorrect"}</span>Official Answer: <b>${esc(t.answer)}</b>${t.explanation ? ` — ${esc(t.explanation)}` : ""}</div>`
          : `<div class="q-feedback">Answer key not listed separately in this unit PDF.</div>`) : ""}
      </div>`;
    };

    const renderDesc = (d) => {
      const val = draft.desc[d.id] || "";
      const res = g?.details?.[d.id];
      const cardCls = res ? (res.status === "correct" ? "is-correct" : res.status === "partial" ? "is-partial" : "is-wrong") : "";
      return `<div class="q-card ${cardCls}">
        <div class="q-stem-row"><span class="q-num">Q${esc(d.qno)}</span><div class="q-stem">${esc(d.text)}</div></div>
        <textarea class="q-desc-box" rows="3" placeholder="Type your numerical answer or key theory points here..." ${g ? "readonly" : ""} data-desc-id="${esc(d.id)}">${esc(val)}</textarea>
        ${g ? (d.answer_text
          ? `<div class="q-feedback ${res.status === "correct" ? "is-correct" : res.status === "partial" ? "is-partial" : "is-wrong"}">
               <div><span class="q-verdict ${res.status === "correct" ? "is-correct" : res.status === "partial" ? "is-partial" : "is-wrong"}">${res.status === "correct" ? "✓ Correct Match" : res.status === "partial" ? "~ Partial Match" : "✗ Needs Review"}</span>
               ${res.matchedNums?.length ? `<span>Numbers matched: <b>${esc(res.matchedNums.join(", "))}</b> · </span>` : ""}
               ${res.matchedTerms?.length ? `<span>Keywords matched: <b>${esc(res.matchedTerms.join(", "))}</b></span>` : ""}</div>
               <div style="margin-top:6px;"><b>Official Answer / Hint:</b> ${esc(d.answer_text)}</div>
             </div>`
          : `<div class="q-feedback">Official written solution is inside the Textbook tab for this unit (no separate answer block detected).</div>`) : ""}
      </div>`;
    };

    return `<div class="notes-container">
      <div class="unit-hero">
        <div class="unit-kicker">${esc(u.id)} · MOCK TEST · END-OF-UNIT OFFICIAL QUESTIONS</div>
        <h1 class="unit-h1">${esc(u.title)}</h1>
      </div>
      <div class="mock-head-bar">
        <div style="font-size:12.5px;">
          <b>${qObj.total} Questions</b> (${qObj.mcqs.length} MCQ · ${qObj.tf.length} T/F · ${qObj.descriptive.length} Theory/Numerical · ${qObj.auto_gradable} auto-graded)
          ${prev ? `<div style="font-family:var(--mono);font-size:11px;color:var(--ink-muted);margin-top:2px;">Last saved: ${prev.score}/${prev.total} (${prev.pct}%) · ×${prev.attempts} attempts</div>` : ""}
        </div>
        ${g ? `<span class="mock-score-pill ${g.pct >= 50 ? "is-pass" : "is-warn"}">SCORE: ${g.score}/${g.total} (${g.pct}%) · ${g.correct}✓ ${g.partial}~ ${g.wrong}✗</span>` : `<span class="mock-score-pill">READY TO SUBMIT</span>`}
      </div>
      ${qObj.mcqs.length ? `<div class="q-group-title">Multiple Choice Questions (${qObj.mcqs.length})</div>${qObj.mcqs.map(renderMcq).join("")}` : ""}
      ${qObj.tf.length ? `<div class="q-group-title">True / False (${qObj.tf.length})</div>${qObj.tf.map(renderTf).join("")}` : ""}
      ${qObj.descriptive.length ? `<div class="q-group-title">Theory / Practical / Numerical Questions (${qObj.descriptive.length})</div>${qObj.descriptive.map(renderDesc).join("")}` : ""}
      <div class="mock-submit-bar">
        <span style="font-family:var(--mono);font-size:11px;color:var(--ink-muted);">${g ? `Saved to Dashboard · ${g.correct} correct, ${g.partial} partial, ${g.wrong} incorrect` : "Tick answers & type theory/numbers, then submit for auto-grading."}</span>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn-outline" id="btn-mock-reset">${g ? "Retake Test" : "Clear Answers"}</button>
          ${g ? "" : `<button type="button" class="btn-solid" id="btn-mock-submit">Submit Test &amp; Grade</button>`}
        </div>
      </div>
    </div>`;
  }

  /* ==================== RENDER: RIGHT CLEAN HTML PANEL ==================== */
  async function loadP1ConciseFor(unit) {
    const files = state.p1ConciseMap[unit.code];
    if (!files || !files.length) return null;
    const fname = files[0];
    if (state.p1MdCache[fname]) return state.p1MdCache[fname];
    try {
      const txt = await fetch(`data/p1_concise/${encodeURIComponent(fname)}`).then((r) => r.ok ? r.text() : null);
      if (txt) state.p1MdCache[fname] = txt;
      return txt;
    } catch { return null; }
  }

  function unitHeroHtml(u, unitEntry, fetchInfo) {
    const prov = unitEntry
      ? `<div class="unit-provenance">
           <span>File: <b>${esc(unitEntry.file)}</b></span>
           <span>Slice: <b>bytes ${unitEntry.start_byte}–${unitEntry.end_byte}</b> (${fmtKB(unitEntry.length_bytes)})</span>
           <span>Lines: <b>${unitEntry.start_line}–${unitEntry.end_line}</b></span>
           <span>Hash: <b>${esc(unitEntry.hash)}</b></span>
           ${fetchInfo && fetchInfo.unitId === u.id ? `<span>Load: <b>${esc(fetchInfo.source)} (${fetchInfo.ms}ms)</b></span>` : ""}
         </div>`
      : "";
    return `
      <div class="unit-hero">
        <div class="unit-kicker">${esc(u.id)} · ${esc(u.code)} · ${esc(u.paper_title)} · ${esc(u.module)}</div>
        <h1 class="unit-h1">${esc(u.title)}</h1>
        <div class="meta-chips">
          <span class="m-chip">${u.pages} PDF pages</span>
          <span class="m-chip">Theory p.${esc(u.theory_pages)}</span>
          ${u.summary_page ? `<button type="button" class="m-chip m-chip-btn" data-jump-pdf="${u.summary_page}">Summary p.${u.summary_page} ↗</button>` : ""}
          ${u.tyk_page ? `<button type="button" class="m-chip m-chip-btn" data-jump-pdf="${u.tyk_page}">Questions p.${u.tyk_page} ↗</button>` : ""}
          <button type="button" class="m-chip m-chip-btn" data-jump-pdf="1">Open Official PDF ↗</button>
          <span class="m-chip">${esc(u.audio)}</span>
        </div>
        ${prov}
      </div>`;
  }

  function buildPersonalNoteHtml(u) {
    const pNote = state.personalNotes[u.id] || "";
    return pNote
      ? `<div class="html-section"><h2>Your Personal Note</h2><div class="personal-note-box">${esc(pNote)}</div></div>`
      : "";
  }

  function buildParsedUnitHtml(u, unitRec, unitEntry) {
    return `<div class="notes-container">
      ${unitHeroHtml(u, unitEntry, state.lastFetchInfo)}
      <div class="html-section">
        <h2>Exact Parsed Unit Slice (Isolated From Single-Paper .md)</h2>
        <div class="md-rendered">${unitRec.parsedHtml}</div>
      </div>
      ${buildPersonalNoteHtml(u)}
    </div>`;
  }

  function buildConciseHtml(u, conciseMd) {
    const unitEntry = state.unitManifest?.units?.[u.id];
    const body = conciseMd ? conciseMd.replace(/^#.*\n/, "") : "";
    return `<div class="notes-container">
      ${unitHeroHtml(u, unitEntry, null)}
      <div class="html-section">
        <h2>Concise Non-Repetitive Study Notes (P1 Batch)</h2>
        <div class="md-rendered">${renderMarkdownWithMath(body, false)}</div>
      </div>
      ${buildPersonalNoteHtml(u)}
    </div>`;
  }

  function renderPatternsHtml() {
    const lvls = state.patterns?.levels || [];
    return `<div class="notes-container">
      <div class="unit-hero"><div class="unit-kicker">ICAI NEW SCHEME</div><h1 class="unit-h1">Paper Patterns &amp; Section-Wise Weightage</h1></div>
      ${lvls.map((lv) => `
        <div class="html-section">
          <h2>${esc(lv.name)} — ${lv.total_marks} Marks (${esc(lv.passing_rule)})</h2>
          <table class="clean-table">
            <thead><tr><th>Paper</th><th>Subject</th><th>Format</th><th>Time</th><th>Neg</th><th>Weightage</th></tr></thead>
            <tbody>${lv.papers.map((p) => `<tr><td><code>${esc(p.code)}</code></td><td><b>${esc(p.name)}</b></td><td>${esc(p.style)}</td><td>${esc(p.duration)}</td><td>${esc(p.neg)}</td><td>${esc(p.weightage)}</td></tr>`).join("")}</tbody>
          </table>
        </div>`).join("")}
    </div>`;
  }

  function renderGuideHtml() {
    const steps = state.guides?.core_method || [];
    const maps = state.guides?.level_roadmaps || [];
    return `<div class="notes-container">
      <div class="unit-hero"><div class="unit-kicker">STUDY SYSTEM</div><h1 class="unit-h1">Fast, Non-Repetitive Study Guide</h1></div>
      <div class="html-section">
        <h2>5-Step Loop</h2>
        ${steps.map((s) => `<div class="concept-card"><div class="concept-term">${esc(s.step)}</div><div class="concept-body">${esc(s.detail)}</div></div>`).join("")}
      </div>
      <div class="html-section">
        <h2>Roadmaps (Foundation → Intermediate → Final)</h2>
        <table class="clean-table"><thead><tr><th>Level</th><th>Est. Hours</th><th>Recommended Order</th></tr></thead>
        <tbody>${maps.map((m) => `<tr><td><b>${esc(m.level)}</b></td><td><code>${esc(m.hours)}</code></td><td>${esc(m.order)}</td></tr>`).join("")}</tbody></table>
      </div>
    </div>`;
  }

  function renderStoreHtml() {
    const products = state.catalog?.products || [];
    return `<div class="notes-container">
      <div class="unit-hero">
        <div class="unit-kicker">CAFORGE STORE · ${state.user ? esc(state.user.email) : "GUEST PREVIEW"}</div>
        <h1 class="unit-h1">Concise HTML &amp; Study Packs</h1>
        <div class="meta-chips">
          <span class="m-chip">Official ICAI PDFs linked FREE (not sold)</span>
          ${state.user ? `<button type="button" class="m-chip m-chip-btn" id="btn-inline-logout">Sign out</button>` : `<button type="button" class="m-chip m-chip-btn" id="btn-inline-login">Sign in</button>`}
        </div>
      </div>
      <div class="store-grid">
        ${products.map((p) => {
          const owned = p.price_inr === 0 || state.purchases.has(p.id);
          const price = p.price_inr === 0 ? "FREE" : `₹${p.price_inr.toLocaleString("en-IN")}`;
          const btn = p.price_inr === 0
            ? `<button type="button" class="btn-outline" data-download-pack="${esc(p.id)}">Open Sample</button>`
            : owned
              ? `<button type="button" class="btn-solid" data-download-pack="${esc(p.id)}">Download</button>`
              : p.status === "COMING_SOON"
                ? `<button type="button" class="btn-outline" disabled>Soon</button>`
                : `<button type="button" class="btn-solid" data-buy-pack="${esc(p.id)}">Buy ${price}</button>`;
          return `<div class="store-card">
            <div style="display:flex;justify-content:space-between;font-family:var(--mono);font-size:10.5px;color:var(--orange);"><span>${esc(p.level.toUpperCase())}</span><span>${price}</span></div>
            <h3>${esc(p.title)}</h3>
            <ul>${(p.highlights || []).map((h) => `<li>${esc(h)}</li>`).join("")}</ul>
            <div style="display:flex;justify-content:flex-end;">${btn}</div>
          </div>`;
        }).join("")}
      </div>
    </div>`;
  }

  function applyKatexAndJumps(container) {
    if (window.renderMathInElement) {
      try {
        window.renderMathInElement(container, {
          delimiters: [
            { left: "$$", right: "$$", display: true },
            { left: "$", right: "$", display: false },
          ],
          throwOnError: false,
        });
      } catch {}
    }
    container.querySelectorAll("[data-jump-pdf]").forEach((el) => {
      el.onclick = () => {
        state.selectedPage = parseInt(el.dataset.jumpPdf, 10) || 1;
        state.rightTab = state.rightTab === "split" ? "split" : "pdf";
        renderTopCrumb();
        renderSubbarStatus();
        renderReader();
      };
    });
  }

  function renderLiveDatesWidget() {
    if (state.liveDatesLoading) {
      return `<div class="rmp-live-banner"><div class="rmp-live-head"><strong>Fetching live official exam schedule from icai.org &amp; boslive.icai.org...</strong><span class="rmp-live-badge">LIVE FETCHING…</span></div><div style="font-family:var(--mono);font-size:11.5px;color:var(--ink-muted);">Running <code>CA/scripts/fetch_icai_live_dates.py</code> right now (reads announcement page + official PDF).</div></div>`;
    }
    const ld = state.liveDates;
    if (!ld) {
      return `<div class="rmp-live-banner"><div class="rmp-live-head"><strong>Live ICAI Exam Dates</strong><button type="button" class="btn-outline" id="btn-rmp-refresh" style="height:26px;font-size:10.5px;">Fetch Live Dates</button></div><div style="font-size:12.5px;color:var(--ink-muted);">${esc(state.liveDatesError || "Click Fetch Live Dates to query icai.org now.")}</div></div>`;
    }
    const isLive = ld.status === "live";
    const sched = ld.latest_schedule;
    const ed = sched?.exam_dates || {};
    const fw = sched?.form_window || {};
    const fees = sched?.exam_fees_india || {};
    const badgeCls = isLive ? "is-live" : "is-cached";
    const badgeText = isLive ? `LIVE · icai.org (${ld.fetched_at})` : ld.status === "cached_fallback" ? `CACHED SNAPSHOT (${ld.fetched_at})` : "OFFLINE";

    return `
      <div class="rmp-live-banner">
        <div class="rmp-live-head">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>${esc(sched?.session || "Upcoming")} Official ICAI Schedule</strong>
            <span class="rmp-live-badge ${badgeCls}">${esc(badgeText)}</span>
            ${sched?.reference_no ? `<span class="m-chip">${esc(sched.reference_no)}</span>` : ""}
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${sched?.pdf_url ? `<a href="${esc(sched.pdf_url)}" target="_blank" rel="noopener" class="btn-outline" style="height:26px;line-height:24px;text-decoration:none;font-size:10.5px;">Official PDF ↗</a>` : ""}
            <button type="button" class="btn-solid" id="btn-rmp-refresh" style="height:26px;font-size:10.5px;">Refresh Live ↻</button>
          </div>
        </div>
        ${ld.live_error ? `<div style="font-size:11.5px;color:var(--orange);margin-bottom:8px;font-family:var(--mono);">${esc(ld.live_error)}</div>` : ""}
        ${sched ? `
          <div class="rmp-dates-grid">
            <div class="rmp-date-card"><div class="rmp-date-label">Foundation (P1–P4)</div><div class="rmp-date-val">${esc(ed.foundation || "Check PDF")}</div></div>
            <div class="rmp-date-card"><div class="rmp-date-label">Intermediate Grp I</div><div class="rmp-date-val">${esc(ed.inter_group_1 || "Check PDF")}</div></div>
            <div class="rmp-date-card"><div class="rmp-date-label">Intermediate Grp II</div><div class="rmp-date-val">${esc(ed.inter_group_2 || "Check PDF")}</div></div>
            <div class="rmp-date-card"><div class="rmp-date-label">Final Grp I</div><div class="rmp-date-val">${esc(ed.final_group_1 || "Check PDF")}</div></div>
            <div class="rmp-date-card"><div class="rmp-date-label">Final Grp II</div><div class="rmp-date-val">${esc(ed.final_group_2 || "Check PDF")}</div></div>
          </div>
          <table class="clean-table" style="margin-bottom:10px;font-size:12px;">
            <thead><tr><th>Exam Form Window</th><th>Official Date</th><th>Exam Fee (India)</th></tr></thead>
            <tbody>
              <tr><td>Form Opens (SSP)</td><td><b>${esc(fw.start || "See PDF")}</b></td><td>Foundation: <b>${esc(fees.foundation || "₹1,500")}</b></td></tr>
              <tr><td>Last Date (No Late Fee)</td><td><b>${esc(fw.last_without_late_fee || "See PDF")}</b></td><td>Inter (1 / Both): <b>${esc(fees.intermediate_single || "₹1,500")} / ${esc(fees.intermediate_both || "₹2,700")}</b></td></tr>
              <tr><td>Last Date (Late Fee: ${esc(fw.late_fee || "₹600")})</td><td><b>${esc(fw.last_with_late_fee || "See PDF")}</b></td><td>Final (1 / Both): <b>${esc(fees.final_single || "₹1,800")} / ${esc(fees.final_both || "₹3,300")}</b></td></tr>
              <tr><td>Correction Window</td><td><b>${esc(fw.correction_window || "See PDF")}</b></td><td>Medium: English or Hindi</td></tr>
            </tbody>
          </table>
          ${sched.timings?.length ? `
            <table class="clean-table" style="margin-bottom:0;font-size:11.5px;">
              <thead><tr><th>Level / Paper</th><th>Timing (IST)</th><th>Duration</th><th>Advance Reading</th></tr></thead>
              <tbody>${sched.timings.map((t) => `<tr><td>${esc(t.level)}</td><td><b>${esc(t.time)}</b></td><td>${esc(t.duration)}</td><td>${esc(t.reading_time)}</td></tr>`).join("")}</tbody>
            </table>` : ""}
        ` : `<div style="font-size:12.5px;color:var(--ink-muted);">No schedule PDF parsed yet. Check official portal links below.</div>`}
      </div>`;
  }

  function renderRoadmapHtml() {
    const g = state.roadmapGuide;
    if (!g) return `<div class="notes-container"><p class="unit-loading">Loading roadmap guide...</p></div>`;
    const ld = state.liveDates;
    const patLvls = state.patterns?.levels || [];
    const patById = Object.fromEntries(patLvls.map((x) => [x.id, x]));
    const patternTable = (id) => {
      const lv = patById[id];
      if (!lv) return "";
      return `<table class="clean-table" style="margin-top:10px;font-size:12px;">
        <thead><tr><th>Paper</th><th>Subject</th><th>Format</th><th>Time</th><th>Neg</th><th>Weightage</th></tr></thead>
        <tbody>${lv.papers.map((p) => `<tr><td><code>${esc(p.code)}</code></td><td><b>${esc(p.name)}</b></td><td>${esc(p.style)}</td><td>${esc(p.duration)}</td><td>${esc(p.neg)}</td><td>${esc(p.weightage)}</td></tr>`).join("")}</tbody>
      </table>`;
    };

    const extraFor = (uid) => {
      if (uid === "rmp-timeline") {
        return `
          <div class="rmp-flow">
            <span class="rmp-flow-node is-accent">Class 12 / Grad</span><span class="rmp-flow-arrow">→</span>
            <span class="rmp-flow-node">FND (4p, 3x/yr)</span><span class="rmp-flow-arrow">→</span>
            <span class="rmp-flow-node">INT (6p, 3x/yr)</span><span class="rmp-flow-arrow">→</span>
            <span class="rmp-flow-node">ICITSS (4w)</span><span class="rmp-flow-arrow">→</span>
            <span class="rmp-flow-node is-accent">2-Yr Articleship + SPOM</span><span class="rmp-flow-arrow">→</span>
            <span class="rmp-flow-node">AICITSS + 6m</span><span class="rmp-flow-arrow">→</span>
            <span class="rmp-flow-node is-accent">FIN (6p, 2x/yr) → ACA</span>
          </div>
          <table class="clean-table" style="font-size:12px;"><thead><tr><th>Entry Route</th><th>Full Path</th><th>Est. Time</th></tr></thead>
          <tbody>${(g.timelines || []).map((t) => `<tr><td><b>${esc(t.route)}</b></td><td>${esc(t.step)}</td><td><code>${esc(t.duration)}</code></td></tr>`).join("")}</tbody></table>`;
      }
      if (uid === "rmp-fees") {
        return `<table class="clean-table" style="margin-top:8px;font-size:12px;"><thead><tr><th>Stage / Fee Item</th><th>Approx. Fee (India)</th><th>Notes</th></tr></thead>
          <tbody>${(g.fees_table || []).map((f) => `<tr><td><b>${esc(f.item)}</b></td><td><code>${esc(f.amount)}</code></td><td>${esc(f.note)}</td></tr>`).join("")}</tbody></table>`;
      }
      if (uid === "rmp-live-dates") {
        const icaiAnns = ld?.icai_announcements || [];
        const bosAnns = ld?.bos_announcements || [];
        return `${renderLiveDatesWidget()}
          ${icaiAnns.length ? `<div style="margin-top:10px;"><strong style="font-family:var(--mono);font-size:11px;">LATEST OFFICIAL ICAI EXAM &amp; MTP ANNOUNCEMENTS (LIVE)</strong>
            <ul class="rmp-ann-list" style="margin-top:6px;">${icaiAnns.slice(0, 8).map((a) => `<li><a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.title)} ↗</a></li>`).join("")}</ul></div>` : ""}
          ${bosAnns.length ? `<div style="margin-top:10px;"><strong style="font-family:var(--mono);font-size:11px;">LATEST BoS EXAM NOTICES (LIVE)</strong>
            <ul class="rmp-ann-list" style="margin-top:6px;">${bosAnns.slice(0, 5).map((a) => `<li><a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.title)} ↗</a></li>`).join("")}</ul></div>` : ""}`;
      }
      if (uid === "rmp-exam-steps") {
        const steps = ld?.steps || [];
        return steps.length
          ? `<table class="clean-table" style="margin-top:8px;font-size:12px;"><thead><tr><th>Step</th><th>When</th><th>What To Do</th></tr></thead>
             <tbody>${steps.map((s) => `<tr><td><b>${esc(s.step)}</b><br><a href="${esc(s.portal)}" target="_blank" rel="noopener" style="font-family:var(--mono);font-size:10.5px;color:var(--orange);">${esc(s.portal.replace("https://", ""))} ↗</a></td><td>${esc(s.when)}</td><td>${esc(s.action)}</td></tr>`).join("")}</tbody></table>`
          : "";
      }
      if (uid === "rmp-fnd-pattern") return `${patternTable("foundation")}<button type="button" class="btn-solid" data-jump-level="foundation">Open Foundation Papers (FND) →</button>`;
      if (uid === "rmp-int-pattern") return `${patternTable("intermediate")}<button type="button" class="btn-solid" data-jump-level="intermediate">Open Intermediate Papers (INT) →</button>`;
      if (uid === "rmp-fin-pattern") return `${patternTable("final")}<button type="button" class="btn-solid" data-jump-level="final">Open Final Papers (FIN) →</button>`;
      if (uid === "rmp-study-loop") {
        const steps = state.guides?.core_method || [];
        return `<table class="clean-table" style="margin-top:8px;font-size:12px;"><thead><tr><th>Step</th><th>Exact Method</th></tr></thead>
          <tbody>${steps.map((s) => `<tr><td><b>${esc(s.step)}</b></td><td>${esc(s.detail)}</td></tr>`).join("")}</tbody></table>`;
      }
      if (uid === "rmp-portals") {
        return `<table class="clean-table" style="margin-top:8px;font-size:12px;"><thead><tr><th>Official Portal</th><th>Link</th><th>What It Is For</th></tr></thead>
          <tbody>${(g.portals || []).map((p) => `<tr><td><b>${esc(p.name)}</b></td><td><a href="${esc(p.url)}" target="_blank" rel="noopener" style="font-family:var(--mono);font-size:11px;color:var(--orange);">${esc(p.url.replace("https://", ""))} ↗</a></td><td>${esc(p.use)}</td></tr>`).join("")}</tbody></table>`;
      }
      if (uid === "rmp-checklist") {
        return `<ul class="rmp-chk-list" style="margin-top:8px;">${(g.checklist || []).map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
          <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;">
            <button type="button" class="btn-solid" data-jump-level="foundation">Start Foundation (FND) →</button>
            <button type="button" class="btn-outline" data-jump-level="intermediate">Jump to Intermediate (INT) →</button>
            <button type="button" class="btn-outline" data-jump-level="final">Jump to Final (FIN) →</button>
          </div>`;
      }
      return "";
    };

    return `<div class="notes-container">
      <div class="unit-hero">
        <div class="unit-kicker">RMP · ZERO TO CA FINAL · COMPLETE CANDIDATE HANDBOOK</div>
        <h1 class="unit-h1">${esc(g.title)}</h1>
        <p style="font-size:13.5px;color:var(--ink-2);margin-bottom:10px;">${esc(g.subtitle)}</p>
        <div class="meta-chips">
          <button type="button" class="m-chip m-chip-btn" data-jump-level="foundation">Start FND (101 units) →</button>
          <button type="button" class="m-chip m-chip-btn" data-jump-level="intermediate">Start INT (126 units) →</button>
          <button type="button" class="m-chip m-chip-btn" data-jump-level="final">Start FIN (144 units) →</button>
          <span class="m-chip">371 official units indexed</span>
        </div>
      </div>
      ${(g.chapters || []).map((ch) => `
        <div class="html-section">
          <h2>${esc(ch.label)}</h2>
          ${(ch.units || []).map((u) => `
            <section class="rmp-section-card ${u.id === state.selectedRmpUnitId ? "is-focus" : ""}" id="${esc(u.id)}">
              <div class="concept-term">${esc(u.label)}</div>
              <p class="concept-body" style="margin-top:4px;">${esc(u.summary)}</p>
              ${extraFor(u.id)}
            </section>`).join("")}
        </div>`).join("")}
    </div>`;
  }

  function switchLevel(lvl) {
    goStudyCa(lvl);
  }

  async function renderReader() {
    const seq = ++state.renderSeq;
    const out = $("#reader-content");
    if (state.rightTab === "patterns") { out.innerHTML = renderPatternsHtml(); return; }
    if (state.rightTab === "guide") { out.innerHTML = renderGuideHtml(); return; }
    if (state.rightTab === "store") { out.innerHTML = renderStoreHtml(); bindStoreEvents(); return; }

    if (state.level === "roadmap") {
      out.innerHTML = renderRoadmapHtml();
      out.querySelectorAll("[data-jump-level]").forEach((b) => {
        b.onclick = () => switchLevel(b.dataset.jumpLevel);
      });
      $("#btn-rmp-refresh")?.addEventListener("click", () => fetchLiveIcaiDates());
      return;
    }

    const u = selectedUnit();
    if (!u) {
      if (allUnits().length) {
        out.innerHTML = `<div class="notes-container"><p style="color:var(--ink-muted);font-family:var(--mono);">Select a chapter unit from the left directory tree.</p></div>`;
      } else if (location.protocol === "file:") {
        out.innerHTML = `<div class="notes-container"><div class="concept-card is-summary"><div class="concept-term">Opened via <code>file://</code> — Browsers block loading CA units here</div><div class="concept-body">Open via the running HTTP 206 Range server instead:<br><div style="margin:10px 0;"><a href="http://127.0.0.1:8000/web/#/study/ca/${encodeURIComponent(state.level)}/${encodeURIComponent(state.paperCode)}" class="btn-solid" style="text-decoration:none;display:inline-flex;align-items:center;">Open http://127.0.0.1:8000/web/ ↗</a></div>If the server isn't running yet, run: <code>cd /home/dhaumya/27072027/CA &amp;&amp; python3 scripts/serve_range.py</code> (or <code>./open_site.sh</code>).</div></div></div>`;
      } else {
        out.innerHTML = `<div class="notes-container"><div class="concept-card is-summary"><div class="concept-term">${state.caDataLoaded ? "No CA units loaded" : "Loading CA units..."}</div><div class="concept-body">${state.caLoadError ? esc(state.caLoadError) : "Fetching 371-unit index from <code>data/search_index.json</code>..."}</div></div></div>`;
      }
      return;
    }
    saveLastUnit(u);

    if (state.rightTab === "pdf") {
      const src = pdfUrl(u, state.selectedPage);
      out.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-family:var(--mono);font-size:11.5px;">
          <span><b>${esc(u.id)}</b> — Page ${state.selectedPage} / ${u.pages}</span>
          <a href="${esc(src)}" target="_blank" rel="noopener" class="m-chip m-chip-btn">Open PDF Tab ↗</a>
        </div>
        <iframe class="pdf-embed" src="${esc(src)}" title="${esc(u.title)}"></iframe>`;
      return;
    }

    if (state.rightTab === "concise") {
      const cEntry = state.conciseManifest?.units?.[u.id];
      if (!cEntry) {
        out.innerHTML = `<div class="notes-container"><div class="concept-card is-summary"><div class="concept-term">Concise index not loaded</div><div class="concept-body">Re-run <code>python3 CA/scripts/build_concise_and_questions.py</code>.</div></div></div>`;
        return;
      }
      out.innerHTML = `<div class="notes-container"><div class="unit-loading">Loading concise bullet notes for <b>${esc(u.id)}</b>...</div></div>`;
      try {
        const cRec = await fetchJsonlRange(state.conciseManifest, conciseL1Cache, "cs", u.id);
        if (seq !== state.renderSeq) return;
        out.innerHTML = renderConciseBulletsHtml(u, cRec.obj, cEntry);
      } catch (err) {
        if (seq !== state.renderSeq) return;
        out.innerHTML = `<div class="notes-container"><div class="concept-card is-summary"><div class="concept-term">Could not load concise notes</div><div class="concept-body">${esc(err.message)}</div></div></div>`;
      }
      out.scrollTop = 0;
      return;
    }

    if (state.rightTab === "questions") {
      const qEntry = state.questionsManifest?.units?.[u.id];
      if (!qEntry) {
        out.innerHTML = `<div class="notes-container"><div class="concept-card is-summary"><div class="concept-term">Questions index not loaded</div><div class="concept-body">Re-run <code>python3 CA/scripts/build_concise_and_questions.py</code>.</div></div></div>`;
        return;
      }
      out.innerHTML = `<div class="notes-container"><div class="unit-loading">Loading end-of-unit questions for <b>${esc(u.id)}</b>...</div></div>`;
      try {
        const qRec = await fetchJsonlRange(state.questionsManifest, questionsL1Cache, "qs", u.id);
        if (seq !== state.renderSeq) return;
        const draft = getMockDraft(u.id);
        out.innerHTML = renderQuestionsHtml(u, qRec.obj, draft);
        out.querySelectorAll("[data-mcq-id]").forEach((inp) => {
          inp.onchange = () => {
            draft.mcq[inp.dataset.mcqId] = inp.value;
            const grp = inp.closest(".q-opts");
            grp?.querySelectorAll(".q-opt").forEach((l) => l.classList.remove("is-picked"));
            inp.closest(".q-opt")?.classList.add("is-picked");
          };
        });
        out.querySelectorAll("[data-tf-id]").forEach((inp) => {
          inp.onchange = () => {
            draft.tf[inp.dataset.tfId] = inp.value;
            const grp = inp.closest(".q-tf-row");
            grp?.querySelectorAll(".q-opt").forEach((l) => l.classList.remove("is-picked"));
            inp.closest(".q-opt")?.classList.add("is-picked");
          };
        });
        out.querySelectorAll("[data-desc-id]").forEach((ta) => {
          ta.oninput = () => { draft.desc[ta.dataset.descId] = ta.value; };
        });
        out.querySelector("#btn-mock-submit")?.addEventListener("click", () => {
          gradeMockTest(u, qRec.obj, draft);
          renderReader();
        });
        out.querySelector("#btn-mock-reset")?.addEventListener("click", () => {
          state.mockDrafts[u.id] = { mcq: {}, tf: {}, desc: {}, submitted: false, grade: null };
          renderReader();
        });
      } catch (err) {
        if (seq !== state.renderSeq) return;
        out.innerHTML = `<div class="notes-container"><div class="concept-card is-summary"><div class="concept-term">Could not load questions</div><div class="concept-body">${esc(err.message)}</div></div></div>`;
      }
      return;
    }

    const useConcise = false;
    const useTextbook = true;
    const unitEntry = state.unitManifest?.units?.[u.id];
    const tbEntry = state.tbManifest?.units?.[u.id];

    let innerHtml = "";
    if (useTextbook && tbEntry) {
      const tbKey = `tb:${state.tbManifest.version}:${u.id}`;
      if (!tbL1Cache.map.has(tbKey)) {
        out.innerHTML = `<div class="notes-container"><div class="unit-loading">Loading textbook unit <b>${esc(u.id)}</b> (${fmtKB(tbEntry.length_bytes)} JSONL slice from ${esc(tbEntry.file)})...</div></div>`;
      }
      let tbRec = null;
      try {
        tbRec = await fetchTextbookUnit(u.id);
      } catch (err) {
        if (seq !== state.renderSeq) return;
        out.innerHTML = `<div class="notes-container"><div class="concept-card is-summary"><div class="concept-term">Could not load textbook unit ${esc(u.id)}</div><div class="concept-body">${esc(err.message)}</div></div></div>`;
        return;
      }
      if (seq !== state.renderSeq) return;
      const pct = tbEntry.pdf_words ? ((tbEntry.json_words / tbEntry.pdf_words) * 100).toFixed(1) : "100.0";
      const tbMeta = `<div class="unit-provenance">
        <span>Format: <b>Structured Block JSONL</b></span>
        <span>Words: <b>${tbEntry.json_words.toLocaleString("en-IN")} / ${tbEntry.pdf_words.toLocaleString("en-IN")} (${pct}%)</b></span>
        <span>Blocks: <b>${tbEntry.blocks_count}</b></span>
        <span>Slice: <b>bytes ${tbEntry.start_byte}–${tbEntry.end_byte}</b> (${fmtKB(tbEntry.length_bytes)})</span>
        ${state.lastFetchInfo?.unitId === u.id ? `<span>Load: <b>${esc(state.lastFetchInfo.source)} (${state.lastFetchInfo.ms}ms)</b></span>` : ""}
      </div>`;
      innerHtml = `<div class="notes-container">
        <div class="unit-hero">
          <div class="unit-kicker">${esc(u.id)} · ${esc(u.code)} · ${esc(u.paper_title)} · ${esc(u.module)}</div>
          <h1 class="unit-h1">${esc(u.title)}</h1>
          <div class="meta-chips">
            <span class="m-chip">${tbEntry.pages} PDF pages</span>
            ${u.summary_page ? `<button type="button" class="m-chip m-chip-btn" data-jump-pdf="${u.summary_page}">Summary p.${u.summary_page} ↗</button>` : ""}
            ${u.tyk_page ? `<button type="button" class="m-chip m-chip-btn" data-jump-pdf="${u.tyk_page}">Questions p.${u.tyk_page} ↗</button>` : ""}
            <button type="button" class="m-chip m-chip-btn" data-jump-pdf="1">Open Official PDF ↗</button>
          </div>
          ${tbMeta}
        </div>
        ${tbRec.renderedHtml}
        ${buildPersonalNoteHtml(u)}
      </div>`;
    } else if (useConcise) {
      const conciseMd = await loadP1ConciseFor(u);
      if (seq !== state.renderSeq) return;
      innerHtml = buildConciseHtml(u, conciseMd);
    } else {
      // Only show loading box if NOT already hot in L1 memory (avoids any flicker for warm notes!)
      const l1Key = unitEntry ? `${state.unitManifest.version}:${u.id}` : "";
      if (!l1Key || !l1Cache.map.has(l1Key)) {
        out.innerHTML = `<div class="notes-container"><div class="unit-loading">Loading exact unit <b>${esc(u.id)}</b>${unitEntry ? ` (${fmtKB(unitEntry.length_bytes)} slice from ${esc(unitEntry.file)})` : ""}...</div></div>`;
      }
      let unitRec = null;
      try {
        unitRec = await fetchUnitFromSinglePaperMd(u.id);
      } catch (err) {
        if (seq !== state.renderSeq) return;
        out.innerHTML = `<div class="notes-container"><div class="concept-card is-summary"><div class="concept-term">Could not load ${esc(u.id)}</div><div class="concept-body">${esc(err.message)}</div></div></div>`;
        return;
      }
      if (seq !== state.renderSeq) return;
      if (!unitRec) {
        out.innerHTML = `<div class="notes-container"><div class="concept-card is-summary"><div class="concept-term">Unit missing in manifest</div><div class="concept-body">Re-run <code>python3 CA/scripts/build_paper_md_and_index.py</code> to rebuild paper indexes.</div></div></div>`;
        return;
      }
      innerHtml = state.rightTab === "raw"
        ? `<div class="notes-container">${unitHeroHtml(u, unitEntry, state.lastFetchInfo)}<pre class="raw-md-box">${esc(unitRec.rawMd)}</pre>${buildPersonalNoteHtml(u)}</div>`
        : buildParsedUnitHtml(u, unitRec, unitEntry);
      scheduleNeighborPrefetch(u);
    }

    if (state.rightTab === "split") {
      const src = pdfUrl(u, state.selectedPage);
      out.innerHTML = `
        <div class="split-wrap">
          <div class="split-pane">${innerHtml}</div>
          <div class="split-pane" style="padding:8px;">
            <div style="display:flex;justify-content:space-between;font-family:var(--mono);font-size:11px;margin-bottom:6px;">
              <span>PDF p.${state.selectedPage}/${u.pages}</span>
              <a href="${esc(src)}" target="_blank" rel="noopener" style="text-decoration:underline;">Open ↗</a>
            </div>
            <iframe class="pdf-embed" src="${esc(src)}" title="${esc(u.title)}"></iframe>
          </div>
        </div>`;
    } else {
      out.innerHTML = innerHtml;
    }

    applyKatexAndJumps(out);

    // Restore saved reading scroll position instantaneously when revisiting cached notes!
    const prevScroll = state.scrollByUnit.get(u.id) || 0;
    if (prevScroll > 0 && state.rightTab === "notes") {
      requestAnimationFrame(() => { out.scrollTop = prevScroll; });
    } else {
      out.scrollTop = 0;
    }
  }

  function bindStoreEvents() {
    $("#btn-inline-login")?.addEventListener("click", () => ($("#auth-overlay").hidden = false));
    $("#btn-inline-logout")?.addEventListener("click", async () => {
      if (sb) await sb.auth.signOut();
      state.user = null;
      renderReader();
    });
    document.querySelectorAll("[data-download-pack]").forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.downloadPack;
        if (id === "fnd-p1-sample") window.open("data/papers/foundation-P1.md", "_blank");
        else if (CFG.WORKER_URL) window.open(`${CFG.WORKER_URL.replace(/\/$/, "")}/api/download?product=${encodeURIComponent(id)}`, "_blank");
        else alert("Connect Cloudflare Worker + R2 in config.js to serve paid zip downloads.");
      };
    });
    document.querySelectorAll("[data-buy-pack]").forEach((b) => {
      b.onclick = async () => {
        const p = (state.catalog?.products || []).find((x) => x.id === b.dataset.buyPack);
        if (!p) return;
        if (CFG.WORKER_URL && CFG.RAZORPAY_KEY_ID && window.Razorpay) {
          if (sb && !state.user) { $("#auth-overlay").hidden = false; return; }
          const token = sb ? (await sb.auth.getSession()).data?.session?.access_token : "";
          const ord = await fetch(`${CFG.WORKER_URL.replace(/\/$/, "")}/api/create-order`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ product_id: p.id }),
          }).then((r) => r.json());
          if (!ord.order_id) return alert(ord.error || "Order creation failed");
          new window.Razorpay({
            key: CFG.RAZORPAY_KEY_ID, amount: ord.amount, currency: "INR",
            name: CFG.SITE_NAME || "CAForge", description: p.title, order_id: ord.order_id,
            theme: { color: "#F97316" },
            handler: async (resp) => {
              const vr = await fetch(`${CFG.WORKER_URL.replace(/\/$/, "")}/api/verify-payment`, {
                method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
                body: JSON.stringify({ ...resp, product_id: p.id }),
              });
              if (vr.ok) { state.purchases.add(p.id); renderReader(); }
            },
          }).open();
        } else if (confirm(`[DEMO MODE] Unlock "${p.title}" locally (₹${p.price_inr})?`)) {
          state.purchases.add(p.id);
          localStorage.setItem(STORE_PURCH_KEY, JSON.stringify([...state.purchases]));
          renderReader();
        }
      };
    });
  }

  function renderAll() {
    const hv = $("#home-view"), ev = $("#exam-view"), ws = $("#workspace-shell");
    if (hv) hv.hidden = state.view !== "home";
    if (ev) ev.hidden = state.view !== "exam";
    if (ws) ws.hidden = state.view !== "study";
    renderTopCrumb();
    if (state.view === "home") { renderHomeView(); return; }
    if (state.view === "exam") { renderExamView(); return; }

    // Inside Study View — NO RMP/FND/INT/FIN bar; only clean ← CA back button + active level tag!
    const tagEl = $("#study-level-tag");
    const backEl = $("#study-back-exam");
    if (backEl) backEl.textContent = "CA";
    if (tagEl) tagEl.textContent = state.level === "roadmap" ? "ROADMAP" : state.level.toUpperCase();

    document.querySelectorAll(".flt-pill").forEach((b) => b.classList.toggle("is-active", b.dataset.filter === state.filter));
    renderPapers();
    renderTree();
    renderSubbarStatus();
    renderReader();
  }

  /* ==================== SEARCH (supports exact P2C3U4 jump!) ==================== */
  async function openSearch() {
    $("#search-overlay").hidden = false;
    const inp = $("#search-input");
    inp.focus();
    inp.select();
    if (!state.caDataLoaded) {
      $("#search-results").innerHTML = `<div style="padding:14px;font-family:var(--mono);font-size:12px;color:var(--ink-muted);">Loading 371-unit search index...</div>`;
      await ensureCaDataLoaded();
    }
    runSearch(inp.value);
  }

  function runSearch(q) {
    const query = q.trim().toLowerCase();
    const hits = [];
    for (const u of allUnits()) {
      const hay = [u.id, u.code, u.title, u.paper_title, ...(u.headings || []).map((h) => h.t), ...(u.sections || []), ...(u.standards || []), ...(u.cases || [])].join(" ").toLowerCase();
      if (!query || hay.includes(query)) {
        const matchedH = query ? (u.headings || []).find((h) => h.t.toLowerCase().includes(query)) : null;
        hits.push({ u, matchedH, exactCode: query && (u.code.toLowerCase() === query || u.id.toLowerCase() === query) });
      }
      if (hits.length >= 60) break;
    }
    hits.sort((a, b) => (b.exactCode ? 1 : 0) - (a.exactCode ? 1 : 0));
    const res = $("#search-results");
    res.innerHTML = hits.length
      ? hits.map(({ u, matchedH }) => `
          <button type="button" class="sr-row" data-sr-unit="${esc(u.id)}" data-sr-page="${matchedH ? matchedH.p : 1}">
            <div style="font-family:var(--mono);font-size:11px;color:var(--orange);font-weight:700;">${esc(u.id)} · ${esc(u.level.toUpperCase())} P${esc(u.paper_code)}${matchedH ? ` · jump p.${matchedH.p}` : ""}</div>
            <div style="font-weight:700;font-size:13px;">${esc(u.title)}</div>
            ${matchedH ? `<div style="font-size:12px;color:var(--ink-muted);">Match: ${esc(matchedH.t)}</div>` : ""}
          </button>`).join("")
      : `<div style="padding:18px;font-family:var(--mono);font-size:12px;color:var(--ink-muted);">No matching units found.</div>`;
    res.querySelectorAll("[data-sr-unit]").forEach((b) => {
      b.onclick = () => {
        const pg = parseInt(b.dataset.srPage, 10) || 1;
        $("#search-overlay").hidden = true;
        jumpToUnitById(b.dataset.srUnit, pg, pg > 1);
      };
    });
  }

  function downloadCurrentUnitHtml() {
    const u = selectedUnit();
    if (!u) return;
    const htmlDoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(u.id)} - ${esc(u.title)}</title><style>body{font-family:system-ui,sans-serif;max-width:800px;margin:32px auto;padding:0 20px;line-height:1.6}table{border-collapse:collapse;width:100%}th,td{border:1px solid #cbd5e1;padding:6px 8px}</style></head><body>${$("#reader-content").innerHTML}</body></html>`;
    const blob = new Blob([htmlDoc], { type: "text/html" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${u.id}-${u.title.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 48)}.html`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /* ==================== GLOBAL BINDINGS ==================== */
  function bindEvents() {
    $("#btn-go-home")?.addEventListener("click", goHome);
    $("#btn-back-to-exam")?.addEventListener("click", () => goExam("ca"));
    document.querySelectorAll(".flt-pill").forEach((b) => {
      b.onclick = () => { state.filter = b.dataset.filter; renderAll(); };
    });
    document.querySelectorAll(".sub-tab").forEach((b) => {
      b.onclick = () => {
        saveCurrentScroll();
        const tab = b.dataset.rtab;
        if (tab === "textbook" || tab === "notes" || tab === "concise") state.lastTextTab = tab;
        state.rightTab = tab;
        renderTopCrumb(); renderSubbarStatus(); renderReader();
      };
    });

    $("#btn-cache-toggle").onclick = () => {
      state.cacheDrawerOpen = !state.cacheDrawerOpen;
      const d = $("#cache-drawer");
      d.hidden = !state.cacheDrawerOpen;
      if (state.cacheDrawerOpen) renderCacheDrawer();
    };

    // Top-right 4 circular buttons (Tree, Search, Theme, Grid)
    $("#btn-tool-tree").onclick = (e) => {
      $("#workspace-shell").classList.toggle("tree-hidden");
      e.currentTarget.classList.toggle("is-active");
    };
    $("#btn-tool-search").onclick = openSearch;
    $("#btn-tool-theme").onclick = () => {
      document.body.classList.toggle("theme-dark");
      localStorage.setItem("ca_notes_theme", document.body.classList.contains("theme-dark") ? "dark" : "light");
    };
    $("#btn-tool-grid").onclick = (e) => {
      document.body.classList.toggle("no-grid");
      e.currentTarget.classList.toggle("is-active", !document.body.classList.contains("no-grid"));
    };

    // Overlays
    $("#btn-search-close").onclick = () => ($("#search-overlay").hidden = true);
    $("#search-input").oninput = (e) => {
      clearTimeout(state.searchDebounceTimer);
      const val = e.target.value;
      state.searchDebounceTimer = setTimeout(() => runSearch(val), 80);
    };
    $("#search-input").onkeydown = (e) => {
      if (e.key === "Enter") {
        const q = e.target.value.trim().toUpperCase();
        const aliasMatches = state.unitManifest?.aliases?.[q];
        const targetId = state.unitManifest?.units?.[q] ? q : (aliasMatches?.[0] || null);
        if (targetId) {
          e.preventDefault();
          $("#search-overlay").hidden = true;
          jumpToUnitById(targetId, 1, false);
        }
      }
    };
    $("#btn-note-close").onclick = () => ($("#note-overlay").hidden = true);
    $("#btn-note-clear").onclick = () => ($("#note-textarea").value = "");
    $("#btn-note-save").onclick = () => {
      const u = selectedUnit();
      if (u) savePersonalNote(u.id, $("#note-textarea").value);
      $("#note-overlay").hidden = true;
      renderReader();
    };
    $("#btn-auth-close").onclick = () => ($("#auth-overlay").hidden = true);
    $("#auth-form").onsubmit = async (e) => {
      e.preventDefault();
      if (!sb) { $("#auth-msg").textContent = "Add Supabase URL & anon key in config.js first."; $("#auth-msg").hidden = false; return; }
      const { error } = await sb.auth.signInWithPassword({ email: $("#auth-email").value.trim(), password: $("#auth-password").value });
      if (error) { $("#auth-msg").textContent = error.message; $("#auth-msg").hidden = false; }
      else $("#auth-overlay").hidden = true;
    };
    $("#btn-auth-signup").onclick = async () => {
      if (!sb) { $("#auth-msg").textContent = "Add Supabase URL & anon key in config.js first."; $("#auth-msg").hidden = false; return; }
      const { error } = await sb.auth.signUp({ email: $("#auth-email").value.trim(), password: $("#auth-password").value });
      $("#auth-msg").textContent = error ? error.message : "Account created!"; $("#auth-msg").hidden = false;
    };
    $("#btn-auth-google").onclick = async () => {
      if (!sb) { $("#auth-msg").textContent = "Add Supabase URL & anon key in config.js first."; $("#auth-msg").hidden = false; return; }
      await sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo: location.origin + location.pathname } });
    };

    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openSearch(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") { e.preventDefault(); $("#btn-tool-tree").click(); }
      if (e.key === "Escape") {
        $("#search-overlay").hidden = true;
        $("#note-overlay").hidden = true;
        $("#auth-overlay").hidden = true;
      }
    });
  }

  function applyHashRoute() {
    const rawHash = decodeURIComponent(location.hash || "").trim();
    const cleaned = rawHash.replace(/^#\/?/, "");
    if (!cleaned) {
      state.view = "home";
      return;
    }
    const parts = cleaned.split("/").filter(Boolean);
    const first = parts[0].toLowerCase();
    if (first === "exam" && parts[1] && state.examsCatalog?.exams?.[parts[1].toLowerCase()]) {
      state.view = "exam";
      state.activeExamId = parts[1].toLowerCase();
      return;
    }
    if (first === "roadmap" || cleaned.toUpperCase() === "RMP") {
      state.view = "study";
      state.activeExamId = "ca";
      state.level = "roadmap";
      state.rightTab = "notes";
      return;
    }
    if (first === "study" && parts[1]?.toLowerCase() === "ca") {
      const lvl = (parts[2] || "foundation").toLowerCase();
      if (["foundation", "intermediate", "final"].includes(lvl)) {
        state.view = "study";
        state.activeExamId = "ca";
        state.level = lvl;
        const papers = papersForLevel(lvl);
        state.paperCode = (parts[3] && papers.includes(parts[3].toUpperCase())) ? parts[3].toUpperCase() : (papers[0] || "1");
        const u0 = unitsForCurrentPaper()[0];
        if (u0) state.selectedUnitId = u0.id;
        return;
      }
    }
    // Legacy direct unit jump (#P2C3U4 or #FND-P2C3U4)
    const up = cleaned.toUpperCase();
    const unitId = state.unitManifest?.units?.[up] ? up : state.unitManifest?.aliases?.[up]?.[0];
    if (unitId) {
      const u = allUnits().find((x) => x.id === unitId);
      if (u) {
        state.view = "study";
        state.activeExamId = "ca";
        state.level = u.level;
        state.paperCode = u.paper_code;
        state.selectedUnitId = u.id;
        return;
      }
    }
    state.view = "home";
  }

  function ensureCaDataLoaded() {
    if (state.caDataLoaded) return Promise.resolve();
    if (state.caDataPromise) return state.caDataPromise;
    const base = new URL(".", location.href);
    const getJson = (rel, fallback) =>
      fetch(new URL(rel, base).href, { cache: "no-cache" })
        .then((r) => {
          if (!r.ok) {
            state.caLoadError = `HTTP ${r.status} loading ${rel}`;
            return fallback;
          }
          return r.json();
        })
        .catch((err) => {
          state.caLoadError = `Failed loading ${rel}: ${err.message}`;
          return fallback;
        });
    state.caDataPromise = Promise.all([
      getJson("data/search_index.json", { units: [] }),
      getJson("data/paper_units_index.json", { units: {}, aliases: {} }),
      getJson("data/textbook_index.json", { units: {}, aliases: {} }),
      getJson("data/concise_index.json", { units: {} }),
      getJson("data/questions_index.json", { units: {} }),
      getJson("data/roadmap_guide.json", null),
      getJson("data/catalog.json", { products: [] }),
      getJson("data/paper_patterns.json", { levels: [] }),
      getJson("data/study_guides.json", { core_method: [], level_roadmaps: [] }),
    ]).then(([idx, uIdx, tbIdx, cIdx, qIdx, rmp, cat, pat, gd]) => {
      state.searchIndex = idx;
      state.unitManifest = uIdx;
      state.tbManifest = tbIdx;
      state.conciseManifest = cIdx;
      state.questionsManifest = qIdx;
      state.roadmapGuide = rmp;
      state.catalog = cat;
      state.patterns = pat;
      state.guides = gd;
      state.caDataLoaded = true;
      if (state.view === "home") renderHomeView();
    });
    return state.caDataPromise;
  }

  async function init() {
    loadLocal();
    try { state.lastUnit = JSON.parse(localStorage.getItem(STORE_LAST_KEY) || "null"); } catch {}
    bindEvents();

    // PHASE 1: Instant zero-delay paint from bundled exams_catalog.js!
    if (!state.examsCatalog && location.protocol !== "file:") {
      try {
        const res = await fetch(new URL("data/exams_catalog.json", location.href).href, { cache: "no-cache" });
        if (res.ok) state.examsCatalog = await res.json();
      } catch {}
    }

    const rawHash = decodeURIComponent(location.hash || "").trim().replace(/^#\/?/, "");
    const firstSeg = rawHash.split("/")[0]?.toLowerCase() || "";
    const needsCaImmediately = firstSeg === "study" || firstSeg === "roadmap" || rawHash.toUpperCase() === "RMP" || /^[A-Z]{0,4}-?P\d/i.test(rawHash);

    if (needsCaImmediately) {
      await ensureCaDataLoaded();
    } else {
      // Paint Home / Exam page IMMEDIATELY (<15ms!), then warm CA indexes quietly on idle
      applyHashRoute();
      renderAll();
      const bgLoad = () => ensureCaDataLoaded();
      if ("requestIdleCallback" in window) requestIdleCallback(bgLoad, { timeout: 1200 });
      else setTimeout(bgLoad, 150);
    }

    if (needsCaImmediately) {
      applyHashRoute();
      renderAll();
    }

    window.addEventListener("hashchange", async () => {
      const h = decodeURIComponent(location.hash || "").trim().replace(/^#\/?/, "");
      if (h && !h.startsWith("exam/") && !state.caDataLoaded) await ensureCaDataLoaded();
      applyHashRoute();
      renderAll();
      if (state.view === "study" && state.level === "roadmap") fetchLiveIcaiDates();
    });

    if (sb) {
      const { data } = await sb.auth.getSession();
      state.user = data?.session?.user || null;
      sb.auth.onAuthStateChange((_e, sess) => {
        state.user = sess?.user || null;
      });
    }
    updateCachePill();
    if (state.view === "study" && state.level === "roadmap") fetchLiveIcaiDates();
  }

  init();
})();
