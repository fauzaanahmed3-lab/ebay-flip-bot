// Pure logic for the hidden-gems scanner (used eBay items outside the consoles). Tests: node tools/edge/gem_test.mjs
// deno-lint-ignore-file no-explicit-any
import * as L from "../ebay-scanner/logic.ts";
import { FAULT, found, PHOTO } from "../ebay-scanner/guards.ts";
type Any = any;
export type Gem = { id: string; name: string; sweep: string; match: string; not_match: string | null; typical: number; post: number; min_profit: number; note: string | null; sold_query: string | null; checked_at: string };

export const RULES = { maxBuy: 500, minFeedback: 5, minPct: 97, minRoi: 0.12, tooCheap: 0.42, offerFrom: 0.88, pingFreshMin: 180, maxAgeDays: 21 };
// never the item itself, or not working (on top of each gem's own not_match)
const JUNK = /\b(faulty|spares?|repairs?|broken|not working|untested|for parts|parts only|box only|empty box|no display|no signal|no output|artifact(s|ing)?|artefacts?|dead|read (desc|description)|as is|cracked|water damaged?|bios locked|icloud|activation lock|mdm|swap|wanted|dummy|replica|collection of|joblot|job lot)\b/;
const CARD_FAULT = String.raw`\bartifact(s|ing)?\b|\bartefacts?\b|\b(no|not) (display|video|signal|output|post(ing)?)\b|\b(fan|fans) (is |are )?(not|don'?t|doesn'?t|do not|does not) (work|spin)|\bfan (is )?(broken|missing|dead|rattl\w+)|\bblack screen|\bbsod\b|\bmdm\b|\bactivation lock|\bbios (password|lock)|\bmissing (power (supply|cable|lead|adapter)|charger|psu|portafilter|remote|controller)|\bno (power supply|psu|portafilter|charger)\b`;

export function matchGem(gems: Gem[], sweep: string, title: string): Gem | null {
  const t = L.norm(title).replace(/[-_/]/g, " ").replace(/\s+/g, " ");
  if (JUNK.test(t)) return null;
  for (const g of gems) if (g.sweep === sweep && new RegExp(g.match).test(t) && !(g.not_match && new RegExp(g.not_match).test(t))) return g;
  return null;
}
export type Priced = { verdict: "deal" | "offer" | null; why: string; allIn: number; ship: number; collection: boolean; profit: number; offer: number | null };
export function priceGem(g: Gem, item: Any): Priced {
  const price = Number(item.price?.value ?? 0), so = item.shippingOptions ?? [];
  const known = so.length && so[0].shippingCost, ship = known ? Number(so[0].shippingCost.value) || 0 : 0;
  const collection = !known, allIn = L.r2(price + ship);
  const net = L.netSale(Number(g.typical)) - Number(g.post) - 1;
  const need = (cost: number) => Math.max(Number(g.min_profit), RULES.minRoi * cost);
  const out = (verdict: Priced["verdict"], why: string, offer: number | null = null, profit = net - allIn): Priced => ({ verdict, why, allIn, ship, collection, profit: Math.round(profit), offer });
  if (!price) return out(null, "no price");
  const age = listedMin(item); if (age !== null && age > RULES.maxAgeDays * 1440) return out(null, "listed for weeks: something is off");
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
export function sellerOk(item: Any): boolean {
  const s = item.seller ?? {};
  return (parseInt(s.feedbackScore ?? 0, 10) || 0) >= RULES.minFeedback && (Number(s.feedbackPercentage ?? 0) || 0) >= RULES.minPct;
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
Answer "ok": false ONLY if the listing clearly shows it is a different model or version, not the item itself (box, part, accessory, whole PC, laptop), faulty or untested, missing something it can't be used without, locked to an account, or several choices at different prices where this price is not for the wanted item. Otherwise "ok": true. Normal wear is fine. Never reject because of price or because you don't know the product.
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
  { id: "gpu", cat: "27386", lo: 70, hi: 500, every: 3, night: 10, fast: 1, at: 0 },
  { id: "mix1", q: "(ddj flx4, ddj 400, ddj flx6, sonos beam, sonos arc, sonos sub mini)", lo: 70, hi: 480, every: 10, night: 0, fast: 3, at: 1 },
  { id: "mix2", q: "(mac mini m1, mac mini m2, mac mini m4, psvr2, playstation vr2, sage barista)", lo: 90, hi: 500, every: 10, night: 0, fast: 3, at: 5 },
  { id: "ram", cat: "170083", lo: 60, hi: 320, every: 15, night: 0, fast: 5, at: 7 },
  { id: "ssd", cat: "175669", lo: 80, hi: 320, every: 15, night: 0, fast: 5, at: 14 },
];
