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
export type Item = { id: string; title: string; price: number; url: string; img?: string; text: string; used: boolean; was?: number };
const strip = (h: string) => String(h ?? "").slice(0, 6000).replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&nbsp;|&#160;/g, " ").replace(/&#x([0-9a-f]{2,5});/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&pound;/g, "£").replace(/&#(\d{2,6});/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&quot;/g, '"').replace(/&[lr]squo;/g, "'").replace(/&[nm]dash;/g, "-").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const USED = /\b(used|second ?hand|pre-?owned|pre-?loved|refurb\w*|renewed|grade [abc]|b-?stock|b-?grade|ex-?demo\w*|ex-?display|open ?box|graded|mint|excellent condition|good condition|(very )?good|excellent|like new|fair|(gold|silver|bronze) grade|vintage)\b/i;
export function fromShopify(domain: string, products: Any[], hint = ""): Item[] {
  const out: Item[] = [];
  for (const p of products ?? []) {
    const base = `${p.title ?? ""}`, tags = Array.isArray(p.tags) ? p.tags.join(" ") : String(p.tags ?? "");
    for (const v of p.variants ?? []) {
      if (v.available === false) continue;
      const vt = v.title && v.title !== "Default Title" ? ` ${v.title}` : "", title = strip(base + vt).slice(0, 220), price = Number(v.price ?? 0);
      if (!(price > 0)) continue;
      out.push({ id: `${domain}:${v.id}`, title, price, url: `https://${domain}/products/${p.handle}${vt ? `?variant=${v.id}` : ""}`, img: p.images?.[0]?.src, text: "", used: USED.test(`${title} ${tags} ${p.product_type ?? ""} ${hint}`) });
      (out[out.length - 1] as Any).raw = p.body_html; const was = Number(v.compare_at_price ?? 0); if (was > price) out[out.length - 1].was = was;
    }
  }
  return out;
}
export function fromWoo(domain: string, products: Any[], hint = ""): Item[] {
  return (products ?? []).filter((p) => p.is_in_stock !== false && p.is_purchasable !== false && (p.prices?.currency_code ?? "GBP") === "GBP").map((p) => {
    const cats = (p.categories ?? []).map((c: Any) => c.name).join(" ");
    return { id: `${domain}:${p.id}`, title: strip(p.name).slice(0, 220), price: Number(p.prices?.price ?? 0) / 10 ** Number(p.prices?.currency_minor_unit ?? 2), url: p.permalink, img: p.images?.[0]?.thumbnail, text: "", used: USED.test(`${p.name} ${cats} ${hint}`), raw: `${p.short_description ?? ""} ${p.description ?? ""}`, ...(Number(p.prices?.regular_price ?? 0) > Number(p.prices?.price ?? 0) ? { was: Number(p.prices.regular_price) / 10 ** Number(p.prices?.currency_minor_unit ?? 2) } : {}) } as Any;
  }).filter((x) => x.price > 0);
}
export const itemText = (i: Any) => strip(i.raw);

// the owner doesn't do Pokémon; retro shops call every 3DS game "X - Boxed - 3DS"
export const NEVER = /pok[eé]mon/i;
export const GAME_ONLY = /[-–—(,|]\s*(boxed|unboxed|complete|cib|loose|cart(ridge)?( only)?)?\s*[-–—(,|]?\s*(nintendo |sony )?(3ds|2ds|ds|ps ?vita|psp|n64|switch)\s*(game)?\s*(\(\w+\))?\)?\s*$/i;
// not worth pricing: clothes, books, spares, tickets...
export const DULL = /\b(t-?shirt|hoodie|jumper|dress|trousers|jeans|socks|trainers|shoes|boots|mug|poster|print|book|dvd|vinyl|cd|cable|lead|strap|case|cover|filter|spare|repair|service|servicing|hire|rental|gift ?card|voucher|deposit|warranty|ticket|course|workshop|refill|paint|sticker|decal|ring|necklace|bracelet|earrings?|pendant|kit car|bulb|ink|toner|licen[cs]e|subscription|sample|swatch|sofas?|armchairs?|wardrobes?|bed frame|ottoman|mattress|dining|dressing table|sideboard|bookcase|drawers|rug|curtains?|play mat|grille|shell|barebones?|signage)\b/i;
export type Prices = Record<string, number>;
// compares today's prices with the last look: "drop" = this shop just cut the price hard (sale start or mistake), "new" = first seen and already far under its usual price
export function changes(items: Item[], old: Prices | null, maxPrice = 500): { drops: Item[]; bargains: Item[]; now: Prices } {
  const drops: Item[] = [], bargains: Item[] = [], now: Prices = { ...(old ?? {}) };
  for (const i of items) {
    const k = i.id.slice(i.id.indexOf(":") + 1), before = old?.[k]; now[k] = i.price;
    if (i.price < 20 || i.price > maxPrice || NEVER.test(i.title) || DULL.test(i.title)) continue;
    if (before && i.price <= before * 0.75 && before - i.price >= 15) drops.push({ ...i, was: before });
    else if (!before && !i.used && i.was && i.price <= i.was * 0.65 && i.was - i.price >= 25) bargains.push(i);
  }
  const keys = Object.keys(now), live = new Set(items.map((i) => i.id.slice(i.id.indexOf(":") + 1)));
  if (keys.length > 6000) for (const k of keys) if (!live.has(k)) delete now[k];
  const save = (i: Item) => (i.was ?? 0) - i.price;
  return { drops: drops.sort((a, b) => save(b) - save(a)), bargains: bargains.sort((a, b) => save(b) - save(a)), now };
}

// some shops' feeds leave the VAT off (£90.83 for a £109 item). Spot it from the pennies: hardly any price looks normal until you add 20%
export function vatFix(items: Item[]): boolean {
  const nice = (n: number) => [0, 1, 45, 49, 50, 75, 89, 90, 95, 97, 98, 99].includes(Math.round(n * 100) % 100), x = items.filter((i) => i.price >= 5);
  if (x.length < 8) return false;
  const odd = x.filter((i) => !nice(i.price)), fixed = odd.filter((i) => nice(Math.round(i.price * 120) / 100));
  if (odd.length < x.length * 0.45 || fixed.length < odd.length * 0.7) return false;
  for (const i of items) { i.price = Math.round(i.price * 120) / 100; if (i.was) i.was = Math.round(i.was * 120) / 100; }
  return true;
}
