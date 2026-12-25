// node tools/edge/gem_test.mjs   (offline tests for the hidden-gems scanner; reads tools/data/gem_watch.json)
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../.."), out = mkdtempSync(path.join(tmpdir(), "gem-"));
for (const [d, f] of [["ebay-scanner", "logic.ts"], ["ebay-scanner", "guards.ts"], ["gem-scanner", "gems.ts"]]) { mkdirSync(path.join(out, d), { recursive: true }); writeFileSync(path.join(out, d, f), readFileSync(`${root}/supabase/functions/${d}/${f}`, "utf8").replace(/(from ".*)\.ts"/g, '$1.js"')); }
try { execSync(`tsc ${out}/gem-scanner/gems.ts ${out}/ebay-scanner/guards.ts --target es2022 --module es2022 --skipLibCheck --rootDir ${out} --outDir ${out}`, { stdio: "pipe" }); } catch (e) { const t = String(e.stdout); if (/gems\.ts/.test(t)) console.log(t); }
writeFileSync(path.join(out, "package.json"), '{"type":"module"}');
const T = await import(path.join(out, "gem-scanner/gems.js")), W = JSON.parse(readFileSync(`${root}/tools/data/gem_watch.json`, "utf8"));
let ok = 0, bad = 0;
const is = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log(`✗ ${n}: got ${JSON.stringify(g)}, want ${JSON.stringify(w)}`); } };
const m = (s, t) => T.matchGem(W, s, t)?.id ?? null;
for (const [s, t, w] of [
  ["gpu", "KFA2 GeForce RTX 3060 1-Click OC 12GB GDDR6 PCIe HDMI DP Fan", "rtx3060"],
  ["gpu", "MSI NVIDIA GeForce RTX 3060 Ventus 2X OC 12GB GDDR6 Graphics Card Tested", "rtx3060"],
  ["gpu", "Gigabyte RTX 3060 8GB Gaming OC", null],
  ["gpu", "ASUS TUF RTX 3060 Ti 8GB", "rtx3060ti"],
  ["gpu", "NVIDIA RTX3070 Founders Edition 8GB", "rtx3070"],
  ["gpu", "Zotac RTX 3070Ti Trinity", "rtx3070ti"],
  ["gpu", "EVGA RTX 3080 FTW3 Ultra 10GB", "rtx3080"],
  ["gpu", "RTX 3080 Ti Founders Edition 12GB", "rtx3080ti"],
  ["gpu", "Zotac Geforce Rtx 3060 12GB Blower Fan *FAULTY*", null],
  ["gpu", "Gaming PC Ryzen 5 5600 RTX 3060 12GB 16GB RAM", null],
  ["gpu", "ASUS ROG laptop RTX 3070", null],
  ["gpu", "RTX 4070 SUPER Windforce 12GB", "rtx4070s"],
  ["gpu", "Gigabyte RTX 4070 Windforce OC 12GB", "rtx4070"],
  ["gpu", "RTX 4070 Ti Gaming X Trio", null],
  ["gpu", "Sapphire Pulse Radeon RX 6700 XT 12GB", "rx6700xt"],
  ["gpu", "XFX RX 6800 XT Merc 319 16GB", "rx6800xt"],
  ["gpu", "Powercolor RX 6800 Fighter 16GB", "rx6800"],
  ["gpu", "RTX 3080 Founders Edition BOX ONLY", null],
  ["gpu", "EKWB waterblock for RTX 3080", null],
  ["mix1", "Pioneer DJ DDJ-FLX4 2 Channel Controller", "ddjflx4"],
  ["mix1", "Pioneer DDJ-400 rekordbox controller boxed", "ddj400"],
  ["mix1", "Decksaver cover for DDJ-400", null],
  ["mix1", "Sonos Beam (Gen 2) Soundbar Black", "sonosbeam2"],
  ["mix1", "Sonos Beam Gen 1 white", "sonosbeam1"],
  ["mix1", "Sonos Arc Ultra", null],
  ["mix1", "Sonos Arc wall mount bracket", null],
  ["mix2", "Apple Mac mini M1 8GB 256GB 2020", "macm1_8"],
  ["mix2", "Apple Mac mini M1 16GB 512GB", "macm1_16"],
  ["mix2", "Apple Mac Mini M4 16GB 256GB 2024", "macm4"],
  ["mix2", "Sony PlayStation VR2 headset with controllers", "psvr2"],
  ["mix2", "PSVR2 Horizon game code", null],
  ["mix2", "Sage Barista Pro Espresso Machine SES878", "sagepro"],
  ["mix2", "Sage Barista Express Impress", "sageexpimpress"],
  ["ram", "Corsair Vengeance 32GB (2x16GB) DDR5 6000MHz", "ddr5_32"],
  ["ram", "32GB DDR5 SODIMM laptop RAM", "d5so32"],
  ["ram", "SK hynix 32GB DDR5 5600MHz CL46 Desktop RAM UDIMM 2Rx8", null],
  ["ram", "G.Skill Flare X5 32GB DDR5-6000 CL36 (2 x 16GB) DIMM", "ddr5_32"],
  ["ram", "Corsair Vengeance LPX 32GB (2 x 16GB) DDR4 3200MHz desktop", "ddr4_32"],
  ["ram", "Samsung 32GB DDR4 ECC RDIMM server", null],
  ["ssd", "Samsung 990 Pro 2TB NVMe M.2 SSD", "ssd2"],
  ["ssd", "WD Black SN850X 4TB NVMe", "ssd4"],
  ["ssd", "2TB SATA SSD Crucial MX500", null],
  ["cams", "Sony Alpha A6400 24.2MP Mirrorless Camera Body", "a6400"], ["cams", "Canon PowerShot SX740 HS", "sx740"], ["cams", "Canon EOS 6D Mark II body", "6d2"], ["cams", "Canon EOS 6D DSLR body", "6d"],
  ["cams", "Battery for Sony a6000", null], ["cams", "Fujifilm X100T silver", "x100t"], ["cams", "Fujifilm X100V", null],
  ["lens", "Sigma 18-50mm f/2.8 DC DN Contemporary Sony E", "sig1850"], ["lens", "Canon EF 24-105mm f/4L IS USM", "can24105"], ["lens", "Canon EF 70-200mm f/4L IS USM", "ef70200is"], ["lens", "Canon EF 70-200mm f/4L USM", null], ["lens", "Canon EF 70-200mm f/2.8L IS II USM", null],
  ["hand", "ASUS ROG Ally Z1 Extreme 512GB", "allyz1e"], ["hand", "ROG Ally X 1TB", "allyx"], ["hand", "ASUS ROG Xbox Ally X", null], ["hand", "PlayStation Portal Remote Player", "psportal"], ["hand", "Lenovo Legion Go 1TB", "legiongo"], ["hand", "Lenovo Legion Go S 512GB", "legiongos"], ["hand", "Steam Deck LCD 256GB", "deck256lcd"], ["hand", "Steam Deck OLED 512GB", null],
  ["garmin", "Garmin Fenix 7X Pro Sapphire Solar", "fenix7pro"], ["garmin", "Garmin Fenix 7 Solar 47mm", "fenix7"], ["garmin", "Garmin Epix Pro Gen 2 47mm", "epixpro"], ["garmin", "Garmin Epix Gen 2", "epix2"], ["garmin", "Garmin Edge 1040 Solar", "edge1040"], ["garmin", "Mount for Garmin Edge 1040 case", null],
  ["action", "DJI Mini 3 Pro Fly More Combo", "mini3profm"], ["action", "DJI Mini 3 Pro drone RC", "mini3pro"], ["action", "DJI Osmo Pocket 3", "pocket3"], ["action", "DJI Mini 3 battery only", null],
  ["laptop", "Apple MacBook Air M1 16GB 512GB", "mba_m1_16"], ["laptop", "Apple MacBook Air M1 2020 8GB 256GB", "mba_m1"], ["tablet", "iPad mini 6th Gen 64GB", "ipadmini6"], ["laptop", "MacBook Air M1 iCloud locked", null],
  ["retro", "New Nintendo 3DS XL Metallic Blue", "new3dsxl"], ["retro", "Nintendo 3DS XL Red", "n3dsxl"], ["retro", "Nintendo 3DS XL game only", null], ["retro", "Nintendo 64 N64 Console with controller", "n64"],
  ["wheel", "Moza R5 Racing Bundle", "mozar5"], ["hifi", "Marantz PM6007 Integrated Amplifier", "pm6007"], ["cpu", "AMD Ryzen 7 5800X CPU", "cpu5800x"], ["cpu", "AMD Ryzen 7 5800X3D", null], ["maker", "Synology DS920+ 4 bay NAS", "ds920"], ["music", "Roland SP-404 MKII Sampler", "sp404mk2"],
]) is(t, m(s, t), w);
for (const x of T.SWEEPS) if ((x.q ?? "").length > 100) is("query too long: " + x.id, x.q.length, 100);
is("every item has a search", W.filter((x) => !T.SWEEPS.some((y) => y.id === x.sweep)).map((x) => x.id), []);
is("price nudge is limited", [T.clampAdj(80, 100), T.clampAdj(50, 100), T.clampAdj(150, 100)], [0.8, 0.75, 1.12]);
const g = (id) => W.find((x) => x.id === id), it = (price, ship, o = []) => ({ price: { value: price }, shippingOptions: ship === null ? [] : [{ shippingCost: { value: ship } }], buyingOptions: ["FIXED_PRICE", ...o] });
is("cheap 3070 = deal", T.priceGem(g("rtx3070"), it(200, 5)).verdict, "deal");
is("3070 at market = nothing", T.priceGem(g("rtx3070"), it(290, 5)).verdict, null);
is("£60 3070 = too cheap", T.priceGem(g("rtx3070"), it(60, 5)).verdict, null);
is("months old = skip", T.priceGem(g("rtx3070"), { ...it(200, 5), itemCreationDate: new Date(Date.now() - 40 * 86400000).toISOString() }).verdict, null);
const of = T.priceGem(g("rtx3070"), it(235, 0, ["BEST_OFFER"]));
is("a little dear + offers on = offer", [of.verdict, of.offer < 235 && of.offer >= 200, of.profit >= 40], ["offer", true, true]);
const tc = (description) => T.textCheck({ conditionId: "3000", condition: "Used", description });
is("artifacts", !!tc("Card works but shows artifacts in games"), true);
is("no artifacts is fine", !!tc("Fully tested, no artifacts, runs great. Fans spin quietly."), false);
is("no display", !!tc("Selling as gives no display output"), true);
is("due at minute 0", T.due(T.SWEEPS, 12, 0, false).map((x) => x.id), ["gpu"]);
const day = []; for (let h = 0; h < 24; h++) for (let i = 0; i < 60; i++) day.push(...T.due(T.SWEEPS, h, i, false)); is("under 1100 searches a day", day.length < 1100, true);
// 25 Dec: new products, cleaner rules, discount codes
for (const [s1, t, w] of [["phone", "Apple iPhone 15 Pro 128GB Natural Titanium Unlocked", "ip15p"], ["phone", "Apple iPhone 14 Pro Max 256GB Purple unlocked battery health 89%", "ip14pm"], ["phone", "iPhone 14 Pro Max iCloud locked", null],
  ["laptop", "Apple MacBook Air M1 8GB 256GB (Unlocked) battery health 89%", "mba_m1"], ["laptop", "MacBook Air M1 8GB 256GB needs battery", null], ["ssd", "X105Lite M.2 NVMe SSD PCIe 4.0 Gen4 Internal Gaming Solid State Drive 4TB", null], ["ssd", "GM07 M.2 2280 PCIe Gen4 NVMe SSD, High Speed 3D TLC NAND 4TB", null], ["ssd", "Crucial P3 4TB PCIe 3.0 M.2 NVMe SSD", "ssd4"], ["ssd", "Samsung 990 PRO 500GB 1TB 2TB 4TB NVMe", null],
  ["wheel", "Logitech G29 PS4 PS5 Steering Wheel ONLY", null], ["action", "DJI RC 2 Controller RC331 for Neo/Air 3/Mini 4 Pro", null], ["tablet", "Apple iPad mini 1 7.9 Inch 16GB Wi-Fi", null], ["tablet", "Apple IPAD Mini 5, A2133, 7.9in, 64GB", null], ["retro", "Nintendo Wii Console RVL-001 GameCube Compatible", null], ["wheel", "LED Grow Light 100W SF1000", null], ["maker", "reMarkable 2 Type Folio Keyboard Case", null]]) is(`${s1}: ${t.slice(0, 50)}`, m(s1, t), w);
const G0 = { ...W.find((x) => x.id === "ddr5_32"), typical: 300, post: 4, min_profit: 40 }; const li = (v, o = {}) => ({ price: { value: String(v) }, shippingOptions: [{ shippingCost: { value: "0" } }], itemCreationDate: new Date().toISOString(), ...o });
is("a code turns a near miss into a deal", [T.priceGem(G0, li(260)).verdict, T.priceGem(G0, li(260, { couponOff: 26 })).verdict, T.priceGem(G0, li(260, { couponOff: 26 })).allIn], [null, "deal", 234]);
is("old listing: skipped in the newest search, fine in the market search", [T.priceGem(G0, li(200, { itemCreationDate: "2026-01-01T00:00:00Z" })).verdict, T.priceGem(G0, li(200, { itemCreationDate: "2026-01-01T00:00:00Z" }), true).verdict], [null, "deal"]);
is("market window", (({ lo, hi }) => lo > 100 && hi > 230 && hi < 300)(T.marketWindow(G0)), true);
is("sellers with no recent ratings are fine", [T.sellerOk({ seller: { feedbackScore: 40, feedbackPercentage: "0.0" } }), T.sellerOk({ seller: { feedbackScore: 4, feedbackPercentage: "0.0" } }), T.sellerOk({ seller: { feedbackScore: 90, feedbackPercentage: "91" } })], [true, false, false]);
is("no charger is noticed", [T.NO_CHARGER.test("great laptop, no charger"), T.NO_CHARGER.test("comes with charger")], [true, false]);
const I = T.cleanIdeas([{ name: "Zelda Switch 2 console", q: "zelda switch 2 console", must: ["zelda", "switch 2"], not: ["case"], shop: 435, why: "sold out" }, { name: "Pokémon box", q: "pokemon etb", must: ["pokemon"], shop: 50 }, { name: "x", q: "ab", must: [], shop: 5 }]);
is("ideas cleaned", I.map((x) => x.name), ["Zelda Switch 2 console"]);
is("trend buy", T.trendVerdict(I[0], { p25: 600, matched: 12, sold_pm: 20 }).verdict, "buy"); is("trend no sales = watch", T.trendVerdict(I[0], { p25: 600, matched: 12, sold_pm: 1 }).verdict, "watch"); is("trend no", T.trendVerdict(I[0], { p25: 380, matched: 12, sold_pm: 50 }).verdict, "no");
is("idea pattern", [new RegExp(T.ideaMatch(I[0])).test("nintendo switch 2 the legend of zelda edition"), new RegExp(T.ideaMatch(I[0])).test("nintendo switch oled zelda"), new RegExp(T.ideaNot(I[0])).test("zelda switch 2 case")], [true, false, true]);
is("512 matches 512gb", new RegExp(T.ideaMatch({ must: ["steam deck", "512"] })).test("valve steam deck oled 512gb"), true);
is("grade c worth less", T.matchGem(W, null, "Garmin Forerunner 970 Whitestone - Grade C")?.typical < T.matchGem(W, null, "Garmin Forerunner 970 Whitestone")?.typical, true);
is("bare body worth less", [T.matchGem(W, null, "Used Nikon D3200 DSLR Camera Body")?.typical < T.matchGem(W, null, "Nikon D3200 with 18-55mm lens")?.typical], [true]);
console.log(`${ok}/${ok + bad} gem tests passed (${day.length} searches a day)`); process.exit(bad ? 1 : 0);
