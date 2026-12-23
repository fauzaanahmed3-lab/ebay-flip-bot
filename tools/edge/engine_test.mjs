// node tools/edge/engine_test.mjs   (offline tests for the shop deals engine)
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../..");
const out = mkdtempSync(path.join(tmpdir(), "engine-"));
globalThis.Deno = { env: { get: () => "x" }, serve: () => {} };
try { execSync(`tsc ${root}/supabase/functions/deal-engine/index.ts --target es2022 --module es2022 --skipLibCheck --lib es2022,dom --outDir ${out}`, { stdio: "pipe" }); } catch { /* Deno types missing: fine */ }
writeFileSync(path.join(out, "package.json"), '{"type":"module"}');
const { _t: T } = await import(path.join(out, "index.js"));
let ok = 0, bad = 0;
const is = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log(`✗ ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); } };
const D = (title, price, o = {}) => ({ id: "t", source: "hukd", title, link: "https://x", merchant: "Shop", price, category: "Gaming", posted_at: null, desc: "", glitchWords: false, ...o });
const c = "\\b(refurb\\w*|used|pre ?owned|controller only|headset|ssd|nvme|monitor|tv|wheel|fanatec|stand|skin|cover|case|ps4|for (the )?ps5)\\b";
const W = [
  { id: "ps5pro", name: "PS5 Pro 2TB", match: "\\b(ps ?5|playstation ?5) ?pro\\b", not_match: c, rrp: 789.99, resale: 955, post: 15, checked_at: "2026-12-23" },
  { id: "ps5dig", name: "PS5 Slim Digital", match: "\\b(ps ?5|playstation ?5)\\b(?=.*\\b(digital|disc ?(free|less)|non ?disc)\\b)", not_match: c.replace("(refurb", "(pro|refurb"), rrp: 519.99, resale: 585, post: 12, checked_at: "2026-12-23" },
  { id: "ps5disc", name: "PS5 Slim Disc", match: "\\b(ps ?5|playstation ?5)\\b(?=.*\\b(console|slim|disc|disk|standard|1 ?tb|bundle|edition|version)\\b)", not_match: c.replace("(refurb", "(pro|digital|refurb"), rrp: 569.99, resale: 640, post: 12, checked_at: "2026-12-23" },
  { id: "xsx", name: "Xbox Series X", match: "\\bxbox series x\\b(?=.*\\b(console|1 ?tb|disc|black|bundle|edition)\\b)", not_match: "\\b(digital|refurb\\w*|used|headset|expansion|ssd|one|series s)\\b", rrp: 669.99, resale: 770, post: 12, checked_at: "2026-12-23" },
  { id: "xss", name: "Xbox Series S 512GB", match: "\\bxbox series s\\b", not_match: "\\b(1 ?tb|refurb\\w*|used|headset|controller|expansion|ssd|one|series x|key)\\b", rrp: 429.99, resale: 475, post: 10, checked_at: "2026-12-23" },
];
const rid = (t, p, o) => T.matchRestock(D(t, p, o), W)?.w.id ?? null;
// real titles from shop_deals, December 2026
is("Amazon PS5 £479.99", rid("PlayStation 5 Standard (Slim)", 479.99), "ps5disc");
is("PS Direct disc", rid("PlayStation5 Console - 1 TB £569.99 @ playstation.com", 569.99), "ps5disc");
is("PS Direct digital", rid("PlayStation5 Digital Edition Console - 825 GB £519.99 @ playstation.com", 519.99), "ps5dig");
is("Argos disc", rid("PS5 Disc version", 569.99), "ps5disc");
is("Currys GTA + gift card", rid("SONY PlayStation 5 (disc), Grand Theft Auto VI & £20 Gift Card Bundle", 653.99), "ps5disc");
is("EE Pro + gamecard too dear", rid("EE Exclusive PlayStation 5 Pro with DualSense Wireless Controller and £100 EE GameCard bundle", 909.99), "ps5pro");
is("PS5 Pro at RRP", rid("Sony PlayStation 5 Pro Console 2TB", 789.99), "ps5pro");
is("Argos Series S", rid("Xbox Series S", 429), "xss");
is("Series X console", rid("Microsoft Xbox Series X 1TB Console - Black", 669.99), "xsx");
is("PS5 game", rid("Marvel's Wolverine PS5 Standard Edition", 54.99), null);
is("Racing wheel", rid("FANATEC Officially Licensed PlayStation Gran Turismo DD Pro – PC, PS5, PS4", 504.89), null);
is("Game for both Xboxes", rid("Bebok Invasion - Free to Keep - Xbox One / Xbox Series X|S / PC", 0), null);
is("PS5 way over price", rid("PlayStation 5 Slim Disc Console", 699), null);
is("refurb goes to the AI", rid("PlayStation 5 Slim Disc Console refurbished", 449), null);
const pro = T.matchRestock(D("Sony PlayStation 5 Pro Console 2TB", 789.99), W);
is("Pro profit sensible", pro.privateP > 110 && pro.privateP < 140, true);
is("extras", T.extrasOf("sony playstation 5 digital edition & gift card £70 bundle + gta vi"), [Math.round(70 * 0.85 + 45), "£70 gift card + GTA VI"]);
// gates
const g = (t, p, o) => T.gate(D(t, p, o)) === null;
is("LEGO passes", g("LEGO Icons Holiday Express Train Set 10361", 93.49, { category: "Family & Kids" }), true);
is("cheap LEGO out", g("LEGO Speed Champions Bugatti 77253", 13.8, { category: "Family & Kids" }), false);
is("DeWalt passes", g("DeWalt DCD796 18V combi drill 2 x 5Ah", 149, { category: "Garden & Do It Yourself" }), true);
is("Ninja passes", g("Ninja CrushBOSS Intelligent Blender", 131.74, { category: "Home & Living" }), true);
is("jacket out", g("Berghaus Men's Stormcloud Waterproof Jacket", 58.97, { category: "Fashion & Accessories" }), false);
is("groceries out", g("Cadbury Dairy Milk Easter Egg", 1, { category: "Groceries" }), false);
is("w/voucher ok now", g("ASUS ROG Strix B860 Motherboard w/voucher", 200), true);
is("via app ok now", g("Samsung Galaxy Buds4 Pro via app", 129, { category: "Electronics" }), true);
is("gift card out", g("PlayStation Store gift card", 50), false);
is("contract out", g("iPhone 18 contract £30 per month", 30, { category: "Electronics" }), false);
is("viral non-tech passes", g("Celestron Travelscope", 89, { source: "hot", category: "Sports & Outdoors" }), true);
// easy cash
const m = (t, o) => T.isMoney(D(t, null, { category: "Services & Contracts", ...o }));
is("bank switch", m("NatWest £200 current account switch offer", { category: "Finance & Insurance" }), true);
is("quidco argos", m("£20 Bonus on £100+ Spend at Argos - First 3,000 Opt Ins", { merchant: "Quidco" }), true);
is("quidco boohoo", m("£10 Bonus on £45+ Spend at Boohoo", { merchant: "Quidco" }), false);
is("bets never", m("Place a £1 Bet Builder and Get £5 in Free Bets", { merchant: "Bet365" }), false);
is("tango", m("3 x 2 L Tango Apple Sugar Free £2.11", { category: "Groceries" }), false);
is("quidco pair is one offer", T.moneyKey(D("£20 Bonus on £100+ Spend at Argos - First 3,000 Opt Ins", 100)) === T.moneyKey(D("£20 Bonus on £100+ Spend at Argos", 100)), true);
// maths
is("buyer fee at £300", Math.round(T.buyerFee(300) * 100) / 100, 12.7);
is("net of £429", Math.round(T.netSale(429)), 414);
const A = (o = {}) => ({ keep: true, why: "", product: "X", condition: "new", price: 100, delivery: 0, catches: [], ebay_query: "x y", must: [], not: [], rrp: 120, size: "medium", glitch: false, kind: "tech", ...o });
is("at normal price is fine now", T.mathsGate(D("x", 100), A({ rrp: 100 })), null);
is("...unless calls run low", T.mathsGate(D("x", 100), A({ rrp: 100 }), true)?.startsWith("only 0%"), true);
is("LEGO guess blocked", T.mathsGate(D("Sainsburys Lego discounts in store munchlax £36, vantor attack cruiser £42", 36), A({ ebay_query: "LEGO 75367" })), "LEGO set number not in the post");
is("LEGO with its number is fine", T.mathsGate(D("LEGO Icons Wildflower Bouquet 10313 £35 was £54.98", 35), A({ ebay_query: "LEGO 10313" })), null);
is("three products in one post", T.mathsGate(D("Clearance: Bose £42, Sony £36, JBL £13.80", 42), A()), "several products in one post");
is("price with code is one product", T.mathsGate(D("ASUS Vivobook 16 - £359.10 with code (was £449)", 359), A()), null);
is("RAM never blocked by old price", T.mathsGate(D("TeamGroup 32GB (2X16GB) DDR5 6000MHz", 368.99), A({ price: 368.99, rrp: 110 }), true), null);
const chk = (resale, n = 30) => ({ resale, n, low: resale - 10, median: resale + 10, query: "q", sold_url: "u" });
is("tech flip lane", T.laneOf(A(), D("x", 100), chk(180), T.profitOf(A(), chk(180))).lane, "flip");
is("lego flip lane", T.laneOf(A({ kind: "lego" }), D("LEGO", 100), chk(190), T.profitOf(A({ kind: "lego" }), chk(190))).lane, "more");
is("thin market", T.laneOf(A(), D("x", 100), chk(180, 2), T.profitOf(A(), chk(180, 2))).lane, null);
const pay = T.card(D("x", 100, { img: "https://i" }), A(), chk(180), T.profitOf(A(), chk(180)), "flip");
is("card pings", pay.allowed_mentions.parse, ["everyone"]);
const wow = T.card(D("x", 36), A({ price: 36 }), chk(485), T.profitOf(A({ price: 36 }), chk(485)), "error");
is("too good to be true never pings", [wow.content ?? null, wow.flags], [null, 4096]);
is("a called-out glitch still pings", T.card(D("x", 36, { glitchWords: true }), A({ price: 36 }), chk(485), T.profitOf(A({ price: 36 }), chk(485)), "error").flags, 0);
is("cheap console carries a warning", T.restockCard(D("PS5 slim console", 479.99), T.matchRestock(D("PS5 slim console", 479.99), W)).embeds[0].fields.some((f) => f.name.includes("Cheaper")), true);
is("card has photo", pay.embeds[0].thumbnail.url, "https://i");
const ram = (product) => { const r = A({ product }); T.ramFix(r); return [r.ebay_query, r.must]; };
is("RAM kit priced as a group", ram("TeamGroup Vulcan EXPO 32GB (2x16GB) DDR5 6000MHz"), ["32GB DDR5 desktop RAM", ["32gb", "ddr5"]]);
is("RAM kit without the total", ram("Corsair Vengeance 2x32GB DDR5"), ["64GB DDR5 desktop RAM", ["64gb", "ddr5"]]);
is("a PC with DDR5 is left alone", ram("Lenovo LOQ Desktop PC 32GB DDR5"), ["x y", []]);
// Amazon drops feed
globalThis.fetch = async () => new Response(`<rss><item><title>PlayStation DualSense Wireless Controller - Midnight Black - down 48.81% (£35.92) to £47.67 from £93.59</title><link>https://uk.camelcamelcamel.com/product/B0ABCDEFGH</link><pubDate>Wed, 23 Dec 2026 11:21:30 PST</pubDate></item><item><title>Mug - down 60% (£6.00) to £4.00 from £10.00</title><link>https://uk.camelcamelcamel.com/product/B0ABCDEFG1</link></item><item><title>Bose X &amp; Y - down 5.00% (£10.00) to £190.00 from £200.00</title><link>https://uk.camelcamelcamel.com/product/B0ABCDEFG2</link></item></rss>`);
const cm = await T.readCamel();
is("camel keeps 1 of 3", cm.length, 1);
is("camel fields", [cm[0]?.id, cm[0]?.price, cm[0]?.was, cm[0]?.link, cm[0]?.posted_at], ["camel:B0ABCDEFGH:48", 47.67, 93.59, "https://www.amazon.co.uk/dp/B0ABCDEFGH", "2026-12-23T19:21:30.000Z"]);
const soon = new Date(Date.now() - 20 * 60000).toUTCString(), old = new Date(Date.now() - 170 * 60000).toUTCString();
globalThis.fetch = async () => new Response(`<rss>${[["412", soon, "Home & Living"], ["160", old, "Gaming"], ["500", soon, "Groceries"]].map(([h, d, k], i) => `<item><category><![CDATA[${k}]]></category><pepper:merchant name="Shop" price="£99"/><title><![CDATA[${h}° - Thing ${i}]]></title><description><![CDATA[x]]></description><pubDate>${d}</pubDate><guid>https://www.hotukdeals.com/deals/thing-100${i}</guid></item>`).join("")}</rss>`);
const hot = await T.readHot();
is("viral picks only the fast riser", hot.map((x) => [x.id, x.heat, x.title, x.price]), [["hot:1000", 412, "Thing 0", 99]]);
// second look
const sc = (t, p, cat = "Home & Living") => T.scoutable(D(t, p, { category: cat }), "not tech");
is("scout: perfume", sc("CHANEL COCO MADEMOISELLE Eau De Parfum 100ml", 115), true);
is("scout: fitness", sc("Reebok FR20z Bluetooth Treadmill", 374), true);
is("scout: holiday", sc("7 Night Vintage Bus Stay With Pool & Hot Tub", 491, "Travel"), false);
is("scout: whisky", sc("Tamnavulin Speyside Single Malt Scotch Whisky 70cl", 25, "Groceries"), false);
is("scout: cheap", sc("Kilner Butter Churner", 12), false);
is("scout: sim", sc("24M Sim Only 100GB", 132), false);
// seasonal + limited drops (tools/data/flip_watch.json)
const { readFileSync } = await import("node:fs");
const F = JSON.parse(readFileSync(`${root}/tools/data/flip_watch.json`, "utf8")).map((x) => ({ ...x, checked_at: "2026-12-23" }));
const fw = (t, p, o = {}) => { const r = T.matchRestock(D(t, p, { category: "Home & Living", ...o }), F); return r ? [r.w.id, r.privateP] : null; };
is("CPC 10000 ex VAT", fw("Portable Air Conditioning 10000BTU Unit with Heat Function, White - pre-order April delivery", 201.02, { merchant: "CPC Farnell" })?.[0], "ac_10");
is("dear 12000", fw("Air Pro 4-in-1 Portable Air Conditioner 12000 BTU Smart Wifi", 399.99), null);
is("Cirro at RRP", fw("Meaco Cirro 12000 BTU Smart Portable Air Conditioner", 519.99)?.[0], "ac_cirro12");
is("wall unit", fw("Samsung 12000 BTU A++ Smart Wall Mounted Air Conditioner", 280), null);
is("hair conditioner", fw("Head & Shoulders Hair Conditioner", 3.3), null);
is("no Pokemon, ever", [fw("Pokemon TCG 30th Celebration Elite Trainer Box", 49.99), T.gate(D("Pokémon TCG Ultra Premium Collection price error", 40, { glitchWords: true }))], [null, "not wanted (Pokémon)"]);
is("LEGO Endurance at Black Friday price", fw("LEGO Icons 10335 The Endurance", 183.99)?.[0], "lego_10335");
is("LEGO at a normal price", fw("LEGO Icons 10335 The Endurance", 229.99), null);
is("LEGO light kit", fw("Light kit for LEGO 10335", 25), null);
is("5070 at FE price", fw("NVIDIA GeForce RTX 5070 Founders Edition 12GB Graphics Card", 499)?.[0], "n5070");
is("5070 Ti is not a 5070", fw("MSI RTX 5070 Ti Ventus 16GB", 640)?.[0], "n5070ti");
is("PC with a 5070", fw("PCSpecialist Gaming PC RTX 5070 Ryzen 7", 640), null);
is("990 Pro 2TB cheap", fw("Samsung 990 PRO NVMe M.2 SSD 2TB", 199)?.[0], "ssd_990_2");
is("external SSD", fw("Samsung T7 2TB Portable SSD", 110), null);
is("DDR5 pair", fw("Corsair Vengeance DDR5 32GB (2x16GB) 6000MHz", 260)?.[0], "ram_d5_32");
console.log(`${ok}/${ok + bad} engine tests passed`);
process.exit(bad ? 1 : 0);
