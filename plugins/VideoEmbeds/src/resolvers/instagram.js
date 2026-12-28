// instagram.js – Instagram resolver
import { log, UA_DESKTOP, HDRS, jsonAfter, shortcodeToId, permanent } from "../helpers.js";

const IG_RE = /https?:\/\/(?:www\.)?instagram\.com\/(?:[^\s\/?#]+\/)?(?:p|reels?|tv)\/[\w-]+[^\s<>"]*|https?:\/\/(?:www\.)?instagram\.com\/share\/[^\s<>"]+/i;

// ---- Instagram
const isLoginRedirect = (u) => {
  try { const p = new URL(u).pathname; return p.startsWith("/accounts/login") || p === "/"; }
  catch { return false; }
};

// Finds the media object with the given shortcode in <script ... data-sjs> JSON blocks
function findIGMedia(html, code) {
  const codes = new Set([code]);
  if (code.length > 28) codes.add(code.slice(0, -28));
  const re = /<script[^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    const txt = m[1];
    if (![...codes].some((c) => txt.includes(c))) continue;
    let json;
    try { json = JSON.parse(txt); } catch { continue; }
    const stack = [json];
    let n = 0;
    while (stack.length && n++ < 300000) {
      const o = stack.pop();
      if (!o || typeof o !== "object") continue;
      if (!Array.isArray(o) && codes.has(o.code) &&
          ("video_versions" in o || "image_versions2" in o || "media_type" in o || "carousel_media" in o)) return o;
      for (const k in o) { const v = o[k]; if (v && typeof v === "object") stack.push(v); }
    }
  }
  return null;
}

// returns the object with video_versions (directly or the first video in a carousel), otherwise null
function igVideoOf(media) {
  if (Array.isArray(media.video_versions) && media.video_versions.length) return media;
  const slide = (media.carousel_media ?? []).find((c) => Array.isArray(c?.video_versions) && c.video_versions.length);
  return slide ?? null;
}

// Thumbnail URL of an Instagram media object (largest still image)
const ogImage = (html) => {
  const m = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i) ||
            html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/i);
  return m ? m[1].replace(/&amp;/g, "&") : null;
};
const igThumb = (o) => o?.image_versions2?.candidates?.[0]?.url || o?.display_url || o?.thumbnail_src || null;

async function resolveIG(url) {
  let u = url;
  if (/instagram\.com\/share\//.test(u)) {           // share links redirect to the real post
    const r = await fetch(u, { headers: HDRS });
    u = r.url || u;
    log("rvp: IG share link redirected to:", u);
  }
  if (/\/reels?\/audio\//.test(u)) throw permanent("IG: audio page");
  const code = u.match(/instagram\.com\/(?:[^\/?#]+\/)?(?:p|tv|reels?)\/([^\/?#&]+)/)?.[1];
  if (!code) throw permanent("IG: invalid link");
  log("rvp: IG shortcode=" + code + ", type=" + (/\/(?:reels?|tv)\//.test(u) ? "reel/tv (always video)" : "post"));

  const fromVersions = (vs, fallback, thumb) => {
    if (!Array.isArray(vs)) return null;
    const best = vs.filter((v) => v?.url).sort((a, b) => (b.height || 0) - (a.height || 0))[0];
    if (!best) return null;
    log("rvp: IG thumbnail:", thumb || "none");
    return { url: best.url, w: best.width || fallback?.w || 0, h: best.height || fallback?.h || 0, thumb: thumb || null };
  };

  // 1) main post page: find exactly the media with this shortcode (not "related" videos on the page)
  let notVideo = false;
  let ogFallback = null;   // og:image of the page (square crop) - only used if nothing better is found
  try {
    const r = await fetch(`https://www.instagram.com/p/${code}`, { headers: HDRS });
    log("rvp: IG 1) post page: status=" + r.status + ", final URL=" + r.url + ", login redirect=" + isLoginRedirect(r.url));
    if (!isLoginRedirect(r.url)) {
      const html = await r.text();
      const media = findIGMedia(html, code);
      log("rvp: IG 1) media object with this shortcode: " + (media ? "found" : "NOT FOUND") + ", size=" + html.length + " B");
      if (!media) ogFallback = ogImage(html);
      if (media) {
        const v = igVideoOf(media);
        if (v) {
          const hit = fromVersions(v.video_versions, { w: v.original_width, h: v.original_height }, igThumb(v) || igThumb(media) || ogImage(html));
          if (hit) return hit;
        } else {
          // the post is an image -> return it as an image result (index.js shows it as an image embed)
          const img = igThumb(media) || (media.carousel_media ?? []).map(igThumb).find(Boolean) || ogImage(html);
          if (img) {
            const w = media.original_width || media.carousel_media?.[0]?.original_width || 0;
            const h = media.original_height || media.carousel_media?.[0]?.original_height || 0;
            log("rvp: IG post is an image:", img, w + "x" + h);
            return { url: img, w, h, thumb: img, image: true };
          }
          notVideo = true;
        }
      } else if (/\/(?:reels?|tv)\//.test(u)) {
        // structure not found, but reel/tv is always a video
        const od = html.match(/"original_width":(\d+),"original_height":(\d+)/);
        const hit = fromVersions(jsonAfter(html, "video_versions"), od && { w: +od[1], h: +od[2] }, jsonAfter(html, "image_versions2")?.candidates?.[0]?.url || ogImage(html));
        if (hit) return hit;
      }
    }
  } catch (e) { log("IG page failed", e); }
  if (notVideo) throw permanent("IG: post is not a video");

  // 2) embed page (yt-dlp no longer uses it; may or may not work)
  for (const path of ["embed/captioned/", "embed/"]) {
    try {
      const html = await (await fetch(`https://www.instagram.com/p/${code}/${path}`, { headers: HDRS })).text();
      log("rvp: IG 2) embed " + path + " (" + html.length + " B)");
      const m = html.match(/video_url\\*":\\*"(https:[^"]*)"/);
      if (!m) continue;
      const v = m[1].replace(/\\+$/, "").replace(/\\+u0026/g, "&").replace(/\\+\//g, "/");
      const dm =
        html.match(/dimensions\\*":\{\\*"height\\*":(\d+),\\*"width\\*":(\d+)/) ||
        html.match(/dimensions\\*":\{\\*"width\\*":(\d+),\\*"height\\*":(\d+)/);
      let w = 0, h = 0;
      if (dm) {
        const [a, b] = [+dm[1], +dm[2]];
        const heightFirst = /dimensions\\*":\{\\*"height/.test(dm[0]);
        h = heightFirst ? a : b;
        w = heightFirst ? b : a;
      }
      const tm = html.match(/(?:display_url|thumbnail_src)\\*":\\*"(https:[^"]*)"/);
      const thumb = tm ? tm[1].replace(/\\+$/, "").replace(/\\+u0026/g, "&").replace(/\\+\//g, "/") : null;
      return { url: v, w, h, thumb: thumb || ogImage(html) };
    } catch (e) { log("IG embed failed", e); }
  }

  if (ogFallback && !/\/(?:reels?|tv)\//.test(u)) {
    log("rvp: IG no video found -> using og:image as an image:", ogFallback);
    return { url: ogFallback, w: 0, h: 0, thumb: ogFallback, image: true, note: "og:image fallback" };
  }

  // 3) web API (yt-dlp uses it only when logged in – without a sessionid it returns a login page)
  const r = await fetch(`https://www.instagram.com/api/v1/media/${shortcodeToId(code)}/info/`, {
    headers: {
      "User-Agent": UA_DESKTOP,
      "X-IG-App-ID": "936619743392459",
      "X-ASBD-ID": "359341",
      "X-IG-WWW-Claim": "0",
      Origin: "https://www.instagram.com",
      Accept: "*/*",
    },
  });
  log("rvp: IG 3) web API: status=" + r.status);
  if (!r.ok) throw new Error("IG: login required (" + r.status + ")");
  const item = (await r.json()).items?.[0];
  const hit = fromVersions(item?.video_versions, item && { w: item.original_width, h: item.original_height }, igThumb(item));
  if (!hit) throw new Error("IG: no video");
  return hit;
}

export default { kind: "ig", re: IG_RE, resolve: resolveIG, alwaysProbe: true }   // dimensions are always verified from the video;
