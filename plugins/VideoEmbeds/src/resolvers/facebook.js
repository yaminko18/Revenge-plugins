// facebook.js – Facebook resolver
import { log, UA_DESKTOP, HDRS, unesc, jsonAll, permanent } from "../helpers.js";

const FB_RE = /https?:\/\/(?:[\w-]+\.)?(?:facebook\.com\/(?:reel\/\d+|watch[^\s<>"]*|video\.php[^\s<>"]*|share\/(?:v|r)\/[\w-]+|[^\s\/]+\/videos\/[^\s<>"]+)|fb\.watch\/[\w-]+)[^\s<>"]*/i;

// FB: no cookies (yt-dlp doesn't send them; cookies from earlier requests can change what FB returns)
// Same request headers as yt-dlp sends (std_headers: Accept, Accept-Language, Sec-Fetch-Mode)
const FB_HDRS = {
  "User-Agent": UA_DESKTOP,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-us,en;q=0.5",
  "Sec-Fetch-Mode": "navigate",
};
const FB_FETCH = { headers: FB_HDRS, credentials: "omit" };          // yt-dlp style
const FB_FETCH_BROWSER = { headers: HDRS, credentials: "omit" };   // the headers used before (video was found with these)
const LOGIN_RE = /id="login_form"|id="loginbutton"|You must log in to continue/;

// Dimensions closest to the given position in the text (so we don't pick up another object's dimensions)
function nearDims(text, idx) {
  if (idx < 0) return null;
  const from = Math.max(0, idx - 4000);
  const win = text.slice(from, idx + 4000);
  const pass = (patterns) => {
    let best = null;
    for (const [re, wi, hi] of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(win))) {
        const w = +m[wi], h = +m[hi];
        if (w < 100 || h < 100) continue;
        const dist = Math.abs(from + m.index - idx);
        if (!best || dist < best.dist) best = { w, h, dist };
      }
    }
    return best;
  };
  return (
    pass([
      [/"original_width":(\d+),"original_height":(\d+)/g, 1, 2],
      [/"original_height":(\d+),"original_width":(\d+)/g, 2, 1],
    ]) ||
    pass([
      [/"width":(\d+),"height":(\d+)/g, 1, 2],
      [/"height":(\d+),"width":(\d+)/g, 2, 1],
    ])
  );
}

// ---- Facebook
const fbId = (u) =>
  u.match(/facebook\.com\/reel\/(\d+)/)?.[1] ||
  u.match(/[?&]v=(\d+)/)?.[1] ||
  u.match(/\/videos\/(?:[^\/?#]+\/)?(\d+)/)?.[1] ||
  null;

// Share link (share/r/XYZ, share/v/XYZ) -> numeric video ID from the page (og:url / canonical points to /reel/<ID>)
function fbIdFromShare(html) {
  const pats = [
    /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i,
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i,
    /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i,
  ];
  for (const re of pats) {
    const m = html.match(re);
    const id = m && fbId(m[1]);
    if (id) return id;
  }
  return null;
}

// yt-dlp: reel -> watch/?v=ID&_rdr, m.facebook.com -> www.facebook.com
function normFB(url) {
  const id = url.match(/facebook\.com\/reel\/(\d+)/)?.[1];
  if (id) return `https://www.facebook.com/watch/?v=${id}&_rdr`;
  return url.replace("://m.facebook.com/", "://www.facebook.com/");
}

// positions where the video ID ("123456...") occurs in the page – used to pick the right video
function anchorsFor(html, id) {
  const out = [];
  if (!id) return out;
  const needle = '"' + id + '"';
  let i = -1;
  while ((i = html.indexOf(needle, i + 1)) >= 0) out.push(i);
  return out;
}
const distTo = (anchors, idx) => anchors.reduce((m, a) => Math.min(m, Math.abs(a - idx)), Infinity);

// DASH manifest (XML text) -> the video representation with the highest bandwidth (video only, no audio)
function dashBestFromXml(xml) {
  const decode = (x) => x.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
  let best = null;
  const sets = xml.match(/<AdaptationSet[\s\S]*?<\/AdaptationSet>/g) || [];
  for (const set of sets) {
    const head = set.match(/<AdaptationSet([^>]*)>/)?.[1] ?? "";
    const reps = set.match(/<Representation[\s\S]*?<\/Representation>/g) || [];
    for (const rep of reps) {
      const attrs = rep.match(/<Representation([^>]*)>/)?.[1] ?? "";
      const isVideo = /contentType="video"/.test(head) || /mimeType="video\//.test(head + attrs);
      const base = rep.match(/<BaseURL>([^<]+)<\/BaseURL>/)?.[1];
      if (!isVideo || !base) continue;
      const cand = {
        url: decode(base),
        bw: +(attrs.match(/bandwidth="(\d+)"/)?.[1] ?? 0),
        w: +(attrs.match(/\swidth="(\d+)"/)?.[1] ?? 0),
        h: +(attrs.match(/\sheight="(\d+)"/)?.[1] ?? 0),
      };
      if (!best || cand.bw > best.bw) best = cand;
    }
  }
  return best;
}

// Manifest strings in FB data are sometimes URL-encoded (yt-dlp: unquote_plus)
function fbManifestText(s) {
  if (/^\s*</.test(s)) return s;
  try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return s; }
}

// Old-style fallback: all manifests found in the page text, the one nearest to the video ID wins
function dashVideoOnly(html, anchors = []) {
  const re = /"(?:manifest_xml|dash_manifest)":"((?:[^"\\]|\\.)*)"/g;
  const found = [];
  let m;
  while ((m = re.exec(html))) {
    let xml;
    try { xml = JSON.parse('"' + m[1] + '"'); } catch { continue; }
    const best = dashBestFromXml(fbManifestText(xml));
    if (best) found.push({ ...best, idx: m.index });
  }
  if (!found.length) return null;
  const pick = anchors.length
    ? found.reduce((p, c) => (distTo(anchors, c.idx) < distTo(anchors, p.idx) ? c : p))
    : found[0];
  return { url: pick.url, w: pick.w, h: pick.h };
}

// ------------------------------------------------------------ yt-dlp style: JSON in <script data-sjs> blocks
// yt-dlp: re.findall(r'data-sjs>({.*?...})</script>') + json.loads, then looks for the Video object with the video ID.
const FB_SJS_FILTER = /"(?:dash_manifest|playable_url|browser_native_|progressive_urls|videoDeliveryResponseFragment|videoDeliveryLegacyFields|thumbnailImage|preferred_thumbnail)/;
function fbSjsBlocks(html) {
  const out = [];
  const re = /data-sjs[^>]*>(\{[\s\S]*?\})<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    if (!FB_SJS_FILTER.test(m[1])) continue;
    try { out.push(JSON.parse(m[1])); } catch {}
  }
  return out;
}

// Keys that hold a playable URL or manifest directly in a video object
const FB_FMT_KEYS = ["playable_url", "playable_url_quality_hd", "browser_native_hd_url", "browser_native_sd_url",
  "dash_manifest", "dash_manifest_xml_string", "manifest_xml"];
const fbHasFormats = (o) =>
  !!(o.videoDeliveryResponseFragment?.videoDeliveryResponseResult || o.videoDeliveryLegacyFields ||
     FB_FMT_KEYS.some((k) => typeof o[k] === "string" && o[k]));
const fbThumbOf = (o) => {
  const u = o?.thumbnailImage?.uri || o?.preferred_thumbnail?.image?.uri;
  return typeof u === "string" && u ? u : null;
};

// Collects every object that carries video formats; each gets the video ID (its own id/videoId, or the nearest ancestor's)
function fbCollectVideos(node, inheritedId, out, depth) {
  if (!node || typeof node !== "object" || depth > 60) return;
  let id = inheritedId;
  if (!Array.isArray(node)) {
    const own = node.videoId ?? node.id;
    if (own != null && /^\d+$/.test(String(own))) id = String(own);
    if (fbHasFormats(node)) out.push({ v: node, id });
  }
  for (const k in node) fbCollectVideos(node[k], id, out, depth + 1);
}

// Formats of one video object (same keys as yt-dlp's parse_graphql_video). Progressive files carry audio; DASH here is video only.
function fbFormatsOf(v) {
  const prog = []; // { url, rank }  (lower rank = better quality, indexes into FB_SRC)
  const add = (u, rank) => { if (typeof u === "string" && /^https?:/.test(u)) prog.push({ url: u, rank }); };
  const legacy = v.videoDeliveryLegacyFields || v;
  const res = v.videoDeliveryResponseFragment?.videoDeliveryResponseResult;
  for (const p of res?.progressive_urls ?? []) {
    add(p?.progressive_url, String(p?.metadata?.quality).toUpperCase() === "HD" ? 0 : 3);
  }
  add(legacy.browser_native_hd_url, 1);
  add(legacy.playable_url_quality_hd, 2);
  add(legacy.browser_native_sd_url, 4);
  add(legacy.playable_url, 5);
  const xmls = [];
  for (const k of ["dash_manifest", "dash_manifest_xml_string", "manifest_xml"]) {
    if (typeof legacy[k] === "string" && legacy[k]) xmls.push(legacy[k]);
  }
  for (const m of res?.dash_manifests ?? []) if (typeof m?.manifest_xml === "string") xmls.push(m.manifest_xml);
  return { prog, xmls };
}

const FB_SRC = ["progressive HD", "browser_native_hd_url", "playable_url_quality_hd", "progressive SD",
  "browser_native_sd_url", "playable_url", "hd_src", "sd_src"];

// ============================================================ Port of yt-dlp facebook.py (the "relay" data path)
// yt-dlp does NOT look for the video by its ID. It takes the first prefetched relay `data` dict of the page, reads the
// video(s) from it (video / nodes / mediaset / event) and builds the formats from the keys of that one video object.
const isDict = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const kidsOf = (x) => (Array.isArray(x) ? x : isDict(x) ? Object.values(x) : []);   // traverse_obj `...`
const nonEmpty = (x) => x != null && !(isDict(x) && !Object.keys(x).length);          // {} and None are "no value"
const firstOf = (obj, ...keys) => { for (const k of keys) { const v = obj?.[k]; if (nonEmpty(v)) return v; } return undefined; };
const asList = (x) => (Array.isArray(x) ? x : x == null ? [] : [x]);                  // yt-dlp variadic()
const isMpdUrl = (u) => /\.mpd(?:[?#]|$)/i.test(String(u));                            // determine_ext(url) == "mpd"
const httpUrl = (u) => (typeof u === "string" && /^https?:\/\//i.test(u) ? u : null);   // url_or_none

// yt-dlp: re.findall(r'data-sjs>({.*?"(?:dash_manifest|playable_url(?:_quality_hd)?).*?})</script>')
const FB_RELAY_FILTER = /"(?:dash_manifest|playable_url(?:_quality_hd)?)/;
const FB_RELAY_TARGETS = ["video", "event", "nodes", "node", "mediaset"];

// lambda _, v: any(key.startswith('RelayPrefetchedStreamCache') for key in v)
function fbIsRelayEntry(v) {
  if (Array.isArray(v)) {
    for (const el of v) {
      if (typeof el !== "string") return false;   // (a non-string raises in yt-dlp -> no match)
      if (el.startsWith("RelayPrefetchedStreamCache")) return true;
    }
    return false;
  }
  return isDict(v) && Object.keys(v).some((k) => k.startsWith("RelayPrefetchedStreamCache"));
}

// traverse_obj(blob, 'require', (None, (..., ..., ..., '__bbox', 'require')), <relay entry>, ..., ..., '__bbox', 'result', <data with a target key>)
function fbDataFromBlob(blob) {
  const req = blob?.require;
  if (!Array.isArray(req)) return null;
  const branches = [req];
  for (const x1 of kidsOf(req)) for (const x2 of kidsOf(x1)) for (const x3 of kidsOf(x2)) {
    const r = x3?.__bbox?.require;
    if (Array.isArray(r)) branches.push(r);
  }
  for (const branch of branches) {
    for (const entry of branch) {
      if (!fbIsRelayEntry(entry)) continue;
      for (const e1 of kidsOf(entry)) for (const e2 of kidsOf(e1)) {
        const result = e2?.__bbox?.result;
        if (!isDict(result)) continue;
        for (const [k, v] of Object.entries(result)) {
          if (k === "data" && isDict(v) && FB_RELAY_TARGETS.some((t) => t in v)) return v;
        }
      }
    }
  }
  return null;
}

// The FIRST such data dict in the page (yt-dlp: get_all=False)
function fbRelayPrefetched(html) {
  const re = /data-sjs[^>]*>(\{[\s\S]*?\})<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    if (!FB_RELAY_FILTER.test(m[1])) continue;
    let blob;
    try { blob = JSON.parse(m[1]); } catch { continue; }   // fatal=False -> skipped
    const data = fbDataFromBlob(blob);
    if (data) return data;
  }
  return null;
}

const FB_LEGACY_KEYS = [["playable_url", "sd"], ["playable_url_quality_hd", "hd"], ["playable_url_dash", ""],
  ["browser_native_hd_url", "hd"], ["browser_native_sd_url", "sd"]];
const FB_MANIFEST_KEYS = ["dash_manifest", "playlist", "dash_manifest_xml_string", "manifest_xml"];
const fbManifestOf = (o) => FB_MANIFEST_KEYS.map((k) => o?.[k]).find((x) => typeof x === "string" && x);

// parse_graphql_video(video): the formats of ONE video object (reels: creation_story merged with playback_video)
function fbGraphqlVideo(video, videoId, entries) {
  if (!isDict(video)) return;
  const vId = String(video.videoId || video.id || videoId || "");
  const reel = video.creation_story?.short_form_video_context?.playback_video;
  if (isDict(reel) && Object.keys(reel).length) video = { ...video.creation_story, ...reel };

  const prog = [];   // progressive files (video + audio): { url, fid }
  const xmls = [];   // DASH manifests given as XML text
  const mpds = [];   // DASH manifests given as URLs (.mpd)

  // legacy formats
  const legacy = isDict(video.videoDeliveryLegacyFields) && Object.keys(video.videoDeliveryLegacyFields).length
    ? video.videoDeliveryLegacyFields : video;
  for (const [key, fid] of FB_LEGACY_KEYS) {
    const u = legacy[key];
    if (!u) continue;
    if (isMpdUrl(u)) mpds.push(u); else prog.push({ url: u, fid });
  }
  const legacyMan = fbManifestOf(legacy);
  if (legacyMan) xmls.push(legacyMan);

  // new videoDeliveryResponse formats
  const res = video.videoDeliveryResponseFragment?.videoDeliveryResponseResult;
  const mpdUrls = kidsOf(res?.dash_manifest_urls).map((m) => httpUrl(m?.manifest_url)).filter(Boolean);
  const manifests = kidsOf(res?.dash_manifests).filter((m) => m?.manifest_xml);
  for (const m of manifests) { const x = fbManifestOf(m); if (x) xmls.push(x); }
  if (!manifests.length) mpds.push(...mpdUrls);   // only when the manifests are not already provided
  for (const p of kidsOf(res?.progressive_urls)) {
    if (!p?.progressive_url) continue;
    const q = p?.metadata?.quality;
    prog.push({ url: p.progressive_url, fid: typeof q === "string" ? q.toLowerCase() : "" });
  }

  if (!prog.length && !xmls.length && !mpds.length) return;   // "do not append false positive entry w/o any formats"
  const thumb = video.thumbnailImage?.uri || video.preferred_thumbnail?.image?.uri || null;
  entries.push({ id: vId, prog, xmls, mpds, thumb });
}

// The video objects of a relay data dict, in yt-dlp's order: nodes/attachments, mediaset edges, event cover video / video
function fbEntriesFromData(data, videoId) {
  const entries = [];
  const parseAttachment = (att, key = "media") => {
    const media = att?.[key];
    if (isDict(media) && media.__typename === "Video") fbGraphqlVideo(media, videoId, entries);
  };

  const attachments = [];
  for (const node of asList(firstOf(data, "nodes", "node") ?? [])) {
    const story = node?.comet_sections?.content?.story;
    for (const st of [story, story?.attached_story]) {
      for (const att of kidsOf(st?.attachments)) {
        for (const r of [att?.styles, att?.style_type_renderer, att?.throwbackStyles?.attachment_target_renderer]) {
          const a = r?.attachment;
          if (isDict(a) && Object.keys(a).length) attachments.push(a);
        }
      }
    }
  }
  for (const attachment of attachments) {
    let ns = kidsOf(attachment.all_subattachments?.nodes).filter((n) => isDict(n) && Object.keys(n).length);
    if (!ns.length) {
      ns = kidsOf(attachment.target?.attachments).map((a) => a?.styles?.attachment).filter((n) => isDict(n) && Object.keys(n).length);
    }
    for (const n of ns) parseAttachment(n);
    parseAttachment(attachment);
  }

  for (const edge of asList(data.mediaset?.currMedia?.edges).filter(isDict)) parseAttachment(edge, "node");

  const video = [data.event?.cover_media_renderer?.cover_video, data.video].find((v) => isDict(v) && Object.keys(v).length);
  if (video) {
    const atts = [video.story?.attachments, video.creation_story?.attachments].find(Array.isArray) ?? [];
    for (const a of atts) parseAttachment(a);
    if (!entries.length) fbGraphqlVideo(video, videoId, entries);
  }
  return entries;
}

// DASH manifests given as a URL: download and parse (BaseURL made absolute)
async function fbFromMpds(mpds) {
  for (const u of mpds) {
    try {
      log("rvp: FB downloading DASH manifest:", u);
      const xml = await (await fetch(u, FB_FETCH)).text();
      const d = dashBestFromXml(xml);
      if (!d) { log("rvp: FB DASH manifest has no video representation (" + xml.length + " B)"); continue; }
      if (!/^https?:/i.test(d.url)) d.url = u.replace(/[?#].*$/, "").replace(/[^/]*$/, "") + d.url;
      return d;
    } catch (e) { log("rvp: FB DASH manifest failed:", e?.message ?? e); }
  }
  return null;
}

// One parsed entry -> { url, w, h, thumb, note? }. Files with audio first (hd before sd), then DASH (video only).
async function fbResultFromEntry(e, where) {
  const rank = (fid) => (fid === "hd" ? 0 : fid === "sd" ? 1 : 2);
  if (e.prog.length) {
    const best = e.prog.map((p, i) => ({ ...p, i })).sort((a, b) => rank(a.fid) - rank(b.fid) || a.i - b.i)[0];
    log("rvp: FB yt-dlp path [" + where + "]: progressive " + (best.fid || "?") + " (of " + e.prog.length + "), thumbnail=" + (e.thumb ? "yes" : "no"));
    return { url: best.url, w: 0, h: 0, thumb: e.thumb };
  }
  for (const x of e.xmls) {
    const d = dashBestFromXml(fbManifestText(x));
    if (d) {
      log("rvp: FB yt-dlp path [" + where + "]: DASH manifest only, thumbnail=" + (e.thumb ? "yes" : "no"));
      return { url: d.url, w: d.w, h: d.h, thumb: e.thumb, note: "FB: DASH only, video without audio" };
    }
  }
  if (e.mpds.length) {
    const d = await fbFromMpds(e.mpds);
    if (d) return { url: d.url, w: d.w, h: d.h, thumb: e.thumb, note: "FB: DASH only, video without audio" };
  }
  return null;
}

async function fbFromYtdlp(html, id, where) {
  const data = fbRelayPrefetched(html);
  if (!data) { log("rvp: FB yt-dlp path [" + where + "]: no relay data with " + FB_RELAY_TARGETS.join("/")); return null; }
  const entries = fbEntriesFromData(data, id);
  log("rvp: FB yt-dlp path [" + where + "]: data keys=" + JSON.stringify(Object.keys(data)) + ", video entries=" + entries.length +
    ", IDs=" + JSON.stringify(entries.map((x) => x.id).slice(0, 6)));
  if (!entries.length) return null;
  // yt-dlp returns a playlist for several entries; we need one: the entry with our ID, else the first
  const e = (entries.length > 1 && id && entries.find((x) => x.id === String(id))) || entries[0];
  return await fbResultFromEntry(e, where);
}

// Old-style data (yt-dlp: handleServerJS / s.handle and the tahoe response): jsmods "instances" -> VideoConfig -> videoData
function fbFromInstances(instances, id, where) {
  if (!Array.isArray(instances)) return null;
  const vds = [];
  for (const item of instances) {
    if (item?.[1]?.[0] === "VideoConfig") {
      const vi = item?.[2]?.[0];
      if (vi?.video_id) vds.push(vi);
    }
  }
  if (!vds.length) return null;
  const vi = (vds.length > 1 && id && vds.find((v) => String(v.video_id) === String(id))) || vds[0];
  const prog = [], xmls = [];
  for (const f0 of asList(vi.videoData)) {
    const f = isDict(f0) ? f0 : Array.isArray(f0) ? f0[0] : null;
    if (!isDict(f)) continue;
    for (const q of ["sd", "hd"]) for (const t of ["src", "src_no_ratelimit"]) {
      const s = f[q + "_" + t];
      if (s) prog.push({ url: s, fid: q });
    }
    const man = fbManifestOf(f);
    if (man) xmls.push(man);
  }
  log("rvp: FB VideoConfig [" + where + "]: files=" + prog.length + ", manifests=" + xmls.length);
  return prog.length || xmls.length ? { id: String(vi.video_id), prog, xmls, mpds: [], thumb: null } : null;
}
function fbFromServerJs(html, id, where) {
  for (const re of [/handleServerJS\((\{.+\})(?:\);|,")/, /\bs\.handle\((\{.+?\})\);/]) {
    const m = html.match(re);
    if (!m) continue;
    let j;
    try { j = JSON.parse(m[1]); } catch { continue; }
    const e = fbFromInstances(j?.instances, id, where);
    if (e) return e;
  }
  return null;
}
// The tahoe response: `for (;;);` + JSON with jsmods.instances
function fbFromTahoeText(text, id, where) {
  const m = text.match(/for\s*\(\s*;\s*;\s*\)\s*;([\s\S]+)/);
  let j;
  try { j = JSON.parse(m ? m[1] : text); } catch { return null; }
  return fbFromInstances(j?.jsmods?.instances, id, where);
}

// Fallback: the video and its thumbnail from the JSON object whose nearest id is this video ID
function fbFromRelay(html, id, where) {
  const found = [];
  for (const b of fbSjsBlocks(html)) fbCollectVideos(b, null, found, 0);
  const ids = [...new Set(found.map((c) => c.id))].slice(0, 6);
  if (!found.length) { log("rvp: FB JSON [" + where + "]: no video objects with formats"); return null; }
  const pool = id ? found.filter((c) => c.id === String(id)) : found;
  log("rvp: FB JSON [" + where + "]: video objects=" + found.length + ", with this ID=" + pool.length + ", IDs seen=" + JSON.stringify(ids));
  if (!pool.length) return null;

  let pick = null;
  for (const c of pool) {
    const f = fbFormatsOf(c.v);
    const cand = { c, f };
    if (f.prog.length) { pick = cand; break; }
    if (!pick && f.xmls.length) pick = cand;
  }
  if (!pick) return null;

  // a thumbnail from the chosen object, else from any other object with this ID
  const thumb = fbThumbOf(pick.c.v) || pool.map((c) => fbThumbOf(c.v)).find(Boolean) || null;
  if (pick.f.prog.length) {
    const best = pick.f.prog.slice().sort((a, b) => a.rank - b.rank)[0];
    log("rvp: FB JSON [" + where + "]: selected=" + FB_SRC[best.rank] + ", thumbnail=" + (thumb ? "yes" : "no"));
    return { url: best.url, w: 0, h: 0, thumb };
  }
  for (const x of pick.f.xmls) {
    const d = dashBestFromXml(fbManifestText(x));
    if (d) {
      log("rvp: FB JSON [" + where + "]: DASH only, thumbnail=" + (thumb ? "yes" : "no"));
      return { url: d.url, w: d.w, h: d.h, thumb, note: "FB: DASH only, video without audio" };
    }
  }
  return null;
}

// Thumbnail of the page: the Video object with this ID, else og:image / twitter:image (yt-dlp ignores URLs without .jpg/.png)
function walkThumb(o, id, depth) {
  if (!o || typeof o !== "object" || depth > 40) return null;
  if (!Array.isArray(o) && (String(o.id) === id || String(o.videoId) === id)) {
    const u = fbThumbOf(o);
    if (u) return u;
  }
  for (const k in o) {
    const r = walkThumb(o[k], id, depth + 1);
    if (r) return r;
  }
  return null;
}
function fbOgThumb(html) {
  const og =
    html.match(/<meta[^>]+(?:property|name)="(?:og|twitter):image(?::secure_url)?"[^>]+content="([^"]+)"/i) ||
    html.match(/<meta[^>]+content="([^"]+)"[^>]+(?:property|name)="(?:og|twitter):image"/i);
  return og && /\.(?:jpg|png)/.test(og[1]) ? og[1].replace(/&amp;/g, "&") : null;
}
// Last resort: thumbnail fields found in the page TEXT, only those close to a place where the video ID occurs
function fbThumbRegex(html, id) {
  const anchors = anchorsFor(html, id);
  if (!anchors.length) return null;
  const res = [
    /"preferred_thumbnail":\s*\{\s*"image":\s*\{[^{}]*?"uri":"([^"]+)"/g,
    /"thumbnailImage":\s*\{[^{}]*?"uri":"([^"]+)"/g,
    /"(?:thumbnail_image|previewImage|preview_image|poster_image|first_frame_thumbnail)":\s*\{[^{}]*?"uri":"([^"]+)"/g,
    /"(?:thumbnail_src|thumbnailUrl|thumbnail_url|video_preview_image_url|poster)":\s*"(https?:[^"]+)"/g,
  ];
  let best = null;
  for (const re of res) {
    let m;
    while ((m = re.exec(html))) {
      const d = distTo(anchors, m.index);
      if (d <= 30000 && (!best || d < best.d)) best = { u: unesc(m[1]), d };
    }
  }
  return best ? best.u : null;
}

// When no thumbnail was found: what does the page contain? (so the search can be fixed)
function fbThumbDiag(html, id) {
  try {
    const keys = new Map();
    const kr = /"([A-Za-z_]*(?:thumb|poster|preview)[A-Za-z_]*)":\s*(\{[^{}]{0,120}|"[^"]{0,100})/gi;
    let k;
    while ((k = kr.exec(html)) && keys.size < 12) if (!keys.has(k[1])) keys.set(k[1], k[2].slice(0, 90));
    const og = html.match(/<meta[^>]+(?:property|name)="(?:og|twitter):image"[^>]*>/i)?.[0];
    log("rvp: FB thumbnail diag: page=" + html.length + " B, data-sjs blocks=" + (html.match(/data-sjs/g) || []).length +
      ", ID anchors=" + anchorsFor(html, id).length + ", og:image tag=" + (og ? og.slice(0, 160) : "none"));
    log("rvp: FB thumbnail diag keys:", keys.size ? JSON.stringify([...keys]) : "none");
  } catch {}
}

function fbPageThumb(html, id) {
  try {
    if (id) {
      for (const b of fbSjsBlocks(html)) {
        const u = walkThumb(b, String(id), 0);
        if (u) return u;
      }
    }
  } catch (e) { log("rvp: FB page thumbnail failed:", e?.message ?? e); }
  return fbOgThumb(html) || fbThumbRegex(html, id);
}

// Old-style fallback: scan the page TEXT for known keys (used when the JSON objects don't have the video ID)
function parseFBText(html, id, where = "main page") {
  const cands = []; // { url, idx, rank }
  const addStr = (key, rank) => {
    const re = new RegExp('"' + key + '":"([^"]+)"', "g");
    let m;
    while ((m = re.exec(html))) cands.push({ url: unesc(m[1]), idx: m.index, rank });
  };
  for (const { idx, value } of jsonAll(html, "progressive_urls")) {
    if (!Array.isArray(value)) continue;
    for (const [q, rank] of [["HD", 0], ["SD", 3]]) {
      const u = value.find((p) => String(p?.metadata?.quality).toUpperCase() === q)?.progressive_url;
      if (u) cands.push({ url: u, idx, rank });
    }
  }
  addStr("browser_native_hd_url", 1);
  addStr("playable_url_quality_hd", 2);
  addStr("browser_native_sd_url", 4);
  addStr("playable_url", 5);
  addStr("hd_src_no_ratelimit", 6); addStr("hd_src", 6);
  addStr("sd_src_no_ratelimit", 7); addStr("sd_src", 7);

  const anchors = anchorsFor(html, id);
  if (cands.length) {
    let pick;
    if (anchors.length) {
      // closest match to the video ID, then the best quality around it (the same video)
      const nearest = cands.reduce((p, c) => (distTo(anchors, c.idx) < distTo(anchors, p.idx) ? c : p));
      pick = cands
        .filter((c) => Math.abs(c.idx - nearest.idx) <= 3000)
        .sort((x, y) => x.rank - y.rank || Math.abs(x.idx - nearest.idx) - Math.abs(y.idx - nearest.idx))[0];
    } else {
      pick = cands.slice().sort((x, y) => x.rank - y.rank || x.idx - y.idx)[0];
    }
    const d = nearDims(html, pick.idx);
    log("rvp: FB text [" + where + "]: candidates=" + cands.length + ", ID anchors=" + anchors.length +
      ", selected=" + FB_SRC[pick.rank] + ", " +
      (anchors.length ? "distance from ID=" + distTo(anchors, pick.idx) : "NO ID anchor -> taking the first match (risk of a different video)") +
      ", dimensions=" + (d ? d.w + "x" + d.h : "?"));
    return { url: pick.url, w: d?.w || 0, h: d?.h || 0 };
  }
  log("rvp: FB text [" + where + "]: no progressive candidates, trying DASH (ID anchors=" + anchors.length + ")");
  const dash = dashVideoOnly(html, anchors);
  return dash ? { ...dash, note: "FB: DASH only, video without audio" } : null;
}

// One page -> result. Order: 1) yt-dlp's relay data path, 2) old-style VideoConfig data (handleServerJS),
// 3) the ID-based JSON search, 4) the text scan. The thumbnail is completed from the page if missing.
async function parseFB(html, id, where, pageThumb) {
  let out = null;
  try { out = await fbFromYtdlp(html, id, where); } catch (e) { log("rvp: FB yt-dlp path failed:", e?.message ?? e); }
  if (!out) {
    try {
      const e = fbFromServerJs(html, id, where);
      if (e) out = await fbResultFromEntry(e, where);
    } catch (e) { log("rvp: FB handleServerJS path failed:", e?.message ?? e); }
  }
  if (!out) { try { out = fbFromRelay(html, id, where); } catch (e) { log("rvp: FB JSON failed:", e?.message ?? e); } }
  if (!out) out = parseFBText(html, id, where);
  if (!out) return null;
  if (!out.thumb) out.thumb = pageThumb || fbPageThumb(html, id) || null;
  return out;
}

// yt-dlp's second request when the first page has no video data: POST to the "tahoe" player endpoint with tokens from the page
async function fbTahoe(html, id) {
  const pick = (re, d) => html.match(re)?.[1] ?? d;
  const body = [
    ["__a", "1"],
    ["__pc", pick(/pkg_cohort["']\s*:\s*["'](.+?)["']/, "PHASED:DEFAULT")],
    ["__rev", pick(/client_revision["']\s*:\s*(\d+),/, "3944515")],
    ["fb_dtsg", pick(/"DTSGInitialData"\s*,\s*\[\]\s*,\s*\{\s*"token"\s*:\s*"([^"]+)"/, "")],
  ].map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&");
  const u = `https://www.facebook.com/video/tahoe/async/${id}/?chain=true&isvideo=true&payloadtype=primary`;
  log("rvp: FB tahoe request:", u);
  const r = await fetch(u, {
    method: "POST",
    headers: { ...FB_HDRS, "Content-Type": "application/x-www-form-urlencoded" },
    credentials: "omit",
    body,
  });
  return await r.text();
}

async function resolveFB(url) {
  const first = normFB(url);
  let html = "", final = first, id = null, loginWall = false, pageThumb = null, out = null;
  for (const [name, opts] of [["browser headers", FB_FETCH_BROWSER], ["yt-dlp headers", FB_FETCH]]) {
    log("rvp: FB fetching page (" + name + "):", first);
    const r = await fetch(first, opts);
    final = r.url || first;
    html = await r.text();
    id = fbId(final) || fbId(url);
    loginWall = LOGIN_RE.test(html);
    log("rvp: FB response: status=" + r.status + ", final URL=" + final + ", video ID=" + (id ?? "unknown") +
      ", size=" + html.length + " B, login wall=" + loginWall);
    pageThumb = fbPageThumb(html, id);
    log("rvp: FB page thumbnail:", pageThumb ?? "none");
    out = await parseFB(html, id, "main page, " + name, pageThumb);
    if (out || !id) break;   // without a video ID a second fetch would give the same page
  }
  // the thumbnail of the main page is also used when the video itself had to be taken from another request
  const done = (o) => {
    if (!o.thumb) o.thumb = pageThumb;
    if (!o.thumb) fbThumbDiag(html, id);
    log("rvp: FB thumbnail:", o.thumb ?? "none found");
    return o;
  };

  if (out) return done(out);

  // share link: get the numeric ID and process it as facebook.com/reel/<ID>/ (where a browser redirects too)
  if (!id) {
    const sid = fbIdFromShare(html);
    log("rvp: FB share link -> video ID:", sid ?? "none");
    if (sid) return await resolveFB(`https://www.facebook.com/reel/${sid}/`);
    // without a video ID it's an ordinary page/post – we don't look for a video there
    // share/v/ and share/r/ always point to a video, so there a missing ID is only a temporary failure
    if (!loginWall && !/\/share\/[vr]\//.test(link)) throw permanent("FB: link is not a video (page or post)");
  }

  if (id) {
    // normFB() turns /reel/<ID>/ into /watch/?v=<ID>, so the reel page itself (and the permalink) has to be fetched here
    const oembed = html.match(/oembed_video\?url=([^"&]+)/)?.[1];
    const pages = [`https://www.facebook.com/reel/${id}/`];
    try { if (oembed && decodeURIComponent(oembed).includes(id)) pages.push(decodeURIComponent(oembed)); } catch {}
    let ogOut = null;   // video from the og:video tag (usually SD): used only when nothing else finds one
    for (const u of pages) {
      try {
        const r = await fetch(u, FB_FETCH_BROWSER);
        const h = await r.text();
        log("rvp: FB reel page: status=" + r.status + ", url=" + u + ", final URL=" + (r.url || u) + ", size=" + h.length +
          " B, has hd_url=" + h.includes("browser_native_hd_url") + ", has sd_url=" + h.includes("browser_native_sd_url") +
          ", has delivery fields=" + h.includes("videoDeliveryLegacyFields") + ", has og:video=" + h.includes('og:video"'));
        const o = await parseFB(h, id, "reel page", pageThumb);
        if (o) return done(o);
        // no player data in the page: remember the video from the og:video meta tag, if it is a video file
        const og = h.match(/<meta[^>]+property="og:video(?::secure_url|:url)?"[^>]+content="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&");
        log("rvp: FB og:video:", og ?? "none", "| in page: mp4=" + h.includes(".mp4") + ", dash_manifest=" + h.includes("dash_manifest") + ", base_url=" + h.includes('"base_url"'));
        const ogSize = (k) => +(h.match(new RegExp('<meta[^>]+property="og:video:' + k + '"[^>]+content="(\\d+)"'))?.[1] ?? 0);
        if (og && /^https:\/\/[^?]+\.mp4(\?|$)/.test(og)) ogOut ??= { url: og, w: ogSize("width"), h: ogSize("height"), thumb: pageThumb };
      } catch (e) { log("rvp: FB reel page failed:", u, e?.message ?? e); }
    }

    // yt-dlp: no video data in the page -> second request to the tahoe endpoint
    try {
      const t = await fbTahoe(html, id);
      log("rvp: FB tahoe response:", t.length + " B");
      let o = null;
      try {
        const e = fbFromTahoeText(t, id, "tahoe");   // yt-dlp: for (;;); + JSON -> jsmods.instances -> VideoConfig
        if (e) o = await fbResultFromEntry(e, "tahoe");
      } catch (e) { log("rvp: FB tahoe instances failed:", e?.message ?? e); }
      if (!o) o = await parseFB(t, id, "tahoe", pageThumb);
      if (o) return done(o);
    } catch (e) { log("rvp: FB tahoe failed:", e?.message ?? e); }

    // other variants of the same page – FB sometimes doesn't provide data for one of them
    log("rvp: FB trying alternative URLs for ID " + id);
    const alts = [
      `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent("https://www.facebook.com/watch/?v=" + id)}&show_text=false`,
      `https://www.facebook.com/watch/?v=${id}`,
      `https://www.facebook.com/video.php?v=${id}`,
      `https://www.facebook.com/video/video.php?v=${id}`,
    ].filter((u) => u !== first);
    for (const u of alts) {
      try {
        const h = await (await fetch(u, FB_FETCH)).text();
        if (LOGIN_RE.test(h)) loginWall = true;
        log("rvp: FB alternative:", u, "(" + h.length + " B)");
        const o = await parseFB(h, id, "alternative", pageThumb);
        if (o) return done(o);
      } catch (e) { log("rvp: FB alternative failed:", u, e?.message ?? e); }
    }
    if (ogOut) { log("rvp: FB using og:video (no other source found)"); return done(ogOut); }
  }
  throw new Error(loginWall ? "FB: login required" : "FB: no progressive or DASH video");
}

export default { kind: "fb", re: FB_RE, resolve: resolveFB };
