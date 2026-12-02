// Proxies odds requests so your key stays secret on the server.
// Set ONE of these in Netlify (Site configuration > Environment variables):
//   UNABATED_API_KEY  to use Unabated
//   ODDS_API_KEY      to use The Odds API
// If both are set, Unabated is used. Set ODDS_PROVIDER=theoddsapi to force The Odds API.
import { handleUnabated } from "./lib/unabated.mjs";

const cache = new Map();
const TTL_MS = 120000; // reuse identical responses for 2 minutes to save credits
const ALLOWED = /^\/sports(\/[a-z0-9_]+\/(events|odds)|\/[a-z0-9_]+\/events\/[a-z0-9]+\/odds)?$/;

export default async (req) => {
  const url = new URL(req.url);
  const path = url.searchParams.get("path") || "";
  const json = (body, status, extra = {}) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });

  // A visitor can send their own Unabated key from the Settings box; otherwise the server's key is used.
  const visitorKey = (req.headers.get("x-unabated-key") || "").trim();
  const unabatedKey = visitorKey || (process.env.ODDS_PROVIDER !== "theoddsapi" ? process.env.UNABATED_API_KEY : "");
  if (unabatedKey) {
    if (path !== "/debug" && !ALLOWED.test(path)) return json({ message: "Unsupported path." }, 400);
    const params = Object.fromEntries([...url.searchParams].filter(([k]) => k !== "path" && k !== "apiKey"));
    const r = await handleUnabated(path, params, unabatedKey);
    return json(r.body, r.status, r.status === 200 ? { "cache-control": "public, max-age=15", ...r.headers } : r.headers);
  }

  if (!process.env.ODDS_API_KEY) return json({ message: "Set UNABATED_API_KEY or ODDS_API_KEY on the server." }, 500);
  if (!ALLOWED.test(path)) return json({ message: "Unsupported path." }, 400);

  const upstream = new URL("https://api.the-odds-api.com/v4" + path);
  for (const [k, v] of url.searchParams) if (k !== "path" && k !== "apiKey") upstream.searchParams.set(k, v);
  const cacheKey = upstream.toString();
  upstream.searchParams.set("apiKey", process.env.ODDS_API_KEY);

  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.t < TTL_MS) return json(hit.body, 200, { "x-cache": "hit", "x-odds-provider": "theoddsapi", ...(hit.rem ? { "x-requests-remaining": hit.rem } : {}) });

  const r = await fetch(upstream);
  const body = await r.text();
  const rem = r.headers.get("x-requests-remaining");
  if (r.ok) cache.set(cacheKey, { t: Date.now(), body, rem });
  return json(body, r.status, { "cache-control": "public, max-age=60", "x-odds-provider": "theoddsapi", ...(rem ? { "x-requests-remaining": rem } : {}) });
};

export const config = { path: "/api/odds" };
