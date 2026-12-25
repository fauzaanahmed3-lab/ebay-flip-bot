// Pure logic for the hidden-gems scanner (used eBay items outside the consoles). Tests: node tools/edge/gem_test.mjs
// deno-lint-ignore-file no-explicit-any
import * as L from "../ebay-scanner/logic.ts";
import { FAULT, found, PHOTO } from "../ebay-scanner/guards.ts";
type Any = any;
export type Gem = { id: string; name: string; sweep: string; match: string; not_match: string | null; typical: number; post: number; min_profit: number; note: string | null; sold_query: string | null; checked_at: string; adj?: number | null; price_src?: string | null };

export const RULES = { maxBuy: 500, minFeedback: 5, minPct: 97, minRoi: 0.12, tooCheap: 0.42, offerFrom: 0.88, pingFreshMin: 180, maxAgeDays: 21 };
// never the item itself, or not working (on top of each gem's own not_match)
const JUNK = /\b(faulty|spares?|repairs?|broken|not working|untested|for parts|parts only|box only|empty box|no display|no signal|no output|artifact(s|ing)?|artefacts?|dead|read (desc|description)|as is|cracked|water damaged?|bios locked|icloud|activation lock|mdm|swap|wanted|dummy|replica|collection of|joblot|job lot|logic board|main ?board|lcd (screen|panel|assembly|display)|assembly|replacement|digiti[sz]er|flex cable|top case|bottom case|trackpad|for (apple|macbook|ipad|mac mini|sony|canon|nikon|fuji|dji|garmin|gopro|logitech|sonos)|compatible with|fits)\b/;
// "battery for ...", "case fits ..." = an accessory, whatever model the title names
const ACCESSORY = /\b(batter(y|ies)|chargers?|cases?|covers?|straps?|mounts?|cables?|leads?|grips?|protectors?|skins?|adapters?|adaptors?|holders?|stands?|hoods?|bags?|docks?|parts?|kits?|screens?|glass|bands?|filters?|housings?|shells?|buttons?|fans?|stickers?|decals?|manuals?|remotes?|power suppl(y|ies)|psu|caddy|brackets?) (for|fits?|compatible|to fit)\b/;
const CARD_FAULT = String.raw`\bartifact(s|ing)?\b|\bartefacts?\b|\b(no|not) (display|video|signal|output)\b|\b(fan|fans) (is |are )?(not|don'?t|doesn'?t|do not|does not) (work|spin)|\bfan (is )?(broken|missing|dead|rattl\w+)|\bblack screen|\bbsod\b|\bmdm\b|\bactivation lock|\bbios (password|lock)|\bmissing (power (supply|cable|lead|adapter)|psu|portafilter|remote|controller)|\bno (power supply|psu|portafilter)\b`;

// "with charger", "+ case", "for PS5 console", "PC graphics card", "battery 96%": extras or plain description, not a reason to skip the listing
const EXTRA = /(?:\b(?:with|inc|incl|includes?|including|plus|and|w)\b|[+&,])\s*(?:(?:a|an|the|its|original|official|genuine|apple|sony|hard|carry(?:ing)?|travel|protective|usb ?c|hdmi|power|wall|mains|spare|extra|free|horizon|\d+|x)\s+)*(?:case|cover|charger|cable|lead|bag|stand|dock|screen protector|protector|skin|grip|strap|mount|bracket|remote|stylus|pen|folio|game|filter|tamper|jug)s?\b|\bfor (?:the )?(?:ps ?5|playstation(?: ?5)?)(?: console)?\b|\b(?:gaming )?(?:pc|desktop) (?:gaming )?(?:graphics|gpu|video)\b|\bbattery (?:health )?(?:at )?\d+|\bretina (?:screen|display)\b/g;
const RX = new Map<string, RegExp>();
export const rx = (src: string) => { let r = RX.get(src); if (!r) RX.set(src, r = new RegExp(src)); return r; };   // compiling hundreds of patterns per title was eating the CPU limit
export function matchGem(gems: Gem[], sweep: string | null, title: string): Gem | null {
  const t = L.norm(title).replace(/[-_/]/g, " ").replace(/\s+/g, " ");
  if (JUNK.test(t) || ACCESSORY.test(t)) return null;
  let bare: string | null = null;                             // worked out only when a product matches: it costs CPU
  for (const g of gems) if ((sweep === null || g.sweep === sweep) && rx(g.match).test(t) && !(g.not_match && rx(g.not_match).test(bare ??= t.replace(EXTRA, " ")))) return bodyOnly(g, t);
  return null;
}
// starter DSLRs nearly always sell WITH the kit lens, so a bare body is worth about a quarter less
const KIT_CAM = /^d3[2-5]00$/;
const WORN = /\bgrade (c|d)\b|\bfair condition\b|\bheav(y|ily) (wear|worn|used|scratch\w*)\b|\bwell used\b/;
export function bodyOnly(g: Gem, t: string): Gem {
  if (WORN.test(t)) return { ...g, typical: Math.round(Number(g.typical) * 0.88) };   // worn ones sell for less
  return KIT_CAM.test(g.id) && /\bbody\b/.test(t) && !/\b(lens|18 ?55|18 ?105|18 ?140|55 ?200|mm)\b/.test(t) ? { ...g, typical: Math.round(Number(g.typical) * 0.75), name: `${g.name} (body only)` } : g;
}
export type Priced = { verdict: "deal" | "offer" | null; why: string; allIn: number; ship: number; collection: boolean; profit: number; offer: number | null };
export function priceGem(g: Gem, item: Any, anyAge = false): Priced {
  const price = Number(item.price?.value ?? 0) - Number(item.couponOff ?? 0), so = item.shippingOptions ?? [];   // couponOff = an eBay code that works for everybody
  const known = so.length && so[0].shippingCost, ship = known ? Number(so[0].shippingCost.value) || 0 : 0;
  const collection = !known, allIn = L.r2(price + ship);
  const net = L.netSale(Number(g.typical)) - Number(g.post) - 1;
  const need = (cost: number) => Math.max(Number(g.min_profit), RULES.minRoi * cost);
  const out = (verdict: Priced["verdict"], why: string, offer: number | null = null, profit = net - allIn): Priced => ({ verdict, why, allIn, ship, collection, profit: Math.round(profit), offer });
  if (!price) return out(null, "no price");
  const age = listedMin(item); if (!anyAge && age !== null && age > RULES.maxAgeDays * 1440) return out(null, "listed for weeks: something is off");
  if (allIn < Number(g.typical) * RULES.tooCheap) return out(null, "too cheap to be a working one");
  if (allIn <= RULES.maxBuy && net - allIn >= need(allIn)) return out("deal", "clears the bar");
  if ((item.buyingOptions ?? []).includes("BEST_OFFER")) {
    // highest total that still leaves the profit we want, turned into an offer on the item price
    let total = net - Number(g.min_profit); if (total * RULES.minRoi > Number(g.min_profit)) total = net / (1 + RULES.minRoi);
    const offer = Math.floor((total - ship) / 5) * 5;
    if (offer >= price * RULES.offerFrom && offer < price && offer + ship <= RULES.maxBuy) return out("offer", "worth an offer", offer, net - offer - ship);
  }
  return out(null, "too dear");
}
// whole-market look at one product: the price window worth reading (up to what a Best Offer could reach)
export function marketWindow(g: Gem): { lo: number; hi: number } {
  const net = L.netSale(Number(g.typical)) - Number(g.post) - 1, buy = Math.min(RULES.maxBuy, net - Number(g.min_profit), net / (1 + RULES.minRoi));
  return { lo: Math.ceil(Number(g.typical) * RULES.tooCheap), hi: Math.floor(Math.min(RULES.maxBuy, buy / RULES.offerFrom)) };
}
// "no charger" is fine for a MacBook or a watch, but one has to be bought
export const NO_CHARGER = /\b(no|without( a| the)?|missing( the)?|not (included|supplied) ?[:-]?) (charger|charging (cable|lead)|power (adapter|lead|cable))\b|\bcharger (is )?not included\b/;
// auctions: the most to bid (item price only) so the usual profit is still there after postage in, fees and postage out
export function maxBid(g: Gem, ship: number): number {
  const net = L.netSale(Number(g.typical)) - Number(g.post) - 1;
  return Math.floor(Math.min(net - Number(g.min_profit), net / (1 + RULES.minRoi), RULES.maxBuy) - ship);
}
export function sellerOk(item: Any): boolean {
  const s = item.seller ?? {};
  const n = parseInt(s.feedbackScore ?? 0, 10) || 0, pct = Number(s.feedbackPercentage ?? 0) || 0;
  return (n >= RULES.minFeedback && pct >= RULES.minPct) || (n >= 10 && pct === 0);      // 0% with feedback = nobody rated them in the last year, not a bad seller
}
// checks on the full listing text; a string = reject reason
export function textCheck(details: Any): string | null {
  if (String(details.conditionId ?? "") === "7000" || /for parts|not working/i.test(details.condition ?? "")) return "for parts or not working";
  const text = L.norm(L.listingText(details)).replaceAll("’", "'");
  const p = new RegExp(PHOTO).exec(text); if (p) return `sells a picture ("${p[0]}")`;
  const f = found(FAULT, text) ?? found(CARD_FAULT, text); if (f) return `description says "${f}"`;
  return null;
}
export const AI_PROMPT = (g: Gem, title: string, text: string) => `You check one used eBay UK listing for a reseller who wants: ${g.name}.
Answer "ok": false ONLY if the listing clearly shows it is a different model or version, not the item itself (box, part, accessory, whole PC, laptop), faulty or untested, missing something it can't be used without, only part of the wanted set (for example a wheel base without the wheel and pedals), storage or memory from an unknown brand, locked to an account, or several choices at different prices where this price is not for the wanted item. Otherwise "ok": true. Normal wear is fine. Never reject because of price.
Listing title: ${title}
Listing text: ${text.slice(0, 2500)}
Reply with JSON only: {"ok": true or false, "why": "at most 10 words"}`;
export const listedMin = (item: Any, now = Date.now()) => { const t = Date.parse(item.itemCreationDate ?? ""); return Number.isFinite(t) ? Math.round((now - t) / 60000) : null; };

// which searches run this minute (UK hour, minute). fast = eBay raised the daily limit
export function due(sweeps: Sweep[], hour: number, minute: number, fast: boolean): Sweep[] {
  const night = hour < 7;
  return sweeps.filter((s) => { const every = fast ? s.fast : night ? s.night : s.every; return every > 0 && minute % every === (s.at % every); });
}
export type Sweep = { id: string; q?: string; cat?: string; lo: number; hi: number; every: number; night: number; fast: number; at: number };
export const SWEEPS: Sweep[] = [
  { id: "gpu", cat: "27386", lo: 70, hi: 500, every: 6, night: 15, fast: 1, at: 0 },
  { id: "mix1", q: "(ddj flx4, ddj 400, ddj flx6, sonos beam, sonos arc, sonos sub mini)", lo: 70, hi: 480, every: 20, night: 0, fast: 3, at: 1 },
  { id: "mix2", q: "(mac mini m1, mac mini m2, mac mini m4, psvr2, playstation vr2, sage barista)", lo: 90, hi: 500, every: 20, night: 0, fast: 3, at: 5 },
  // 25 Dec 2026: more kinds of tech with lots of ordinary sellers (one eBay category per search)
  { id: "phone", cat: "9355", lo: 120, hi: 500, every: 10, night: 0, fast: 2, at: 4 },
  { id: "laptop", cat: "175672", lo: 100, hi: 500, every: 20, night: 0, fast: 5, at: 8 },
  { id: "watch", cat: "178893", lo: 80, hi: 460, every: 20, night: 0, fast: 5, at: 11 },
  { id: "tablet", cat: "171485", lo: 100, hi: 500, every: 30, night: 0, fast: 12, at: 24 },
  { id: "desktop", cat: "171957", lo: 200, hi: 500, every: 30, night: 0, fast: 12, at: 28 },
  { id: "mix3", q: "(mpc one, digitakt, helix lt, sonos five, ipod classic, dyson v15, mlm2pro, ray-ban meta gen 2)", lo: 60, hi: 500, every: 30, night: 0, fast: 12, at: 16 },
  { id: "ram", cat: "170083", lo: 60, hi: 320, every: 30, night: 0, fast: 5, at: 7 },
  { id: "ssd", cat: "182085", lo: 80, hi: 320, every: 30, night: 0, fast: 5, at: 14 },
  // slower sellers: every half hour in the day (every 12 min once eBay raises the limit)
  { id: "retro", cat: "139971", lo: 40, hi: 260, every: 30, night: 0, fast: 12, at: 2 },
  { id: "cams", cat: "31388", lo: 90, hi: 480, every: 30, night: 0, fast: 12, at: 3 },
  { id: "lens", cat: "3323", lo: 70, hi: 480, every: 30, night: 0, fast: 12, at: 6 },
  { id: "cpu", cat: "164", lo: 60, hi: 260, every: 30, night: 0, fast: 12, at: 9 },
  { id: "hand", q: "(rog ally, legion go, playstation portal, steam deck, retroid, ayn, pico 4, quest pro)", lo: 70, hi: 480, every: 30, night: 0, fast: 12, at: 10 },
  { id: "wheel", q: "(moza, fanatec, thrustmaster t300, logitech g29, logitech g923, sf1000)", lo: 50, hi: 400, every: 30, night: 0, fast: 12, at: 13 },
  { id: "garmin", q: "(garmin fenix, garmin epix, garmin forerunner, garmin edge, garmin venu)", lo: 50, hi: 420, every: 30, night: 0, fast: 12, at: 17 },
  { id: "action", q: "(dji mini, dji osmo, dji air, dji neo, dji rc, gopro hero, insta360)", lo: 70, hi: 480, every: 30, night: 0, fast: 12, at: 18 },
  { id: "maker", q: "(remarkable 2, kindle scribe, bambu lab, ds920, ds218, m720q, m920q, latitude 5420)", lo: 60, hi: 380, every: 30, night: 0, fast: 12, at: 21 },
  { id: "music", q: "(sp-404, mc-101, apollo twin, novation circuit, yamaha reface, scarlett 18i20, beatstep pro)", lo: 70, hi: 400, every: 30, night: 0, fast: 12, at: 26 },
  { id: "hifi", q: "(denon avr, marantz pm6007, at-lp120, sonos port, bowers px8, 1000xm6, quietcomfort ultra)", lo: 70, hi: 320, every: 30, night: 0, fast: 12, at: 29 },
];
// automatic price tracking: how today's asking prices compare with the day we checked real sold prices
export const quantile = (a: number[], f: number) => a.length ? a[Math.min(a.length - 1, Math.floor(f * (a.length - 1)))] : 0;
export const clampAdj = (now: number, base: number) => Math.round(Math.min(1.12, Math.max(0.75, now / base)) * 1000) / 1000;

// ---- trend finder: AI ideas -> eBay facts -> verdict ----
export type Idea = { name: string; q: string; must: string[]; not: string[]; shop: number; why: string };
const word = (w: Any) => String(w ?? "").toLowerCase().replace(/[^a-z0-9 .+|]/g, " ").replace(/\s+/g, " ").trim();
const BANNED = /pok[eé]mon|\btcg\b|trading card|ticket|gift ?card|perfume sample|trainers?\b|sneaker|hoodie|t-?shirt|vape|knife|alcohol|whisk(e)?y|betting|subscription/i;
export function cleanIdeas(raw: Any): Idea[] {
  const out: Idea[] = [];
  for (const x of Array.isArray(raw) ? raw : raw?.items ?? []) {
    const i: Idea = { name: String(x?.name ?? "").slice(0, 80), q: word(x?.q).replace(/\|/g, " ").slice(0, 60), must: (x?.must ?? []).map(word).filter((w: string) => w.length > 1).slice(0, 4), not: (x?.not ?? []).map(word).filter((w: string) => w.length > 2).slice(0, 8), shop: Number(x?.shop ?? 0), why: String(x?.why ?? "").slice(0, 140) };
    if (i.name && i.q.length > 3 && i.must.length && (i.shop === 0 || i.shop >= 6) && i.shop <= 900 && !BANNED.test(`${i.name} ${i.q}`)) out.push(i);
  }
  return out.slice(0, 8);
}
export type Seen = { p25: number; matched: number; sold_pm: number };
export const SOLD_OF_ASK = 0.9;
export function trendVerdict(i: Idea, s0: Seen): { verdict: "buy" | "watch" | "no"; profit: number; buyMax: number } {
  const s = { ...s0, p25: s0.p25 * SOLD_OF_ASK };
  if (!i.shop) return { verdict: s.matched >= 4 && s.sold_pm >= 4 ? "watch" : "no", profit: 0, buyMax: Math.floor(L.netSale(s.p25) - 8 - Math.max(15, s.p25 * 0.12)) };
  const post = i.shop >= 300 ? 12 : i.shop >= 80 ? 7 : 4, net = L.netSale(s.p25) - post - 1, profit = Math.round(net - i.shop), want = Math.max(15, i.shop * 0.1), enough = s.matched >= 4 && s.sold_pm >= 4;
  return { verdict: enough && s.p25 <= i.shop * 3 && profit >= want ? "buy" : s.matched >= 3 && profit > -0.12 * i.shop ? "watch" : "no", profit, buyMax: Math.floor(net - want) };
}
const esc = (w: string) => w.split("|").map((v) => v.trim()).filter(Boolean).map((v) => v.replace(/[.+]/g, "\\$&")).join("|");
export const ideaMatch = (i: Idea) => "^" + i.must.map((w) => `(?=.*\\b(${esc(w)})(?![0-9]))`).join("");   // "512" must also match "512gb"
export const ideaNot = (i: Idea) => `\\b(${[...i.not.map(esc), "case", "cover", "skin", "stand", "charger", "sticker", "compatible", "replacement", "used", "refurb\\w*", "poster"].join("|")})\\b`;
