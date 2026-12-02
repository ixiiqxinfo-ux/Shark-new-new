// Unabated adapter. Fetches from data.unabated.com and returns data in the shape the site
// already understands (the same shape The Odds API uses), so the page needs no other changes.
// Field names come from Unabated's published OpenAPI spec (data.unabated.com/swagger/v1/swagger.json).
const BASE = "https://data.unabated.com";
const TTL = { disc: 3600e3, events: 60e3, odds: 20e3 };
const cache = new Map();
const inflight = new Map();

class UErr extends Error { constructor(m, status, retry) { super(m); this.status = status || 502; this.retry = retry; } }

async function call(path, ttl, key) {
  const ck = String(key).slice(-8) + "|" + path; // separate cache per key
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.t < ttl) return hit.d;
  if (inflight.has(ck)) return inflight.get(ck);
  const p = (async () => {
    let r;
    try { r = await fetch(BASE + path, { headers: { "X-Api-Key": key, accept: "application/json" } }); }
    catch (e) { if (hit) return hit.d; throw new UErr("Could not reach Unabated.", 502); }
    if (!r.ok) {
      if (hit) return hit.d; // serve the last good copy during rate limits or short outages
      if (r.status === 401 || r.status === 403) throw new UErr("Unabated rejected the API key. Check it in Settings.", 401);
      if (r.status === 429) throw new UErr("Unabated rate limit reached (the free plan allows one odds request every 5 seconds). Try again in a moment.", 429, r.headers.get("retry-after"));
      throw new UErr("Unabated returned an error (" + r.status + ").", r.status >= 500 ? 502 : r.status, r.headers.get("retry-after"));
    }
    const body = await r.json();
    if (body && body.success === false) throw new UErr((body.messages || []).join(" ") || "Unabated reported an error.", 502);
    const d = body && body.data !== undefined ? body.data : body;
    cache.set(ck, { t: Date.now(), d });
    return d;
  })();
  inflight.set(ck, p);
  try { return await p; } finally { inflight.delete(ck); }
}

const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/* ---------- leagues ---------- */
const LEAGUE_KEYS = { nfl: "americanfootball_nfl", cfb: "americanfootball_ncaaf", ncaaf: "americanfootball_ncaaf", nba: "basketball_nba", wnba: "basketball_wnba", cbb: "basketball_ncaab", ncaab: "basketball_ncaab", ncaam: "basketball_ncaab", wcbb: "basketball_wncaab", ncaaw: "basketball_wncaab", mlb: "baseball_mlb", nhl: "icehockey_nhl" };
const GROUPS = { americanfootball: "American Football", basketball: "Basketball", baseball: "Baseball", icehockey: "Ice Hockey", soccer: "Soccer", other: "Other" };
function leagueKey(l) {
  const n = String(l.name || "").toLowerCase();
  if (LEAGUE_KEYS[n]) return LEAGUE_KEYS[n];
  const t = (n + " " + String(l.fullName || "")).toLowerCase();
  if (/mls|nwsl|premier league|la ?liga|bundesliga|serie a|ligue 1|champions league|europa league|liga mx|soccer|football club/.test(t) && !/american|nfl|college football/.test(t)) return "soccer_" + slug(n);
  if (/esport|league of legends|counter|dota|valorant|call of duty/.test(t)) return "esports_" + slug(n);
  return "other_" + slug(n);
}
async function leagues(key) {
  const d = await call("/league", TTL.disc, key);
  return (Array.isArray(d) ? d : Object.values(d || {})).map((l) => ({ id: l.id, name: l.name, fullName: l.fullName || l.name, key: leagueKey(l) }));
}
async function leagueFor(sportKey, key) {
  const l = (await leagues(key)).find((x) => x.key === sportKey);
  if (!l) throw new UErr("This league isn't available from Unabated.", 404);
  return l;
}

/* ---------- bet types ---------- */
const PROP_RULES = {
  player_pass_yds: /pass(ing)?\s*yards?/, player_rush_yds: /rush(ing)?\s*yards?/, player_reception_yds: /rec(eiving)?\s*yards?/,
  player_receptions: /^(player\s+)?receptions?$/, player_pass_tds: /pass(ing)?\s*(td|touchdown)/, player_pass_completions: /pass(ing)?\s*completions?|^completions?$/,
  player_rush_attempts: /rush(ing)?\s*(attempts?|carries)/, player_anytime_td: /anytime\s*(td|touchdown)/,
  player_points: /^(player\s+)?points$/, player_rebounds: /^(player\s+)?rebounds$/, player_assists: /^(player\s+)?assists$/,
  player_threes: /(3|three)[-\s]?(pt|point(er)?s?)\s*(made)?|threes\s*made|^threes$/, player_points_rebounds_assists: /points.*rebounds.*assists|pts.*reb.*ast|^pra$/,
  player_blocks: /^(player\s+)?blocks?$/, player_steals: /^(player\s+)?steals?$/,
  pitcher_strikeouts: /pitcher.*strikeouts|strikeouts.*pitcher/, batter_hits: /^(batter\s+|player\s+)?hits$/, batter_total_bases: /^(batter\s+|player\s+)?total\s*bases$/,
  batter_hits_runs_rbis: /hits.*runs.*rbis?|h\+r\+rbi/, batter_rbis: /^(batter\s+|player\s+)?rbis?$/, batter_runs_scored: /^(batter\s+|player\s+)?runs(\s*scored)?$/, pitcher_outs: /pitcher.*\bouts\b|outs\s*recorded/,
  player_shots_on_goal: /shots\s*on\s*goal/, player_goals: /^(player\s+)?goals$/, player_total_saves: /(goalie\s+)?saves/, player_blocked_shots: /blocked\s*shots/,
  player_shots_on_target: /shots\s*on\s*target/, player_shots: /^(player\s+)?shots$/, player_goal_scorer_anytime: /anytime\s*(goal|scorer)/,
};
const EXCLUDE = /allowed|against|first|1st|2nd|alt|longest|combo|\bor\b/;
function matchProp(bt) {
  const name = String(bt.name || bt.description || "").toLowerCase().trim();
  if (!name || EXCLUDE.test(name)) return null;
  const hits = Object.keys(PROP_RULES).filter((k) => PROP_RULES[k].test(name));
  return hits.length === 1 ? hits[0] : null; // an ambiguous name stays unmatched instead of being guessed
}
async function betTypes(key) { const d = await call("/bettype", TTL.disc, key); return Array.isArray(d) ? d : Object.values(d || {}); }
const btId = (b) => b.id ?? b.betTypeId;
function straightIds(bts) {
  const find = (re, extra) => bts.find((b) => b.active !== false && re.test(String(b.name || "").toLowerCase()) && (!extra || extra(b)));
  return { h2h: (find(/^moneyline$|money\s*line/) || { id: 1 }), spreads: find(/spread/, (b) => b.hasPoints !== false), totals: find(/^total/, (b) => b.hasPoints !== false) };
}

/* ---------- books ---------- */
async function sources(lg, mt, key) { const d = await call("/market/" + lg + "/" + mt + "/sources", TTL.disc, key); const m = new Map(); (Array.isArray(d) ? d : Object.values(d || {})).forEach((s) => m.set(String(s.id), s)); return m; }
function bookKey(name) {
  const n = String(name || "").toLowerCase();
  if (/prizepicks/.test(n)) return "prizepicks";
  if (/pick\s*6/.test(n)) return "pick6";
  if (/underdog/.test(n) && /predict/.test(n)) return "underdog_predictions";
  if (/underdog/.test(n)) return "underdog";
  if (/draftkings/.test(n)) return "draftkings";
  if (/fanduel/.test(n)) return "fanduel";
  if (/mgm/.test(n)) return "betmgm";
  if (/caesars/.test(n)) return "williamhill_us";
  if (/fanatics/.test(n)) return "fanatics";
  if (/score/.test(n)) return "thescorebet";
  return slug(n) || "unknown";
}

/* ---------- reading the odds board ---------- */
const vals = (o) => (o ? (Array.isArray(o) ? o : Object.values(o)) : []);
function* groups(board, leagueId) {
  for (const lg of vals(board && board.odds)) {
    if (lg.leagueId != null && leagueId != null && lg.leagueId !== leagueId) continue;
    const pts = Object.entries(lg.periodTypes || {});
    // Only full-game lines: first-half, quarter and other period markets would mix different lines together.
    const full = pts.filter(([k]) => /^game$|^full/i.test(k));
    for (const [, pt] of full.length ? full : pts) for (const g of vals(pt.pregame)) yield { g, pt };
  }
}
function teamsOf(g) {
  const t = vals(g.eventTeams).slice().sort((a, b) => (a.sideIndex ?? 0) - (b.sideIndex ?? 0));
  return { away: t[0] && t[0].name, home: t[1] && t[1].name, byId: new Map(t.map((x) => [String(x.teamId), x.name])) };
}
function usable(line) { return line && !line.disabled && (line.statusId == null || line.statusId === 1); }

async function eventList(l, key) {
  const d = await call("/event/" + l.name + "/upcoming", TTL.events, key);
  const out = [];
  for (const e of Array.isArray(d) ? d : Object.values(d || {})) {
    if (![1, 2, 4, undefined, null].includes(e.statusId)) continue;
    const t = vals(e.eventTeams).slice().sort((a, b) => (a.sideIndex ?? 0) - (b.sideIndex ?? 0));
    let away = t[0] && t[0].name, home = t[1] && t[1].name;
    if ((!away || !home) && e.name && /\s(@|at|vs\.?)\s/i.test(e.name)) { const p = e.name.split(/\s(?:@|at|vs\.?)\s/i); away = away || p[0]; home = home || p[1]; }
    if (!away || !home || !e.eventStart) continue;
    out.push({ id: String(e.eventId), sport_key: l.key, commence_time: new Date(e.eventStart).toISOString(), home_team: home, away_team: away });
  }
  return out;
}

async function propsForEvent(l, eventId, marketKeys, key) {
  const bts = await betTypes(key);
  const wanted = new Map(); // betTypeId -> market key
  bts.forEach((b) => { const m = matchProp(b); if (m && marketKeys.includes(m)) wanted.set(String(btId(b)), m); });
  if (!wanted.size) return { id: String(eventId), sport_key: l.key, bookmakers: [], _note: "none of the requested stats matched an Unabated bet type" };
  const q = [...wanted.keys()].map((id) => "betTypeId=" + id).join("&");
  const [board, people, srcs] = await Promise.all([
    call("/market/" + l.name + "/props/odds?" + q, TTL.odds, key),
    call("/market/" + l.name + "/props/people", TTL.disc, key).catch(() => ({})),
    sources(l.name, "props", key).catch(() => new Map()),
  ]);
  const evOut = { id: String(eventId), sport_key: l.key };
  const books = new Map();
  for (const { g } of groups(board, l.id)) {
    if (String(g.eventId) !== String(eventId)) continue;
    const mk = wanted.get(String(g.betTypeId)); if (!mk) continue;
    const tm = teamsOf(g); evOut.home_team = tm.home; evOut.away_team = tm.away; if (g.eventStart) evOut.commence_time = new Date(g.eventStart).toISOString();
    for (const s of vals(g.sides)) {
      const p = people && people[s.personId]; const player = p ? [p.firstName, p.lastName].filter(Boolean).join(" ") : "";
      if (!player) continue;
      const nm = /^(over|under|yes|no)$/i.test(String(s.sideName || "")) ? String(s.sideName) : (s.sideIndex === 0 ? "Over" : s.sideIndex === 1 ? "Under" : null);
      if (!nm) continue;
      for (const ln of vals(s.marketSourceLines)) {
        const src = srcs.get(String(ln.marketSourceId)); const bk = bookKey(src ? src.name : "src" + ln.marketSourceId);
        const dfs = bk === "prizepicks" || bk === "underdog" || bk === "pick6";
        const push = (pt, price, status, disabled) => {
          if (disabled || (status != null && status !== 1)) return;
          if (price == null && !dfs) return;
          let b = books.get(bk); if (!b) { b = { key: bk, title: src ? src.name : bk, markets: new Map() }; books.set(bk, b); }
          let m = b.markets.get(mk); if (!m) { m = { key: mk, outcomes: [] }; b.markets.set(mk, m); }
          const o = { name: nm, description: player, price: price == null ? -120 : price }; if (pt != null) o.point = pt; // pick'em apps have no price, so a flat -120 stands in
          m.outcomes.push(o);
        };
        if (usable(ln)) push(ln.points, ln.price, ln.statusId, ln.disabled);
        for (const a of ln.alternateLines || []) if (usable(a)) push(a.points, a.price, a.statusId, a.disabled);
      }
    }
  }
  evOut.bookmakers = [...books.values()].map((b) => ({ key: b.key, title: b.title, markets: [...b.markets.values()] }));
  return evOut;
}

async function linesForLeague(l, key) {
  const bts = await betTypes(key);
  const ids = straightIds(bts); const kinds = { h2h: ids.h2h, spreads: ids.spreads, totals: ids.totals };
  const q = Object.values(kinds).filter(Boolean).map((b) => "betTypeId=" + btId(b)).join("&");
  const [board, srcs, evs] = await Promise.all([call("/market/" + l.name + "/straight/odds?" + q, TTL.odds, key), sources(l.name, "straight", key).catch(() => new Map()), eventList(l, key)]);
  const byId = new Map(evs.map((e) => [e.id, Object.assign({}, e, { bookmakers: new Map() })]));
  for (const { g } of groups(board, l.id)) {
    const kind = Object.keys(kinds).find((k) => kinds[k] && String(btId(kinds[k])) === String(g.betTypeId)); if (!kind) continue;
    const ev = byId.get(String(g.eventId)); if (!ev) continue;
    const tm = teamsOf(g);
    for (const s of vals(g.sides)) {
      let name = kind === "totals" ? (s.sideIndex === 0 ? "Over" : "Under") : (tm.byId.get(String(s.teamId)) || s.sideName);
      if (kind === "h2h" && s.sideIndex === 2) name = "Draw";
      if (!name) continue;
      for (const ln of vals(s.marketSourceLines)) {
        if (!usable(ln) || ln.price == null) continue;
        const src = srcs.get(String(ln.marketSourceId)); const bk = bookKey(src ? src.name : "src" + ln.marketSourceId);
        let b = ev.bookmakers.get(bk); if (!b) { b = { key: bk, title: src ? src.name : bk, markets: new Map() }; ev.bookmakers.set(bk, b); }
        let m = b.markets.get(kind); if (!m) { m = { key: kind, outcomes: [] }; b.markets.set(kind, m); }
        const o = { name, price: ln.price }; if (kind !== "h2h" && ln.points != null) o.point = ln.points; m.outcomes.push(o);
      }
    }
  }
  return [...byId.values()].map((e) => Object.assign({}, e, { bookmakers: [...e.bookmakers.values()].map((b) => ({ key: b.key, title: b.title, markets: [...b.markets.values()] })) }));
}

async function debug(sportKey, key) {
  const ls = await leagues(key); const out = { leagues: ls.map((l) => ({ name: l.name, fullName: l.fullName, siteKey: l.key })) };
  const bts = await betTypes(key); out.betTypes = bts.map((b) => ({ id: btId(b), name: b.name, matchedTo: matchProp(b) }));
  out.unmatchedBetTypes = out.betTypes.filter((b) => !b.matchedTo).map((b) => b.name);
  return out;
}

export async function handleUnabated(path, params, key) {
  const j = (body, extra) => ({ status: 200, body, headers: Object.assign({ "x-odds-provider": "unabated" }, extra) });
  try {
    if (path === "/sports") return j((await leagues(key)).map((l) => ({ key: l.key, group: GROUPS[l.key.split("_")[0]] || "Other", title: l.fullName, description: l.fullName, active: true, has_outrights: false })));
    if (path === "/debug") return j(await debug(params.league, key));
    let m;
    if ((m = path.match(/^\/sports\/([a-z0-9_]+)\/events\/([a-z0-9]+)\/odds$/))) {
      const l = await leagueFor(m[1], key); const mk = String(params.markets || "").split(",").filter(Boolean);
      return j(await propsForEvent(l, m[2], mk, key));
    }
    if ((m = path.match(/^\/sports\/([a-z0-9_]+)\/events$/))) return j(await eventList(await leagueFor(m[1], key), key));
    if ((m = path.match(/^\/sports\/([a-z0-9_]+)\/odds$/))) return j(await linesForLeague(await leagueFor(m[1], key), key));
    return { status: 400, body: { message: "Unsupported path." }, headers: {} };
  } catch (e) {
    return { status: e.status || 502, body: { message: e.message || "Unabated request failed." }, headers: e.retry ? { "retry-after": e.retry } : {} };
  }
}
export const _test = { matchProp, bookKey, leagueKey };
