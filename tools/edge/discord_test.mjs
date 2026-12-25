// node tools/edge/discord_test.mjs   (offline tests for the Discord commands)
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../.."), out = mkdtempSync(path.join(tmpdir(), "disc-"));
const src = readFileSync(`${root}/supabase/functions/discord-interactions/index.ts`, "utf8").replace(/^import nacl.*$/m, "const nacl: any = {};").replace(/^import CONFIG_FILE.*$/m, `const CONFIG_FILE: any = ${readFileSync(`${root}/categories.json`, "utf8")};`);
writeFileSync(path.join(out, "i.ts"), `${src}\nexport const _t = { check, handle };`); writeFileSync(path.join(out, "package.json"), '{"type":"module"}');
globalThis.Deno = { env: { get: () => "x" }, serve: () => {} }; globalThis.fetch = async (u) => new Response(/tracked_deals/.test(String(u)) ? '[{"id":7}]' : "[]");
try { execSync(`tsc ${out}/i.ts --target es2022 --module es2022 --skipLibCheck --lib es2022,dom --outDir ${out}`, { stdio: "pipe" }); } catch { /* Deno types */ }
const { fromCard, _t } = await import(path.join(out, "i.js")); let ok = 0, bad = 0;
const is = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log(`✗ ${n}: got ${JSON.stringify(g)}, want ${JSON.stringify(w)}`); } };
is("console card", fromCard({ embeds: [{ author: { name: "🔴 Good deal · PS5 Slim Disc" }, title: "ps5 bargain", fields: [{ name: "Buy", value: "**£420** all in\n(pay £455 at most)" }] }] }), { item: "PS5 Slim Disc", price: "420" });
is("old console card", fromCard({ embeds: [{ author: { name: "🔥 HOT DEAL: buy fast · Series X (disc)" }, fields: [{ name: "💷 Price", value: "£1,420.50 all-in" }] }] }), { item: "Series X (disc)", price: "1420.50" });
is("gem card", fromCard({ embeds: [{ title: "💎 GEM · RTX 3070", fields: [{ name: "Buy", value: "**£210** delivered" }] }] }), { item: "RTX 3070", price: "210" });
is("shop card", fromCard({ embeds: [{ title: "🔥 SHOP FLIP · Insta360 X5", fields: [{ name: "Buy", value: "£272 at Joybuy" }] }] }), { item: "Insta360 X5", price: "272" });
is("a chat message", fromCard({ content: "nice one", embeds: [] }), { item: "nice one", price: "" });
const has = async (q, re) => re.test(await _t.check(q, null));
is("ps5 is the console", await has("ps5 slim disc", /PS5 Slim Disc\*\* sells for/), true);
is("quest 3 headset is the headset", await has("quest 3 512gb headset", /Quest 3 · 512GB/), true);
for (const q of ["ps5 controller", "ps5 portal", "quest 3 strap", "switch 2 pro controller", "ps5 games"]) is(`${q} isn't priced as a console`, await has(q, /Used (PS5|Quest|Switch)/), false);
is("console with controller still works", await has("xbox series x with controller", /Series X/), true);
const ask = async (i) => (await _t.handle(i, [])).json();
is("other servers are refused", /only works/.test((await ask({ type: 2, guild_id: "1", data: { name: "owed" }, member: { permissions: "8", user: { id: "1" } } })).data.content), true);
const G = "1567311167477518338", modal = await ask({ type: 2, guild_id: G, member: { user: { id: "1" } }, data: { name: "I bought this", resolved: { messages: { 5: { embeds: [{ title: "💎 GEM · RTX 3070", fields: [{ name: "Buy", value: "**£210**" }] }] } } } } });
is("opens a filled-in form", [modal.type, modal.data.components.map((r) => r.components[0].value)], [9, ["RTX 3070", "210"]]);
const send = (price) => ask({ type: 5, guild_id: G, member: { user: { id: "1" } }, data: { custom_id: "bought", components: [{ components: [{ custom_id: "item", value: "RTX 3070" }] }, { components: [{ custom_id: "price", value: price }] }] } });
is("logs it", /Logged \*\*#7 RTX 3070/.test((await send("£205.50")).data.content), true); is("bad price", /need a name/.test((await send("two hundred")).data.content), true);
console.log(`${ok}/${ok + bad} discord tests passed`); process.exit(bad ? 1 : 0);
