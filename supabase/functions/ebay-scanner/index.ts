// eBay Flip Bot scanner on Supabase (Edge Function `ebay-scanner`), ported from scanner.py on 25 Nov 2026.
// Why: no GitHub start-up delay (~20-40 s per run), runs every 30 s, does the slow steps in parallel, and waits at most
// 4 s for the AI photo check before posting (a late AI answer edits the card instead).
//
// pg_cron calls it every 30 s. bot_state 'runner' decides who does the live work:
//   'github'   -> the GitHub bot is live; this function only runs in shadow mode if bot_state 'scanner_shadow' = 'on'
//   'supabase' -> this function is live (posts to Discord, writes flip_listings)
// Modes (?mode=): run (default) · shadow (no posts/AI, writes shadow_listings) · dry (no writes at all, returns report) · health
// 23 Dec 2026: digest mode (?mode=digest, twice a day: best deals that are STILL for sale) · role pings (bot_state ping_roles) ·
//   collection-only deals go to the risky channel with a Sheffield distance colour · eBay's real daily limit is read every 6 h
//   (Analytics API) and a raised limit is used by itself (categories.json edge.big_limit) · guards.ts pre-post checks.
// Decision logic lives in logic.ts (parity-tested against scanner.py). Config: categories.json (same file as the repo).

// deno-lint-ignore-file no-explicit-any
import * as L from "./logic.ts";
import { distance, guard, PAD_COST } from "./guards.ts";   // 23 Dec: edge-only checks on the details we already have
import CONFIG_FILE from "../../../categories.json" with { type: "json" };   // the repo's root config (one source of truth)

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GEMINI = () => Deno.env.get("GEMINI_API_KEY") ?? "";
const BOT = () => Deno.env.get("DISCORD_BOT_TOKEN") ?? "";
const EBAY = "https://api.ebay.com";
type Any = any;

// ---------- small helpers ----------
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
async function sb(path: string, init: RequestInit = {}): Promise<Any> {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbH, ...(init.headers ?? {}) } });
  if (!r.ok) throw new Error(`db ${path.split("?")[0]} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const rpc = (fn: string, args: Any = {}) => sb(`rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });
const setState = (key: string, value: string) =>
  sb("bot_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key, value }) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const q = (ids: string[]) => ids.map((i) => `"${String(i).replace(/"/g, "")}"`).join(",");
function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

type Run = {
  mode: "run" | "shadow" | "dry" | "slow_auction" | "slow_offer" | "digest";
  C: Any; ctx: L.Ctx; table: string; write: boolean; post: boolean; ai: boolean;
  usage: Map<string, number>; limited: Map<string, number>; exhausted: Set<string>; exhaustedDirty: boolean;
  token: string; hooks: Record<string, string | null>; gone: Set<string>; t0: number; timing: Record<string, number>;
  notable: boolean; savedIds: Set<string>; lockKey: string; lockReleased: boolean; screenLocked?: boolean;
  roles: Record<string, string>;
  aiDown: boolean; aiOk: boolean; aiFail: boolean;   // aiDown: Google was failing in a recent run, so cards post without waiting
};
const bump = (R: Run, k: string, n = 1) => R.usage.set(k, (R.usage.get(k) ?? 0) + n);
const mark = (R: Run, k: string) => (R.timing[k] = Date.now() - R.t0);

// ---------- eBay ----------
async function ebayGet(R: Run, url: string): Promise<Response> {
  bump(R, "ebay");
  const r = await fetch(url, { headers: { Authorization: `Bearer ${R.token}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" }, signal: AbortSignal.timeout(20000) });
  if (r.status === 401 && R.post) { await sb("bot_state?key=eq.ebay_app_token", { method: "DELETE" }).catch(() => {}); await requestTokenRefresh(true); }
  return r;
}
async function ebaySearch(R: Run, cat: Any, query: string | null, categoryIds: string | null = null, limit = 50): Promise<Any[]> {
  const filter = ["buyingOptions:{FIXED_PRICE}", "conditions:{NEW|USED}", "itemLocationCountry:GB",
    `price:[${cat.price_min}..${cat.price_max}]`, "priceCurrency:GBP"].join(",");
  const p = new URLSearchParams({ filter, sort: "newlyListed", limit: String(limit) });
  if (query) p.set("q", query);
  if (categoryIds) p.set("category_ids", categoryIds);
  const r = await ebayGet(R, `${EBAY}/buy/browse/v1/item_summary/search?${p}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()).itemSummaries ?? [];
}
async function ebayItem(R: Run, itemId: string): Promise<Any | null> {
  const r = await ebayGet(R, `${EBAY}/buy/browse/v1/item/${encodeURIComponent(itemId)}`);
  if (r.status === 404) { R.gone.add(itemId); await r.body?.cancel(); return null; }
  return r.ok ? await r.json() : (await r.body?.cancel(), null);
}
// The eBay app keys stay in GitHub: a tiny GitHub job ('token' mode) renews the token hourly and stores it in bot_state.
async function requestTokenRefresh(force = false) {
  const st = await sb("bot_state?select=value&key=eq.token_refresh_req").catch(() => null);
  const last = Date.parse(st?.[0]?.value ?? "");
  if (!force && Number.isFinite(last) && Date.now() - last < 10 * 60000) return;
  await setState("token_refresh_req", new Date().toISOString());
  await rpc("trigger_bot", { mode: "token" }).catch(() => {});
}

// ---------- AI ----------
async function aiCall(R: Run, models: string[], parts: Any[], maxTokens: number, timeoutMs: number): Promise<[string | null, string]> {
  const key = GEMINI();
  if (!key) return [null, ""];
  const busy: string[] = [];
  for (let pass = 0; pass < 2; pass++) {
    const todo = pass === 0 ? models.filter((m) => !R.exhausted.has(m)) : busy.splice(0);
    if (pass === 1) { if (!todo.length) break; await sleep(1500); }
    for (const model of todo) {
      const gemma = model.startsWith("gemma");
      const thinker = !gemma && !model.includes("lite");   // Flash models "think" first: give them room + time (free tier: 20/day each)
      const body = { contents: [{ parts }], generationConfig: { temperature: 0, maxOutputTokens: thinker ? Math.max(maxTokens, 2048) : maxTokens, ...(gemma ? {} : { responseMimeType: "application/json" }) } };
      let r: Response;
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST", headers: { "x-goog-api-key": key, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(gemma || thinker ? Math.max(timeoutMs, 35000) : timeoutMs),   // Gemma / Flash can be slower (cards are already posted)
        });
      } catch { if (pass === 0) busy.push(model); continue; }
      if (r.status === 429) {
        R.limited.set(model, (R.limited.get(model) ?? 0) + 1);
        const t = await r.text();
        if (/PerDay|per day|daily/i.test(t)) { R.exhausted.add(model); R.exhaustedDirty = true; R.ctx.LOG.push(`🤖 ${model}: free daily allowance used up, skipped until 08:00 UK`); }
        continue;
      }
      if (!r.ok) { await r.body?.cancel(); if ((r.status === 503 || r.status === 500) && pass === 0) busy.push(model); continue; }
      bump(R, model);
      try {
        const j = await r.json();
        const text = (j.candidates[0].content.parts as Any[]).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
        R.aiOk = true;
        return [text.replaceAll("```json", "").replaceAll("```", ""), model];
      } catch { continue; }
    }
  }
  R.aiFail = true;
  return [null, ""];
}
async function aiCheck(R: Run, cat: Any, row: Any, details: Any): Promise<[string, string, string]> {
  if (!GEMINI() || !R.ai) return ["skipped", "AI check not configured", ""];
  const noPad = String(row.notes ?? "").includes("NO CONTROLLER") ? "\nThe seller says no controller is included. That is already priced in: never answer no because of a missing controller.\n" : "";
  const parts: Any[] = [{ text: noPad ? L.aiPrompt(cat, row, details).replace("\nLISTING\n", `${noPad}\nLISTING\n`) : L.aiPrompt(cat, row, details) }];
  const img = details?.image?.imageUrl || row.image_url;
  if (img) {
    try {
      const ir = await fetch(img, { signal: AbortSignal.timeout(5000) });
      if (ir.ok) {
        const buf = new Uint8Array(await ir.arrayBuffer());
        if (buf.length < 4_000_000) parts.push({ inline_data: { mime_type: (ir.headers.get("Content-Type") ?? "image/jpeg").split(";")[0], data: b64(buf) } });
      }
    } catch { /* photo optional */ }
  }
  const [text, model] = await aiCall(R, R.C.edge?.ai_models ?? R.C.ai_models ?? [], parts, 160, 12000);
  const got = text !== null ? L.parseAiCheck(text) : null;
  return got ? [got[0], got[1], model] : ["unavailable", "AI check unavailable right now", ""];
}
async function aiAllowanceLeft(R: Run, usedToday: Record<string, number>): Promise<number | null> {
  const limits = Object.entries(R.C.usage_limits ?? {}).filter(([k]) => k !== "ebay") as [string, number][];
  if (!limits.length) return null;
  return limits.reduce((a, [m, lim]) => a + (R.exhausted.has(m) ? 0 : Math.max(0, lim - (usedToday[m] ?? 0) - (R.usage.get(m) ?? 0))), 0);
}
async function aiScreen(R: Run, batch: [Any, Any][]): Promise<Map<string, [string, string, string, string]> | null> {
  if (!GEMINI() || !R.ai || !batch.length) return null;
  const out = new Map<string, [string, string, string, string]>();
  const size = R.C.ai_screen_batch ?? 30;
  for (let k = 0; k < batch.length; k += size) {
    const part = batch.slice(k, k + size);
    const [text, model] = await aiCall(R, R.C.ai_screen_models ?? R.C.ai_models ?? [], [{ text: L.screenPrompt(part) }], 60 * part.length + 200, 20000);
    let answers: Any = null;
    if (text !== null) { try { answers = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1)); } catch { answers = null; } }
    if (answers === null) return out.size ? out : null;
    for (const a of Array.isArray(answers) ? answers : []) {
      const i = parseInt(a?.i, 10);
      if (!Number.isFinite(i) || !part[i]) continue;
      const [cat, c] = part[i];
      const v = String(a.v ?? "").toLowerCase();
      if (v !== "yes" && v !== "no") continue;
      const names = new Set(cat.models.map((m: Any) => m.name));
      out.set(c.item_id, [v, names.has(a.m) ? a.m : "", String(a.r ?? "").slice(0, 80), model]);
    }
  }
  return out;
}

// ---------- Discord ----------
async function postHook(url: string, payload: Any): Promise<string | null> {
  let r = await fetch(`${url}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  if (r.status === 429) {
    const wait = Number((await r.json().catch(() => ({}))).retry_after ?? 2);
    await sleep((wait + 0.5) * 1000);
    r = await fetch(`${url}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  }
  if (!r.ok) throw new Error(`Discord HTTP ${r.status}`);
  return (await r.json().catch(() => ({}))).id ?? null;
}
async function editHook(url: string, msgId: string, payload: Any): Promise<boolean> {
  const r = await fetch(`${url}/messages/${msgId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  await r.body?.cancel();
  return r.ok;
}
function aiLine(v: string, why: string): string {
  const tag = ({ yes: "🤖 AI OK", unsure: "🤖 AI UNSURE" } as Record<string, string>)[v] ?? "🤖 AI NOT RUN (read the description yourself)";
  return (v === "yes" || v === "unsure") && why ? `${tag}: ${why}` : tag;
}
async function markCardGone(R: Run, msgId: string | null, postedAt: string | null) {
  let url = R.hooks.deals;
  if (msgId?.startsWith("offers:")) { url = R.hooks.offers; msgId = msgId.split(":", 2)[1]; }
  else if (msgId?.startsWith("small:")) { url = R.hooks.small; msgId = msgId.split(":", 2)[1]; }
  else if (msgId?.startsWith("zero:")) { url = R.hooks.zero ?? R.hooks.deals; msgId = msgId.split(":", 2)[1]; }
  if (!msgId || !url || !R.post) return;
  const mins = postedAt ? Math.round((Date.now() - Date.parse(postedAt)) / 60000) : null;
  const when = mins !== null && mins < 120 ? `Gone after ${mins} min` : "Gone";
  try {
    const r = await fetch(`${url}/messages/${msgId}`);
    if (!r.ok) return;
    const embeds = (await r.json()).embeds ?? [];
    if (embeds.length) {
      const e = embeds[0];
      e.color = 0x808080;
      if (!String(e.title ?? "").startsWith("❌")) e.title = ("❌ GONE · " + (e.title ?? "")).slice(0, 256);
      e.fields = (e.fields ?? []).filter((f: Any) => f.name !== "❌ Status").concat([{ name: "❌ Status", value: `${when} (sold or ended on eBay)`, inline: false }]);
    }
    await editHook(url, msgId, { content: `❌ ${when}`, embeds, allowed_mentions: { parse: [] } });
  } catch { /* card edit is cosmetic */ }
}

// ---------- the scan ----------
async function scan(R: Run, state: Record<string, string>, usedToday: Record<string, number>) {
  const C = R.C, ctx = R.ctx, LOG = ctx.LOG;
  const now = new Date();
  const ed = C.edge ?? {};
  const fullKey = R.mode === "run" ? "last_full_scan" : "shadow_last_full_scan";
  const full = L.fullDueSince(state[fullKey] ?? null, now, ed.full_scan_every_min ?? C.full_scan_every_min ?? 12);
  // 30-s ticks: the first half of each minute does the per-minute work; the second half only re-runs the category
  // sweep, and only while eBay calls are on pace for the day (fast hours, budget guard).
  const secondHalf = now.getUTCSeconds() >= 30;
  const ukHour = Number(now.toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }));
  const pac = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const dayFrac = (pac.getHours() * 60 + pac.getMinutes() + 1) / 1440;
  const ebayToday = usedToday.ebay ?? 0;
  const onPace = ebayToday <= (ed.daily_call_budget ?? 4600) * dayFrac + 150;
  const [h0, h1] = ed.fast_hours_uk ?? [7, 23];
  const fastSweep = (ed.fast_sweep_sec ?? 60) <= 30 && ukHour >= h0 && ukHour < h1 && onPace && ebayToday < (ed.daily_call_budget ?? 4600);
  if (secondHalf && !fastSweep && !full) { LOG.push("half-minute tick skipped (calls budget / quiet hours)"); return { skipped: true }; }
  const minute = now.getUTCMinutes();
  R.notable = full;

  // 1. searches, all in parallel
  const enabled = new Set(C.categories.filter((c: Any) => c.enabled && c.models.length).map((c: Any) => c.id));
  const swept: Record<string, Any[]> = {};
  const sweepJobs = (C.sweeps ?? []).map(async (s: Any) => {
    const members = s.cats.filter((id: string) => enabled.has(id));
    if (!members.length || !(full || secondHalf || minute % (s.every_min ?? 1) === 0)) return;
    try {
      const items = await ebaySearch(R, s, null, s.category_ids, s.limit ?? 200);
      const age = L.newestAgeMin(items, now);
      LOG.push(`🧹 sweep \`${s.id}\`: ${items.length} listings for ${members.join(", ")}` + (age !== null ? ` · newest ${age} min old` : ""));
      for (const id of members) swept[id] = items;
    } catch (e) {
      LOG.push(`⚠️ sweep ${s.id} failed (${(e as Error).message}): falling back to keyword searches`);
    }
  });
  await Promise.all(sweepJobs);
  mark(R, "searched_sweep");
  const cats = C.categories.filter((c: Any) => c.enabled && c.models.length &&
    (full || c.id in swept || (!secondHalf && c.fast && minute % (c.fast_every_min ?? 1) === 0)));
  const kw: [Any, string][] = [];
  for (const cat of cats) if (full || !(cat.id in swept)) for (const qq of (full ? cat.queries : (cat.fast_queries ?? cat.queries))) kw.push([cat, qq]);
  const kwRes = await Promise.all(kw.map(async ([cat, qq]) => {
    try { return await ebaySearch(R, cat, qq); } catch (e) { LOG.push(`⚠️ ${cat.id}: search failed (${(e as Error).message})`); return null; }
  }));
  mark(R, "searched");
  LOG.unshift(`**${full ? "Full" : "Fast"} scan** · ${now.toISOString().slice(11, 19)} UTC · Supabase${R.mode !== "run" ? ` (${R.mode})` : ""}`);

  // 2. triage
  const cands: [Any, Any][] = [];
  for (const cat of cats) {
    const seen = new Set<string>(); const ages: number[] = [];
    const sources: Any[][] = [];
    if (cat.id in swept) sources.push(swept[cat.id]);
    kw.forEach(([c], i) => { if (c === cat && kwRes[i]) sources.push(kwRes[i]!); });
    for (const items of sources) {
      const age = L.newestAgeMin(items, now); if (age !== null) ages.push(age);
      for (const it of items) {
        if (seen.has(it.itemId)) continue;
        seen.add(it.itemId);
        const c = L.triage(ctx, cat, it);
        if (c) cands.push([cat, c]);
      }
    }
    if (ages.length && !(cat.id in swept)) LOG.push(`🕒 \`${cat.id}\` newest listing: ${Math.min(...ages)} min old`);
    const passed = cands.filter(([c]) => c === cat).length;
    const why = [...ctx.WHY.entries()].filter(([k]) => k.startsWith(cat.id + "|")).map(([k, n]) => [n, k.split("|")[1]] as [number, string]).sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? 1 : -1));
    if (full || passed) LOG.push(`\`${cat.id}\` ${seen.size} checked → ${passed} passed` + (why.length ? " · dropped: " + why.map(([n, r]) => `${n} ${r}`).join(", ") : ""));
  }

  // 3. what's new (or cheaper by £5+)
  const candIds = new Set(cands.map(([, c]) => c.item_id));
  const allIds = [...new Set([...candIds, ...ctx.SOFT.map(([, c]) => c.item_id)])];
  const old = new Map<string, number>(), AI_OK = new Map<string, string>(), SCREENED_IN = new Map<string, string>();
  if (R.mode !== "dry") {
    for (let k = 0; k < allIds.length; k += 150) {
      const rows = await sb(`${R.table}?select=item_id,all_in,status,variant,category&item_id=in.(${encodeURIComponent(q(allIds.slice(k, k + 150)))})`) ?? [];
      for (const row of rows) {
        if (row.status === "ai_ok") AI_OK.set(row.item_id, row.variant ?? "");
        else if (row.status === "ai_screened_out") { SCREENED_IN.set(row.item_id, row.category ?? ""); old.set(row.item_id, Number(row.all_in || 0)); }
        else if (row.status !== "retry") old.set(row.item_id, Number(row.all_in || 0));
      }
    }
  }
  mark(R, "seen_checked");
  const fresh: [Any, Any][] = cands.filter(([cat, c]) => !old.has(c.item_id) || c.all_in <= old.get(c.item_id)! - 5 || (SCREENED_IN.get(c.item_id) ?? cat.id) !== cat.id);
  if (cands.length) LOG.push(`${cands.length - fresh.length} already seen before, ${fresh.length} new to look at`);

  // 4. soft listings: AI_OK ones go straight on; the rest go to the AI screen, which runs WHILE we look up the rest
  const rescuedNow: [Any, Any][] = [], todo: [Any, Any][] = [], seenSoft = new Set<string>();
  for (const [cat, c] of ctx.SOFT) {
    if (candIds.has(c.item_id) || seenSoft.has(c.item_id)) continue;
    if (old.has(c.item_id) && (SCREENED_IN.get(c.item_id) ?? cat.id) === cat.id) continue;
    seenSoft.add(c.item_id);
    if (AI_OK.has(c.item_id)) {
      const m = cat.models.find((m: Any) => m.name === AI_OK.get(c.item_id));
      rescuedNow.push([cat, { ...c, lane: m ? "EXACT" : "VAGUE", model: m ? m.name : null, rescued: c.soft_reason }]);
      continue;
    }
    todo.push([cat, c]);
  }
  const screenP = (async () => {
    if (!todo.length || !R.ai) return { rejects: [] as Any[], rescued: [] as [Any, Any][] };
    // the AI screen can be slow (busy Gemini): it has its own lock so it never holds up the next 30-s scan
    if (R.write && (await rpc("try_lock", { p_key: "scanner_screen_lock", p_secs: 90 }).catch(() => false)) !== true) {
      return { rejects: [], rescued: [] };
    }
    R.screenLocked = true;
    // 9 Dec: the screen is not urgent (filtered listings stay in the newest-200 sweep for hours), so run it at most
    // every few minutes in one bigger batch instead of a tiny batch every 30 s: saves most of its Gemini calls
    const every = C.edge?.ai_screen_every_min ?? 0;
    if (every && R.write) {
      const last = (await sb(`bot_state?select=value&key=eq.last_ai_screen`).catch(() => null))?.[0]?.value;
      if (last && Date.now() - Date.parse(last) < every * 60000) return { rejects: [], rescued: [] };
      await sb("bot_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: "last_ai_screen", value: new Date().toISOString() }) }).catch(() => {});
    }
    const left = await aiAllowanceLeft(R, usedToday);
    if (left !== null && left <= (C.ai_reserve_for_checks ?? 0)) {
      LOG.push(`🤖 AI screen paused: ${left} AI calls left today are kept for photo checks (${todo.length} filtered listing(s) skipped)`);
      return { rejects: [], rescued: [] };
    }
    const cap = C.ai_screen_max ?? 60, waiting = todo.length - cap, batch = todo.slice(0, cap);
    const verdicts = await aiScreen(R, batch);
    if (!verdicts || !verdicts.size) { LOG.push(`🤖 AI screen unavailable: ${batch.length} filtered listing(s) wait for the next run`); return { rejects: [], rescued: [] }; }
    const rejects: Any[] = [], rescued: [Any, Any][] = [], nos: string[] = [];
    for (const [cat, c] of batch) {
      const v = verdicts.get(c.item_id);
      if (!v) continue;
      const [verdict, modelName, reason, aiModel] = v;
      if (verdict === "yes") {
        const model = cat.models.find((m: Any) => m.name === modelName) ?? null;
        if (model) {
          const target = L.catTarget(C, cat, model);
          if (c.all_in > target && !(c.best_offer && c.all_in <= target * (1 + L.offerZone(C, cat)))) {
            nos.push(`${L.short(c)}: genuine ${modelName}, but too pricey`);
            rejects.push({ ...L.stripWorking(c), verdict: "REJECT", status: "rejected", ai_verdict: "yes", ai_reason: "genuine but too pricey", ai_model: aiModel });
            continue;
          }
        }
        rescued.push([cat, { ...c, lane: model ? "EXACT" : "VAGUE", model: model ? model.name : null, rescued: c.soft_reason }]);
        LOG.push(`🤖✅ Rescued ${L.short(c)} (filters said: ${c.soft_reason}; AI: ${reason})`);
        R.notable = true;
      } else {
        nos.push(`${L.short(c)}: ${reason}`);
        rejects.push({ ...L.stripWorking(c), verdict: "REJECT", status: "ai_screened_out", ai_verdict: "no", ai_reason: reason, ai_model: aiModel });
      }
    }
    LOG.push(`🤖 AI screened ${batch.length} filtered listing(s): ${rescued.length} rescued, ${nos.length} confirmed not worth it` + (waiting > 0 ? ` · ${waiting} more next run` : ""));
    for (const n of nos.slice(0, 12)) LOG.push(`   ✖ ${n}`);
    if (nos.length > 12) LOG.push(`   … and ${nos.length - 12} more`);
    return { rejects, rescued };
  })();

  // 5. look up + score: normal candidates now (in parallel), rescued ones once the screen answers
  const maxLookups = C.max_detail_lookups ?? 10;
  let lookups = 0;
  const results: Any[] = [];
  const toPost: { cat: Any; row: Any; details: Any }[] = [];
  const goneNow = () => ({ status: "gone_before_post", outcome: "gone", gone_at: new Date().toISOString() });
  const byLane = (a: [Any, Any], b: [Any, Any]) => (Number(a[1].lane !== "EXACT") - Number(b[1].lane !== "EXACT")) || (a[1].all_in - b[1].all_in);
  async function lookAndScore(group: [Any, Any][]) {
    group.sort(byLane);
    const take = group.slice(0, Math.max(0, maxLookups - lookups));
    for (const [, c] of group.slice(take.length)) {
      LOG.push(`⏭️ ${L.short(c)}: lookup limit reached, next run`);
      if (c.rescued) results.push({ ...L.stripWorking(c), verdict: "REJECT", status: "ai_ok", variant: c.model });
    }
    lookups += take.length;
    const det = await Promise.all(take.map(([, c]) => ebayItem(R, c.item_id).catch(() => null)));
    take.forEach(([cat, c0], i) => {
      let c = c0;
      const details = det[i];
      if (!details) {
        if (R.gone.has(c.item_id)) { LOG.push(`🫥 ${L.short(c)}: sold or ended before we saw it, not posted`); results.push({ ...L.stripWorking(c), verdict: "REJECT", ...goneNow() }); }
        else LOG.push(`❔ ${L.short(c)}: listing details unavailable`);
        return;
      }
      if (L.ended(details)) {
        const row = L.score(ctx, cat, c, details);
        LOG.push(`🫥 ${L.short(row ?? c)}: sold or ended before we saw it, not posted` + (row && row.verdict !== "REJECT" ? ` (would have been a ${row.verdict})` : ""));
        results.push({ ...(row ?? { ...L.stripWorking(c), verdict: "REJECT" }), ...goneNow() });
        return;
      }
      const gd = guard(C, cat, c, details);
      if (gd.reject) {
        LOG.push(`🛑 ${L.short(c)}: ${gd.reject}, not posted`);
        results.push({ ...L.stripWorking(c), verdict: "REJECT", status: "rejected", ai_reason: gd.reject.slice(0, 160) });
        return;
      }
      const reworded = gd.cand.reworded as string | undefined;
      c = { ...gd.cand }; delete c.reworded;
      const row = L.score(ctx, cat, c, details);
      if (row && reworded) row.notes = `ℹ️ ${reworded}` + (row.notes ? "\n" + row.notes : "");
      if (row && gd.noPad) {
        row.profit = L.r2(row.profit - PAD_COST); row.safe_profit = L.r2(row.safe_profit - PAD_COST);
        row.notes = `🎮 NO CONTROLLER: ~£${PAD_COST} for one is already taken off the profit` + (row.notes ? "\n" + row.notes : "");
      }
      if (row && row.delivery === "collection") {
        const far = distance(row.location);
        if (far) row.notes = (far === "near" ? "🟢 COLLECTION: about an hour or less from Sheffield" : "🟠 COLLECTION: over an hour from Sheffield") + (row.notes ? "\n" + row.notes : "");
      }
      if (row && c.rescued) row.notes = `🤖 AI found it (filters said: ${c.rescued})` + (row.notes ? "\n" + row.notes : "");
      if (!row) {
        LOG.push(`❌ ${L.short(c)}: rejected after reading the listing (` + (ctx.REJECT_WHY.get(c.item_id) ?? "wrong spec, damage or price") + ")");
        results.push({ ...L.stripWorking(c), verdict: "REJECT", status: "rejected" });
        return;
      }
      if (L.forDeals(C, row) || L.forOffers(C, row) || (R.hooks.small && L.forSmall(C, row)) || L.forZero(C, row) || isCollect(row)) toPost.push({ cat, row, details });
      else if (row.verdict === "DEAL") LOG.push(`🔇 ${L.short(row)}: deal but thin margin, saved not posted`);
      else LOG.push(`🟡 ${L.short(row)}: above target (offer zone), saved not posted`);
      results.push(row);
    });
  }
  await lookAndScore(fresh);
  mark(R, "looked_up");
  await postAndCheck(R, toPost.splice(0));               // first wave posts now, before waiting for the AI screen
  // save the first wave and free the scan lock: the next 30-s tick can start while a slow AI screen finishes
  await saveRows(R, dedupe(results).filter((r) => !R.savedIds.has(r.item_id)));
  if (R.mode === "run") {                                // survival checks + tracker inside the lock (never twice at once)
    await Promise.all([survivalChecks(R).catch((e) => LOG.push(`survival checks skipped: ${e.message}`)),
      full ? trackOutcomes(R).catch((e) => LOG.push(`tracker skipped: ${e.message}`)) : Promise.resolve()]);
  }
  if (R.mode === "run" && R.write) { await rpc("release_lock", { p_key: R.lockKey }).catch(() => {}); R.lockReleased = true; }
  mark(R, "first_wave_done");
  const scr = await screenP;
  if (R.screenLocked) await rpc("release_lock", { p_key: "scanner_screen_lock" }).catch(() => {});
  if (rescuedNow.length || scr.rescued.length) {
    await lookAndScore([...rescuedNow, ...scr.rescued]);
    await postAndCheck(R, toPost.splice(0));
  }
  results.push(...scr.rejects);

  // 6. save everything we looked at (posted rows were saved first, inside postAndCheck)
  const byId = new Map<string, Any>(dedupe(results).map((r) => [r.item_id, r]));
  await saveRows(R, [...byId.values()].filter((r) => !R.savedIds.has(r.item_id)));
  if (!fresh.length && !rescuedNow.length && !scr.rescued.length) LOG.push("Nothing new.");
  return { full, fresh: fresh.length, lookups, results: byId.size };
}

// collection-only DEALS (not send-an-offer ones) go to the risky channel: can't be posted to you, so check the distance
const isCollect = (row: Any) => row.delivery === "collection" && row.verdict === "DEAL" && !L.quiet(row) && !["ai_rejected", "gone_before_post"].includes(row.status);
// "@everyone" -> the matching ping role, once roles are set up (members choose their own pings)
function withRole(R: Run, payload: Any, key: string): Any {
  const id = R.roles[key];
  if (!id || !String(payload.content ?? "").includes("@everyone")) return payload;
  return { ...payload, content: payload.content.replace("@everyone", `<@&${id}>`), allowed_mentions: { parse: [], roles: [id] } };
}

// one row per listing (a listing can turn up in two categories): keep the non-REJECT one
function dedupe(rows: Any[]): Any[] {
  const byId = new Map<string, Any>();
  for (const r of rows) if (!byId.has(r.item_id) || byId.get(r.item_id).verdict === "REJECT") byId.set(r.item_id, r);
  return [...byId.values()];
}
// rows -> flip_listings (same shape as scanner.py save_new)
async function saveRows(R: Run, rows: Any[]): Promise<Any[]> {
  if (!rows.length || !R.write) return rows;
  const keys = new Set<string>(); rows.forEach((r) => Object.keys(r).forEach((k) => keys.add(k)));
  const norm = rows.map((r) => { const o: Any = {}; for (const k of keys) o[k] = r[k] ?? null; o.status = r.status || "new"; return o; });
  const saved = await sb(`${R.table}?on_conflict=item_id`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=representation" }, body: JSON.stringify(norm) });
  for (const r of rows) R.savedIds.add(r.item_id);
  return saved ?? norm;
}

// the normal card, or the collection version of it (colour = how far from Sheffield)
function cardFor(C: Any, row: Any, offers: boolean, small: boolean, zero: boolean): Any {
  const { payload } = L.alertPayload(C, row, offers, new Date(), small, zero);
  if (zero && isCollect(row) && Number(row.seller_feedback || 0) > 0) {
    const far = distance(row.location), e = payload.embeds[0];
    e.author.name = `📍 Collection only · ${row.variant}`;
    e.color = far === "near" ? 0x2ECC71 : 0xE67E22;
    for (const f of e.fields) f.value = String(f.value).split("\n").filter((l: string) => l !== L.ZERO_NOTE).join("\n") || "-";
    if (payload.content) payload.content = `@everyone 📍 Collection deal ${far === "near" ? "🟢 near Sheffield" : far === "far" ? "🟠 over an hour away" : ""}`.trim();
  }
  return payload;
}

// Start the AI photo/description checks for every card at once, wait at most `ai_wait_ms` (default 4 s) for them,
// then post. A card the AI already rejected is never posted (it goes to #ai-blocked via the database trigger); a card
// whose AI answer is still pending is posted straight away with "AI checking…" and edited when the answer arrives.
async function postAndCheck(R: Run, items: { cat: Any; row: Any; details: Any }[]) {
  if (!items.length) return;
  const C = R.C, LOG = R.ctx.LOG;
  // AI failing in a recent run (Google busy / allowance used up): post at once, the AI still edits the card if it answers
  const waitMs = R.aiDown ? 0 : (C.edge?.ai_wait_ms ?? 4000);
  if (R.aiDown) LOG.push("🤖 AI was failing a moment ago: posting without waiting for it");
  const done = new Map<Any, [string, string, string]>();
  const checks = items.map((x) => aiCheck(R, x.cat, x.row, x.details).then((res) => { done.set(x, res); return res; }));
  await Promise.race([Promise.all(checks), sleep(waitMs)]);
  mark(R, "ai_first_wait");
  for (const x of items) { const res = done.get(x); if (res) applyAi(x.row, res); }
  const saved = await saveRows(R, items.map((x) => x.row));
  const savedBy = new Map(saved.map((r: Any) => [r.item_id, r]));
  for (const x of items) if (x.row.status === "ai_rejected") LOG.push(`🤖❌ ${L.short(x.row)}: AI said no (${x.row.ai_reason || "no reason"}), not posted`);
  const rank: Record<string, number> = { HOT: 0, SOLID: 1 };
  const isCo = (x: Any) => isCollect(x.row) && !L.forZero(C, x.row);
  const isSm = (x: Any) => !!R.hooks.small && L.forSmall(C, x.row) && !isCo(x);
  const smalls = items.filter(isSm);
  const deals = items.filter((x) => L.forDeals(C, x.row) && !isSm(x) && !isCo(x)).sort((a, b) => (rank[a.row.rating] ?? 2) - (rank[b.row.rating] ?? 2) || Number(a.row.verdict !== "DEAL") - Number(b.row.verdict !== "DEAL") || Number(b.row.profit || 0) - Number(a.row.profit || 0));
  const offers = items.filter((x) => L.forOffers(C, x.row) && !isSm(x) && !isCo(x)).sort((a, b) => Number(b.row.safe_profit || 0) - Number(a.row.safe_profit || 0));
  const zeros = items.filter((x) => L.forZero(C, x.row) || isCo(x));   // 9 Dec: 🆕 0-feedback sellers, own channel, pings
  const posted = new Map<Any, { url: string; msg: string | null; offers: boolean; small: boolean; zero: boolean }>();
  for (const [list, isOffer] of [[deals, false], [zeros, false], [offers, true], [smalls, false]] as [Any[], boolean][]) {
    for (const x of list) {
      const row = { ...(savedBy.get(x.row.item_id) ?? {}), ...x.row };
      if (!done.has(x)) row.notes = "🤖 AI checking…" + (row.notes ? "\n" + row.notes : "");
      const small = list === smalls;                        // 3rd lane: silent, no @everyone
      const zero = list === zeros;
      const payload = withRole(R, cardFor(C, row, isOffer, small, zero), zero ? "risky" : "hot");
      if (small) { delete payload.content; payload.allowed_mentions = { parse: [] }; payload.flags = 4096; }
      LOG.push(zero ? `🎲 ${L.short(row)}: ${isCo(x) ? "collection-only" : "0-feedback seller"} deal, posting to risky-deals` : small ? `🟢 ${L.short(row)}: smaller flip, posting to 🟡 #send-an-offer` + (done.has(x) ? ` · AI ${row.ai_verdict}` : " · AI still checking") : (isOffer ? `🟢 ${L.short(row)}: posting to 🟢 #deals (offer lane)` + (row.suggested_offer ? ` (offer £${row.suggested_offer})` : "")
        : `✅ ${L.short(row)}: DEAL, posting`) + (done.has(x) ? ` · AI ${row.ai_verdict} (${row.ai_model || "-"})` : " · AI still checking"));
      R.notable = true;
      if (!R.post) continue;
      const url = zero ? (R.hooks.zero ?? R.hooks.deals) : small ? R.hooks.small : isOffer ? R.hooks.offers : R.hooks.deals;
      if (!url) { LOG.push(`⚠️ no webhook for ${zero ? "🆕 0-feedback" : isOffer ? "#send-an-offer" : "#deals"}`); continue; }
      try {
        const msg = await postHook(url, payload);
        posted.set(x, { url, msg, offers: isOffer, small, zero });
        await sb(`${R.table}?item_id=eq.${encodeURIComponent(row.item_id)}`, { method: "PATCH", body: JSON.stringify({ posted_at: new Date().toISOString(), discord_msg_id: msg ? (zero ? `zero:${msg}` : small ? `small:${msg}` : isOffer ? `offers:${msg}` : msg) : null, live_checks: 0 }) });
      } catch (e) {
        LOG.push(`⚠️ Discord alert failed (${(e as Error).message}), will retry next run`);
        await sb(`${R.table}?item_id=eq.${encodeURIComponent(row.item_id)}`, { method: "PATCH", body: JSON.stringify({ status: "retry" }) }).catch(() => {});
      }
    }
  }
  mark(R, "posted");
  const late = items.filter((x) => !done.has(x));
  if (!late.length) return;
  // the slow AI answers: save them and edit the cards (edits never ping)
  await Promise.all(late.map(async (x) => {
    const res = await checks[items.indexOf(x)];
    applyAi(x.row, res);
    const patch: Any = { ai_verdict: x.row.ai_verdict, ai_reason: x.row.ai_reason, ai_model: x.row.ai_model, notes: x.row.notes };
    if (x.row.status === "ai_rejected") patch.status = "ai_rejected";
    if (R.write) await sb(`${R.table}?item_id=eq.${encodeURIComponent(x.row.item_id)}`, { method: "PATCH", body: JSON.stringify(patch) }).catch(() => {});
    LOG.push(x.row.ai_verdict === "no" ? `🤖❌ ${L.short(x.row)}: AI said no after posting (${x.row.ai_reason || "no reason"}), card marked` : `🤖 ${L.short(x.row)}: AI ${x.row.ai_verdict} (${x.row.ai_model || "-"}), card updated`);
    const p = posted.get(x);
    if (!p?.msg) return;
    const payload = cardFor(C, x.row, p.offers, p.small, p.zero);
    if (x.row.ai_verdict === "no") {
      const e = payload.embeds[0];
      e.color = 0x808080;
      e.title = ("🚫 AI: LIKELY JUNK / WRONG ITEM · " + e.title).slice(0, 256);
      e.description = `🚫 **AI says likely junk or wrong item** (${x.row.ai_reason || "no reason"}). Check before buying.` + (e.description ? "\n" + e.description : "");
    }
    await editHook(p.url, p.msg, { embeds: payload.embeds, allowed_mentions: { parse: [] } });
  }));
  mark(R, "ai_done");
}
function applyAi(row: Any, [v, why, model]: [string, string, string]) {
  row.ai_verdict = v; row.ai_reason = why; row.ai_model = model;
  if (v === "no") row.status = "ai_rejected";
  else row.notes = aiLine(v, why) + (row.notes ? "\n" + row.notes : "");
}

// ---------- after the scan: survival checks, tracker ----------
async function survivalChecks(R: Run) {
  const now = new Date();
  const rows = await sb(`flip_listings?select=item_id,title,all_in,posted_at,live_checks,discord_msg_id&posted_at=gte.${new Date(now.getTime() - 25 * 60000).toISOString()}&gone_at=is.null&live_checks=lt.${L.SURVIVAL_MIN.length}&limit=20`) ?? [];
  await Promise.all(rows.map(async (row: Any) => {
    const posted = new Date(row.posted_at), done = Number(row.live_checks || 0);
    if (!L.survivalDue(posted, done, now)) return;
    const r = await ebayGet(R, `${EBAY}/buy/browse/v1/item/${encodeURIComponent(row.item_id)}`);
    const mins = Math.round((now.getTime() - posted.getTime()) / 6000) / 10;
    let patch: Any;
    const j = r.ok ? await r.json() : (await r.body?.cancel(), null);
    if (r.status === 404 || (j && (j.estimatedAvailabilities ?? []).some((a: Any) => a.estimatedAvailabilityStatus === "OUT_OF_STOCK"))) {
      patch = { gone_at: now.toISOString(), outcome: "gone", live_checks: done + 1, last_checked: now.toISOString() };
      R.ctx.LOG.push(`⏱️ ${L.short(row)}: gone ${mins} min after posting`);
      await markCardGone(R, row.discord_msg_id, row.posted_at);
    } else if (r.ok) {
      patch = { last_live_at: now.toISOString(), live_checks: done + 1, last_checked: now.toISOString() };
      R.ctx.LOG.push(`⏱️ ${L.short(row)}: still for sale ${mins} min after posting`);
    } else return;
    await sb(`flip_listings?item_id=eq.${encodeURIComponent(row.item_id)}`, { method: "PATCH", body: JSON.stringify(patch) });
  }));
}
async function trackOutcomes(R: Run) {
  const n = R.C.track_per_run ?? 5;
  if (!n) return;
  const now = Date.now();
  const rows = await sb(`flip_listings?select=item_id,first_seen,posted_at,discord_msg_id&status=neq.rejected&verdict=in.(DEAL,OFFER)&outcome=is.null&and=(first_seen.gte.${new Date(now - 7 * 86400000).toISOString()},first_seen.lte.${new Date(now - 30 * 60000).toISOString()})&order=last_checked.asc.nullsfirst&limit=${n}`) ?? [];
  if (rows.length) R.ctx.LOG.push(`📦 Tracker: re-checked ${rows.length} earlier alert(s)`);
  const iso = new Date().toISOString();
  await Promise.all(rows.map(async (row: Any) => {
    const r = await ebayGet(R, `${EBAY}/buy/browse/v1/item/${encodeURIComponent(row.item_id)}`);
    const patch: Any = { last_checked: iso };
    if (r.status === 404) {
      Object.assign(patch, { outcome: "gone", gone_at: iso });
      R.ctx.LOG.push(`📦 Tracker: ${row.item_id} has gone (sold or ended)`);
      await markCardGone(R, row.discord_msg_id, row.posted_at);
    } else if (r.ok) {
      const d = await r.json();
      if ((d.estimatedAvailabilities ?? []).some((a: Any) => a.estimatedAvailabilityStatus === "OUT_OF_STOCK")) {
        Object.assign(patch, { outcome: "gone", gone_at: iso });
        R.ctx.LOG.push(`📦 Tracker: ${row.item_id} sold out`);
        await markCardGone(R, row.discord_msg_id, row.posted_at);
      } else {
        patch.current_price = Number(d.price?.value ?? 0) || null;
        if (Date.parse(row.first_seen) < now - (6 * 24 + 23) * 3600000) patch.outcome = "unsold_7d";
      }
    } else { await r.body?.cancel(); return; }
    await sb(`flip_listings?item_id=eq.${encodeURIComponent(row.item_id)}`, { method: "PATCH", body: JSON.stringify(patch) });
  }));
}

// ---------- logs + usage ----------
async function postLogs(R: Run) {
  const url = R.hooks.logs, LOG = R.ctx.LOG;
  if (!url || !LOG.length || !R.post) return;
  const chunks: string[] = []; let cur = "";
  for (let line of LOG) { line = line.slice(0, 300); if (cur.length + line.length + 1 > 1900) { chunks.push(cur); cur = ""; } cur += line + "\n"; }
  chunks.push(cur);
  for (const c of chunks.slice(0, 5)) await postHook(url, { content: c, allowed_mentions: { parse: [] }, flags: 4096 }).catch(() => {});
}
async function reportUsage(R: Run, refreshCard: boolean) {
  const rows = [...new Set([...R.usage.keys(), ...R.limited.keys()])].map((name) => ({ name, calls: R.usage.get(name) ?? 0, limited: R.limited.get(name) ?? 0 }));
  if (rows.length) await rpc("bump_usage", { p_day: L.usageDay(), p_rows: rows });
  if (!refreshCard || !R.hooks.usage || !R.post) return;
  const day = L.usageDay();
  const from = new Date(Date.now() - 6 * 86400000).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const got = await sb(`api_usage?select=day,name,calls,limited&day=gte.${from}`) ?? [];
  const today: Record<string, [number, number]> = {}, week: Record<string, number> = {};
  for (const r of got) { if (r.day === day) today[r.name] = [r.calls, r.limited]; week[r.name] = (week[r.name] ?? 0) + r.calls; }
  const payload = { embeds: [{ title: "📊 API usage today", description: L.renderUsage(R.C, today, week), color: 0x5865F2 }], allowed_mentions: { parse: [] } };
  const st = await sb("bot_state?select=value&key=eq.usage_msg_id");
  const msgId = st?.[0]?.value;
  if (msgId && await editHook(R.hooks.usage, msgId, payload)) return;
  const id = await postHook(R.hooks.usage, { ...payload, flags: 4096 });
  if (id) await setState("usage_msg_id", id);
}


// ---------- slow deals (1 Dec): auctions ending within 24 h (hourly) + Best Offer listings 7+ days old (every 2 h) ----------
// No speed race here, so no AI check and no detail lookups: 2 eBay calls per run (console sweep + Quest keyword).
async function slowSearch(R: Run, extra: string[], sort: string, query: string | null, categoryIds: string | null, pmin: number, pmax: number): Promise<Any[]> {
  const filter = [...extra, "conditions:{NEW|USED}", "itemLocationCountry:GB", `price:[${pmin}..${pmax}]`, "priceCurrency:GBP"].join(",");
  const p = new URLSearchParams({ filter, sort, limit: "200" });
  if (query) p.set("q", query);
  if (categoryIds) p.set("category_ids", categoryIds);
  const r = await ebayGet(R, `${EBAY}/buy/browse/v1/item_summary/search?${p}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 160)}`);
  return (await r.json()).itemSummaries ?? [];
}
function fmtLeft(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}
async function slowScan(R: Run, kind: "auction" | "offer") {
  const C = R.C, LOG = R.ctx.LOG, now = new Date();
  const enabled = C.categories.filter((c: Any) => c.enabled && c.models.length);
  const byId: Record<string, Any> = Object.fromEntries(enabled.map((c: Any) => [c.id, c]));
  const jobs: { cats: Any[]; q: string | null; catIds: string | null }[] = [];
  for (const s of C.sweeps ?? []) {
    const m = s.cats.map((id: string) => byId[id]).filter(Boolean);
    if (m.length) jobs.push({ cats: m, q: null, catIds: s.category_ids });
  }
  const swept = new Set(jobs.flatMap((j) => j.cats.map((c: Any) => c.id)));
  for (const c of enabled) if (!swept.has(c.id)) jobs.push({ cats: [c], q: (c.fast_queries ?? c.queries)[0], catIds: null });
  // wider price window for old Best Offer listings (we suggest an offer down to our buy price)
  const slowC = structuredClone(C);
  if (kind === "offer") slowC.offer_zone_pct = 0.25;
  for (const c of slowC.categories) delete c.no_offers;
  const ctx = L.newCtx(slowC);
  const end24 = new Date(now.getTime() + 24 * 3600e3).toISOString().replace(/\.\d+Z$/, "Z");
  const weekAgo = new Date(now.getTime() - 7 * 86400e3).toISOString().replace(/\.\d+Z$/, "Z");
  const found: Any[] = [];
  const seenIds = new Set<string>();
  const live = new Map<string, Any>();
  const results = await Promise.all(jobs.map(async (j) => {
    const tmax = Math.max(...j.cats.flatMap((c: Any) => c.models.map((m: Any) => L.catTarget(C, c, m))));
    const pmin = Math.min(...j.cats.map((c: Any) => c.price_min ?? 50));
    const pmax = Math.ceil(kind === "auction" ? tmax : tmax * 1.25);
    try {
      const items = kind === "auction"
        ? await slowSearch(R, ["buyingOptions:{AUCTION}", `itemEndDate:[..${end24}]`], "endingSoonest", j.q, j.catIds, pmin, pmax)
        : await slowSearch(R, ["buyingOptions:{BEST_OFFER}", `itemStartDate:[..${weekAgo}]`], "price", j.q, j.catIds, pmin, pmax);
      return { j, items };
    } catch (e) { LOG.push(`⚠️ slow ${kind} search failed: ${(e as Error).message}`); return { j, items: [] as Any[] }; }
  }));
  for (const { j, items } of results) {
    LOG.push(`⏳ ${kind}: ${items.length} listings (${j.cats.map((c: Any) => c.id).join(", ")})`);
    for (const it of items) {
      live.set(it.itemId, it);
      if (seenIds.has(it.itemId)) continue;
      const bid = it.currentBidPrice ?? it.price;
      if (!bid?.value) continue;
      const item = { ...it, price: bid };
      for (const c0 of j.cats) {
        const cat = slowC.categories.find((c: Any) => c.id === c0.id);
        const cand = L.triage(ctx, cat, item);
        if (!cand || cand.lane !== "EXACT") continue;
        const model = c0.models.find((m: Any) => m.name === cand.model);
        if (!model) continue;
        const target = L.catTarget(C, c0, model);
        const ok = kind === "auction" ? cand.all_in <= target * 0.85 : cand.best_offer && cand.all_in <= target * 1.25;
        if (!ok) continue;
        seenIds.add(it.itemId);
        found.push({ cat: c0, cand, it, model, target });
        break;
      }
    }
  }
  mark(R, "searched");
  const have = new Set<string>();
  const ids = found.map((f) => f.cand.item_id);
  for (let k = 0; k < ids.length; k += 150) {
    const rows = await sb(`slow_deals?select=item_id&kind=eq.${kind}&item_id=in.(${encodeURIComponent(q(ids.slice(k, k + 150)))})`) ?? [];
    for (const r of rows) have.add(r.item_id);
  }
  const fresh = found.filter((f) => !have.has(f.cand.item_id));
  LOG.push(`⏳ ${kind}: ${found.length} under the line, ${fresh.length} new`);
  if (!R.hooks.slow && R.post) LOG.push("⚠️ no ⏳ slow-deals webhook yet: nothing posted or saved");
  let posted = 0;
  for (const f of fresh.slice(0, 15)) {
    const { cat, cand, it, model, target } = f;
    const ship = Number(cand.shipping || 0);
    const underTarget = kind === "offer" && cand.all_in <= target;
    const sugg = underTarget ? Math.trunc((cand.all_in - ship) * 0.92)            // already cheap: offer ~8% under asking
      : Math.trunc(target - ship - L.buyerFee(target - ship));
    const typical = model.typical ?? model.strong;
    const profitAt = (pay: number) => Math.round(L.netSale(typical) - cat.post_out - C.packaging_cost - pay);
    const endAt: string | null = it.itemEndDate ?? null;
    const fields: Any[] = [];
    let author: string, desc: string;
    if (kind === "auction") {
      const bids = Number(it.bidCount ?? 0);
      author = `⏳ AUCTION · ends in ${fmtLeft(Date.parse(endAt ?? "") - now.getTime())} · ${model.name}`;
      fields.push({ name: "Now", value: `£${Number(cand.price).toFixed(2)} + £${ship.toFixed(2)} post · ${bids} bid${bids === 1 ? "" : "s"}`, inline: true });
      fields.push({ name: "Max bid", value: `**£${sugg}** (~£${profitAt(target)} profit at an average resale)`, inline: true });
      desc = `Bid near the end and never go over the max bid.` + (endAt ? ` Ends <t:${Math.floor(Date.parse(endAt) / 1000)}:R>.` : "");
    } else {
      const ageD = it.itemCreationDate ? Math.floor((now.getTime() - Date.parse(it.itemCreationDate)) / 86400e3) : null;
      author = `⏳ OLD LISTING · BEST OFFER${ageD !== null ? ` · listed ${ageD} days ago` : ""} · ${model.name}`;
      fields.push({ name: "Asking", value: `£${Number(cand.all_in).toFixed(2)} incl. post`, inline: true });
      fields.push({ name: "Offer", value: `**£${sugg}** + post (~£${profitAt(underTarget ? sugg + ship : target)} profit if accepted)`, inline: true });
      desc = underTarget ? `Already under our buy price (~£${profitAt(cand.all_in)} profit as listed): buy it, or try the offer first.`
        : `Unsold for a week+, so the seller may take less. If they counter, don't go above about £${sugg + 10}.`;
    }
    fields.push({ name: "Seller", value: `${cand.seller_feedback} feedback · ${cand.seller_pct}%`, inline: true });
    const embed: Any = { author: { name: author.slice(0, 256) }, title: String(cand.title).slice(0, 256), url: cand.url, color: 0x3498DB,
      description: desc + "\n_Not checked by the AI: read the description and photos._", fields,
      footer: { text: `${cat.label ?? cat.id} · max all-in £${Math.round(target)}` } };
    if (cand.image_url) embed.thumbnail = { url: cand.image_url };
    const payload = { embeds: [embed], allowed_mentions: { parse: [] }, flags: 4096 };
    if (!R.post || !R.hooks.slow) { LOG.push(`⏳ (not posted) ${kind}: ${L.short(cand)} · ${kind === "auction" ? "max bid" : "offer"} £${sugg}`); continue; }
    let msg: string | null = null;
    try { msg = await postHook(R.hooks.slow, payload); posted++; } catch (e) { LOG.push(`⚠️ slow post failed: ${(e as Error).message}`); continue; }
    await sb("slow_deals", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify({
      item_id: cand.item_id, kind, category: cat.id, variant: model.name, title: cand.title, url: cand.url, all_in: cand.all_in,
      target, suggestion: sugg, end_at: endAt, msg_id: msg, payload }) }).catch((e) => LOG.push(`⚠️ slow save failed: ${e.message}`));
    LOG.push(`⏳ posted ${kind}: ${L.short(cand)} · ${kind === "auction" ? "max bid" : "offer"} £${sugg}`);
  }
  // auctions: one silent update on the card in its last hour
  let ending = 0;
  if (kind === "auction" && R.post && R.hooks.slow) {
    const soon = new Date(now.getTime() + 75 * 60000).toISOString();
    const rows = await sb(`slow_deals?select=item_id,msg_id,payload,suggestion,end_at&kind=eq.auction&end_alerted=eq.false&msg_id=not.is.null&end_at=lte.${soon}&end_at=gte.${now.toISOString()}`) ?? [];
    for (const r of rows) {
      const it = live.get(r.item_id);
      const e = r.payload.embeds[0];
      let line = "⏰ **Ends within the hour**";
      if (it) {
        const bid = Number((it.currentBidPrice ?? it.price)?.value ?? 0);
        line += ` · now £${bid.toFixed(2)} (${it.bidCount ?? 0} bids)` + (bid > Number(r.suggestion) ? " · **over the max bid, skip**" : " · still under the max bid");
      }
      e.description = line + "\n" + e.description;
      await editHook(R.hooks.slow, r.msg_id, { embeds: [e], allowed_mentions: { parse: [] } }).catch(() => false);
      await sb(`slow_deals?item_id=eq.${encodeURIComponent(r.item_id)}&kind=eq.auction`, { method: "PATCH", body: JSON.stringify({ end_alerted: true }) }).catch(() => {});
      ending++;
    }
  }
  return { kind, found: found.length, fresh: fresh.length, posted, ending_updates: ending };
}

// ---------- digest: the "lazy list" (23 Dec). Best deals posted in the last 3 days that are STILL for sale, re-checked now ----------
async function digest(R: Run): Promise<Any> {
  const C = R.C, LOG = R.ctx.LOG, since = new Date(Date.now() - 3 * 86400e3).toISOString();
  const rows = await sb(`flip_listings?select=*&posted_at=gte.${since}&gone_at=is.null&verdict=in.(DEAL,OFFER)&ai_verdict=eq.yes&seller_feedback=gt.0&order=posted_at.desc&limit=300`) ?? [];
  const worth = (row: Any, allIn: number) => {
    const cat = L.catById(C, row.category), m = (cat.models ?? []).find((x: Any) => x.name === row.variant);
    if (!cat.enabled || !m) return -1;
    const pay = row.suggested_offer ? Number(row.suggested_offer) + Number(row.shipping || 0) + L.buyerFee(Number(row.suggested_offer)) : allIn;
    return Math.round(L.netSale(m.typical ?? m.strong) - cat.post_out - C.packaging_cost - pay);
  };
  const ranked = rows.map((r: Any) => ({ r, w: worth(r, Number(r.all_in)) })).filter((x: Any) => x.w >= 25).sort((a: Any, b: Any) => b.w - a.w).slice(0, 14);
  const live: { r: Any; w: number; price: number }[] = [];
  await Promise.all(ranked.map(async ({ r }: Any) => {
    const d = await ebayItem(R, r.item_id).catch(() => null), iso = new Date().toISOString();
    if (!d) { if (R.gone.has(r.item_id) && R.write) { await sb(`flip_listings?item_id=eq.${encodeURIComponent(r.item_id)}`, { method: "PATCH", body: JSON.stringify({ outcome: "gone", gone_at: iso, last_checked: iso }) }).catch(() => {}); await markCardGone(R, r.discord_msg_id, r.posted_at); } return; }
    if (L.ended(d)) { if (R.write) { await sb(`flip_listings?item_id=eq.${encodeURIComponent(r.item_id)}`, { method: "PATCH", body: JSON.stringify({ outcome: "gone", gone_at: iso, last_checked: iso }) }).catch(() => {}); await markCardGone(R, r.discord_msg_id, r.posted_at); } return; }
    const cat = L.catById(C, r.category);
    if (guard(C, cat, { ...r, model: r.variant, lane: "EXACT" }, d).reject) return;
    const price = Number(d.price?.value ?? r.price), w = worth(r, price + Number(r.shipping || 0));
    if (w >= 25) live.push({ r, w, price });
  }));
  live.sort((a, b) => b.w - a.w);
  const shop = await sb(`shop_deals?select=title,link,merchant,price,profit,lane&stage=eq.posted&lane=in.(flip,more,restock,error,season,stock)&profit=gte.30&updated_at=gte.${new Date(Date.now() - 20 * 3600e3).toISOString()}&order=profit.desc&limit=6`).catch(() => []) ?? [];
  // hidden gems (graphics cards, Mac minis...) posted in the last 3 days and still live
  const gemRows = await sb(`gem_seen?select=*&status=eq.posted&gone_at=is.null&updated_at=gte.${since}&order=profit.desc&limit=8`).catch(() => []) ?? [];
  const gl: Any[] = [];
  await Promise.all(gemRows.map(async (g: Any) => {
    const d = await ebayItem(R, g.item_id).catch(() => null);
    if (d && !L.ended(d)) gl.push(g);
    else if ((d || R.gone.has(g.item_id)) && R.write) await sb(`gem_seen?item_id=eq.${encodeURIComponent(g.item_id)}`, { method: "PATCH", body: JSON.stringify({ gone_at: new Date().toISOString() }) }).catch(() => {});
  }));
  gl.sort((a, b) => b.profit - a.profit);
  const l0 = gl.slice(0, 5).map((g) => `💎 [${String(g.title).slice(0, 55)}](${g.url}) · ${g.offer ? `offer £${g.offer}` : `£${Math.round(g.all_in)}`} → **~£${Math.round(g.profit)}**${g.location ? ` · ${g.location}` : ""}`);
  const l1 = live.slice(0, 8).map(({ r, w, price }, i) => `**${i + 1}.** [${r.variant}](${String(r.url).split("?")[0]}) · £${Math.round(price + Number(r.shipping || 0))}${r.suggested_offer ? ` (offer £${r.suggested_offer})` : ""} → **~£${w}** profit${r.delivery === "collection" ? " · collection" : ""}${r.location ? ` · ${r.location}` : ""}`);
  const l2 = shop.map((x: Any) => `${x.lane === "restock" ? "🎮" : x.lane === "error" ? "🎟️" : "🛒"} [${String(x.title).slice(0, 60)}](${String(x.link).split("?")[0]}) · ${x.price ? `£${Math.round(x.price)} at ` : ""}${x.merchant || "shop"} → **~£${Math.round(x.profit)}**`);
  LOG.push(`⭐ digest: ${rows.length} recent, ${ranked.length} worth checking, ${live.length} still live, ${shop.length} shop deals`);
  if (!l1.length && !l2.length && !l0.length) return { live: 0, shop: 0, posted: false };
  const fields: Any[] = [];
  if (l1.length) fields.push({ name: "🎮 eBay: still for sale (checked just now)", value: l1.join("\n").slice(0, 1024), inline: false });
  if (l0.length) fields.push({ name: "💎 Hidden gems: still for sale", value: l0.join("\n").slice(0, 1024), inline: false });
  if (l2.length) fields.push({ name: "🛒 New from shops: posted in the last 20 hours", value: l2.join("\n").slice(0, 1024), inline: false });
  const payload = { flags: 4096, allowed_mentions: { parse: [] }, embeds: [{ title: "⭐ Still up for grabs", color: 0xF1C40F, fields,
    description: "No rush needed on these: nobody has bought them yet. Profit is at an average resale price, after fees and postage.", footer: { text: "Posted twice a day. Read the listing before you buy." }, timestamp: new Date().toISOString() }] };
  let id: string | null = null;
  if (R.post) {
    const ch = JSON.parse((await sb("bot_state?select=value&key=eq.engine_channels"))?.[0]?.value ?? "{}").digest;
    if (ch && BOT()) {
      const r = await fetch(`https://discord.com/api/v10/channels/${ch}/messages`, { method: "POST", headers: { Authorization: `Bot ${BOT()}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      id = r.ok ? (await r.json()).id : null; if (!r.ok) LOG.push(`⚠️ digest post HTTP ${r.status}`);
    } else if (R.hooks.logs) id = await postHook(R.hooks.logs, payload);
  }
  return { live: live.length, shop: shop.length, posted: !!id, lines: [...l1, ...l0, ...l2] };
}

// ---------- eBay's real daily limit (Analytics API, free, not counted as a search) ----------
async function checkLimit(R: Run, state: Record<string, string>) {
  const at = Date.parse(state.ebay_limit_checked ?? "");
  if (Number.isFinite(at) && Date.now() - at < 6 * 3600e3) return;
  await setState("ebay_limit_checked", new Date().toISOString());
  const r = await fetch(`${EBAY}/developer/analytics/v1_beta/rate_limit/?api_name=browse&api_context=buy`, { headers: { Authorization: `Bearer ${R.token}` }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) { await r.body?.cancel(); return; }
  const lim = (await r.json()).rateLimits?.[0]?.resources?.find((x: Any) => x.name === "buy.browse")?.rates?.[0]?.limit;
  if (!lim) return;
  const before = Number(state.ebay_limit ?? 0);
  await setState("ebay_limit", String(lim));
  if (before && lim !== before) {
    const text = lim > before ? `🎉 **eBay raised the daily limit from ${before} to ${lim} calls.** The bot has switched itself up: faster scans all day and more shop-deal checks.` : `⚠️ **eBay lowered the daily limit from ${before} to ${lim} calls.** The bot has slowed itself down to fit.`;
    await rpc("post_patch_note", { p_title: "eBay call limit changed", p_body: text }).catch(() => {});
  }
}
// use the limit eBay really gives us
function applyLimit(C: Any, limit: number) {
  if (!limit) return;
  const ed = (C.edge ??= {});
  if (limit !== 5000) { ed.daily_call_budget = Math.round(limit * 0.92); C.usage_limits = { ...(C.usage_limits ?? {}), ebay: limit }; }
  const big = ed.big_limit;
  if (big && limit >= (big.from ?? 9000)) { ed.fast_hours_uk = big.fast_hours_uk ?? ed.fast_hours_uk; ed.full_scan_every_min = big.full_scan_every_min ?? ed.full_scan_every_min; }
}

// ---------- entry ----------
Deno.serve(async (req) => {
  const u = new URL(req.url);
  let mode = (u.searchParams.get("mode") ?? "run") as Any;
  const t0 = Date.now();
  // one round trip for everything the run needs to know
  const keys = ["runner", "scanner_shadow", "ebay_app_token", "last_full_scan", "shadow_last_full_scan", "ai_exhausted", "scanner_config", "ai_down_until", "ping_roles", "ebay_limit", "ebay_limit_checked"];
  const stRows = await sb(`bot_state?select=key,value&key=in.(${keys.join(",")})`).catch(() => []) ?? [];
  const state: Record<string, string> = Object.fromEntries(stRows.map((r: Any) => [r.key, r.value]));
  if (mode === "run" && state.runner !== "supabase") {
    if (state.scanner_shadow !== "on") return Response.json({ idle: "runner is github" });
    mode = "shadow";
  }
  if (mode === "health") {
    const tok = (() => { try { const s = JSON.parse(state.ebay_app_token); return Math.round((Date.parse(s.exp) - Date.now()) / 60000); } catch { return null; } })();
    const hooks = await rpc("scanner_hooks").catch((e) => ({ error: e.message }));
    return Response.json({ runner: state.runner ?? "github", shadow: state.scanner_shadow ?? "off", token_minutes_left: tok,
      webhooks: Object.fromEntries(Object.entries(hooks ?? {}).map(([k, v]) => [k, typeof v === "string" && v.startsWith("https://discord.com/api/webhooks/") ? "set" : "missing"])),
      gemini: GEMINI() ? "set" : "missing", categories: (CONFIG_FILE as Any).categories.filter((c: Any) => c.enabled).map((c: Any) => c.id) });
  }
  if (mode === "selftest") {                          // posts a test card to #bot-logs and edits it: proves Vault + Discord work
    const hooks = await rpc("scanner_hooks");
    const C0 = CONFIG_FILE as Any;
    const row = { item_id: "TEST", category: "ps5", variant: "PS5 Disc (original)", title: "TEST CARD from the Supabase scanner (not a real listing)",
      url: "https://www.ebay.co.uk", image_url: null, price: 250, shipping: 0, all_in: 250, buy_target: 280, expected_sell: 360, profit: 90,
      safe_profit: 60, required_profit: 50, verdict: "DEAL", suggested_offer: null, lane: "EXACT", rating: "SOLID", seller_feedback: 120,
      seller_pct: 100, delivery: "free", location: "Leeds · LS6", notes: "🤖 AI checking…\n🏷️ BIZ ~£70" };
    const { payload } = L.alertPayload(C0, row, false);
    delete payload.content; payload.allowed_mentions = { parse: [] }; payload.flags = 4096;
    const t1 = Date.now();
    const id = await postHook(hooks.logs, payload);
    const posted_ms = Date.now() - t1;
    row.notes = "🤖 AI OK: test edit worked\n🏷️ BIZ ~£70";
    const ok = id ? await editHook(hooks.logs, id, { embeds: L.alertPayload(C0, row, false).payload.embeds, allowed_mentions: { parse: [] } }) : false;
    return Response.json({ posted: !!id, posted_ms, edited: ok });
  }
  const slowKind: "auction" | "offer" | null = mode === "slow_auction" ? "auction" : mode === "slow_offer" ? "offer" : null;
  const slowDry = (!!slowKind || mode === "digest") && u.searchParams.get("dry") === "1";
  const lockKey = mode === "digest" ? "digest_lock" : slowKind ? `slow_lock_${slowKind}` : mode === "run" ? "scanner_lock" : "scanner_shadow_lock";
  if (mode !== "dry") {
    const ok = await rpc("try_lock", { p_key: lockKey, p_secs: 55 }).catch(() => false);
    if (ok !== true) return Response.json({ skipped: "previous run still going" });
  }
  const C = structuredClone(CONFIG_FILE as Any);
  try { Object.assign(C, JSON.parse(state.scanner_config ?? "{}")); } catch { /* bad override ignored */ }
  applyLimit(C, Number(state.ebay_limit ?? 0));
  const R: Run = {
    roles: (() => { try { return JSON.parse(state.ping_roles ?? "{}"); } catch { return {}; } })(),
    mode, C, ctx: L.newCtx(C), table: mode === "run" ? "flip_listings" : "shadow_listings",
    write: mode !== "dry" && !slowDry, post: mode === "run" || ((!!slowKind || mode === "digest") && !slowDry), ai: mode === "run",
    usage: new Map(), limited: new Map(), exhausted: new Set(), exhaustedDirty: false,
    token: "", hooks: {}, gone: new Set(), t0, timing: {}, notable: false, savedIds: new Set(), lockKey, lockReleased: false,
    aiDown: Date.parse(state.ai_down_until ?? "") > Date.now(), aiOk: false, aiFail: false,
  };
  let out: Any = {};
  try {
    try { const s = JSON.parse(state.ai_exhausted ?? "{}"); if (s.day === L.usageDay()) R.exhausted = new Set(s.models ?? []); } catch { /* */ }
    let tokLeft = -1;
    try { const s = JSON.parse(state.ebay_app_token); R.token = s.t; tokLeft = Date.parse(s.exp) - Date.now(); } catch { /* */ }
    if (mode === "run" && tokLeft < 45 * 60000) requestTokenRefresh().catch(() => {});
    if (!R.token || tokLeft < 60000) { R.ctx.LOG.push("⚠️ eBay token missing or expired: asked GitHub to renew it, skipping this run"); throw new Error("no token"); }
    const [hooks, used] = await Promise.all([
      mode === "run" || slowKind || mode === "digest" ? rpc("scanner_hooks") : Promise.resolve({}),
      sb(`api_usage?select=name,calls&day=eq.${L.usageDay()}`),
    ]);
    R.hooks = hooks ?? {};
    const usedToday: Record<string, number> = Object.fromEntries((used ?? []).map((r: Any) => [r.name, r.calls]));
    out = mode === "digest" ? await digest(R) : slowKind ? await slowScan(R, slowKind) : await scan(R, state, usedToday);
    if (mode === "run" && out.full) await checkLimit(R, state).catch(() => {});
    if (mode !== "digest" && !out.skipped && out.full && R.write) await setState(mode === "run" ? "last_full_scan" : "shadow_last_full_scan", new Date().toISOString());
  } catch (e) {
    out.error = (e as Error).message;
    R.ctx.LOG.push(`⚠️ run error: ${(e as Error).message}`);
    R.notable = true;
  } finally {
    mark(R, "done");
    if (mode !== "dry") {
      const tail: Promise<unknown>[] = [reportUsage(R, mode === "run" && new Date().getUTCSeconds() < 30 && new Date().getUTCMinutes() % 2 === 0).catch(() => {})];
      if (mode === "run") {
        tail.push(setState("last_run", new Date().toISOString()).catch(() => {}));
        if (R.notable) { R.ctx.LOG.push(`⏱️ run took ${(R.timing.done / 1000).toFixed(1)} s (searched ${((R.timing.searched ?? 0) / 1000).toFixed(1)} s, posted ${R.timing.posted ? (R.timing.posted / 1000).toFixed(1) + " s" : "-"})`); tail.push(postLogs(R).catch(() => {})); }
      }
      if (mode === "run" && R.aiFail && !R.aiOk) tail.push(setState("ai_down_until", new Date(Date.now() + 3 * 60000).toISOString()).catch(() => {}));
      else if (mode === "run" && R.aiOk && R.aiDown) tail.push(setState("ai_down_until", "").catch(() => {}));
      if (R.exhaustedDirty) tail.push(setState("ai_exhausted", JSON.stringify({ day: L.usageDay(), models: [...R.exhausted] })).catch(() => {}));
      await Promise.all(tail);
      if (!R.lockReleased) await rpc("release_lock", { p_key: lockKey }).catch(() => {});
    }
  }
  return Response.json({ mode, ...out, timing: R.timing, ebay_calls: R.usage.get("ebay") ?? 0, log: R.ctx.LOG.slice(0, mode === "dry" ? 200 : 40) });
});
