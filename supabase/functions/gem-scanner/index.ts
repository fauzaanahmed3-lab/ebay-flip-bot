// Hidden gems: used eBay UK items outside the consoles (graphics cards, memory, SSDs, Mac minis, DJ controllers, Sonos, PSVR2, coffee machines).
// pg_cron calls it every minute; each search has its own rhythm (gems.ts SWEEPS) so it fits inside the daily eBay limit.
// search -> title match + price (table gem_watch, sold prices checked by hand) -> full listing text -> AI check -> 💎 hidden-gems.
// Unlike the console scanner it checks BEFORE posting: these sell slower, so quality beats a 2-second head start.
// Also (1) re-checks asking prices for two watched products an hour and nudges our sell prices up or down with the market, and
// (2) ?mode=demand (owner key): how well a product sells in the UK, from eBay's own "sold" counters. Used to vet AliExpress ideas.
// (4) every morning at 8:20 the trend finder looks for what's selling out in the UK, checks it on eBay and updates the in-stock list by itself.
// (5) every 3 minutes in the day it looks at ONE product across the whole of eBay UK, cheapest first (the normal searches only see the newest 200):
//   finds price drops and cheap ones nobody noticed. Each product gets a look about once a day (gem_watch.mkt_at). Test: ?mode=market&n=6
// Modes: run (default) · dry (&all=1 = every search now; no posts, no writes) · demand · health
// deno-lint-ignore-file no-explicit-any
import * as L from "../ebay-scanner/logic.ts";
import { askAi, askTrends, greyCard, post } from "./shared.ts";
import { clampAdj, cleanIdeas, due, Gem, ideaMatch, ideaNot, trendVerdict, listedMin, marketWindow, matchGem, maxBid, NO_CHARGER, priceGem, Priced, quantile, RULES, SOLD_OF_ASK, sellerOk, SWEEPS, Sweep, textCheck } from "./gems.ts";
type Any = any;
const SB_URL = Deno.env.get("SUPABASE_URL")!, SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  const t = await r.text(); if (!r.ok) throw new Error(`db ${path.split("?")[0]} ${r.status}: ${t.slice(0, 160)}`);
  return t ? JSON.parse(t) : null;
}
const LOOKUPS = 8, POSTS = 5;
const usageDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const money = (n: number) => `£${Math.round(n).toLocaleString("en-GB")}`;

Deno.serve(async (req) => {
  const u = new URL(req.url), mode = u.searchParams.get("mode") ?? "run", dry = mode !== "run", log: string[] = [], use: Record<string, number> = {};
  const bump = (k: string) => (use[k] = (use[k] ?? 0) + 1);
  try {
    const st: Record<string, string> = Object.fromEntries((await sb("bot_state?select=key,value&key=in.(ebay_app_token,ebay_limit,engine_channels,ping_roles,gem_config,owner_key)") ?? []).map((r: Any) => [r.key, r.value]));
    const cfg = { on: true, dayStop: 4700, ...JSON.parse(st.gem_config ?? "{}") }, limit = Number(st.ebay_limit ?? 5000);
    if (mode !== "run" && (!st.owner_key || req.headers.get("x-owner-key") !== st.owner_key)) return Response.json({ error: "owner key needed" }, { status: 403 });
    if (!cfg.on && !dry) return Response.json({ skipped: "switched off" });
    const tk = JSON.parse(st.ebay_app_token ?? "{}");
    if (!tk.t || Date.parse(tk.exp) < Date.now() + 60000) return Response.json({ skipped: "eBay token not fresh" });
    const fast = limit >= 9000, now = new Date();
    const hour = Number(now.toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }));
    if (mode === "demand") {
      const out = await demand(tk.t, (await req.json()).items ?? [], bump);
      await count(use); return Response.json({ mode, out, use });
    }
    const m = now.getUTCMinutes(), marketN = mode === "market" ? Math.min(12, Number(u.searchParams.get("n") ?? 6)) : !dry && hour >= 7 && hour < 23 && m % 3 === 2 ? (fast ? 3 : 1) : 0, tracking = !dry && (m === 12 || m === 42), trending = mode === "trends" || (!dry && hour === 8 && m === 20);
    const jobs: Sweep[] = mode === "market" ? [] : u.searchParams.get("all") === "1" ? SWEEPS : due(SWEEPS, hour, m, fast);
    if (!jobs.length && !marketN && !tracking && !trending && mode !== "auctions" && !(hour >= 17 && hour < 23 && m === 11)) return Response.json({ skipped: "nothing due" });
    const used = (await sb(`api_usage?select=calls&name=eq.ebay&day=eq.${usageDay()}`))?.[0]?.calls ?? 0;
    if (used >= (fast ? limit * 0.94 : cfg.dayStop)) return Response.json({ skipped: `eBay calls low (${used})` });
    if (trending) {
      const t = await trends(tk.t, JSON.parse(st.engine_channels ?? "{}").trends, dry && u.searchParams.get("post") !== "1", Number(u.searchParams.get("seeds") ?? 3), bump, log).catch((e) => { log.push(`trends: ${e.message}`); return null; });
      if (mode === "trends" || (!jobs.length && !marketN)) { await count(use); return Response.json({ mode, t, use, log }); }
    }
    if (tracking) { await track(tk.t, bump, log).catch((e) => log.push(`track: ${e.message}`)); if (!jobs.length && !marketN) { await count(use); return Response.json({ mode, tracked: true, log }); } }
    const gems: Gem[] = (await sb("gem_watch?select=*&active=eq.true&order=sort.asc") ?? []).map((g: Gem) => ({ ...g, typical: Math.round(Number(g.typical) * Number(g.adj ?? 1)) }));
    if (mode === "health") return Response.json({ ok: true, gems: gems.length, jobs: jobs.map((j) => j.id), used, limit });
    const eb = async (url: string) => { bump("ebay"); return await fetch(`https://api.ebay.com${url}`, { headers: { Authorization: `Bearer ${tk.t}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" }, signal: AbortSignal.timeout(15000) }); };

    // auctions ending in the next 80 minutes (evenings, once an hour): one tidy list, no pings
    if (mode === "auctions" || (!dry && hour >= 17 && hour < 23 && m === 11)) {
      const a = await auctions(tk.t, gems, JSON.parse(st.engine_channels ?? "{}").auctions, dry && u.searchParams.get("post") !== "1", bump, log).catch((e) => { log.push(`auctions: ${e.message}`); return null; });
      if (mode === "auctions") { await count(use); return Response.json({ mode, a, use, log }); }
    }
    // 1. search + match + price
    type C = { item: Any; g: Gem; p: Priced };
    const cands: C[] = [], stats: Record<string, Any> = {}, live = new Map<string, { ids: Set<string>; oldest: number }>();
    await Promise.all(jobs.map(async (s) => {
      const p = new URLSearchParams({ filter: `buyingOptions:{FIXED_PRICE},${L.CONDITIONS},itemLocationCountry:GB,price:[${s.lo}..${s.hi}],priceCurrency:GBP`, sort: "newlyListed", limit: "200" });
      if (s.q) p.set("q", s.q); if (s.cat) p.set("category_ids", s.cat);
      const r = await eb(`/buy/browse/v1/item_summary/search?${p}`);
      if (!r.ok) { log.push(`⚠️ ${s.id}: eBay HTTP ${r.status}`); await r.body?.cancel(); return; }
      const items = (await r.json()).itemSummaries ?? []; const x: Any = stats[s.id] = { listings: items.length, matched: 0, deals: 0, offers: 0, oldest_min: items.length ? listedMin(items[items.length - 1]) : null };
      live.set(s.id, { ids: new Set(items.map((i: Any) => i.itemId)), oldest: items.length === 200 ? Date.parse(items[199].itemCreationDate ?? "") : 0 });
      for (const item of items) {
        if (String(item.conditionId ?? "") === "7000") continue;                 // "for parts" slips through the USED filter: don't pay a lookup for it
        const g = matchGem(gems, s.id, item.title ?? ""); if (!g) continue; x.matched++;
        const pr = priced(g, item, false); if (!pr.verdict) { (x.why ??= {})[pr.why] = (x.why[pr.why] ?? 0) + 1; continue; }
        if (!sellerOk(item)) { x.weak = (x.weak ?? 0) + 1; continue; }
        x[pr.verdict + "s"]++; cands.push({ item, g, p: pr });
      }
    }));
    // 1b. whole-market look at the product(s) we checked longest ago
    if (marketN) {
      const next = [...gems].sort((a: Any, b: Any) => String(a.mkt_at ?? "").localeCompare(String(b.mkt_at ?? ""))).slice(0, marketN);
      if (!dry) await sb(`gem_watch?id=in.(${encodeURIComponent(next.map((g) => `"${g.id}"`).join(","))})`, { method: "PATCH", body: JSON.stringify({ mkt_at: now.toISOString() }) });
      const x: Any = stats.market = { items: next.map((g) => g.id).join(","), listings: 0, matched: 0, deals: 0, offers: 0 };
      await Promise.all(next.map(async (g) => {
        const w = marketWindow(g); if (w.hi <= w.lo) return;
        const p = new URLSearchParams({ q: g.sold_query ?? g.name, filter: `buyingOptions:{FIXED_PRICE},${L.CONDITIONS},itemLocationCountry:GB,price:[${w.lo}..${Math.min(560, Math.round(w.hi * 1.1))}],priceCurrency:GBP`, sort: "price", limit: "100" });
        const r = await eb(`/buy/browse/v1/item_summary/search?${p}`); if (!r.ok) { log.push(`⚠️ market ${g.id}: eBay HTTP ${r.status}`); await r.body?.cancel(); return; }
        for (const item of (await r.json()).itemSummaries ?? []) {
          x.listings++; if (String(item.conditionId ?? "") === "7000") continue;
          const hit = matchGem([g], null, item.title ?? ""); if (!hit) continue; x.matched++;
          const pr = priced(hit, item, true); if (!pr.verdict || !sellerOk(item)) continue;
          x[pr.verdict + "s"]++; if (!cands.some((c) => c.item.itemId === item.itemId)) cands.push({ item, g: hit, p: pr });
        }
      }));
    }
    // 2. only new ones (or £5+ cheaper than last time)
    let fresh = cands; const before = new Map<string, number>();
    if (cands.length) {
      const ids = cands.map((c) => `"${c.item.itemId}"`).join(",");
      const old = new Map<string, number>((await sb(`gem_seen?select=item_id,all_in&item_id=in.(${encodeURIComponent(ids)})`) ?? []).map((r: Any) => [r.item_id, Number(r.all_in)]));
      fresh = cands.filter((c) => !old.has(c.item.itemId) || c.p.allIn <= old.get(c.item.itemId)! - 5);
      for (const c of fresh) if (old.has(c.item.itemId)) before.set(c.item.itemId, old.get(c.item.itemId)!);
    }
    fresh.sort((a, b) => (a.p.verdict === b.p.verdict ? b.p.profit - a.p.profit : a.p.verdict === "deal" ? -1 : 1));
    // 3. full text + AI, best first
    const ch = JSON.parse(st.engine_channels ?? "{}").gems, role = JSON.parse(st.ping_roles ?? "{}").gems;
    const out: Any[] = []; let posts = 0;
    const twins = new Set<string>();
    for (const { item, g, p: p0 } of fresh.slice(0, LOOKUPS)) { let p = p0;
      if (posts >= POSTS && !dry) break;                    // the rest stay unseen and come next run
      // one card per seller and product every 3 days, unless it's £10+ cheaper than the last one
      const place = item.itemLocation?.postalCode ?? "", twin = `${g.id}|${item.seller?.username ?? place}`;
      const last = place ? (await sb(`gem_seen?select=all_in&gem_id=eq.${encodeURIComponent(g.id)}&location=eq.${encodeURIComponent(place)}&status=eq.posted&updated_at=gte.${new Date(Date.now() - 72 * 3600e3).toISOString()}&order=all_in.asc&limit=1`).catch(() => null))?.[0] : null;
      const again = twins.has(twin) || (!!last && p.allIn > Number(last.all_in) - 10);
      if (again) { if (!dry) await save(item, g, p, "rejected", "same seller, already posted", null); continue; }
      const r = await eb(`/buy/browse/v1/item/${encodeURIComponent(item.itemId)}`);
      if (!r.ok) { await r.body?.cancel(); if (r.status !== 404) log.push(`item HTTP ${r.status}`); if (r.status === 404 && !dry) await save(item, g, p, "rejected", "already gone", null); continue; }
      const d = await r.json();
      // eBay codes: the search only says "has one"; now we know the code and the exact £ off, so price it again
      const cp = L.couponOf(d); let codeGone = false;
      if (cp || item.couponOff) { const q = priceGem(g, { ...item, couponOff: cp?.off ?? 0 }, true); if (q.verdict) p = q; else codeGone = true; }
      let why = L.ended(d) ? "already gone" : codeGone ? "only a deal with a code that isn't there" : textCheck(d), ai: { ok: boolean; why: string } | null = null;
      if (!why) { ai = await askAi(g, item.title, L.listingText(d), bump, log); if (ai && !ai.ok) why = `AI: ${ai.why}`; }
      const noCh = !why && NO_CHARGER.test(L.norm(L.listingText(d)));
      if (noCh) { p.profit -= 12; if (p.verdict === "deal" && p.profit < Number(g.min_profit) * 0.75) why = "no charger, and too little profit left after buying one"; }
      const age = listedMin(item), was = before.get(item.itemId) ?? null;
      // prices worked out from asking prices (price_src "ask") only ping with a third more profit than needed
      const ping = !why && p.verdict === "deal" && !!ai && age !== null && (age <= RULES.pingFreshMin || was !== null || !!cp) && (g.price_src !== "ask" || p.profit >= Number(g.min_profit) * 1.33);
      let msg: string | null = null;
      if (!why && !dry && ch) { msg = await post(ch, card(item, d, g, p, !!ai, age, ping ? role : null, was, noCh, cp), log); if (msg) posts++; }
      if (!why) twins.add(twin);
      if (!dry) await save(item, g, p, why ? "rejected" : "posted", why ?? ai?.why ?? "not AI-checked", msg);
      out.push({ title: item.title, gem: g.name, verdict: p.verdict, all_in: p.allIn, offer: p.offer, profit: p.profit, collection: p.collection, listed_min: age, result: why ?? "post", ping, url: item.itemWebUrl?.split("?")[0] });
    }
    if (!dry) await goneCheck(tk.t, gems, live, bump, log).catch((e) => log.push(`gone: ${e.message}`));
    await count(use);
    if (!dry) await sb("bot_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: "gem_last_run", value: JSON.stringify({ at: now.toISOString(), stats, posted: posts, log }) }) });
    return Response.json({ mode, stats, found: cands.length, fresh: fresh.length, out, use, log });
  } catch (e) { return Response.json({ error: (e as Error).message, log }, { status: 500 }); }
});

// Which posted cards have sold? The searches above already list everything still for sale, so a card that is missing from its own search has probably gone:
// one item call confirms it, then the card turns grey. Cards too old for the search window get one call a day. About 10-30 eBay calls a day in all.
async function goneCheck(token: string, gems: Gem[], live: Map<string, { ids: Set<string>; oldest: number }>, bump: (k: string) => void, log: string[]) {
  const mine = gems.filter((g) => live.has(g.sweep)).map((g) => `"${g.id}"`); if (!mine.length) return;
  const rows = (await sb(`gem_seen?select=item_id,gem_id,msg_id,listed_at,first_seen,checked_at&status=eq.posted&gone_at=is.null&msg_id=not.is.null&gem_id=in.(${encodeURIComponent(mine.join(","))})&first_seen=gte.${new Date(Date.now() - 7 * 86400e3).toISOString()}&order=checked_at.asc.nullsfirst&limit=60`)) ?? [];
  const now = Date.now(), sweep = new Map(gems.map((g) => [g.id, g.sweep]));
  const check = rows.filter((r: Any) => { const l = live.get(sweep.get(r.gem_id)!)!, seen = Date.parse(r.checked_at ?? r.first_seen);
    if (l.ids.has(r.item_id)) return false;
    return now - seen > (Date.parse(r.listed_at ?? "") > l.oldest ? (r.checked_at ? 6 * 3600e3 : 20 * 60000) : 24 * 3600e3); }).slice(0, 3);
  for (const r of check) {
    bump("ebay"); const q = await fetch(`${EB}/item/${encodeURIComponent(r.item_id)}`, eh(token)), d = q.ok ? await q.json() : (await q.body?.cancel(), null);
    if (!q.ok && q.status !== 404) continue;
    const gone = q.status === 404 || L.ended(d), at = new Date().toISOString();
    await sb(`gem_seen?item_id=eq.${encodeURIComponent(r.item_id)}`, { method: "PATCH", body: JSON.stringify({ checked_at: at, ...(gone ? { gone_at: at } : {}) }) });
    if (gone) { await greyCard(r.msg_id, Math.round((now - Date.parse(r.first_seen)) / 3600e3)); log.push(`gone: ${r.gem_id}`); }
  }
}
// price it as it stands; if that's too dear and the listing has a discount code, see if about 10% off would make it a deal
function priced(g: Gem, item: Any, anyAge: boolean): Priced {
  const a = priceGem(g, item, anyAge); if (a.verdict || !item.availableCoupons) return a;
  const off = Math.min(75, Number(item.price?.value ?? 0) * 0.1), b = priceGem(g, { ...item, couponOff: off }, anyAge);
  if (b.verdict) item.couponOff = off;
  return b.verdict ? b : a;
}
const count = (use: Record<string, number>) => sb("rpc/bump_usage", { method: "POST", body: JSON.stringify({ p_day: usageDay(), p_rows: Object.entries(use).map(([name, calls]) => ({ name, calls, limited: 0 })) }) }).catch(() => {});
const EB = "https://api.ebay.com/buy/browse/v1", eh = (t: string) => ({ headers: { Authorization: `Bearer ${t}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" }, signal: AbortSignal.timeout(15000) });

async function auctions(token: string, gems: Gem[], ch: string | undefined, quiet: boolean, bump: (k: string) => void, log: string[]) {
  const end = new Date(Date.now() + 80 * 60000).toISOString().replace(/\.\d+Z/, "Z"), found: Any[] = []; let seenN = 0;
  await Promise.all(SWEEPS.filter((s) => !["ssd", "ram"].includes(s.id)).map(async (s) => {
    const p = new URLSearchParams({ filter: `buyingOptions:{AUCTION},${L.CONDITIONS},itemLocationCountry:GB,itemEndDate:[..${end}]`, sort: "endingSoonest", limit: "200" });
    if (s.q) p.set("q", s.q); if (s.cat) p.set("category_ids", s.cat);
    bump("ebay"); const r = await fetch(`${EB}/item_summary/search?${p}`, eh(token)); if (!r.ok) { log.push(`auctions ${s.id} HTTP ${r.status}`); await r.body?.cancel(); return; }
    for (const i of (await r.json()).itemSummaries ?? []) {
      seenN++; const g = matchGem(gems, s.id, i.title ?? ""); if (!g || !sellerOk(i)) continue;
      const bid = Number(i.currentBidPrice?.value ?? i.price?.value ?? 0), ship = Number(i.shippingOptions?.[0]?.shippingCost?.value ?? 0) || 0, max = maxBid(g, ship);
      if (max < 25 || bid > max * 0.85) continue;
      found.push({ i, g, bid, ship, max, left: Math.round((Date.parse(i.itemEndDate ?? "") - Date.now()) / 60000) });
    }
  }));
  const ids = [...new Set(found.map((f) => f.i.itemId))];
  const old = new Set(ids.length ? ((await sb(`gem_seen?select=item_id&item_id=in.(${encodeURIComponent(ids.map((x) => `"${x}"`).join(","))})`)) ?? []).map((r: Any) => r.item_id) : []);
  const fresh = found.filter((f, k) => !old.has(f.i.itemId) && found.findIndex((x) => x.i.itemId === f.i.itemId) === k).sort((a, b) => (b.max - b.bid) - (a.max - a.bid)).slice(0, 14);
  const good: Any[] = [], no: Any[] = [];
  await Promise.all(fresh.map(async (f) => {
    bump("ebay"); const r = await fetch(`${EB}/item/${encodeURIComponent(f.i.itemId)}`, eh(token)); if (!r.ok) { await r.body?.cancel(); return; }
    const d = await r.json(); let why = textCheck(d);
    if (!why) { const ai = await askAi(f.g, f.i.title, L.listingText(d), bump, log); if (ai && !ai.ok) why = `AI: ${ai.why}`; }
    if (why) no.push({ t: f.i.title, why }); else good.push({ ...f, bids: Number(d.bidCount ?? f.i.bidCount ?? 0) });
    if (!quiet) await sb("gem_seen?on_conflict=item_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ item_id: f.i.itemId, gem_id: f.g.id, title: String(f.i.title).slice(0, 200), url: f.i.itemWebUrl?.split("?")[0], all_in: f.bid + f.ship, offer: f.max, verdict: "auction", status: why ? "rejected" : "auction", reason: why, updated_at: new Date().toISOString() }) }).catch(() => {});
  }));
  good.sort((a, b) => Date.parse(a.i.itemEndDate) - Date.parse(b.i.itemEndDate));
  const lines = good.slice(0, 10).map((f) => `<t:${Math.floor(Date.parse(f.i.itemEndDate) / 1000)}:t> · [${String(f.i.title).slice(0, 62).replace(/[\[\]]/g, "")}](${f.i.itemWebUrl?.split("?")[0]})\nnow £${Math.round(f.bid)}${f.bids ? ` (${f.bids} bid${f.bids > 1 ? "s" : ""})` : ""}${f.ship ? ` + £${Math.round(f.ship)} post` : ""} · **bid up to £${f.max}** · sells ~£${f.g.typical}`);
  if (lines.length && ch && !quiet) await post(ch, { flags: 4096, allowed_mentions: { parse: [] }, embeds: [{ title: "🔨 Auctions ending soon (next 80 minutes)", color: 0xE67E22, description: lines.join("\n\n").slice(0, 4000), footer: { text: "Put your top bid in once, in the last 10 seconds. If it goes over, walk away." }, timestamp: new Date().toISOString() }] }, log);
  return { checked: seenN, matched: found.length, looked_at: fresh.length, good: lines, rejected: no.slice(0, 12) };
}

// re-check the product we looked at longest ago (gems first, then shop pings)
async function track(token: string, bump: (k: string) => void, log: string[]) {
  const oldest = async (t: string, extra = "") => (await sb(`${t}?select=*&active=eq.true${extra}&order=ask_at.asc.nullsfirst&limit=1`))?.[0];
  const [g, w] = await Promise.all([oldest("gem_watch"), oldest("restock_watch")]);
  for (const [table, r, cond, price] of [["gem_watch", g, "USED", g?.typical], ["restock_watch", w, "NEW", w?.resale]] as [string, Any, string, number][]) {
    if (!r) continue;
    const p = new URLSearchParams({ q: r.sold_query ?? r.name, limit: "100", filter: `buyingOptions:{FIXED_PRICE},conditions:{${cond}},itemLocationCountry:GB,price:[${Math.round(price * 0.45)}..${Math.round(price * 2)}],priceCurrency:GBP` });
    bump("ebay"); const res = await fetch(`${EB}/item_summary/search?${p}`, eh(token)); if (!res.ok) { await res.body?.cancel(); continue; }
    const re = new RegExp(r.match), no = r.not_match ? new RegExp(r.not_match) : null;
    const asks = ((await res.json()).itemSummaries ?? []).filter((i: Any) => { const t = L.norm(i.title ?? "").replace(/[-_/]/g, " ").replace(/\s+/g, " "); return re.test(t) && !(no && no.test(t)) && (table !== "gem_watch" || !!matchGem([r], null, i.title ?? "")); })
      .map((i: Any) => Number(i.price?.value ?? 0) + Number(i.shippingOptions?.[0]?.shippingCost?.value ?? 0)).filter((x: number) => x > 0).sort((a: number, b: number) => a - b);
    const now = quantile(asks, 0.25), base = Number(r.ask_base ?? 0), ok = asks.length >= 6;
    // we can't sell for more than the cheap end of what's on eBay right now: cap our price there (never lower than 25% off, for odd results)
    const cap = asks.length >= 10 ? Math.min(1, Math.max(0.75, now / Number(price))) : 1, adj = ok ? Math.round(Math.min(base > 0 ? clampAdj(now, base) : 1, cap) * 1000) / 1000 : Number(r.adj ?? 1);
    await sb(`${table}?id=eq.${encodeURIComponent(r.id)}`, { method: "PATCH", body: JSON.stringify({ ask_at: new Date().toISOString(), ask_n: asks.length, ...(ok ? { ask_now: now, adj, ...(base > 0 ? {} : { ask_base: now }) } : {}) }) });
    log.push(`📈 ${r.name}: asking ~£${Math.round(now)} (${asks.length} listed)${base ? `, was £${Math.round(base)}` : ""}`);
  }
}
// Trend finder: UK/world games, tech, camera and LEGO news headlines + Google Trends UK -> AI picks products in short supply -> real eBay prices
// and sales -> one card a day. Hand-researched ideas wait in bot_state.trend_seeds and are re-checked a few a day.
// Ideas that pass go on the in-stock list (id "auto_...") for 21 days, so the pings follow the season by themselves.
const NEWS = ["https://www.eurogamer.net/feed", "https://www.videogameschronicle.com/feed/", "https://www.nintendolife.com/feeds/latest", "https://www.pushsquare.com/feeds/latest", "https://www.purexbox.com/feeds/latest", "https://brickset.com/feed", "https://jaysbrickblog.com/feed/", "https://www.brickfanatics.com/feed/", "https://www.tomshardware.com/feeds/all", "https://www.digitalcameraworld.com/feeds/all", "https://www.t3.com/feeds/all"];
const TREND_PROMPT = (day: string, news: string, have: string) => `Today is ${day}. You help UK resellers who buy NEW products at normal shop price and resell them on eBay UK.
Below are this week's news headlines and today's top UK Google searches. Pick up to 5 SPECIFIC physical products that a headline shows are sold out, limited edition, short in supply, going up in price, being discontinued or retired, or open for pre-order as a limited or collector's edition.
Rules: only products named in the lines below (never invent one, never invent a reason). Skip ordinary new releases that everyone can buy. Never pick Pokémon or trading cards, tickets, clothing, shoes, food, drink, vapes, books, software, digital games, cars. An empty list [] is a good answer on a quiet day.
Already watched, don't repeat: ${have}
Reply with a JSON list only:
[{"name":"exact product","q":"short eBay search","must":["words that must be in the eBay title, use | for alternatives"],"not":["words that mean it's an accessory or another model"],"shop":UK shop price in pounds if you know it, else 0,"why":"what the headline says, at most 16 words"}]

HEADLINES
${news}`;
async function trends(token: string, ch: string | undefined, quiet: boolean, seedN: number, bump: (k: string) => void, log: string[]) {
  const day = new Date().toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long", year: "numeric" });
  const get = (u: string) => fetch(u, { headers: { "User-Agent": "Mozilla/5.0 (compatible; UKDealReader/1.0; RSS reader)" }, signal: AbortSignal.timeout(10000) }).then((r) => r.ok ? r.text() : "").catch(() => "");
  const [xml, st, ...feeds] = await Promise.all([get("https://trends.google.com/trending/rss?geo=GB"), sb("bot_state?select=value&key=eq.trend_seeds"), ...NEWS.map(get)]);
  const clean = (t: string) => t.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&(apos|quot|amp);/g, (_, n) => ({ apos: "'", quot: '"', amp: "&" } as Any)[n]).replace(/\s+/g, " ").trim();
  const titles = (x: string, n: number) => [...x.matchAll(/<item[ >][\s\S]{0,600}?<title>([\s\S]{5,260}?)<\/title>/g)].slice(0, n).map((m) => clean(m[1]).slice(0, 130));
  const news = feeds.flatMap((x) => titles(x, 40)).filter((t) => !/pok[eé]mon/i.test(t)), tr = titles(xml, 20);
  const live = (JSON.parse(st?.[0]?.value ?? "[]") as Any[]).filter((x) => !x.until || x.until >= new Date().toISOString().slice(0, 10)), dayNo = Math.floor(Date.now() / 86400e3);
  const picked = live.length ? Array.from({ length: Math.min(seedN, live.length) }, (_, k) => live[(dayNo * seedN + k) % live.length]) : [];
  const watch = (await sb("restock_watch?select=id,name,adj,ask_now,ask_base&active=eq.true")) ?? [], gems = (await sb("gem_watch?select=name,adj,ask_now&active=eq.true&adj=not.is.null")) ?? [];
  const ai = seedN >= 8 ? null : await askTrends(TREND_PROMPT(day, `${news.join("\n")}\nTOP UK SEARCHES: ${tr.join(", ") || "none"}`, [...watch.filter((w: Any) => !/^LEGO/.test(w.name)), ...live].map((w: Any) => w.name).join(", ")), bump, log);
  const names = new Set<string>(), ideas = [...cleanIdeas(picked), ...cleanIdeas(ai?.json ?? [])].filter((x) => !names.has(x.q) && names.add(x.q)).slice(0, 8);
  const facts = await demand(token, ideas.map((i) => ({ q: i.q, must: i.must, not: i.not })), bump);
  const rows = ideas.map((i, n) => ({ i, f: facts[n] as Any, v: trendVerdict(i, { p25: Number((facts[n] as Any).p25 ?? 0), matched: Number((facts[n] as Any).matched ?? 0), sold_pm: Number((facts[n] as Any).sold_pm ?? 0) }) }));
  const buy = rows.filter((r) => r.v.verdict === "buy").sort((a, b) => b.v.profit - a.v.profit), maybe = rows.filter((r) => r.v.verdict === "watch");
  const moved = [...watch, ...gems].filter((x: Any) => x.adj && Math.abs(Number(x.adj) - 1) >= 0.05).sort((a: Any, b: Any) => Math.abs(Number(b.adj) - 1) - Math.abs(Number(a.adj) - 1)).slice(0, 8);
  const link = (q: string, name: string) => `[${name}](https://www.ebay.co.uk/sch/i.html?_nkw=${encodeURIComponent(q)}&LH_Sold=1&LH_Complete=1&LH_PrefLoc=1&LH_ItemCondition=1000)`;
  const line = (r: Any) => `**${link(r.i.q, r.i.name)}**\n${r.i.shop ? `Shops ~${money(r.i.shop)}` : "Shop price not known"} · eBay asks from ~${money(r.f.p25)} · about ${Math.round(r.f.sold_pm)} sold a month (top sellers)${r.v.verdict === "buy" ? ` · **~${money(r.v.profit)} profit**, buy at ${money(r.v.buyMax)} or less` : ""}\n*${r.i.why}*`;
  const res = { ideas: rows.map((r) => ({ name: r.i.name, shop: r.i.shop, p25: r.f.p25, matched: r.f.matched, sold: r.f.sold_pm, ...r.v, why: r.i.why })), moved: moved.map((x: Any) => `${x.name} ${x.adj}`), headlines: news.length, ai: ai?.model ?? "none" };
  if (quiet) return res;
  const nowIso = new Date().toISOString();
  await sb(`restock_watch?id=like.auto_*&checked_at=lt.${new Date(Date.now() - 21 * 86400e3).toISOString()}`, { method: "PATCH", body: JSON.stringify({ active: false }) });
  if (buy.length) await sb("restock_watch?on_conflict=id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(buy.map((r) => ({ id: `auto_${r.i.q.replace(/[^a-z0-9]+/g, "_").slice(0, 40)}`, name: r.i.name, match: ideaMatch(r.i), not_match: ideaNot(r.i), rrp: r.i.shop, resale: Math.round(r.f.p25 * SOLD_OF_ASK), post: r.i.shop >= 300 ? 12 : r.i.shop >= 80 ? 7 : 4, sold_query: r.i.q, sort: 400, active: true, checked_at: nowIso, kind: "stock", buy_max: r.v.buyMax, min_profit: 15, note: "Found by the trend finder from asking prices. Check eBay sold prices before you buy." }))) });
  if (ch && (buy.length || maybe.length || moved.length)) await post(ch, { allowed_mentions: { parse: [] }, flags: 4096, embeds: [{ title: `📈 What's hot today · ${day}`, color: 0xE67E22, description: [
    buy.length ? `__**Worth buying at shop price**__ (now on the in-stock pings)\n${buy.map(line).join("\n\n")}` : "Nothing new passed the profit check today.",
    maybe.length ? `__**Only worth it on a discount**__\n${maybe.map(line).join("\n\n")}` : "",
    moved.length ? `__**Prices moving on eBay**__\n${moved.map((x: Any) => `${Number(x.adj) > 1 ? "🔺" : "🔻"} ${x.name}: ${Number(x.adj) > 1 ? "+" : ""}${Math.round((Number(x.adj) - 1) * 100)}%`).join("\n")}` : ""].filter(Boolean).join("\n\n").slice(0, 4000),
    footer: { text: "Automatic, every morning: news headlines + Google Trends UK, checked against eBay asking prices. Tap a name for sold prices before you buy." }, timestamp: nowIso }] }, log);
  return res;
}
// UK demand for a product idea: price and sales counters of the best-matching UK listings
async function demand(token: string, items: Any[], bump: (k: string) => void) {
  return await Promise.all(items.slice(0, 8).map(async (it) => {
    const p = new URLSearchParams({ q: it.q, limit: "60", filter: "buyingOptions:{FIXED_PRICE},conditions:{NEW},itemLocationCountry:GB,priceCurrency:GBP" });
    bump("ebay"); const r = await fetch(`${EB}/item_summary/search?${p}`, eh(token)); if (!r.ok) { await r.body?.cancel(); return { q: it.q, error: r.status }; }
    const j = await r.json(), has = (t: string, w: string) => t.includes(String(w).toLowerCase());
    const hit = (j.itemSummaries ?? []).filter((x: Any) => { const t = L.norm(x.title ?? ""); return (it.must ?? []).every((w: string) => String(w).split("|").some((v) => has(t, v))) && !(it.not ?? []).some((w: string) => has(t, w)); });
    const rows = await Promise.all(hit.slice(0, 6).map(async (x: Any) => {
      bump("ebay"); const d = await fetch(`${EB}/item/${encodeURIComponent(x.itemId)}`, eh(token)); if (!d.ok) { await d.body?.cancel(); return null; }
      const y = await d.json(), sold = Number(y.estimatedAvailabilities?.[0]?.estimatedSoldQuantity ?? 0), days = Math.max(7, (Date.now() - Date.parse(y.itemCreationDate ?? "")) / 86400000);
      return { t: String(y.title ?? "").slice(0, 70), p: Math.round((Number(y.price?.value ?? 0) + Number(y.shippingOptions?.[0]?.shippingCost?.value ?? 0)) * 100) / 100, sold, days: Math.round(days), pm: Math.round(sold / days * 30 * 10) / 10 };
    }));
    const ok = rows.filter(Boolean) as Any[], prices = hit.map((x: Any) => Number(x.price?.value ?? 0) + Number(x.shippingOptions?.[0]?.shippingCost?.value ?? 0)).sort((a: number, b: number) => a - b);
    return { q: it.q, total: j.total, matched: hit.length, p25: quantile(prices, 0.25), p50: quantile(prices, 0.5), sold_pm: Math.round(ok.reduce((a, x) => a + x.pm, 0) * 10) / 10, rows: ok };
  }));
}

async function save(item: Any, g: Gem, p: Priced, status: string, reason: string, msg: string | null) {
  await sb("gem_seen?on_conflict=item_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ item_id: item.itemId, gem_id: g.id, title: String(item.title ?? "").slice(0, 200), url: item.itemWebUrl?.split("?")[0] ?? null,
    all_in: p.allIn, offer: p.offer, profit: p.profit, verdict: p.verdict, status, reason, msg_id: msg, collection: p.collection, location: item.itemLocation?.postalCode ?? item.itemLocation?.city ?? null, listed_at: item.itemCreationDate ?? null, updated_at: new Date().toISOString() }) });
}
function card(item: Any, d: Any, g: Gem, p: Priced, aiOk: boolean, age: number | null, role: string | null, was: number | null, noCh: boolean, cp: L.Coupon | null) {
  const url = item.itemWebUrl?.split("?")[0], id = String(item.itemId).split("|")[1], deal = p.verdict === "deal", s = d.seller ?? item.seller ?? {};
  const sold = `https://www.ebay.co.uk/sch/i.html?_nkw=${encodeURIComponent(g.sold_query ?? g.name)}&LH_Sold=1&LH_Complete=1&LH_BIN=1&LH_PrefLoc=1&LH_ItemCondition=3000`;
  const pay = `https://pay.ebay.co.uk/rxo?action=create&rypsvc=true&pagename=ryp&item=${id}&TransactionId=-1`;
  const where = [d.itemLocation?.city, String(d.itemLocation?.postalCode ?? "").replace(/\*+/g, "")].filter(Boolean).join(" · ");
  return {
    content: role ? `<@&${role}> 💎 ${g.name} · ${money(p.allIn)} · ~${money(p.profit)} profit` : undefined,
    allowed_mentions: role ? { parse: [], roles: [role] } : { parse: [] }, flags: role ? 0 : 4096,
    embeds: [{
      title: `${deal ? "💎 GEM" : "💬 SEND AN OFFER"} · ${g.name}`.slice(0, 250), url, color: deal ? 0x3498DB : 0x95A5A6, description: String(item.title ?? "").slice(0, 200),
      fields: [
        { name: deal ? "Buy" : "Offer", value: deal ? `**${money(p.allIn)}** ${p.collection ? "(collection or ask about postage)" : p.ship ? "delivered" : "free delivery"}` : `**£${p.offer}** (asking ${money(p.allIn - p.ship)}${p.ship ? ` + ${money(p.ship)} post` : ""})`, inline: true },
        { name: "Used ones sell for", value: `~${money(Number(g.typical))}\n(${g.price_src === "ask" ? "our guess from asking prices" : "sold prices checked"} ${new Date(g.checked_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })})`, inline: true },
        { name: "Profit", value: `**~${money(p.profit)}**\n(after fees + ~£${g.post} postage)`, inline: true },
        { name: "Seller", value: `${s.feedbackPercentage ?? "?"}% (${s.feedbackScore ?? "?"})${s.sellerAccountType ? ` · ${String(s.sellerAccountType).toLowerCase()}` : ""}${where ? ` · 📍 ${where}` : ""}`, inline: false },
        ...(cp ? [{ name: "🎟️ Discount code", value: `Type **${cp.code}** at checkout: £${cp.off.toFixed(2)} off, already taken off the price above${cp.until ? ` (ends ${new Date(cp.until).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })})` : ""}.`, inline: false }] : L.maybeCode(d) ? [{ name: "🎟️ Discount code", value: L.maybeCode(d), inline: false }] : []),
        ...(was !== null && was > p.allIn ? [{ name: "📉 Price dropped", value: `Was ${money(was)}, now ${money(p.allIn)}.`, inline: false }] : []),
        ...(g.note || noCh || (age ?? 0) > 21 * 1440 ? [{ name: "Check first", value: [noCh ? "No charger: about £12 for one is already taken off the profit." : "", (age ?? 0) > 21 * 1440 ? `Listed ${Math.round((age ?? 0) / 1440)} days ago, so read it carefully, ask what's wrong with it, and try a lower offer.` : "", g.note ?? ""].filter(Boolean).join("\n"), inline: false }] : []),
        { name: "Links", value: `[Listing](${url})${deal ? ` · [⚡ Checkout](${pay})` : ""} · [Sold prices](${sold})`, inline: false },
      ],
      ...(item.image?.imageUrl ? { thumbnail: { url: item.image.imageUrl } } : {}),
      footer: { text: `${age === null ? "" : age < 120 ? `Listed ${age} min ago · ` : age < 2880 ? `Listed ${Math.round(age / 60)}h ago · ` : `Listed ${Math.round(age / 1440)} days ago · `}${aiOk ? "🤖 AI read the listing" : "⚠️ not AI-checked, read it carefully"}` }, timestamp: new Date().toISOString(),
    }],
  };
}
