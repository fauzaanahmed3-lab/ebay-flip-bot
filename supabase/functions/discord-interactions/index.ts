// Discord deal tracker (9 Dec 2026). Members log what they bought / sold with slash commands; every reply is
// private (ephemeral: only that member sees it). The owner sees everyone's entries in 🔎 track-your-deals and via /owed.
// Discord calls this function directly (verify_jwt false); every request is checked with the app's PUBLIC key.
// Settings live in bot_state: discord_public_key, discord_app_id, tracker_cfg {"pct":15,"owner_channel":"<id>"}.
// The bot token (only needed to register the commands and post to the owner channel) is the Edge secret DISCORD_BOT_TOKEN.
import nacl from "https://esm.sh/tweetnacl@1.0.3";

type Any = any; // deno-lint-ignore no-explicit-any
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TOKEN = Deno.env.get("DISCORD_BOT_TOKEN") ?? "";
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const DISCORD = "https://discord.com/api/v10";
const EPHEMERAL = 64;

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
  { name: "mydeals", description: "See your logged deals and what you owe (only you can see this)" },
  { name: "owed", description: "Owner only: what everyone owes" },
  { name: "paid", description: "Owner only: record a payment from a member", options: [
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

async function handle(i: Any, bg: Promise<unknown>[]): Promise<Response> {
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
  if (cmd === "bought") {
    const item = String(opt(i, "item")).trim(), price = Number(opt(i, "price"));
    const [row] = await sb("tracked_deals", { method: "POST", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ user_id: uid, username: uname, item, bought: price }) });
    bg.push(ownerLog(`🛒 **${uname}** bought **${item}** for ${gbp(price)} (#${row.id})`));
    return reply(`✅ Logged **#${row.id} ${item}**, paid ${gbp(price)}.\nWhen it sells, type \`/sold\` and pick it from the list. Only you (and the server owner) can see your deals.`);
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
    const rows = await sb(`tracked_deals?select=*&user_id=eq.${uid}&order=bought_at.desc&limit=30`) ?? [];
    if (!rows.length) return reply("You haven't logged anything yet. When you buy from a deal here, type `/bought`.");
    const [o, p] = await balance(uid);
    const lines = rows.map((r: Any) => r.sold === null ? `⏳ #${r.id} ${r.item}: paid ${gbp(r.bought)} (not sold yet)`
      : `✅ #${r.id} ${r.item}: ${gbp(r.bought)} → ${gbp(r.sold)}, profit ${gbp(r.profit)}, owed ${gbp(r.owed)}`);
    return reply(`**Your deals**\n${lines.join("\n")}\n\nOwed in total ${gbp(o)} · paid ${gbp(p)} · **still owed ${gbp(Math.max(o - p, 0))}**`);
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
    if (mode === "register") return json(await register());
    if (mode === "weekly") return json(await weekly().catch((e) => ({ ok: false, error: (e as Error).message })));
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
