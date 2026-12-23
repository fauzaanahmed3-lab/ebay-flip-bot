// Pure logic for shop-feeds (tests: node tools/edge/feeds_test.mjs)
// deno-lint-ignore-file no-explicit-any
type Any = any;
// is this path allowed for a normal robot? (the "*" group of robots.txt, longest matching rule wins)
export function robotsAllows(robots: string, path: string): boolean {
  let inStar = false, seenRule = false, best = -1, ok = true;
  for (const raw of robots.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim(); const m = line.match(/^(user-agent|allow|disallow)\s*:\s*(.*)$/i); if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === "user-agent") { if (seenRule) { inStar = false; seenRule = false; } if (v === "*") inStar = true; continue; }
    seenRule = true; if (!inStar || !v) continue;
    const re = new RegExp("^" + v.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
    if (re.test(path) && (v.length > best || (v.length === best && k === "allow"))) { best = v.length; ok = k === "allow"; }
  }
  return ok;
}
// collections worth reading in a big shop
export const GOOD_COLLECTION = /(^|[^a-z])(used|second-?hand|pre-?owned|pre-?loved|refurb\w*|renewed|clearance|outlet|b-?stock|b-?grade|ex-?demo\w*|ex-?display|open-?box|sale|bargains?|last-chance|end-of-line|graded|seconds)([^a-z]|$)/i;
export const BAD_COLLECTION = /gift|for-sale-by|wholesale|t-?shirt|clothing|merch|accessor/i;
export type Item = { id: string; title: string; price: number; url: string; img?: string; text: string; used: boolean };
const strip = (h: string) => String(h ?? "").slice(0, 6000).replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const USED = /\b(used|second ?hand|pre-?owned|pre-?loved|refurb\w*|renewed|grade [abc]|b-?stock|b-?grade|ex-?demo\w*|ex-?display|open ?box|graded|mint|excellent condition|good condition)\b/i;
export function fromShopify(domain: string, products: Any[], hint = ""): Item[] {
  const out: Item[] = [];
  for (const p of products ?? []) {
    const base = `${p.title ?? ""}`, tags = Array.isArray(p.tags) ? p.tags.join(" ") : String(p.tags ?? "");
    for (const v of p.variants ?? []) {
      if (v.available === false) continue;
      const vt = v.title && v.title !== "Default Title" ? ` ${v.title}` : "", title = (base + vt).slice(0, 220), price = Number(v.price ?? 0);
      if (!(price > 0)) continue;
      out.push({ id: `${domain}:${v.id}`, title, price, url: `https://${domain}/products/${p.handle}${vt ? `?variant=${v.id}` : ""}`, img: p.images?.[0]?.src, text: "", used: USED.test(`${title} ${tags} ${p.product_type ?? ""} ${hint}`) });
      (out[out.length - 1] as Any).raw = p.body_html;
    }
  }
  return out;
}
export function fromWoo(domain: string, products: Any[], hint = ""): Item[] {
  return (products ?? []).filter((p) => p.is_in_stock !== false && p.is_purchasable !== false && (p.prices?.currency_code ?? "GBP") === "GBP").map((p) => {
    const cats = (p.categories ?? []).map((c: Any) => c.name).join(" ");
    return { id: `${domain}:${p.id}`, title: strip(p.name).slice(0, 220), price: Number(p.prices?.price ?? 0) / 10 ** Number(p.prices?.currency_minor_unit ?? 2), url: p.permalink, img: p.images?.[0]?.thumbnail, text: "", used: USED.test(`${p.name} ${cats} ${hint}`), raw: `${p.short_description ?? ""} ${p.description ?? ""}` } as Any;
  }).filter((x) => x.price > 0);
}
export const itemText = (i: Any) => strip(i.raw);
