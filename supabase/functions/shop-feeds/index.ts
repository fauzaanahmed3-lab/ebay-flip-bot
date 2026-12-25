// Shop feeds: reads the PUBLIC product feeds that small UK shops publish (Shopify /products.json, WooCommerce store API) and
// compares every price with our two watch lists (used tech = gem_watch, sealed/new = restock_watch).
// Polite on purpose: robots.txt is checked first and respected, each shop is read about every 4 hours, a few pages at most, honest user agent.
// Modes: run (default, pg_cron every 2 minutes, 2 shops a time) · probe (owner key, POST {shops:[{domain,name,category}]}) · dry&domain=x · health
// deno-lint-ignore-file no-explicit-any
import * as L from "../ebay-scanner/logic.ts";
import { Gem, matchGem, RULES, rx, textCheck } from "../gem-scanner/gems.ts";
import { askAi, post } from "../gem-scanner/shared.ts";
import { BAD_COLLECTION, changes, fromShopify, fromWoo, GAME_ONLY, GOOD_COLLECTION, Item, itemText, NEVER, robotsAllows, vatFix } from "./feeds.ts";
type Any = any;
const SB_URL = Deno.env.get("SUPABASE_URL")!, SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const UA = { "User-Agent": "Mozilla/5.0 (compatible; UKDealReader/1.0; reads public product feeds every few hours)", Accept: "application/json" };
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  const t = await r.text(); if (!r.ok) throw new Error(`db ${path.split("?")[0]} ${r.status}: ${t.slice(0, 160)}`); return t ? JSON.parse(t) : null;
}
const get = (u: string, ms = 9000) => fetch(u, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(ms) });
async function json(u: string, ms = 9000): Promise<Any | null> {
  const r = await get(u, ms); if (!r.ok || !/json/i.test(r.headers.get("content-type") ?? "")) { await r.body?.cancel(); return null; }
  return await r.json().catch(() => null);
}
const usageDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const money = (n: number) => `£${Math.round(n).toLocaleString("en-GB")}`;

async function probe(s: Any): Promise<Any> {
  const domain = String(s.domain).toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  const row: Any = { domain, name: s.name ?? domain, category: s.category ?? null, cond: s.cond ?? null, active: false, note: null, probed_at: new Date().toISOString() };
  for (const host of [`www.${domain}`, domain]) {
    try {
      const rb = await get(`https://${host}/robots.txt`, 7000).catch(() => null); const robots = rb?.ok && !/html/i.test(rb.headers.get("content-type") ?? "") ? (await rb.text()).slice(0, 60000) : (await rb?.body?.cancel(), "");
      if (robotsAllows(robots, "/products.json")) {
        const j = await json(`https://${host}/products.json?limit=5`);
        if (j?.products?.length) {
          const meta = await json(`https://${host}/meta.json`, 6000).catch(() => null);
          if (meta?.currency && meta.currency !== "GBP") return { ...row, host, platform: "shopify", note: `prices in ${meta.currency}` };
          const cs = robotsAllows(robots, "/collections.json") ? await json(`https://${host}/collections.json?limit=250`, 8000).catch(() => null) : null;
          const cols = (cs?.collections ?? []).filter((c: Any) => GOOD_COLLECTION.test(c.handle) && !BAD_COLLECTION.test(c.handle) && (c.products_count ?? 1) > 0).sort((a: Any, b: Any) => (b.products_count ?? 0) - (a.products_count ?? 0)).slice(0, 4).map((c: Any) => c.handle);
          return { ...row, host, platform: "shopify", active: true, products: meta?.published_products_count ?? null, collections: cols };
        }
      } else row.note = "robots.txt says no";
      if (robotsAllows(robots, "/wp-json/wc/store/v1/products")) {
        const w = await json(`https://${host}/wp-json/wc/store/v1/products?per_page=5`);
        if (Array.isArray(w) && w.length && w[0].prices) {
          if (w[0].prices.currency_code !== "GBP") return { ...row, host, platform: "woo", note: `prices in ${w[0].prices.currency_code}` };
          return { ...row, host, platform: "woo", active: true, collections: [] };
        }
      } else row.note = "robots.txt says no";
    } catch (e) { row.note = (e as Error).message.slice(0, 80); }
  }
  return { ...row, note: row.note ?? "no public feed" };
}
async function readShop(s: Any): Promise<Item[]> {
  const base = `https://${s.host}`, all = new Map<string, Item>();
  const add = (x: Item[]) => { for (const i of x) if (!all.has(i.id) || i.used) all.set(i.id, i); };
  if (s.platform === "shopify") {
    const pages = Math.min(3, Math.max(1, Math.ceil((s.products ?? 250) / 250)));
    for (let p = 1; p <= pages; p++) { const j = await json(`${base}/products.json?limit=250&page=${p}`, 14000); if (!j?.products?.length) break; add(fromShopify(s.host, j.products)); if (j.products.length < 250) break; }
    for (const c of (s.products ?? 0) > pages * 250 ? (s.collections ?? []) : []) { const j = await json(`${base}/collections/${c}/products.json?limit=250`, 14000).catch(() => null); if (j?.products) add(fromShopify(s.host, j.products, c)); }
  } else for (let p = 1; p <= 3; p++) { const j = await json(`${base}/wp-json/wc/store/v1/products?per_page=100&page=${p}&orderby=date`, 14000); if (!Array.isArray(j) || !j.length) break; add(fromWoo(s.host, j)); if (j.length < 100) break; }
  const out = [...all.values()]; s.vat = vatFix(out); if (/used|refurb/.test(s.cond ?? "")) for (const i of out) i.used = true;
  return out;
}
// a price cut goes through the normal deal engine: AI read, live eBay price, profit, then the right channel
const deal = (i: Item, s: Any) => ({ id: `shop:${i.id}:${Math.round(i.price)}`, source: "shop", title: i.title, link: i.url, merchant: s.name, price: i.price, category: s.category ?? "", posted_at: new Date().toISOString(),
  desc: `Sold by the UK shop ${s.name}. Price now £${i.price}${i.was ? `, was £${i.was}` : ""}. ${itemText(i).slice(0, 500)}`, glitchWords: false, img: i.img, was: i.was });
type Hit = { i: Item; kind: "gem" | "stock"; name: string; sells: number; profit: number; w: Any };
function judge(i: Item, gems: Gem[], watch: Any[]): Hit | null {
  if (NEVER.test(i.title) || GAME_ONLY.test(i.title)) return null;
  const cost = i.price + 5;                                     // most small shops charge about a fiver for postage
  const g = matchGem(gems, null, i.title);
  if (g) {
    const profit = Math.round(L.netSale(Number(g.typical)) - Number(g.post) - 1 - cost);
    if (cost <= RULES.maxBuy && cost >= Number(g.typical) * RULES.tooCheap && profit >= Math.max(Number(g.min_profit), RULES.minRoi * cost)) return { i, kind: "gem", name: g.name, sells: Number(g.typical), profit, w: g };
  }
  if (!i.used) {
    const t = L.norm(i.title).replace(/-/g, " ");
    for (const w of watch) {
      if (!rx(w.match).test(t) || (w.not_match && rx(w.not_match).test(t))) continue;
      const profit = Math.round(L.netSale(Number(w.resale)) - Number(w.post) - 1 - cost);
      return cost >= Number(w.rrp) * 0.5 && profit >= Number(w.min_profit ?? 15) && (!w.buy_max || cost <= Number(w.buy_max) + 5) ? { i, kind: "stock", name: w.name, sells: Number(w.resale), profit, w } : null;
    }
  }
  return null;
}
function card(h: Hit, shop: Any, role: string | null, aiOk: boolean) {
  const sold = `https://www.ebay.co.uk/sch/i.html?_nkw=${encodeURIComponent(h.w.sold_query ?? h.name)}&LH_Sold=1&LH_Complete=1&LH_PrefLoc=1${h.kind === "stock" ? "&LH_ItemCondition=1000" : "&LH_ItemCondition=3000"}`;
  return { content: role ? `<@&${role}> 🏪 ${h.name} · ${money(h.i.price)} at ${shop.name} · ~${money(h.profit)} profit` : undefined, allowed_mentions: role ? { parse: [], roles: [role] } : { parse: [] }, flags: role ? 0 : 4096,
    embeds: [{ title: `🏪 SHOP FIND · ${h.name}`.slice(0, 250), url: h.i.url, color: 0x9B59B6, description: h.i.title.slice(0, 220), fields: [
      { name: "Buy", value: `**${money(h.i.price)}** at ${shop.name}\n(+ postage)`, inline: true }, { name: h.kind === "gem" ? "Used ones sell for" : "Sells new for", value: `~${money(h.sells)}`, inline: true }, { name: "Profit", value: `**~${money(h.profit)}**\n(after fees and postage)`, inline: true },
      ...(h.w.note ? [{ name: "Check first", value: h.w.note, inline: false }] : []), { name: "Links", value: `[Shop page](${h.i.url}) · [eBay sold prices](${sold})`, inline: false }],
      ...(h.i.img ? { thumbnail: { url: h.i.img } } : {}), footer: { text: `From the shop's own product feed${h.i.used ? " · used or refurbished" : ""} · ${aiOk ? "🤖 AI read the page" : "⚠️ not AI-checked"}` }, timestamp: new Date().toISOString() }] };
}

Deno.serve(async (req) => {
  const u = new URL(req.url), mode = u.searchParams.get("mode") ?? "run", log: string[] = [], use: Record<string, number> = {}, bump = (k: string) => (use[k] = (use[k] ?? 0) + 1);
  try {
    if (mode === "probe") {
      const k = (await sb("bot_state?select=value&key=eq.owner_key"))?.[0]?.value; if (!k || req.headers.get("x-owner-key") !== k) return Response.json({ error: "owner key needed" }, { status: 403 });
      const rows = await Promise.all((((await req.json()).shops ?? []) as Any[]).slice(0, 25).map(probe));
      await sb("shop_feeds?on_conflict=domain", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(rows.map((r) => ({ host: null, platform: null, products: null, collections: [], ...r }))) });
      return Response.json({ mode, ok: rows.filter((r) => r.active).length, rows: rows.map((r) => `${r.domain}: ${r.active ? `${r.platform} ${r.products ?? "?"} [${r.collections}]` : r.note}`) });
    }
    const dry = mode === "dry", one = u.searchParams.get("domain");
    if (mode !== "run") { const k = (await sb("bot_state?select=value&key=eq.owner_key"))?.[0]?.value; if (!k || req.headers.get("x-owner-key") !== k) return Response.json({ error: "owner key needed" }, { status: 403 }); }
    else await sb("bot_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: "feeds_last_run", value: new Date().toISOString() }) });   // the heartbeat reads this: "no shop due" is fine, no run at all isn't
    const due = await sb(`shop_feeds?select=*&active=eq.true${one ? `&domain=eq.${one}` : `&or=(last_at.is.null,last_at.lt.${new Date(Date.now() - 4 * 3600e3).toISOString()})`}&order=last_at.asc.nullsfirst&limit=2`) ?? [];
    if (!due.length) return Response.json({ skipped: "no shop due" });
    // claim them first: if a huge shop runs out of CPU, the next run moves on instead of getting stuck on it (10 failures in a row = switched off)
    if (!dry) await Promise.all(due.map((s: Any) => sb(`shop_feeds?domain=eq.${s.domain}`, { method: "PATCH", body: JSON.stringify({ last_at: new Date().toISOString(), fails: (s.fails ?? 0) + 1, ...((s.fails ?? 0) >= 9 ? { active: false, note: "10 failures in a row" } : {}) }) })));
    const adj = (r: Any, k: string) => ({ ...r, [k]: Math.round(Number(r[k]) * Number(r.adj ?? 1)) });
    const [g0, w0, st0] = await Promise.all([sb("gem_watch?select=id,name,match,not_match,typical,post,min_profit,note,sold_query,sweep,adj&active=eq.true&order=sort.asc"), sb("restock_watch?select=id,name,match,not_match,rrp,resale,post,min_profit,buy_max,note,sold_query,kind,adj&active=eq.true&order=sort.asc"), sb("bot_state?select=key,value&key=in.(engine_channels,ping_roles,feeds_config)")]);
    const gems = (g0 ?? []).map((g: Any) => adj(g, "typical")), watch = (w0 ?? []).map((w: Any) => adj(w, "resale")), st = Object.fromEntries((st0 ?? []).map((r: Any) => [r.key, r.value]));
    if (JSON.parse(st.feeds_config ?? "{}").on === false && !dry) return Response.json({ skipped: "switched off" });
    const CH = JSON.parse(st.engine_channels ?? "{}"), ROLE = JSON.parse(st.ping_roles ?? "{}"), out: Any[] = [];
    for (const s of due) {
      const t0 = Date.now(); let items: Item[] = [], err: string | null = null;
      try { items = await readShop(s); } catch (e) { err = (e as Error).message.slice(0, 100); }
      const hits = items.map((i) => judge(i, gems, watch)).filter(Boolean).sort((a, b) => b!.profit - a!.profit).slice(0, 25) as Hit[];
      const old = new Map<string, number>(hits.length ? ((await sb(`shop_hits?select=id,price&id=in.(${encodeURIComponent(hits.map((h) => `"${h.i.id}"`).join(","))})`)) ?? []).map((r: Any) => [r.id, Number(r.price)]) : []);
      const fresh = hits.filter((h) => !old.has(h.i.id) || h.i.price <= old.get(h.i.id)! - 5).slice(0, 6); let posted = 0;
      for (const h of fresh) {
        const text = itemText(h.i); let why = textCheck({ conditionId: "3000", condition: "Used", description: text, title: h.i.title }), ai: Any = null;
        if (!why) { ai = await askAi({ ...h.w, name: h.name }, h.i.title, `Sold by a shop (${s.name}) for £${h.i.price}. ${text}`, bump, log); if (ai && !ai.ok) why = `AI: ${ai.why}`; if (!ai) { log.push(`${h.i.title.slice(0, 40)}: AI busy, next time`); continue; } }
        const role = !why && ai && h.profit >= 40 ? (h.kind === "gem" ? ROLE.gems : ROLE.drops) : null; let msg: string | null = null;
        if (!why && !dry) { msg = await post(CH[h.kind === "gem" ? "gems" : h.w.kind === "season" ? "season" : "stock"], card(h, s, role ?? null, !!ai), log); if (msg) posted++; }
        if (!dry) await sb("shop_hits?on_conflict=id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ id: h.i.id, domain: s.domain, watch_id: h.w.id, title: h.i.title, url: h.i.url, price: h.i.price, profit: h.profit, status: why ? "rejected" : "posted", reason: why, msg_id: msg, updated_at: new Date().toISOString() }) });
        out.push({ shop: s.domain, title: h.i.title, price: h.i.price, name: h.name, profit: h.profit, result: why ?? "post" });
      }
      // price cuts and first-seen bargains (new items only) go to the deal engine to be priced on eBay
      const ch = changes(items, s.prices ?? null), taken = new Set(hits.map((h) => h.i.id));
      // one size/colour per product, and whatever doesn't fit this time keeps its old price so the next visit still sees the cut
      const one = (a: Item[]) => { const u = new Set<string>(); return a.filter((i) => { const k = i.url.split("?")[0]; return !taken.has(i.id) && !u.has(k) && !!u.add(k); }); };
      const cuts = one(ch.drops.filter((i) => !i.used)), cut = cuts.slice(0, 8), bar = one(ch.bargains).slice(0, 12);
      for (const i of cuts.slice(8, 60)) ch.now[i.id.slice(i.id.indexOf(":") + 1)] = i.was!;
      const row = (i: Item, stage: string, reason: string) => { const d = deal(i, s); return { id: d.id, source: d.source, title: d.title, link: d.link, merchant: d.merchant, price: d.price, category: d.category, posted_at: d.posted_at, stage, reason, ai: { deal: d } }; };
      const rows = [...cut.map((i) => row(i, "pending_ai", `shop price cut from £${i.was}`)), ...bar.map((i) => row(i, "scout", `shop sale price, was £${i.was}`))];
      if (!dry && rows.length) await sb("shop_deals?on_conflict=id", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify(rows) });
      if (dry) for (const r of rows) out.push({ shop: s.domain, title: r.title, price: r.price, name: r.reason, profit: null, result: r.stage });
      if (!dry) await sb(`shop_feeds?domain=eq.${s.domain}`, { method: "PATCH", body: JSON.stringify({ last_at: new Date().toISOString(), last_n: items.length, fails: err || !items.length ? (s.fails ?? 0) + 1 : 0, note: err, ...(items.length ? { prices: ch.now } : {}), ...((err || !items.length) && (s.fails ?? 0) >= 9 ? { active: false } : {}) }) });
      log.push(`${s.domain}: ${items.length} items, ${hits.length} cheap, ${fresh.length} new, ${posted} posted, ${cut.length} price cuts, ${bar.length} bargains to check${s.vat ? " (+VAT added)" : ""} (${Date.now() - t0} ms)${err ? ` ⚠️ ${err}` : ""}`);
    }
    if (Object.keys(use).length) await sb("rpc/bump_usage", { method: "POST", body: JSON.stringify({ p_day: usageDay(), p_rows: Object.entries(use).map(([name, calls]) => ({ name, calls, limited: 0 })) }) }).catch(() => {});
    return Response.json({ mode, out, log });
  } catch (e) { return Response.json({ error: (e as Error).message, log }, { status: 500 }); }
});
