// node tools/edge/post_test.mjs   (offline: an AI answer must be used whenever it lands: before, during or after posting)
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../.."), dir = process.env.SCANNER_DIR ?? `${root}/supabase/functions/ebay-scanner`, out = mkdtempSync(path.join(tmpdir(), "post-"));
const js = (s) => s.replaceAll('"./logic.ts"', '"./logic.js"').replaceAll('"./guards.ts"', '"./guards.js"');
for (const f of ["guards.ts", "logic.ts"]) writeFileSync(path.join(out, f), js(readFileSync(`${dir}/${f}`, "utf8")));
writeFileSync(path.join(out, "index.ts"), js(readFileSync(`${dir}/index.ts`, "utf8")).replace(/^import CONFIG_FILE.*$/m, `const CONFIG_FILE: any = ${readFileSync(`${root}/categories.json`, "utf8")};`) + "\nexport { postAndCheck };");
writeFileSync(path.join(out, "package.json"), '{"type":"module"}');
try { execSync(`tsc ${out}/index.ts ${out}/guards.ts ${out}/logic.ts --target es2022 --module es2022 --skipLibCheck --lib es2022,dom,dom.iterable --outDir ${out}`, { stdio: "pipe" }); } catch { /* Deno types */ }
globalThis.Deno = { env: { get: (k) => (k === "SUPABASE_URL" ? "https://db.test" : "x") }, serve: () => {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let aiMs = {}, says = {}, posted = [], edits = [], patches = {};
globalThis.fetch = async (u, init = {}) => {
  u = String(u); const m = init.method ?? "GET", J = (x) => new Response(JSON.stringify(x), { status: 200 });
  if (u.includes("generativelanguage")) { const id = /Item (\d)/.exec(init.body)?.[1]; await sleep(aiMs[id]); return J({ candidates: [{ content: { parts: [{ text: JSON.stringify({ verdict: says[id], code: says[id] === "no" ? "missing_essential_part" : "", reason: `answer ${id}` }) }] } }] }); }
  if (u.includes("db.test")) { await sleep(10); if (m === "POST") { const rows = JSON.parse(init.body); for (const r of Array.isArray(rows) ? rows : []) if (r.item_id) patches[r.item_id.split("|")[1]] = { ...r }; return J(rows); } if (m === "PATCH") { const id = decodeURIComponent(/item_id=eq\.([^&]+)/.exec(u)?.[1] ?? "").split("|")[1]; patches[id] = { ...patches[id], ...JSON.parse(init.body) }; return J([]); } return J([]); }
  await sleep(60);                                          // Discord
  if (m === "PATCH") { edits.push(JSON.parse(init.body)); return J({}); }
  posted.push(/Item (\d)/.exec(init.body)?.[1]); return J({ id: String(posted.length) });
};
const M = await import(path.join(out, "index.js")), L = await import(path.join(out, "logic.js"));
const C = JSON.parse(readFileSync(`${root}/categories.json`, "utf8")), cat = C.categories.find((c) => c.id === "ps5");
let ok = 0, bad = 0;
const is = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log(`✗ ${n}: got ${JSON.stringify(g)}, want ${JSON.stringify(w)}`); } };
async function run(ms, verdicts) {
  aiMs = ms; says = verdicts; posted = []; edits = []; patches = {};
  const ctx = L.newCtx(C);
  const items = Object.keys(ms).map((n) => {
    const it = { itemId: `v1|${n}|0`, title: `Sony PlayStation 5 Slim Disc Console with controller Item ${n}`, price: { value: "360" }, seller: { feedbackScore: 80, feedbackPercentage: "100" }, itemLocation: { country: "GB", city: `Town${n}`, postalCode: "S1" }, shippingOptions: [{ shippingCost: { value: "0" } }], buyingOptions: ["FIXED_PRICE"], itemWebUrl: "https://www.ebay.co.uk/itm/1" };
    const c = L.triage(ctx, cat, it), details = { ...it, conditionId: "3000", condition: "Used", description: "Works with controller", localizedAspects: [] };
    return { cat, row: L.score(ctx, cat, c, details), details };
  });
  const R = { C, ctx, ai: true, aiDown: false, post: true, write: true, mode: "run", table: "flip_listings", hooks: { deals: "https://d.test/a", offers: "https://d.test/b" }, roles: {}, usage: new Map(), limited: new Map(), exhausted: new Set(), savedIds: new Set(), timing: {}, t0: Date.now(), gone: new Set() };
  await M.postAndCheck(R, items);
  return items;
}
await run({ 1: 0, 2: 45, 3: 400 }, { 1: "yes", 2: "yes", 3: "yes" });
is("all three answers are saved", ["1", "2", "3"].map((n) => patches[n]?.ai_verdict), ["yes", "yes", "yes"]);
is("all three are posted", [...posted].sort(), ["1", "2", "3"]);
await run({ 1: 300, 2: 45, 3: 300 }, { 1: "yes", 2: "no", 3: "no" });
is("a no that lands before its turn is never posted", [...posted].sort(), ["1", "3"]);
is("every no is saved", [patches[2]?.status, patches[3]?.status], ["ai_rejected", "ai_rejected"]);
is("a late no greys the card", edits.some((e) => /LIKELY JUNK/.test(e.embeds[0].title) && /Item 3/.test(JSON.stringify(e))), true);
console.log(`${ok}/${ok + bad} post tests passed`); process.exit(bad ? 1 : 0);
