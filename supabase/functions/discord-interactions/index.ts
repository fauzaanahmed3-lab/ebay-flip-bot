// Discord deal tracker (9 Dec 2026). Members log what they bought / sold with slash commands; every reply is
// private (ephemeral: only that member sees it). The owner sees everyone's entries in 🔎 track-your-deals and via /owed.
// Discord calls this function directly (verify_jwt false); every request is checked with the app's PUBLIC key.
// Settings live in bot_state: discord_public_key, discord_app_id, tracker_cfg {"pct":15,"owner_channel":"<id>"}.
// The bot token (only needed to register the commands and post to the owner channel) is the Edge secret DISCORD_BOT_TOKEN.
// 23 Dec 2026: ping buttons (🔔 choose-your-pings: each button adds/removes a role) and /check (what does it sell for, max to pay: our price lists first, then live eBay for anything else).
// 25 Dec 2026: "I bought this" (hold or right-click any deal card -> Apps) opens a small form that's already filled in · /undo · works only in our server ·
//   /check no longer gives a console's price for a controller, strap or game · owner modes need the owner key.
import nacl from "https://esm.sh/tweetnacl@1.0.3";
import CONFIG_FILE from "../../../categories.json" with { type: "json" };   // console prices, same file the scanner uses

type Any = any; // deno-lint-ignore no-explicit-any
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TOKEN = Deno.env.get("DISCORD_BOT_TOKEN") ?? "";
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const DISCORD = "https://discord.com/api/v10";
const EPHEMERAL = 64;
const GUILD = "1567311167477518338";

async function sb(path: string, init: RequestInit = {}): Promise<Any> {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbH, ...(init.headers ?? {}) } });
  if (!r.ok) throw new Error(`db ${path.split("?")[0]} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
let STATE: Record<string, string> | null = null;
async function state(): Promise<Record<string, string>> {
  if (STATE?.discord_public_key && STATE?.discord_app_id) return STATE;   // keep re-reading until the app is set up
  const rows = await sb("bot_state?select=key,value&key=in.(discord_public_key,discord_app_id,tracker_cfg)") ?? [];
  STATE = Object.fromEntries(rows.map((r: Any) => [r.key, r.value]));
  return STATE;
}
const hex = (s: string) => new Uint8Array((s.match(/.{2}/g) ?? []).map((b) => parseInt(b, 16)));
const gbp = (n: number) => `£${Number(n).toFixed(2)}`;
const json = (o: Any, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const reply = (content: string) => json({ type: 4, data: { content: content.slice(0, 1990), flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
const opt = (i: Any, name: string) => (i.data.options ?? []).find((o: Any) => o.name === name)?.value;
const isOwner = (i: Any) => (BigInt(i.member?.permissions ?? "0") & 8n) === 8n;   // Administrator

export const COMMANDS = [
  { name: "bought", description: "Log something you bought from a deal here (only you can see this)", options: [
    { type: 3, name: "item", description: "What you bought, e.g. Quest 3 128GB", required: true, max_length: 100 },
    { type: 10, name: "price", description: "What you paid in total (£, incl. postage)", required: true, min_value: 0 } ] },
  { name: "sold", description: "Log that you sold something you logged with /bought (only you can see this)", options: [
    { type: 4, name: "deal", description: "Which item", required: true, autocomplete: true },
    { type: 10, name: "price", description: "What it sold for (£)", required: true, min_value: 0 },
    { type: 10, name: "costs", description: "Your selling costs: postage, packaging, fees (£). Leave empty if none", required: false, min_value: 0 } ] },
  { name: "I bought this", type: 3 },                          // hold (phone) or right-click (PC) a card -> Apps -> I bought this
  { name: "undo", description: "Remove the last thing you logged by mistake (only you can see this)" },
  { name: "mydeals", description: "See your logged deals and what you owe (only you can see this)" },
  { name: "check", description: "What does it sell for, and what's the most I should pay? (only you can see this)", options: [
    { type: 3, name: "item", description: "Anything: Quest 3 512GB, Sony XM5, RTX 4070, DJI Mini 3", required: true, max_length: 80 },
    { type: 10, name: "price", description: "The price you've been offered (£), to see your profit", required: false, min_value: 0 } ] },
  { name: "pings", description: "Choose which alerts ping you (only you can see this)" },
  { name: "owed", description: "Owner only: what everyone owes", default_member_permissions: "8" },
  { name: "paid", description: "Owner only: record a payment from a member", default_member_permissions: "8", options: [
    { type: 6, name: "member", description: "Who paid", required: true },
    { type: 10, name: "amount", description: "How much (£)", required: true, min_value: 0 } ] },
];

// the owner's copy of every entry goes to 🔒 bot-logs (owner-only) through the existing Vault webhook
async function ownerLog(text: string) {
  const hooks = await sb("rpc/scanner_hooks", { method: "POST", body: "{}" }).catch(() => null);
  if (!hooks?.logs) return;
  await fetch(hooks.logs, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "Flip Tracker", content: ("🔎 " + text).slice(0, 1990), allowed_mentions: { parse: [] }, flags: 4096 }),
  }).then((r) => r.body?.cancel()).catch(() => {});
}
const setState = (key: string, value: string) => sb("bot_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key, value }) });
const PERMS = "268520448";   // view channels, send messages, embed links, read history, manage roles

// One-time setup, run by pg_cron every few minutes until it succeeds. Needs only the bot token (Edge secret):
// reads the app's id + public key, points Discord's interactions at this function, registers the commands,
// and posts the "add the bot to the server" link to 🔒 bot-logs.
async function setup(): Promise<Any> {
  if (!TOKEN) return { ok: false, why: "DISCORD_BOT_TOKEN secret not set yet" };
  const H = { Authorization: `Bot ${TOKEN}`, "Content-Type": "application/json" };
  const me = await fetch(`${DISCORD}/applications/@me`, { headers: H });
  if (!me.ok) return { ok: false, step: "read app", status: me.status, body: (await me.text()).slice(0, 200) };
  const app = await me.json();
  await setState("discord_app_id", app.id);
  await setState("discord_public_key", app.verify_key);
  STATE = null;
  const url = `${SB_URL}/functions/v1/discord-interactions`;
  if (app.interactions_endpoint_url !== url) {
    const r = await fetch(`${DISCORD}/applications/@me`, { method: "PATCH", headers: H, body: JSON.stringify({ interactions_endpoint_url: url, description: "Log your flips privately: /bought, /sold, /mydeals" }) });
    if (!r.ok) return { ok: false, step: "set endpoint", status: r.status, body: (await r.text()).slice(0, 300) };
  }
  const reg = await register();
  if (!reg.ok) return { ok: false, step: "register commands", ...reg };
  const invite = `https://discord.com/oauth2/authorize?client_id=${app.id}&scope=bot+applications.commands&permissions=${PERMS}&guild_id=1567311167477518338&disable_guild_select=true`;
  await ownerLog(`**Flip Tracker is set up.** Last step: click this link and press **Authorize** to add it to the server:\n${invite}`);
  await setState("discord_setup_done", new Date().toISOString());
  return { ok: true, app: app.id, invite };
}
async function balance(userId: string): Promise<[number, number]> {
  const owed = (await sb(`tracked_deals?select=owed&user_id=eq.${userId}&owed=not.is.null`) ?? []).reduce((s: number, r: Any) => s + Number(r.owed), 0);
  const paid = (await sb(`tracker_payments?select=amount&user_id=eq.${userId}`) ?? []).reduce((s: number, r: Any) => s + Number(r.amount), 0);
  return [owed, paid];
}

// ---------- ping roles ----------
const PINGS: [string, string, string][] = [   // key in bot_state ping_roles, label, emoji
  ["hot", "Hot eBay deals", "🔴"], ["risky", "Risky + collection", "🎲"], ["restocks", "Console restocks", "🎮"],
  ["errors", "Price errors", "🎟️"], ["shop", "Shop deals (tech)", "🛒"], ["more", "LEGO, tools, home", "🛍️"],
  ["gems", "Hidden gems (GPUs etc.)", "💎"], ["drops", "In-stock pings + ACs", "📦"]];
async function pingRoles(): Promise<Record<string, string>> {
  return JSON.parse((await sb("bot_state?select=value&key=eq.ping_roles"))?.[0]?.value ?? "{}");
}
function pingPanel(roles: Record<string, string>, mine: string[] = [], showState = false) {
  const on = (k: string) => showState && mine.includes(roles[k]);
  const btn = PINGS.filter(([k]) => roles[k]).map(([k, label, emoji]) => ({ type: 2, style: on(k) ? 3 : 2, label: showState ? `${label}: ${on(k) ? "ON" : "OFF"}` : label, emoji: { name: emoji }, custom_id: `ping:${k}` }));
  const rows = [];
  for (let k = 0; k < btn.length; k += 3) rows.push({ type: 1, components: btn.slice(k, k + 3) });
  return rows;
}
async function togglePing(i: Any): Promise<Response> {
  const key = String(i.data.custom_id).slice(5), roles = await pingRoles(), role = roles[key], uid = i.member?.user?.id;
  if (!role || !uid) return reply("⚠️ That ping isn't set up yet.");
  const mine: string[] = i.member.roles ?? [], has = mine.includes(role);
  const r = await fetch(`${DISCORD}/guilds/${i.guild_id}/members/${uid}/roles/${role}`, { method: has ? "DELETE" : "PUT", headers: { Authorization: `Bot ${TOKEN}` } });
  await r.body?.cancel();
  if (!r.ok) return reply(`⚠️ Discord wouldn't let me change that (error ${r.status}). Tell mori.`);
  const now = has ? mine.filter((x) => x !== role) : [...mine, role];
  const data = { content: "**Your pings** (tap to switch on or off)", components: pingPanel(roles, now, true), flags: EPHEMERAL };
  // from the public panel: answer privately; from the private one: update it in place
  const isPrivate = ((i.message?.flags ?? 0) & EPHEMERAL) === EPHEMERAL;
  return json({ type: isPrivate ? 7 : 4, data });
}

// ---------- /check ----------
const buyerFee = (p: number) => 0.10 + 0.07 * Math.min(p, 20) + 0.04 * Math.max(0, Math.min(p, 300) - 20) + 0.02 * Math.max(0, Math.min(p, 4000) - 300);
const netSale = (shown: number) => { let p = shown; for (let k = 0; k < 4; k++) p = shown - buyerFee(p); return p; };
const POUND = (n: number) => `£${Math.round(n)}`;
async function check(q0: string, price: number | null): Promise<string> {
  const q = q0.toLowerCase().replace(/[-_]/g, " ").replace(/(\d) (gb|tb)\b/g, "$1$2").replace(/\bxm (\d)/g, "xm$1").replace(/\s+/g, " ").trim();
  const lines: string[] = [];
  const row = (name: string, sell: number, post: number, note: string) => {
    const keep = netSale(sell) - post - 1, max = keep - Math.max(20, sell * 0.12);
    lines.push(`**${name}** sells for ~${POUND(sell)} ${note}\nAfter fees and postage you keep ~${POUND(Math.max(keep, 0))}. ${max >= 5 ? `Try to pay **${POUND(max)} or less**.` : "**Not worth flipping on its own.**"}` +
      (price !== null ? `\nAt ${POUND(price)}: **${keep - price >= 0 ? "~" + POUND(keep - price) + " profit" : "~" + POUND(price - keep) + " LOSS"}** ${keep - price >= Math.max(20, sell * 0.12) ? "✅" : keep - price > 0 ? "🟡 thin" : "❌"}` : ""));
  };
  // "ps5 controller" or "quest 3 strap" isn't the console
  const accessory = /\b(controllers?|pads?|dualsense|joy ?cons?|straps?|portal|games?|docks?|cases?|stands?|chargers?|headsets?|remote|camera|covers?|cables?|skins?|faulty|spares?|box only|disc drive|ssd|memory|card|psvr2?|vr2)\b/.test(q) && !/\b(with|consoles?|bundle|\+)\b/.test(q) && !/quest.*headset/.test(q);
  if (!accessory) for (const c of (CONFIG_FILE as Any).categories.filter((c: Any) => c.enabled)) {
    if (c.must_have && !new RegExp(c.must_have).test(q)) continue;
    if (c.id === "ps5" && /\bpro\b/.test(q)) continue;
    const m = c.models.find((m: Any) => new RegExp(m.match).test(q));
    if (m && !new RegExp((c.wrong ?? []).slice(0, 4).join("|") || "(?!)").test(q)) row(`Used ${m.name}`, m.typical ?? m.strong, c.post_out, `(average sold price, checked ${c.prices_checked})`);
  }
  // the 200 used items and 90 new ones we track (sold prices checked by hand, nudged daily by asking prices)
  if (!lines.length) {
    const [gems, news] = await Promise.all([sb("gem_watch?select=name,match,not_match,typical,post,adj,checked_at&active=eq.true&order=sort.asc"), sb("restock_watch?select=name,match,not_match,resale,post,adj,checked_at&active=eq.true&order=sort.asc")]).catch(() => [[], []]);
    const on = (r: Any) => new RegExp(r.match).test(q) && !(r.not_match && new RegExp(r.not_match).test(q)), when = (r: Any) => new Date(r.checked_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    const g = (gems ?? []).find(on), n = (news ?? []).find(on);
    if (g) row(`Used ${g.name}`, Number(g.typical) * Number(g.adj ?? 1), Number(g.post), `(real sold prices, checked ${when(g)})`);
    if (n) row(`New ${n.name}`, Number(n.resale) * Number(n.adj ?? 1), Number(n.post), `(checked ${when(n)})`);
  }
  const words = q.replace(/[^a-z0-9. ]/g, "").split(" ").filter((w) => w.length > 1 && !["the", "and", "with", "used", "new", "for"].includes(w)).slice(0, 7);
  if (!lines.length && words.length) {
    // anything else: two live eBay searches (used and new), cheapest quarter of matching UK listings
    const tk = JSON.parse((await sb("bot_state?select=value&key=eq.ebay_app_token"))?.[0]?.value ?? "{}");
    if (tk.t && Date.parse(tk.exp) > Date.now() + 30000) {
      const junk = /\b(case|cover|box only|empty|faulty|spares?|parts|repair|broken|cracked|for |compatible|replacement|protector|manual|strap|skin|charger only|cable)\b/;
      const look = async (cond: string) => {
        const p = new URLSearchParams({ q: words.join(" "), limit: "100", filter: `buyingOptions:{FIXED_PRICE},conditions:{${cond}},itemLocationCountry:GB,price:[5..3000],priceCurrency:GBP` });
        const r = await fetch(`https://api.ebay.com/buy/browse/v1/item_summary/search?${p}`, { headers: { Authorization: `Bearer ${tk.t}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" }, signal: AbortSignal.timeout(9000) });
        if (!r.ok) { await r.body?.cancel(); return []; }
        const all = ((await r.json()).itemSummaries ?? []).filter((x: Any) => { const t = String(x.title ?? "").toLowerCase(); return words.every((w) => t.includes(w)) && (junk.test(q) || !junk.test(t)); })
          .map((x: Any) => Number(x.price?.value ?? 0) + Number(x.shippingOptions?.[0]?.shippingCost?.value ?? 0)).filter((x: number) => x > 0).sort((x: number, y: number) => x - y);
        const mid = all[Math.floor(all.length / 2)] ?? 0; return all.filter((x: number) => x >= mid * 0.4);       // drops accessories that slipped through
      };
      const [used, fresh] = await Promise.all([look("USED"), look("NEW")]);
      const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
      await sb("rpc/bump_usage", { method: "POST", body: JSON.stringify({ p_day: day, p_rows: [{ name: "ebay", calls: 2, limited: 0 }] }) }).catch(() => {});
      for (const [n, x] of [["Used", used], ["New", fresh]] as [string, number[]][]) if (x.length >= 4) { const v = x[Math.floor(x.length * 0.25)]; row(`${n} ${q0}`, v, v >= 300 ? 10 : v >= 60 ? 6 : 4, `(live: near the cheapest of ${x.length} UK listings. That's what sellers ask, so check the sold prices below)`); }
    }
  }
  if (!lines.length && words.length) {
    const rows = await sb(`price_book?select=product,query,condition,resale,n,checked_at&n=gte.5&resale=gt.0&${words.map((w) => `query=ilike.*${encodeURIComponent(w)}*`).join("&")}&order=n.desc&limit=3`).catch(() => []) ?? [];
    for (const r of rows) if (Number(r.resale) >= 30) row(`${r.condition === "new" ? "New" : "Used"} ${r.product ?? r.query}`, Number(r.resale), 7, `(near the cheapest of ${r.n} listings on ${String(r.checked_at).slice(0, 10)})`);
  }
  const link = `https://www.ebay.co.uk/sch/i.html?_nkw=${encodeURIComponent(q0)}&LH_Sold=1&LH_Complete=1&LH_PrefLoc=1`;
  return (lines.length ? lines.slice(0, 3).join("\n\n") : `I couldn't find enough UK listings for **${q0}**. Try fewer words, like the model name only.`) + `\n\n[See real sold prices on eBay](<${link}>) · [CeX price (same-day cash)](<https://uk.webuy.com/search?stext=${encodeURIComponent(q0)}>)`;
}

// what a deal card is about, from its own text ("🔴 Good deal · PS5 Slim Disc", "💎 GEM · RTX 3070", "🔥 SHOP FLIP · ...")
export function fromCard(m: Any): { item: string; price: string } {
  const e = m?.embeds?.[0] ?? {}, head = String(e.author?.name || e.title || ""), cut = head.split(" · ").slice(1).join(" · ") || head || String(m?.content ?? "");
  const buy = (e.fields ?? []).find((f: Any) => /^(buy|offer|.*price)$/i.test(String(f.name ?? "").replace(/^\W+/, "")))?.value ?? "";
  return { item: cut.replace(/<[^>]*>|[*_`]/g, "").trim().slice(0, 100), price: (String(buy).replace(/,/g, "").match(/£\s?(\d+(?:\.\d{1,2})?)/) ?? [])[1] ?? "" };
}
async function logBuy(uid: string, uname: string, item: string, price: number, bg: Promise<unknown>[]): Promise<Response> {
  const [row] = await sb("tracked_deals", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ user_id: uid, username: uname, item, bought: price }) });
  bg.push(ownerLog(`🛒 **${uname}** bought **${item}** for ${gbp(price)} (#${row.id})`));
  return reply(`✅ Logged **#${row.id} ${item}**, paid ${gbp(price)}.\nWhen it sells, type \`/sold\` and pick it from the list. Made a mistake? \`/undo\`. Only you (and the server owner) can see your deals.`);
}
async function handle(i: Any, bg: Promise<unknown>[]): Promise<Response> {
  // anyone can add a public bot to their own server and be admin there: only ours counts
  if (i.guild_id !== GUILD) return i.type === 4 ? json({ type: 8, data: { choices: [] } }) : reply("This bot only works in the eBay Flip Bot server.");
  if (i.type === 3 && String(i.data?.custom_id ?? "").startsWith("ping:")) return await togglePing(i);
  const cfg = JSON.parse((await state()).tracker_cfg ?? "{}");
  const pct = Number(cfg.pct ?? 15);
  const user = i.member?.user ?? i.user ?? {};
  const uid = String(user.id), uname = user.global_name || user.username || uid;
  const cmd = i.data?.name;

  if (i.type === 4 && cmd === "sold") {                       // autocomplete: the member's unsold items
    const typed = String((i.data.options ?? []).find((o: Any) => o.focused)?.value ?? "").toLowerCase();
    const rows = await sb(`tracked_deals?select=id,item,bought&user_id=eq.${uid}&sold=is.null&order=bought_at.desc&limit=25`) ?? [];
    return json({ type: 8, data: { choices: rows.filter((r: Any) => !typed || r.item.toLowerCase().includes(typed) || String(r.id) === typed)
      .map((r: Any) => ({ name: `#${r.id} ${r.item} (paid ${gbp(r.bought)})`.slice(0, 100), value: r.id })) } });
  }
  if (i.type === 2 && cmd === "I bought this") {
    const c = fromCard(Object.values(i.data.resolved?.messages ?? {})[0]);
    const box = (id: string, label: string, value: string, max: number) => ({ type: 1, components: [{ type: 4, custom_id: id, label, style: 1, required: true, max_length: max, ...(value ? { value } : {}) }] });
    return json({ type: 9, data: { custom_id: "bought", title: "I bought this", components: [box("item", "What did you buy?", c.item, 100), box("price", "What did you pay in total? (£, incl. postage)", c.price, 10)] } });
  }
  if (i.type === 5 && i.data?.custom_id === "bought") {
    const v = Object.fromEntries((i.data.components ?? []).flatMap((r: Any) => r.components ?? []).map((c: Any) => [c.custom_id, String(c.value ?? "")]));
    const price = Number(v.price.replace(/[£, ]/g, ""));
    if (!v.item.trim() || !Number.isFinite(price) || price < 0 || price > 20000) return reply("❌ I need a name and a price in pounds, like `240`. Please try again.");
    return await logBuy(uid, uname, v.item.trim(), price, bg);
  }
  if (cmd === "undo") {
    const [row] = await sb(`tracked_deals?select=*&user_id=eq.${uid}&order=bought_at.desc&limit=1`) ?? [];
    if (!row) return reply("There's nothing to undo.");
    if (Date.now() - Date.parse(row.sold_at ?? row.bought_at) > 86400000) return reply(`Your last entry (#${row.id} ${row.item}) is over a day old, so I left it alone. Ask mori if it needs changing.`);
    if (row.sold !== null) {
      await sb(`tracked_deals?id=eq.${row.id}`, { method: "PATCH", body: JSON.stringify({ sold: null, costs: null, sold_at: null, profit: null, owed: null }) });
      bg.push(ownerLog(`↩️ **${uname}** undid the sale of #${row.id} ${row.item}`)); return reply(`↩️ #${row.id} ${row.item} is back to **not sold yet**.`);
    }
    await sb(`tracked_deals?id=eq.${row.id}`, { method: "DELETE" });
    bg.push(ownerLog(`↩️ **${uname}** removed #${row.id} ${row.item} (${gbp(row.bought)})`)); return reply(`↩️ Removed #${row.id} ${row.item}.`);
  }
  if (cmd === "check") {                                       // answers "thinking..." at once, then fills in the price (eBay can take a few seconds)
    const p = opt(i, "price"), item = String(opt(i, "item") ?? "");
    bg.push((async () => {
      const text = await check(item, p === undefined ? null : Number(p)).catch((e) => `Something went wrong, try again in a minute. (${(e as Error).message.slice(0, 80)})`);
      await fetch(`${DISCORD}/webhooks/${i.application_id}/${i.token}/messages/@original`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: text.slice(0, 1990), allowed_mentions: { parse: [] } }) }).then((r) => r.body?.cancel());
    })());
    return json({ type: 5, data: { flags: EPHEMERAL } });
  }
  if (cmd === "pings") return json({ type: 4, data: { content: "**Your pings** (tap to switch on or off)", components: pingPanel(await pingRoles(), i.member?.roles ?? [], true), flags: EPHEMERAL } });
  if (cmd === "bought") {
    return await logBuy(uid, uname, String(opt(i, "item")).trim(), Number(opt(i, "price")), bg);
  }
  if (cmd === "sold") {
    const id = Number(opt(i, "deal")), price = Number(opt(i, "price")), costs = Number(opt(i, "costs") ?? 0);
    const [row] = await sb(`tracked_deals?select=*&id=eq.${id}&user_id=eq.${uid}`) ?? [];
    if (!row) return reply("❌ I couldn't find that item in your list. Use `/mydeals` to see your items.");
    if (row.sold !== null) return reply(`ℹ️ #${id} ${row.item} is already logged as sold for ${gbp(row.sold)}.`);
    const profit = Math.round((price - Number(row.bought) - costs) * 100) / 100;
    const owed = profit > 0 ? Math.round(profit * pct) / 100 : 0;
    await sb(`tracked_deals?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ sold: price, costs, sold_at: new Date().toISOString(), profit, owed }) });
    const [o, p] = await balance(uid);
    bg.push(ownerLog(`💷 **${uname}** sold **${row.item}** (#${id}): paid ${gbp(row.bought)}, sold ${gbp(price)}, costs ${gbp(costs)} → profit **${gbp(profit)}**, ${pct}% = **${gbp(owed)}** · total still owed ${gbp(Math.max(o - p, 0))}`));
    return reply(`✅ **#${id} ${row.item}** sold for ${gbp(price)}.\nPaid ${gbp(row.bought)} · costs ${gbp(costs)} → **profit ${gbp(profit)}**\n` +
      (owed > 0 ? `${pct}% to the server: **${gbp(owed)}**` : "No profit, so nothing owed 👍") + `\nTotal you still owe: **${gbp(Math.max(o - p, 0))}**`);
  }
  if (cmd === "mydeals") {
    const rows = await sb(`tracked_deals?select=*&user_id=eq.${uid}&order=bought_at.desc&limit=15`) ?? [];
    if (!rows.length) return reply("You haven't logged anything yet. When you buy from a deal here, hold (phone) or right-click (PC) the card, then Apps → I bought this.");
    const [o, p] = await balance(uid);
    const lines = rows.map((r: Any) => r.sold === null ? `⏳ #${r.id} ${r.item}: paid ${gbp(r.bought)} (not sold yet)`
      : `✅ #${r.id} ${r.item}: ${gbp(r.bought)} → ${gbp(r.sold)}, profit ${gbp(r.profit)}, owed ${gbp(r.owed)}`);
    return reply(`**Your deals** · owed in total ${gbp(o)} · paid ${gbp(p)} · **still owed ${gbp(Math.max(o - p, 0))}**\n${lines.join("\n")}${rows.length === 15 ? "\n(the newest 15)" : ""}`);
  }
  if (cmd === "owed") {
    if (!isOwner(i)) return reply("This one is for the server owner.");
    const deals = await sb("tracked_deals?select=user_id,username,owed,profit,sold") ?? [];
    const pays = await sb("tracker_payments?select=user_id,amount") ?? [];
    const by = new Map<string, Any>();
    for (const d of deals) {
      const e = by.get(d.user_id) ?? { name: d.username, owed: 0, paid: 0, sold: 0, open: 0, profit: 0 };
      e.name = d.username ?? e.name;
      if (d.sold === null) e.open++; else { e.sold++; e.owed += Number(d.owed); e.profit += Number(d.profit); }
      by.set(d.user_id, e);
    }
    for (const p of pays) { const e = by.get(p.user_id); if (e) e.paid += Number(p.amount); }
    if (!by.size) return reply("Nobody has logged a deal yet.");
    const lines = [...by.values()].sort((a, b) => (b.owed - b.paid) - (a.owed - a.paid))
      .map((e) => `**${e.name}**: ${e.sold} sold, ${e.open} unsold · profit ${gbp(e.profit)} · owed ${gbp(e.owed)} · paid ${gbp(e.paid)} · **due ${gbp(Math.max(e.owed - e.paid, 0))}**`);
    return reply(`**Who owes what (${pct}%)**\n${lines.join("\n")}`);
  }
  if (cmd === "paid") {
    if (!isOwner(i)) return reply("This one is for the server owner.");
    const member = String(opt(i, "member")), amount = Number(opt(i, "amount"));
    const resolved = i.data.resolved?.users?.[member] ?? {};
    const name = resolved.global_name || resolved.username || member;
    await sb("tracker_payments", { method: "POST", body: JSON.stringify({ user_id: member, username: name, amount }) });
    const [o, p] = await balance(member);
    bg.push(ownerLog(`💰 Payment recorded: **${name}** paid ${gbp(amount)} · still owed ${gbp(Math.max(o - p, 0))}`));
    return reply(`💰 Recorded ${gbp(amount)} from **${name}**. They still owe ${gbp(Math.max(o - p, 0))}.`);
  }
  return reply("Unknown command.");
}

// Weekly "who owes what" for the owner (🔒 bot-logs), run by pg_cron on Monday mornings.
async function weekly(): Promise<Any> {
  const cfg = JSON.parse((await state()).tracker_cfg ?? "{}");
  const pct = Number(cfg.pct ?? 15);
  const deals = await sb("tracked_deals?select=user_id,username,owed,profit,sold,sold_at") ?? [];
  const pays = await sb("tracker_payments?select=user_id,amount") ?? [];
  if (!deals.length) return { ok: true, posted: false, why: "no deals logged yet" };
  const weekAgo = Date.now() - 7 * 86400000;
  const by = new Map<string, Any>();
  for (const d of deals) {
    const e = by.get(d.user_id) ?? { name: d.username, owed: 0, paid: 0, week: 0, open: 0 };
    if (d.sold === null) e.open++; else { e.owed += Number(d.owed); if (Date.parse(d.sold_at) >= weekAgo) e.week += Number(d.owed); }
    by.set(d.user_id, e);
  }
  for (const p of pays) { const e = by.get(p.user_id); if (e) e.paid += Number(p.amount); }
  const rows = [...by.values()].sort((a, b) => (b.owed - b.paid) - (a.owed - a.paid));
  const total = rows.reduce((s, e) => s + Math.max(e.owed - e.paid, 0), 0);
  await ownerLog(`**Weekly ${pct}% summary**\n` + rows.map((e) => `**${e.name}**: ${gbp(e.week)} this week · **due ${gbp(Math.max(e.owed - e.paid, 0))}** · ${e.open} unsold`).join("\n") + `\n**Total due: ${gbp(total)}**`);
  return { ok: true, posted: true };
}

async function register(): Promise<Any> {
  const st = await state();
  if (!TOKEN) return { ok: false, why: "DISCORD_BOT_TOKEN secret not set yet" };
  const r = await fetch(`${DISCORD}/applications/${st.discord_app_id}/commands`, {
    method: "PUT", headers: { Authorization: `Bot ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(COMMANDS) });
  const body = await r.text();
  if (r.ok) await sb("bot_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify({ key: "discord_commands_registered", value: new Date().toISOString() }) });
  return { ok: r.ok, status: r.status, body: body.slice(0, 300) };
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  if (req.method === "GET" || url.searchParams.get("mode")) {
    const mode = url.searchParams.get("mode");
    if (mode && mode !== "health" && req.headers.get("x-owner-key") !== ((await sb("bot_state?select=value&key=eq.owner_key"))?.[0]?.value ?? "-")) return json({ error: "owner key needed" }, 403);
    if (mode === "register") return json(await register());
    if (mode === "weekly") return json(await weekly().catch((e) => ({ ok: false, error: (e as Error).message })));
    if (mode === "check") return json({ text: await check(url.searchParams.get("item") ?? "", url.searchParams.get("price") ? Number(url.searchParams.get("price")) : null) });
    if (mode === "setup") return json(await setup().catch((e) => ({ ok: false, error: (e as Error).message })));
    if (mode === "health") {
      const st = await state();
      return json({ ok: true, public_key: !!st.discord_public_key, app_id: !!st.discord_app_id, token: !!TOKEN });
    }
    return json({ ok: true });
  }
  const sig = req.headers.get("x-signature-ed25519") ?? "", ts = req.headers.get("x-signature-timestamp") ?? "";
  const body = await req.text();
  const pk = (await state()).discord_public_key ?? "";
  let valid = false;
  try { valid = !!pk && nacl.sign.detached.verify(new TextEncoder().encode(ts + body), hex(sig), hex(pk)); } catch { valid = false; }
  if (!valid) return new Response("invalid request signature", { status: 401 });
  const i = JSON.parse(body);
  if (i.type === 1) return json({ type: 1 });                     // Discord's PING when the endpoint is saved
  const bg: Promise<unknown>[] = [];
  try {
    const res = await handle(i, bg);
    // deno-lint-ignore no-explicit-any
    if (bg.length) (globalThis as any).EdgeRuntime?.waitUntil?.(Promise.all(bg));
    return res;
  } catch (e) {
    return reply(`⚠️ Something went wrong, please try again in a minute. (${(e as Error).message.slice(0, 120)})`);
  }
});
