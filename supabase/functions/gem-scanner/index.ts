// Hidden gems: used eBay UK items outside the consoles (graphics cards, memory, SSDs, Mac minis, DJ controllers, Sonos, PSVR2, coffee machines).
// pg_cron calls it every minute; each search has its own rhythm (gems.ts SWEEPS) so it fits inside the daily eBay limit.
// search -> title match + price (table gem_watch, sold prices checked by hand) -> full listing text -> AI check -> 💎 hidden-gems.
// Unlike the console scanner it checks BEFORE posting: these sell slower, so quality beats a 2-second head start.
// Also (1) re-checks asking prices for two watched products an hour and nudges our sell prices up or down with the market, and
// (2) ?mode=demand (owner key): how well a product sells in the UK, from eBay's own "sold" counters. Used to vet AliExpress ideas.
// Modes: run (default) · dry (&all=1 = every search now; no posts, no writes) · demand · health
// deno-lint-ignore-file no-explicit-any
import * as L from "../ebay-scanner/logic.ts";
import { AI_PROMPT, clampAdj, due, Gem, listedMin, matchGem, priceGem, Priced, quantile, RULES, sellerOk, SWEEPS, Sweep, textCheck } from "./gems.ts";
type Any = any;
const SB_URL = Deno.env.get("SUPABASE_URL")!, SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GEMINI = () => Deno.env.get("GEMINI_API_KEY") ?? "", BOT = () => Deno.env.get("DISCORD_BOT_TOKEN") ?? "";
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
    const st: Record<string, string> = Object.fromEntries((await sb("bot_state?select=key,value&key=in.(ebay_app_token,ebay_limit,engine_channels,ping_roles,gem_config)") ?? []).map((r: Any) => [r.key, r.value]));
    const cfg = { on: true, dayStop: 4700, ...JSON.parse(st.gem_config ?? "{}") }, limit = Number(st.ebay_limit ?? 5000);
    if (!cfg.on && !dry) return Response.json({ skipped: "switched off" });
    const tk = JSON.parse(st.ebay_app_token ?? "{}");
    if (!tk.t || Date.parse(tk.exp) < Date.now() + 60000) return Response.json({ skipped: "eBay token not fresh" });
    const fast = limit >= 9000, now = new Date();
    const hour = Number(now.toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }));
    if (mode === "demand") {
      const k = (await sb("bot_state?select=value&key=eq.owner_key"))?.[0]?.value;
      if (!k || req.headers.get("x-owner-key") !== k) return Response.json({ error: "owner key needed" }, { status: 403 });
      const out = await demand(tk.t, (await req.json()).items ?? [], bump);
      await count(use); return Response.json({ mode, out, use });
    }
    const m = now.getUTCMinutes(), tracking = !dry && (m === 12 || m === 42);
    const jobs: Sweep[] = u.searchParams.get("all") === "1" ? SWEEPS : due(SWEEPS, hour, m, fast);
    if (!jobs.length && !tracking) return Response.json({ skipped: "nothing due" });
    const used = (await sb(`api_usage?select=calls&name=eq.ebay&day=eq.${usageDay()}`))?.[0]?.calls ?? 0;
    if (used >= (fast ? limit * 0.94 : cfg.dayStop)) return Response.json({ skipped: `eBay calls low (${used})` });
    if (tracking) { await track(tk.t, bump, log).catch((e) => log.push(`track: ${e.message}`)); if (!jobs.length) { await count(use); return Response.json({ mode, tracked: true, log }); } }
    const gems: Gem[] = (await sb("gem_watch?select=*&active=eq.true&order=sort.asc") ?? []).map((g: Gem) => ({ ...g, typical: Math.round(Number(g.typical) * Number(g.adj ?? 1)) }));
    if (mode === "health") return Response.json({ ok: true, gems: gems.length, jobs: jobs.map((j) => j.id), used, limit });
    const eb = async (url: string) => { bump("ebay"); return await fetch(`https://api.ebay.com${url}`, { headers: { Authorization: `Bearer ${tk.t}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" }, signal: AbortSignal.timeout(15000) }); };

    // 1. search + match + price
    type C = { item: Any; g: Gem; p: Priced };
    const cands: C[] = [], stats: Record<string, Any> = {};
    await Promise.all(jobs.map(async (s) => {
      const p = new URLSearchParams({ filter: `buyingOptions:{FIXED_PRICE},conditions:{NEW|USED},itemLocationCountry:GB,price:[${s.lo}..${s.hi}],priceCurrency:GBP`, sort: "newlyListed", limit: "200" });
      if (s.q) p.set("q", s.q); if (s.cat) p.set("category_ids", s.cat);
      const r = await eb(`/buy/browse/v1/item_summary/search?${p}`);
      if (!r.ok) { log.push(`⚠️ ${s.id}: eBay HTTP ${r.status}`); await r.body?.cancel(); return; }
      const items = (await r.json()).itemSummaries ?? []; const x = stats[s.id] = { listings: items.length, matched: 0, deals: 0, offers: 0, oldest_min: items.length ? listedMin(items[items.length - 1]) : null };
      for (const item of items) {
        const g = matchGem(gems, s.id, item.title ?? ""); if (!g) continue; x.matched++;
        const pr = priceGem(g, item); if (!pr.verdict) continue;
        if (!sellerOk(item)) { x.weak = (x.weak ?? 0) + 1; continue; }
        x[pr.verdict + "s"]++; cands.push({ item, g, p: pr });
      }
    }));
    // 2. only new ones (or £5+ cheaper than last time)
    let fresh = cands;
    if (cands.length) {
      const ids = cands.map((c) => `"${c.item.itemId}"`).join(",");
      const old = new Map<string, number>((await sb(`gem_seen?select=item_id,all_in&item_id=in.(${encodeURIComponent(ids)})`) ?? []).map((r: Any) => [r.item_id, Number(r.all_in)]));
      fresh = cands.filter((c) => !old.has(c.item.itemId) || c.p.allIn <= old.get(c.item.itemId)! - 5);
    }
    fresh.sort((a, b) => (a.p.verdict === b.p.verdict ? b.p.profit - a.p.profit : a.p.verdict === "deal" ? -1 : 1));
    // 3. full text + AI, best first
    const ch = JSON.parse(st.engine_channels ?? "{}").gems, role = JSON.parse(st.ping_roles ?? "{}").gems;
    const out: Any[] = []; let posts = 0;
    for (const { item, g, p } of fresh.slice(0, LOOKUPS)) {
      if (posts >= POSTS && !dry) break;                    // the rest stay unseen and come next run
      const r = await eb(`/buy/browse/v1/item/${encodeURIComponent(item.itemId)}`);
      if (!r.ok) { await r.body?.cancel(); if (r.status !== 404) log.push(`item HTTP ${r.status}`); if (r.status === 404 && !dry) await save(item, g, p, "rejected", "already gone", null); continue; }
      const d = await r.json();
      let why = L.ended(d) ? "already gone" : textCheck(d), ai: { ok: boolean; why: string } | null = null;
      if (!why) { ai = await askAi(g, item.title, L.listingText(d), bump, log); if (ai && !ai.ok) why = `AI: ${ai.why}`; }
      const age = listedMin(item), ping = !why && p.verdict === "deal" && !!ai && age !== null && age <= RULES.pingFreshMin;
      let msg: string | null = null;
      if (!why && !dry && ch) { msg = await post(ch, card(item, d, g, p, !!ai, age, ping ? role : null), log); if (msg) posts++; }
      if (!dry) await save(item, g, p, why ? "rejected" : "posted", why ?? ai?.why ?? "not AI-checked", msg);
      out.push({ title: item.title, gem: g.name, verdict: p.verdict, all_in: p.allIn, offer: p.offer, profit: p.profit, collection: p.collection, listed_min: age, result: why ?? "post", ping, url: item.itemWebUrl?.split("?")[0] });
    }
    await count(use);
    if (!dry) await sb("bot_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: "gem_last_run", value: JSON.stringify({ at: now.toISOString(), stats, posted: posts, log }) }) });
    return Response.json({ mode, stats, found: cands.length, fresh: fresh.length, out, use, log });
  } catch (e) { return Response.json({ error: (e as Error).message, log }, { status: 500 }); }
});

const count = (use: Record<string, number>) => sb("rpc/bump_usage", { method: "POST", body: JSON.stringify({ p_day: usageDay(), p_rows: Object.entries(use).map(([name, calls]) => ({ name, calls, limited: 0 })) }) }).catch(() => {});
const EB = "https://api.ebay.com/buy/browse/v1", eh = (t: string) => ({ headers: { Authorization: `Bearer ${t}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" }, signal: AbortSignal.timeout(15000) });

// re-check the product we looked at longest ago (gems first, then shop pings)
async function track(token: string, bump: (k: string) => void, log: string[]) {
  const oldest = async (t: string, extra = "") => (await sb(`${t}?select=*&active=eq.true${extra}&order=ask_at.asc.nullsfirst&limit=1`))?.[0];
  const [g, w] = await Promise.all([oldest("gem_watch"), oldest("restock_watch")]);
  for (const [table, r, cond, price] of [["gem_watch", g, "USED", g?.typical], ["restock_watch", w, "NEW", w?.resale]] as [string, Any, string, number][]) {
    if (!r) continue;
    const p = new URLSearchParams({ q: r.sold_query ?? r.name, limit: "100", filter: `buyingOptions:{FIXED_PRICE},conditions:{${cond}},itemLocationCountry:GB,price:[${Math.round(price * 0.45)}..${Math.round(price * 2)}],priceCurrency:GBP` });
    bump("ebay"); const res = await fetch(`${EB}/item_summary/search?${p}`, eh(token)); if (!res.ok) { await res.body?.cancel(); continue; }
    const re = new RegExp(r.match), no = r.not_match ? new RegExp(r.not_match) : null;
    const asks = ((await res.json()).itemSummaries ?? []).filter((i: Any) => { const t = L.norm(i.title ?? "").replace(/[-_/]/g, " ").replace(/\s+/g, " "); return re.test(t) && !(no && no.test(t)); })
      .map((i: Any) => Number(i.price?.value ?? 0) + Number(i.shippingOptions?.[0]?.shippingCost?.value ?? 0)).filter((x: number) => x > 0).sort((a: number, b: number) => a - b);
    const now = quantile(asks, 0.25), base = Number(r.ask_base ?? 0), ok = asks.length >= 6, adj = ok && base > 0 ? clampAdj(now, base) : Number(r.adj ?? 1);
    await sb(`${table}?id=eq.${encodeURIComponent(r.id)}`, { method: "PATCH", body: JSON.stringify({ ask_at: new Date().toISOString(), ask_n: asks.length, ...(ok ? { ask_now: now, ...(base > 0 ? { adj } : { ask_base: now, adj: 1 }) } : {}) }) });
    log.push(`📈 ${r.name}: asking ~£${Math.round(now)} (${asks.length} listed)${base ? `, was £${Math.round(base)}` : ""}`);
  }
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

async function askAi(g: Gem, title: string, text: string, bump: (k: string) => void, log: string[]): Promise<{ ok: boolean; why: string } | null> {
  for (const model of ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: "POST", headers: { "x-goog-api-key": GEMINI(), "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: AI_PROMPT(g, title, text) }] }], generationConfig: { temperature: 0, maxOutputTokens: 200, responseMimeType: "application/json" } }), signal: AbortSignal.timeout(12000) });
      if (!r.ok) { await r.body?.cancel(); continue; }
      bump(model);
      const t = ((await r.json()).candidates?.[0]?.content?.parts ?? []).filter((x: Any) => !x.thought).map((x: Any) => x.text ?? "").join("");
      const j = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)); return { ok: j.ok !== false, why: String(j.why ?? "").slice(0, 120) };
    } catch (e) { log.push(`${model}: ${(e as Error).message.slice(0, 60)}`); }
  }
  return null;
}
async function save(item: Any, g: Gem, p: Priced, status: string, reason: string, msg: string | null) {
  await sb("gem_seen?on_conflict=item_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ item_id: item.itemId, gem_id: g.id, title: String(item.title ?? "").slice(0, 200), url: item.itemWebUrl?.split("?")[0] ?? null,
    all_in: p.allIn, offer: p.offer, profit: p.profit, verdict: p.verdict, status, reason, msg_id: msg, collection: p.collection, location: item.itemLocation?.postalCode ?? item.itemLocation?.city ?? null, listed_at: item.itemCreationDate ?? null, updated_at: new Date().toISOString() }) });
}
async function post(ch: string, payload: unknown, log: string[]): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`https://discord.com/api/v10/channels/${ch}/messages`, { method: "POST", headers: { Authorization: `Bot ${BOT()}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return `${ch}:${j.id}`;
    if (r.status === 429) { await new Promise((x) => setTimeout(x, (Number(j.retry_after ?? 2) + 0.3) * 1000)); continue; }
    log.push(`discord HTTP ${r.status}`); break;
  }
  return null;
}
function card(item: Any, d: Any, g: Gem, p: Priced, aiOk: boolean, age: number | null, role: string | null) {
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
        { name: "Used ones sell for", value: `~${money(Number(g.typical))}\n(sold prices checked ${new Date(g.checked_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })})`, inline: true },
        { name: "Profit", value: `**~${money(p.profit)}**\n(after fees + ~£${g.post} postage)`, inline: true },
        { name: "Seller", value: `${s.feedbackPercentage ?? "?"}% (${s.feedbackScore ?? "?"})${s.sellerAccountType ? ` · ${String(s.sellerAccountType).toLowerCase()}` : ""}${where ? ` · 📍 ${where}` : ""}`, inline: false },
        ...(g.note ? [{ name: "Check first", value: g.note, inline: false }] : []),
        { name: "Links", value: `[Listing](${url})${deal ? ` · [⚡ Checkout](${pay})` : ""} · [Sold prices](${sold})`, inline: false },
      ],
      ...(item.image?.imageUrl ? { thumbnail: { url: item.image.imageUrl } } : {}),
      footer: { text: `${age === null ? "" : age < 120 ? `Listed ${age} min ago · ` : `Listed ${Math.round(age / 60)}h ago · `}${aiOk ? "🤖 AI read the listing" : "⚠️ not AI-checked, read it carefully"}` }, timestamp: new Date().toISOString(),
    }],
  };
}
