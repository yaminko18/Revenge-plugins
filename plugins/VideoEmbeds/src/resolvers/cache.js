// cache.js – cache in memory + persistent storage
import { log, TTL } from "../helpers.js";

export const cache = new Map();   // link -> { exp, data }  (data = null on failure)
export const pending = new Map(); // link -> Promise
export let generation = 0;         // raised by clearCache()

// ---------------------------------------------------------------- persistent cache (survives app restart)
// Stored in vendetta.plugin.storage (plugin file). FB/IG video URLs are signed and expire:
// the expiry time is in the oe= parameter (hex unix timestamp), which sets the entry's validity.
const MAX_SAVED = 150;
const store = () => { try { return vendetta?.plugin?.storage ?? null; } catch { return null; } };

export function expFor(url, ttl = TTL) {
  const m = String(url).match(/[?&]oe=([0-9a-f]{8})\b/i);
  const oe = m ? parseInt(m[1], 16) * 1000 : 0;
  if (oe > Date.now() + 15 * 60 * 1000) return oe - 10 * 60 * 1000;   // 10 min safety margin before expiry
  return Date.now() + ttl;   // each site can set its own ttl
}

let saveTimer;
export function persistSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const st = store();
    if (!st) return;
    try {
      const now = Date.now();
      const items = [...cache]
        .filter(([, v]) => v.data && v.exp > now)
        .sort((a, b) => b[1].exp - a[1].exp)
        .slice(0, MAX_SAVED);
      const out = {};
      for (const [k, v] of items) out[k] = { exp: v.exp, data: v.data };
      st.vcache = out;
    } catch (e) { log("rvp: saving cache failed:", e?.message ?? e); }
  }, 1000);
}

// call in onLoad: loads saved (still valid) entries
export function loadCache() {
  const st = store();
  if (!st) { log("rvp: persistent storage not available (cache in memory only)"); return; }
  try {
    const now = Date.now();
    let ok = 0, old = 0;
    for (const [k, v] of Object.entries(st.vcache ?? {})) {
      if (v?.data?.url && "thumb" in v.data && v.exp > now) {   // entries saved before thumbnails existed have no "thumb" key -> look them up again
        cache.set(k, { exp: v.exp, data: v.data }); ok++;
      } else old++;
    }
    log("rvp: storage: loaded " + ok + " valid entries (" + old + " expired or without thumbnail skipped)");
  } catch (e) { log("rvp: loading cache failed:", e?.message ?? e); }
}

// Settings page helpers -------------------------------------------------
// How many videos are remembered right now (in memory / saved in this plugin's storage)
export function cacheInfo() {
  let saved = 0;
  try { saved = Object.keys(store()?.vcache ?? {}).length; } catch {}
  return { memory: cache.size, saved };
}

// Deletes everything THIS plugin stored (the saved video cache) and empties its in-memory cache. Touches nothing else.
export function wipePluginData() {
  const before = cacheInfo();
  clearCache();   // also cancels a pending delayed save, so it can't write the old data back
  const st = store();
  let removed = 0;
  if (st) {
    for (const k of Object.keys(st)) {
      try { delete st[k]; removed++; } catch (e) { log("rvp: could not delete storage key", k, e?.message ?? e); }
    }
  }
  log("rvp: plugin data cleared (memory entries: " + before.memory + ", saved entries: " + before.saved + ", storage keys removed: " + removed + ")");
  return before;
}

export function clearCache() {
  clearTimeout(saveTimer);   // so a delayed write doesn't overwrite saved data with an empty cache
  generation++;
  cache.clear();
  pending.clear();
}
