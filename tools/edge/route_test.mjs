// node tools/edge/route_test.mjs   (offline tests: which channel a listing goes to, and what the card says)
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../.."), dir = `${root}/supabase/functions/ebay-scanner`, out = mkdtempSync(path.join(tmpdir(), "route-"));
writeFileSync(path.join(out, "logic.ts"), readFileSync(`${dir}/logic.ts`, "utf8"));
try { execSync(`tsc ${out}/logic.ts --target es2022 --module es2022 --skipLibCheck --outDir ${out}`, { stdio: "pipe" }); } catch (e) { console.log(String(e.stdout)); }
writeFileSync(path.join(out, "package.json"), '{"type":"module"}');
const L = await import(path.join(out, "logic.js")), C = JSON.parse(readFileSync(`${root}/categories.json`, "utf8")), cat = (id) => C.categories.find((c) => c.id === id);
let ok = 0, bad = 0;
const is = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log(`✗ ${n}: got ${JSON.stringify(g)}, want ${JSON.stringify(w)}`); } };
function go(id, title, price, o = {}) {
  const ctx = L.newCtx(C), c = cat(id);
  const cand = L.triage(ctx, c, { itemId: "v1|1|0", title, price: { value: String(price) }, seller: { feedbackScore: o.fb ?? 50, feedbackPercentage: "100" }, itemLocation: { country: "GB", city: "Leeds", postalCode: "LS1***" }, shippingOptions: [{ shippingCost: { value: String(o.ship ?? 0) } }], buyingOptions: o.offer ? ["FIXED_PRICE", "BEST_OFFER"] : ["FIXED_PRICE"], condition: "Used" });
  if (!cand) return { to: "skipped", why: [...ctx.WHY.keys()][0] };
  const row = L.score(ctx, c, cand, { conditionId: "3000", condition: "Used", description: o.text ?? "Works perfectly, comes with a controller", conditionDescription: o.note ?? "", seller: { sellerAccountType: "INDIVIDUAL" }, localizedAspects: [] });
  if (!row) return { to: "rejected", why: ctx.REJECT_WHY.get("v1|1|0") };
  return { to: L.forDeals(C, row) ? "hot-deals" : L.forOffers(C, row) ? "deals" : L.forZero(C, row) ? "risky" : "not posted", model: row.variant, offer: row.suggested_offer, now: Math.round(L.asListed(C, row)), row };
}
const to = (...a) => go(...a).to;
// 25 Dec: the upside-down offer rule (cheap ones hidden, dear ones posted)
is("PS5 Pro £780 with offers is posted", to("ps5pro", "Sony PS5 Pro console 2TB", 780, { offer: 1 }), "deals");
is("PS5 Pro £850 with offers loses money", to("ps5pro", "Sony PS5 Pro console 2TB", 850, { offer: 1 }), "skipped");
is("Switch 2 £310 offer loses money", to("switch2", "Nintendo Switch 2 console boxed", 310, { offer: 1 }), "skipped");
is("cheap PS5 Pro is a hot deal", to("ps5pro", "Sony PS5 Pro console 2TB", 640), "hot-deals");
is("Series X £460 pings", to("xboxsx", "Xbox Series X 1TB console", 460), "hot-deals");
is("Series S £240 is a silent smaller deal", to("xboxss", "Xbox Series S 512GB console", 240), "deals");
is("Series S £200 pings", to("xboxss", "Xbox Series S 512GB console", 200), "hot-deals");
is("0 feedback goes to risky", to("ps5", "PS5 disc console with controller", 330, { fb: 0 }), "risky");
is("PS5 disc offer that breaks even", to("ps5", "PS5 disc console with controller", 455, { offer: 1 }), "deals");
// offers already include the buyer fee, so offer + postage = what we pay
const o = go("xboxsx", "Xbox Series X 1TB console", 505, { offer: 1 }), t = L.offerTarget(C, cat("xboxsx"), cat("xboxsx").models[1]);
is("offer = the most we'd pay", o.offer, Math.trunc(t));
// right model
is("white Series X is the digital one", go("xboxsx", "Xbox Series X 1TB Robot White console", 420).model, "Series X Digital");
is("an Xbox Ally handheld is not a Series X", [to("xboxsx", "ASUS ROG Xbox Ally Handheld Gaming Console White Ryzen Z2 A 512GB", 400), to("xboxss", "ASUS ROG Xbox Ally Handheld White", 250)], ["skipped", "skipped"]);
is("black Series X with white pad", go("xboxsx", "Xbox Series X 1TB black console with white controller", 470).model, "Series X (disc)");
is("512GB Deck with a 1TB card", go("steamdeck", "Steam Deck OLED 512GB + 1TB SD card", 380).model, "Steam Deck OLED 512GB");
is("1TB Deck", go("steamdeck", "Steam Deck OLED 1TB", 450).model, "Steam Deck OLED 1TB");
is("a normal PS5 is never asked about as a Pro", to("ps5pro", "PS5 slim disc console 1TB", 520), "skipped");
// good news is not damage
for (const x of ["Fully working, controller has no stick drift", "No scratches, cracks or stick drift", "Nothing broken or faulty", "never been broken", "No signs of drift", "not faulty"]) is(`fine: ${x}`, L.damageIn(x), false);
for (const x of ["No box, broken disc drive", "Does not come with box. Screen cracked", "controller has stick drift", "broken", "not working"]) is(`damage: ${x}`, L.damageIn(x), true);
is("no controller drift is not no controller", to("xboxsx", "Xbox Series X 1TB console", 460, { text: "Great condition, no controller drift at all" }), "hot-deals");
is("no controller at all", go("xboxsx", "Xbox Series X 1TB console", 460, { text: "Console, no controller" }).why, "sold without a controller");
// discount codes
const cps = (o) => ({ availableCoupons: [{ redemptionCode: "MERRYSAVE10", discountAmount: { value: "28.9" }, constraint: { expirationDate: "2099-12-30T23:59:59Z" }, ...o }] });
is("reads a code", L.couponOf(cps({})), { code: "MERRYSAVE10", off: 28.9, until: "2099-12-30T23:59:59Z" });
is("account-only code is shown as worth a try", [/TAKE3.*£9\.00 off if your account/.test(L.maybeCode({ availableCoupons: [{ redemptionCode: "TAKE3", discountAmount: { value: "9.0" } }] }) ?? ""), L.maybeCode({})], [true, null]);
is("account-only and expired codes don't count", [L.couponOf(cps({ redemptionCode: "TAKE3" })), L.couponOf(cps({ constraint: { expirationDate: "2020-01-01T00:00:00Z" } })), L.couponOf({})], [null, null, null]);
is("a loss is not even looked up", to("ps5", "PS5 disc console with controller", 490, { offer: 1 }), "skipped");
// cards
const card = L.alertPayload(C, go("xboxsx", "Xbox Series X 1TB console", 460).row).payload, f = Object.fromEntries(card.embeds[0].fields.map((x) => [x.name, x.value]));
is("ping says the price and profit", /Series X.*£460.*~£\d+ profit/.test(card.content), true);
is("card fields", Object.keys(f).slice(0, 4), ["Buy", "Sells for", "Profit", "Seller"]);
is("card shows the most to pay", /at most/.test(f.Buy), true);
const oc = L.alertPayload(C, o.row, true).payload; is("offer card is silent and names the offer", [oc.content ?? null, /Offer \*\*£/.test(oc.embeds[0].fields[0].value), oc.embeds[0].author.name.startsWith("🟢 Send an offer")], [null, true, true]);
is("checks for 8 hours", [L.SURVIVAL_MIN.at(-1), L.survivalDue(new Date(Date.now() - 61 * 60000), 4, new Date()), L.survivalDue(new Date(Date.now() - 50 * 60000), 4, new Date())], [480, true, false]);
console.log(`${ok}/${ok + bad} route tests passed`);
if (process.argv.includes("-v")) console.log(JSON.stringify(card, null, 1), JSON.stringify(oc, null, 1));
process.exit(bad ? 1 : 0);
