// Bits shared by gem-scanner and shop-feeds.
// deno-lint-ignore-file no-explicit-any
import { AI_PROMPT, Gem } from "./gems.ts";
type Any = any;
const GEMINI = () => Deno.env.get("GEMINI_API_KEY") ?? "", BOT = () => Deno.env.get("DISCORD_BOT_TOKEN") ?? "";
export async function askAi(g: Gem, title: string, text: string, bump: (k: string) => void, log: string[]): Promise<{ ok: boolean; why: string } | null> {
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
export async function post(ch: string, payload: unknown, log: string[]): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`https://discord.com/api/v10/channels/${ch}/messages`, { method: "POST", headers: { Authorization: `Bot ${BOT()}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return `${ch}:${j.id}`;
    if (r.status === 429) { await new Promise((x) => setTimeout(x, (Number(j.retry_after ?? 2) + 0.3) * 1000)); continue; }
    log.push(`discord HTTP ${r.status}`); break;
  }
  return null;
}

// turn a posted card grey when the item has gone ("channel:message")
export async function greyCard(id: string, hours: number): Promise<void> {
  const [ch, m] = String(id).split(":"), u = `https://discord.com/api/v10/channels/${ch}/messages/${m}`, h = { Authorization: `Bot ${BOT()}`, "Content-Type": "application/json" };
  const r = await fetch(u, { headers: h }); if (!r.ok) { await r.body?.cancel(); return; }
  const e = (await r.json()).embeds ?? []; if (!e.length || String(e[0].title).startsWith("❌")) return;
  e[0].color = 0x808080; e[0].title = `❌ GONE · ${e[0].title}`.slice(0, 250); e[0].footer = { text: `Sold or ended within ${Math.max(1, hours)}h of this card` };
  const x = await fetch(u, { method: "PATCH", headers: h, body: JSON.stringify({ embeds: e, allowed_mentions: { parse: [] } }) }); await x.body?.cancel();
}

// free-form question to Gemini that answers with a JSON list (Google Search grounding returns 429 on the free plan, so it stays off)
export async function askTrends(prompt: string, bump: (k: string) => void, log: string[]): Promise<{ json: Any; searched: boolean; model: string } | null> {
  for (const [model, search] of [["gemini-3.5-flash-lite", false], ["gemini-3.1-flash-lite", false]] as [string, boolean][]) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: "POST", headers: { "x-goog-api-key": GEMINI(), "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], ...(search ? { tools: [{ google_search: {} }] } : {}), generationConfig: { temperature: 0.2, maxOutputTokens: 5000, ...(search ? {} : { responseMimeType: "application/json" }) } }), signal: AbortSignal.timeout(45000) });
      if (!r.ok) { log.push(`${model}${search ? "+search" : ""}: HTTP ${r.status}`); await r.body?.cancel(); continue; }
      bump(model); const c = (await r.json()).candidates?.[0], t = (c?.content?.parts ?? []).filter((x: Any) => !x.thought).map((x: Any) => x.text ?? "").join("");
      const a = t.indexOf("["), b = t.lastIndexOf("]"); if (a < 0 || b < a) { log.push(`${model}: no list`); continue; }
      return { json: JSON.parse(t.slice(a, b + 1)), searched: !!c?.groundingMetadata?.webSearchQueries?.length, model };
    } catch (e) { log.push(`${model}: ${(e as Error).message.slice(0, 80)}`); }
  }
  return null;
}
