// node tools/edge/feeds_test.mjs   (offline tests for the shop-feed reader)
import { execSync } from "node:child_process"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import path from "node:path";
const root = path.resolve(import.meta.dirname, "../.."), out = mkdtempSync(path.join(tmpdir(), "feeds-"));
try { execSync(`tsc ${root}/supabase/functions/shop-feeds/feeds.ts --target es2022 --module es2022 --skipLibCheck --outDir ${out}`, { stdio: "pipe" }); } catch (e) { console.log(String(e.stdout)); }
writeFileSync(path.join(out, "package.json"), '{"type":"module"}'); const F = await import(path.join(out, "feeds.js"));
let ok = 0, bad = 0; const is = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log(`✗ ${n}: got ${JSON.stringify(g)}, want ${JSON.stringify(w)}`); } };
const shopify = "User-agent: *\nDisallow: /a/downloads/-/*\nDisallow: /admin\nDisallow: /cart\nDisallow: /collections/*sort_by*\nSitemap: https://x/sitemap.xml\n\nUser-agent: Nutch\nDisallow: /";
is("shopify default allows the feed", F.robotsAllows(shopify, "/products.json"), true); is("admin blocked", F.robotsAllows(shopify, "/admin/x"), false);
is("all blocked", F.robotsAllows("User-agent: *\nDisallow: /", "/products.json"), false); is("json blocked", F.robotsAllows("User-agent: *\nDisallow: /*.json$", "/products.json"), false);
is("allow beats disallow", F.robotsAllows("User-agent: *\nDisallow: /wp-json/\nAllow: /wp-json/wc/store", "/wp-json/wc/store/v1/products"), true); is("empty robots", F.robotsAllows("", "/products.json"), true);
is("other bot's rules ignored", F.robotsAllows("User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /cart", "/products.json"), true);
is("collections", ["used-cameras", "clearance", "b-stock", "gift-cards", "all", "sale-accessories"].map((c) => F.GOOD_COLLECTION.test(c) && !F.BAD_COLLECTION.test(c)), [true, true, true, false, false, false]);
const s = F.fromShopify("x.co.uk", [{ title: "RTX 3070 8GB", handle: "rtx-3070", tags: ["Used"], body_html: "<p>Tested &amp; working</p>", variants: [{ id: 1, title: "Default Title", price: "199.00", available: true }, { id: 2, title: "Grade B", price: "180.00", available: false }] }]);
is("shopify item", [s.length, s[0].price, s[0].used, F.itemText(s[0]), s[0].url], [1, 199, true, "Tested & working", "https://x.co.uk/products/rtx-3070"]);
const w = F.fromWoo("y.co.uk", [{ id: 9, name: "Sony A6400 body", permalink: "https://y.co.uk/product/a6400", is_in_stock: true, prices: { price: "39900", currency_code: "GBP", currency_minor_unit: 2 }, categories: [{ name: "Used Cameras" }] }]);
is("woo item", [w[0].price, w[0].used], [399, true]);
const it = (id, title, price, was, used = false) => ({ id: `z.co.uk:${id}`, title, price, was, used, url: "u", text: "" });
const c0 = F.changes([it(1, "DJI Mini 4", 200, undefined), it(2, "Bose speaker", 100, 200), it(3, "Used Bose speaker", 100, 200, true), it(4, "USB cable", 40, 90), it(5, "Pokémon box", 40, 90)], null);
is("first look: only real bargains", [c0.drops.length, c0.bargains.map((x) => x.title), c0.now["1"]], [0, ["Bose speaker"], 200]);
const c1 = F.changes([it(1, "DJI Mini 4", 120), it(2, "Bose speaker", 99, 200)], c0.now);
is("price cut spotted", [c1.drops.map((x) => [x.title, x.was]), c1.bargains.length, c1.now["3"]], [[["DJI Mini 4", 200]], 0, 100]);
is("retro games are not consoles", ["Slime MoriMori Dragon Quest 3 – Boxed – 3DS (JAP)", "Zelda - 3DS", "Nintendo 3DS XL console blue", "New Nintendo 3DS Black", "Mario Kart 7 (3DS)"].map((t) => F.GAME_ONLY.test(t)), [true, true, false, false, true]);
const ex = [90.83, 83.33, 66.66, 165.83, 499.17, 207.5, 41.66, 29.17, 832.5, 124.99].map((p, k) => it(k, "x", p, k ? undefined : 140.83)); is("VAT missing", [F.vatFix(ex), ex[0].price, ex[0].was, ex[4].price], [true, 109, 169, 599]);
const inc = [99.99, 45, 12.5, 199, 349.95, 20, 31.2, 8.99, 65].map((p, k) => it(k, "x", p)); is("normal prices left alone", [F.vatFix(inc), inc[0].price], [false, 99.99]);
console.log(`${ok}/${ok + bad} feed tests passed`); process.exit(bad ? 1 : 0);
