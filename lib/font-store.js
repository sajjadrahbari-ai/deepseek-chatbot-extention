/**
 * IndexedDB storage and CSP-safe FontFace loader for user-uploaded chat fonts.
 *
 * Uses raw ArrayBuffer input to `new FontFace(family, buffer)` so custom
 * WOFF/WOFF2/TTF/OTF fonts load inside chat.deepseek.com content scripts
 * without hitting host-page `font-src` network CSP rules or localStorage bloat.
 */
(function () {
  "use strict";
  const DS = window.DS;
  if (!DS || DS.FontStore) return;

  const DB_NAME = "ds_mode_fonts";
  const DB_VERSION = 1;
  const STORE_NAME = "fonts";
  const RECORD_KEY = "active_custom_font";
  const META_KEY = "ds_mode_custom_font_meta";
  const MAX_FONT_BYTES = 5 * 1024 * 1024;
  const ACCEPTED_EXTS = [".woff2", ".woff", ".ttf", ".otf"];

  let loadedFace = null;
  let loadedFamily = null;
  let loadedVersion = null;
  let opSeq = 0;

  function getExt(name) {
    const raw = String(name || "").trim().toLowerCase();
    const dot = raw.lastIndexOf(".");
    return dot >= 0 ? raw.slice(dot) : "";
  }

  function detectMagicFormat(buffer) {
    if (!buffer || buffer.byteLength < 4) return null;
    const view = new DataView(buffer);
    const sig = view.getUint32(0, false);
    if (sig === 0x774f4632) return "woff2"; // wOF2
    if (sig === 0x774f4646) return "woff";  // wOFF
    if (sig === 0x4f54544f) return "otf";   // OTTO
    if (sig === 0x00010000 || sig === 0x74727565) return "ttf"; // TTF / true
    return null;
  }

  function validateFileMeta(file) {
    if (!file || !file.name) {
      return { ok: false, error: "Choose a font file (.woff2, .woff, .ttf, or .otf)." };
    }
    const ext = getExt(file.name);
    if (!ACCEPTED_EXTS.includes(ext)) {
      return { ok: false, error: "Unsupported format. Use .woff2, .woff, .ttf, or .otf." };
    }
    const size = typeof file.size === "number" ? file.size : 0;
    if (!size) {
      return { ok: false, error: "The selected font file is empty." };
    }
    if (size > MAX_FONT_BYTES) {
      return { ok: false, error: "Font file exceeds the 5 MB limit." };
    }
    return { ok: true, ext };
  }

  function validateFontFile(file, buffer) {
    const metaCheck = validateFileMeta(file);
    if (!metaCheck.ok) return metaCheck;
    if (!buffer || buffer.byteLength === 0) {
      return { ok: false, error: "The selected font file is empty." };
    }
    if (buffer.byteLength > MAX_FONT_BYTES) {
      return { ok: false, error: "Font file exceeds the 5 MB limit." };
    }
    const detected = detectMagicFormat(buffer);
    if (!detected) {
      return { ok: false, error: "File header is not a valid WOFF2, WOFF, TTF, or OTF font." };
    }
    return { ok: true, format: detected };
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is unavailable in this browser context."));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("Failed to open font storage."));
    });
  }

  async function writeRecord(record) {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(record, RECORD_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("Failed to save font."));
      });
    } finally {
      db.close();
    }
  }

  async function readRecord() {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(RECORD_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error || new Error("Failed to read stored font."));
      });
    } finally {
      db.close();
    }
  }

  async function deleteRecord() {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(RECORD_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("Failed to delete font."));
      });
    } finally {
      db.close();
    }
  }

  function getMeta() {
    try {
      const raw = localStorage.getItem(META_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && parsed.family ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function setMetaStrict(meta) {
    if (!meta) localStorage.removeItem(META_KEY);
    else localStorage.setItem(META_KEY, JSON.stringify(meta));
  }

  function setMeta(meta) {
    try { setMetaStrict(meta); } catch (_) {}
  }

  function unloadPreviousFace() {
    if (loadedFace && document.fonts && typeof document.fonts.delete === "function") {
      try { document.fonts.delete(loadedFace); } catch (_) {}
    }
    loadedFace = null;
    loadedFamily = null;
    loadedVersion = null;
  }

  async function parseFace(family, buffer) {
    if (typeof FontFace !== "function" || !document.fonts) {
      throw new Error("FontFace API is unavailable.");
    }
    // Pass a copy so IndexedDB buffers remain intact if needed later.
    const face = new FontFace(family, buffer.slice(0));
    return await face.load();
  }

  function commitFace(ready, family, version) {
    unloadPreviousFace();
    document.fonts.add(ready);
    loadedFace = ready;
    loadedFamily = family;
    loadedVersion = version;
  }

  async function saveFont(file) {
    const metaCheck = validateFileMeta(file);
    if (!metaCheck.ok) return metaCheck;

    let buffer;
    try {
      buffer = await file.arrayBuffer();
    } catch (_) {
      return { ok: false, error: "Could not read the selected file." };
    }

    const check = validateFontFile(file, buffer);
    if (!check.ok) return check;

    const seq = ++opSeq;
    const version = String(Date.now());
    const family = "ds-custom-font-" + version;
    const meta = {
      name: String(file.name),
      size: buffer.byteLength,
      format: check.format,
      mime: String(file.type || ""),
      version,
      family,
    };

    let ready;
    try {
      // Validate parseability WITHOUT unloading or overwriting the active font yet.
      ready = await parseFace(family, buffer);
    } catch (_) {
      return { ok: false, error: "Browser failed to parse this font file. The previous font was kept." };
    }

    if (seq !== opSeq) return { ok: false, error: "Upload was superseded by a newer font action." };

    let prevRecord = null;
    try { prevRecord = await readRecord(); } catch (_) {}

    try {
      await writeRecord({ meta, buffer });
    } catch (_) {
      return { ok: false, error: "Failed to save font in browser storage. The previous font was kept." };
    }

    try {
      setMetaStrict(meta);
    } catch (_) {
      // Roll back IndexedDB so persisted state matches metadata and previous active face.
      try {
        if (prevRecord) await writeRecord(prevRecord);
        else await deleteRecord();
      } catch (_) {}
      return { ok: false, error: "Failed to save font metadata in browser storage. The previous font was kept." };
    }

    if (seq !== opSeq) return { ok: false, error: "Upload was superseded by a newer font action." };
    commitFace(ready, family, version);
    return { ok: true, meta };
  }

  async function loadAndApplyFont() {
    const seq = ++opSeq;
    const storedMeta = getMeta();
    if (!storedMeta) {
      unloadPreviousFace();
      return { ok: false, meta: null, family: null };
    }
    if (loadedFamily === storedMeta.family && loadedVersion === storedMeta.version) {
      return { ok: true, meta: storedMeta, family: loadedFamily };
    }

    let record;
    try {
      record = await readRecord();
    } catch (err) {
      return { ok: false, meta: storedMeta, family: null, error: String(err && err.message || err) };
    }
    if (seq !== opSeq) return { ok: false, stale: true, meta: getMeta(), family: loadedFamily };

    const afterReadMeta = getMeta();
    if (!afterReadMeta || !record || !record.buffer || !record.meta || record.meta.family !== afterReadMeta.family) {
      if (!afterReadMeta) unloadPreviousFace();
      return { ok: false, meta: afterReadMeta, family: null };
    }

    let ready;
    try {
      ready = await parseFace(record.meta.family, record.buffer);
    } catch (_) {
      return { ok: false, meta: record.meta, family: null, error: "Stored custom font could not be loaded." };
    }
    if (seq !== opSeq) return { ok: false, stale: true, meta: getMeta(), family: loadedFamily };

    const afterLoadMeta = getMeta();
    if (!afterLoadMeta || afterLoadMeta.family !== record.meta.family) {
      if (!afterLoadMeta) unloadPreviousFace();
      return { ok: false, stale: true, meta: afterLoadMeta, family: loadedFamily };
    }

    commitFace(ready, record.meta.family, record.meta.version);
    return { ok: true, meta: record.meta, family: record.meta.family };
  }

  async function removeFont() {
    const seq = ++opSeq;
    try {
      await deleteRecord();
    } catch (_) {
      return { ok: false, error: "Failed to remove custom font from browser storage." };
    }
    if (seq === opSeq) {
      unloadPreviousFace();
      setMeta(null);
    }
    return { ok: true };
  }

  DS.FontStore = {
    META_KEY,
    MAX_FONT_BYTES,
    ACCEPTED_EXTS,
    validateFontFile,
    saveFont,
    loadAndApplyFont,
    removeFont,
    unloadFont: unloadPreviousFace,
    getMeta,
    getLoadedFamily: () => loadedFamily,
  };
})();
