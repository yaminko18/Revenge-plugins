// twitter.js – X/Twitter resolver
import { log, UA_DESKTOP, permanent } from "../helpers.js";

const TW_RE = /https?:\/\/(?:(?:www|m(?:obile)?)\.)?(?:twitter|x)\.com\/(?:(?:i\/web|[^\/\s<>"?#]+)\/status|statuses)\/\d+(?:\/(?:video|photo)\/\d+)?[^\s<>"]*/i;

// ---- X / Twitter (port yt-dlp twitter.py: GraphQL TweetResultByRestId + syndication fallback)
const TW_AUTH = "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
const TW_GQL = "https://x.com/i/api/graphql/2ICDjqPd81tulZcYrtpTuQ/TweetResultByRestId";

const twParse = (u) => {
  const m = u.match(/(?:(?:i\/web|[^\/\s?#]+)\/status|statuses)\/(\d+)(?:\/(?:video|photo)\/(\d+))?/);
  return m ? { id: m[1], index: m[2] ? +m[2] : 0 } : null;
};

let twGuest = null; // { token, exp }
async function twGuestToken(force) {
  if (!force && twGuest && Date.now() < twGuest.exp) return twGuest.token;
  const r = await fetch("https://api.x.com/1.1/guest/activate.json", {
    method: "POST",
    headers: { "User-Agent": UA_DESKTOP, Authorization: "Bearer " + TW_AUTH },
  });
  const j = await r.json().catch(() => null);
  if (!j?.guest_token) throw new Error("X: guest token failed (" + r.status + ")");
  twGuest = { token: j.guest_token, exp: Date.now() + 30 * 60 * 1000 };
  return j.guest_token;
}

// GraphQL response -> "legacy" status (like _graphql_to_legacy in yt-dlp)
function twGraphqlToStatus(data) {
  let res = data?.tweetResult?.result ?? {};
  const fatal = (msg) => Object.assign(permanent(msg), { fatal: true });
  if (res.tombstone) {
    const cause = String(res.tombstone?.text?.text ?? "").replace(/\. Learn more$/, "");
    throw fatal("X: " + (cause || "tweet unavailable"));
  }
  if (res.__typename === "TweetUnavailable") {
    const reason = res.reason;
    if (reason === "NsfwLoggedOut" || reason === "NsfwViewerHasNoStatedAge") throw fatal("X: NSFW tweet requires login");
    if (reason === "Protected") throw fatal("X: protected tweet");
    throw fatal("X: " + (reason || "tweet unavailable"));
  }
  if (res.__typename === "TweetWithVisibilityResults") res = res.tweet ?? {};
  const st = { ...(res.legacy ?? {}) };
  const q = res.quoted_status_result?.result;
  st.quoted_status = q?.legacy ?? q?.tweet?.legacy;
  st.retweeted_status = res.legacy?.retweeted_status_result?.result?.legacy;
  return st;
}

async function twGraphql(id) {
  const q = {
    variables: { tweetId: id, withCommunity: false, includePromotedContent: false, withVoice: false },
    features: {
      creator_subscriptions_tweet_preview_api_enabled: true,
      tweetypie_unmention_optimization_enabled: true,
      responsive_web_edit_tweet_api_enabled: true,
      graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true,
      longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: false,
      tweet_awards_web_tipping_enabled: false,
      freedom_of_speech_not_reach_fetch_enabled: true,
      standardized_nudges_misinfo: true,
      tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
      longform_notetweets_rich_text_read_enabled: true,
      longform_notetweets_inline_media_enabled: true,
      responsive_web_graphql_exclude_directive_enabled: true,
      verified_phone_label_enabled: false,
      responsive_web_media_download_video_enabled: false,
      responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
      responsive_web_graphql_timeline_navigation_enabled: true,
      responsive_web_enhance_cards_enabled: false,
    },
    fieldToggles: { withArticleRichContentState: false },
  };
  const qs = Object.keys(q).map((k) => k + "=" + encodeURIComponent(JSON.stringify(q[k]))).join("&");
  let lastErr = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await twGuestToken(attempt > 0);
    const r = await fetch(TW_GQL + "?" + qs, {
      headers: {
        "User-Agent": UA_DESKTOP,
        Authorization: "Bearer " + TW_AUTH,
        "x-guest-token": token,
        "x-twitter-client-language": "en",
      },
    });
    if (r.status === 429) throw new Error("X: rate limit");
    const j = await r.json().catch(() => null);
    const errs = [...new Set((j?.errors ?? []).map((e) => e?.message).filter(Boolean))]
      .filter((m) => String(m).toLowerCase() !== "dependency: unspecified");
    if ((r.status === 401 || r.status === 403) && attempt === 0) { lastErr = "HTTP " + r.status; continue; } // stale guest token
    if (errs.length) throw new Error("X API: " + errs.join(", "));
    if (!j?.data) throw new Error("X: empty response (" + r.status + ")");
    return twGraphqlToStatus(j.data);
  }
  throw new Error("X: " + lastErr);
}

// Fallback: syndication endpoint (less data, but no token needed)
async function twSyndication(id) {
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
  const r = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${token}`, {
    headers: { "User-Agent": "Googlebot" },
  });
  if (!r.ok) throw new Error("X syndication: " + r.status);
  const st = await r.json().catch(() => null);
  if (!st || (!st.mediaDetails && !st.quoted_tweet)) throw new Error("X syndication: empty response");
  return { extended_entities: { media: [...(st.mediaDetails ?? []), ...(st.quoted_tweet?.mediaDetails ?? [])] } };
}

function twPick(status, index) {
  const st = status.retweeted_status ?? status;
  const media = [...(st.extended_entities?.media ?? []), ...(st.quoted_status?.extended_entities?.media ?? [])];
  let m;
  if (index) {
    m = media[index - 1];
    if (!m) throw new Error("X: video #" + index + " is not available");
    if (m.type === "photo") throw permanent("X: media #" + index + " is not a video");
  } else {
    m = media.find((x) => x?.type !== "photo");
  }
  if (!m) throw permanent("X: tweet contains no video");

  const vs = (m.video_info?.variants ?? []).filter((v) => v?.url);
  const mp4 = vs
    .filter((v) => v.content_type === "video/mp4" || /\.mp4(\?|$)/.test(v.url))
    .sort((a, b) => (b.bitrate ?? b.bit_rate ?? 0) - (a.bitrate ?? a.bit_rate ?? 0))[0];
  const hls = vs.find((v) => /\.m3u8/.test(v.url));
  const best = mp4 || hls;
  if (!best) throw permanent("X: no video formats");

  let w = 0, h = 0;
  const dm = best.url.match(/\/(\d+)x(\d+)\//);
  if (dm) { w = +dm[1]; h = +dm[2]; }
  else {
    const oi = m.original_info;
    const lg = m.sizes?.large;
    w = +(oi?.width ?? lg?.w ?? 0) || 0;
    h = +(oi?.height ?? lg?.h ?? 0) || 0;
  }
  const thumb = m.media_url_https || m.media_url || null;
  return mp4 ? { url: best.url, w, h, thumb } : { url: best.url, w, h, thumb, note: "X: HLS only" };
}

async function resolveTW(url) {
  const p = twParse(url);
  if (!p) throw permanent("X: invalid link");
  let status, partial = false;   // partial: data from the fallback, may be incomplete
  log("rvp: X tweet ID=" + p.id + (p.index ? ", video #" + p.index : "") + " -> GraphQL");
  try {
    status = await twGraphql(p.id);
    log("rvp: X GraphQL OK");
  } catch (e) {
    log("X graphql failed", e?.message ?? e);
    if (e?.fatal) throw e;
    log("rvp: X -> trying syndication");
    try { status = await twSyndication(p.id); partial = true; log("rvp: X syndication OK"); }
    catch (e2) { log("X syndication failed", e2?.message ?? e2); throw e; }
  }
  try { return twPick(status, p.index); }
  catch (e) {
    if (partial) e.permanent = false;   // don't remember a failure based on incomplete data for long
    throw e;
  }
}

export default { kind: "tw", re: TW_RE, resolve: resolveTW, ttl: 6 * 60 * 60 * 1000 }   // X URLs are stable;
