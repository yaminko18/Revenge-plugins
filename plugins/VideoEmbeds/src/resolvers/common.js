// common.js – list of sites + resolve() (cache + one retry)
import { log, TTL, NEG_TTL, probeDims } from "../helpers.js";
import { cache, pending, generation, expFor, persistSoon } from "./cache.js";
import facebook from "./facebook.js";
import instagram from "./instagram.js";
import twitter from "./twitter.js";

export { cache, loadCache, clearCache, cacheInfo, wipePluginData } from "./cache.js";

// order matters: the first match in a message wins. New site = new file + one entry here.
export const SITES = [facebook, instagram, twitter];

// ---- shared: cache (success 20 min, failure only briefly) + one retry
export function resolve(link, kind) {
  const hit = cache.get(link);
  if (hit && Date.now() < hit.exp) return Promise.resolve(hit.data);
  if (pending.has(link)) {
    log("rvp: [" + kind + "] already being resolved, waiting for the result:", link);
    return pending.get(link);
  }

  const t0 = Date.now();
  const gen = generation;
  const tag = "rvp: [" + kind + "]";
  log(tag, "START looking for video for:", link);
  const site = SITES.find((s) => s.kind === kind);
  const run = (n) => {
    log(tag, "attempt " + n);
    return site.resolve(link);
  };
  const p = run(1)
    .catch((e) => {
      if (e?.permanent) throw e;
      log(tag, "attempt 1 failed:", e?.message ?? e, "-> retrying in 0.8 s");
      return new Promise((res) => setTimeout(res, 800)).then(() => run(2));
    })
    .then(async (d) => {
      // verify dimensions from the video header: always (alwaysProbe) or only when missing
      if (!d.image && (site.alwaysProbe || !(d.w && d.h))) {
        const pr = await probeDims(d.url);
        log(tag, "dimensions from video header:", pr ? pr.w + "x" + pr.h : "unknown (keeping " + d.w + "x" + d.h + ")");
        if (pr) d = { ...d, w: pr.w, h: pr.h };
      }
      log(tag, "FOUND in " + (Date.now() - t0) + " ms, dimensions " + d.w + "x" + d.h + (d.note ? ", note: " + d.note : ""));
      log(tag, "VIDEO URL:", d.url);
      log(tag, "THUMBNAIL:", d.thumb ?? "none");
      if (gen === generation) {
        cache.set(link, { exp: expFor(d.url, site.ttl), data: d });
        persistSoon();
      }
      return d;
    })
    .catch((e) => {
      log(tag, "NOT FOUND after " + (Date.now() - t0) + " ms, reason:", e?.message ?? e, "| link:", link);
      if (gen === generation) cache.set(link, { exp: Date.now() + (e?.permanent ? TTL : NEG_TTL), data: null });
      return null;
    })
    .finally(() => { if (gen === generation) pending.delete(link); });
  pending.set(link, p);
  return p;
}
