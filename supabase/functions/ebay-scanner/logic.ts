// eBay Flip Bot: the pure decision logic, ported 1:1 from scanner.py (25 Nov 2026).
// No network, no Deno APIs: the Edge Function (index.ts) does all I/O; tests run this file under Node.
// 25 Dec 2026: this file is now the only place the rules live. scanner.py (the emergency rollback) keeps the rules of 23 Dec.
// Tests: node tools/edge/guard_test.mjs + node tools/edge/route_test.mjs

// deno-lint-ignore-file no-explicit-any
export type Any = any;

export type Ctx = {
  CONFIG: Any;
  WHY: Map<string, number>;        // "cat|reason" -> count
  SOFT: [Any, Any][];              // (category, candidate) dropped only by word filters
  REJECT_WHY: Map<string, string>; // item_id -> why score() rejected it after reading the listing
  LOG: string[];
};
export function newCtx(CONFIG: Any): Ctx {
  return { CONFIG, WHY: new Map(), SOFT: [], REJECT_WHY: new Map(), LOG: [] };
}
function no(ctx: Ctx, catId: string, reason: string): null {
  const k = `${catId}|${reason}`;
  ctx.WHY.set(k, (ctx.WHY.get(k) ?? 0) + 1);
  return null;
}
function soft(ctx: Ctx, cat: Any, cand: Any, reason: string): null {
  const k = `${cat.id}|${reason} → AI`;
  ctx.WHY.set(k, (ctx.WHY.get(k) ?? 0) + 1);
  ctx.SOFT.push([cat, { ...cand, soft_reason: reason }]);
  return null;
}

// Python helpers
// Python's round(): half-to-even on the (binary) value
function pyRound(x: number, nd = 0): number {
  const f = 10 ** nd, v = x * f, fl = Math.floor(v), diff = v - fl;
  const n = diff > 0.5 ? fl + 1 : diff < 0.5 ? fl : (fl % 2 === 0 ? fl : fl + 1);
  return n / f;
}
export const r2 = (x: number) => pyRound(x, 2);
const fmt0 = (x: number) => String(pyRound(Number(x)));
const gNum = (x: number) => String(Number(x));          // Python "{:g}" for typical feedback %s (96.5 -> 96.5, 100.0 -> 100)
const has = (p: string, t: string) => new RegExp(p).test(t);

// ---------- text helpers ----------
export function norm(text: string | null | undefined): string {
  let t = (text ?? "").toLowerCase().replaceAll("-", " ").replaceAll("_", " ");
  t = t.replaceAll("quietcomfort", "qc");
  t = t.replace(/\b(xm|gen|qc)\s+(\d)/g, "$1$2");
  t = t.replace(/(\d)\s+(gb|tb)\b/g, "$1$2");
  return t.replace(/\s+/g, " ").trim();
}
export function anyMatch(patterns: string[], text: string): string | null {
  for (const p of patterns) if (has(p, text)) return p;
  return null;
}
const NEGATION = /\b(no|not|without|never|nothing|zero)\s+(\w+\s+)?$/;
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function junkWord(words: string[], text: string): string | null {
  for (const w of words) {
    const re = new RegExp(escRe(w), "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (!NEGATION.test(text.slice(Math.max(0, m.index - 20), m.index))) return w;
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return null;
}
const DAMAGE = /\b(crack|broken|faulty|not working|doesn.?t work|drift|burn ?in|dead pixel|water damage|won.?t charge|no sound)/g;
// "no stick drift", "no cracks or drift", "nothing broken", "never been faulty" are good news, not damage
const DAMAGE_OK = /\b(no|not|never|without|nothing|zero|isn'?t|free (of|from))\b(?: (?:\w+ ){0,3}| (?:(?:any|signs? of|stick|scratch\w*|crack\w*|chips?|marks?|scuffs?|dents?|drift|damage|faults?|issues?|broken|faulty|or|and|nor),? )*)$/;
export function damageIn(text: string): boolean {
  const t = norm(text);
  for (const m of t.matchAll(DAMAGE)) if (!DAMAGE_OK.test(t.slice(Math.max(0, m.index! - 60), m.index))) return true;
  return false;
}
const DEAD_SRC =
  String.raw`\b(is|it'?s|its|console is|unit is|headset is|deck is|totally|completely|now) (dead|faulty|broken)\b` +
  String.raw`|\bstopped working\b|\bdead (console|unit|ps5|xbox|switch|headset|deck)\b` +
  String.raw`|\b(won'?t|wont|doesn'?t|does not|will not|can'?t|cannot|no longer) (turn|switch|power|boot)(s|ing)? ?(on|up)\b` +
  String.raw`|\b(won'?t|wont|doesn'?t|does not|will not) (start|boot|load)\b|\bno power\b|\bnot powering( on| up)?\b` +
  String.raw`|\bblue light of death\b|\bblod\b|\bno (display|picture|signal|video)( output)?\b(?! (issues?|problems?|faults?))` +
  String.raw`|\bhdmi (port )?(is )?(broken|damaged|faulty|not working)\b` +
  String.raw`|\b(disc|disk) drive (is )?(not working|broken|faulty|doesn'?t work)\b|\bsold as (faulty|spares)\b` +
  String.raw`|\bfor (spares|parts)( (or|and|/) repairs?)?\b|\bspares (or|and|/) repairs?\b|\b(console|account) (is )?banned\b` +
  String.raw`|\bneeds (a )?(new )?(repair|fixing|motherboard|apu|hdmi port)\b`;
const DEAD_CONTEXT_OK = /(\bif\b|in case|should|\bnot\b|\bnever\b|\bno\b|\bisn'?t\b|return|refund|contact)[^.!|]{0,30}$/;
export function stripHtml(h: string | null | undefined): string {
  return (h ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}
export function listingText(details: Any): string {
  const d = details ?? {};
  const parts = [d.conditionDescription || "", stripHtml(d.shortDescription || ""), stripHtml(d.description || "").slice(0, 6000)];
  return parts.filter(Boolean).join(" | ");
}
const SCAM_WORDS = new RegExp(String.raw`bank transfer|whats ?app|paypal (friends|family|f ?& ?f|gift)|friends (and|&) family|` +
  String.raw`(email|text|call|contact|message) me (on|at|via|before)|pay (outside|off) ebay|off ebay|direct (payment|transfer)`, "i");
export function scamSignals(cand: Any, details: Any | null): string[] {
  const why: string[] = [];
  if (details) {
    const acct = details.seller?.sellerAccountType;
    const qty = ((details.estimatedAvailabilities ?? [{}])[0] ?? {}).estimatedAvailableQuantity;
    if (acct === "INDIVIDUAL" && typeof qty === "number" && qty >= 2) why.push(`private seller with ${Math.trunc(qty)} in stock`);
  }
  const fb = cand.seller_feedback;
  if (fb !== null && fb !== undefined && fb < 10) why.push(`seller has only ${fb} feedback`);
  return why;
}
export function deadIn(details: Any): string | null {
  const text = norm(listingText(details)).replaceAll("’", "'");
  const re = new RegExp(DEAD_SRC, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (DEAD_CONTEXT_OK.test(text.slice(Math.max(0, m.index - 40), m.index))) { if (!m[0].length) re.lastIndex++; continue; }
    return m[0];
  }
  return null;
}

// ---------- eBay discount codes (25 Dec): the search says "has a coupon", the item call gives the code and the £ off ----------
// some codes only work for accounts eBay picked, so they never count as profit
const ACCOUNT_ONLY = /^(TAKE\d|DISCOVER\d|SAVER\d|PERK|STAR\d|SHOP\d|ICON\d|SAVE50|WINTER\d|FREEZE\d|WELCOME|NEW)/i;
export type Coupon = { code: string; off: number; until: string | null };
const bestCode = (details: Any, now: Date, want: boolean): Coupon | null => {
  let best: Coupon | null = null;
  for (const c of details?.availableCoupons ?? []) {
    const off = Number(c.discountAmount?.value ?? 0), code = String(c.redemptionCode ?? ""), until = c.constraint?.expirationDate ?? null;
    if (!code || !(off > 0) || ACCOUNT_ONLY.test(code) !== want || (until && Date.parse(until) < now.getTime())) continue;
    if (!best || off > best.off) best = { code, off, until };
  }
  return best;
};
export const couponOf = (details: Any, now = new Date()) => bestCode(details, now, false);
// the other kind: worth typing in, never counted
export const maybeCode = (details: Any, now = new Date()): string | null => { const c = couponOf(details, now) ? null : bestCode(details, now, true); return c ? `Try code **${c.code}** at checkout: £${c.off.toFixed(2)} off if your account has it. Not counted in the profit.` : null; };
export const couponLine = (c: Coupon) => `🎟️ CODE **${c.code}** takes £${c.off.toFixed(2)} off (already taken off the price here)${c.until ? `, ends ${new Date(c.until).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}` : ""}. Type it in at checkout.`;
// everything except "for parts": the old NEW|USED filter hid all refurbished stock
export const CONDITIONS = "conditionIds:{1000|1500|1750|2000|2010|2020|2030|2500|2750|3000|4000|5000|6000}";

// ---------- profit rules ----------
const PROFIT_TIERS: [number, number, number][] = [[0, 300, 50], [300, 400, 75], [400, 1e6, 100]];
export function requiredProfit(allIn: number): number {
  for (const [lo, hi, need] of PROFIT_TIERS) if (lo <= allIn && allIn < hi) return need;
  return 100;
}
export function includedFee(shown: number): number {
  let p = Math.max(shown, 0);
  for (let i = 0; i < 4; i++) p = shown - buyerFee(p);
  return r2(shown - p);
}
export function buyerFee(price: number): number {
  const p = Math.max(price, 0);
  return r2(0.10 + 0.07 * Math.min(p, 20) + 0.04 * Math.max(0, Math.min(p, 300) - 20) + 0.02 * Math.max(0, Math.min(p, 4000) - 300));
}
export function netSale(price: number): number {
  return r2(price - buyerFee(price));
}
function _buyTarget(C: Any, strong: number, postOut: number): number {
  const net = netSale(strong) - postOut - C.packaging_cost;
  let best = 0;
  for (const [lo, hi, need] of PROFIT_TIERS) {
    const t = Math.min(net - need, hi - 0.01);
    if (t >= lo) best = Math.max(best, t);
  }
  return r2(best);
}
export function buyTarget(C: Any, strong: number, postOut: number, maxBuy?: number | null): number {
  const cap = maxBuy ?? C.max_buy ?? 1e6;
  return Math.min(_buyTarget(C, strong, postOut), cap);
}
export function catTarget(C: Any, cat: Any, model: Any): number {
  let t = buyTarget(C, model.strong, cat.post_out, cat.max_buy);
  const msp = cat.min_safe_profit;
  if (msp) t = Math.min(t, r2(netSale(model.typical ?? model.strong) - cat.post_out - C.packaging_cost - msp));
  return t;
}
export function offerTarget(C: Any, cat: Any, model: Any): number | null {
  const lane = cat.offer_channel;
  if (!lane) return null;
  const cap = cat.max_buy ?? C.max_buy ?? 1e6;
  return r2(Math.min(cap, netSale(model.typical ?? model.strong) - cat.post_out - C.packaging_cost - lane.min_safe_profit));
}
export function inOfferLane(C: Any, cat: Any, model: Any, allIn: number, bestOffer: boolean): boolean {
  const ot = offerTarget(C, cat, model);
  return !!ot && (allIn <= ot || (bestOffer && allIn <= ot * (1 + C.offer_zone_pct)));
}
export function offerZone(C: Any, cat: Any): number {
  return cat.no_offers ? 0 : C.offer_zone_pct;
}
// "No cables or controllers included", "no box, leads or controller" (26 Dec: a card went out with this in the listing)
const ACC = String.raw`(any |the |a |an )?(power |hdmi |original |charging |mains )?(cables?|leads?|wires?|cords?|box(es)?|games?|accessories|plugs?|chargers?|packaging|manuals?|stands?)`;
export const NOPAD_LIST = String.raw`\b(no|without|missing) ${ACC}(,? ${ACC})*,? ?(or|nor|\/) ?(any |the |a )?(controllers?|pads?|dualsense)\b(?! (stick )?(drift|issues?|faults?|problems?|damage))`;
const NO_PAD = new RegExp(NOPAD_LIST + "|" +
  String.raw`console only\b(?! (used|been|had|played|ever|a few|once|twice))|\bno (controllers?|pads?)\b(?! (stick )?(drift|issues?|faults?|problems?|damage))|` +
  String.raw`without (a |the |any )?(controllers?|pads?)\b|(controllers?|pads?) (is |are )?not included|` +
  String.raw`(doesn'?t|does not) come with (a |the |any )?(controllers?|pads?)`);
export function modelFor(cat: Any, text: string): Any | null {
  return cat.models.find((m: Any) => has(m.match, text)) ?? null;
}

// ---------- stages 2-4: cheap checks on the search result ----------
export function triage(ctx: Ctx, cat: Any, item: Any): Any | null {
  const C = ctx.CONFIG;
  const title: string = item.title ?? "";
  const t = norm(title);
  if ((item.itemLocation?.country ?? "GB") !== "GB") return no(ctx, cat.id, "not UK");

  const price = Number(item.price.value);
  const shipOpts = item.shippingOptions ?? [];
  const shipKnown = !!(shipOpts.length && "shippingCost" in shipOpts[0]);
  const ship = shipKnown ? Number(shipOpts[0].shippingCost.value ?? 0) || 0 : 0;
  const fee = includedFee(price);           // already inside the shown price (1 Dec fix: no longer added twice)
  const guess = item.availableCoupons ? r2(Math.min(75, price * 0.1)) : 0;      // a code is usually 10%: the item call tells us exactly
  const allIn = r2(price + ship - guess);

  const bestTarget = Math.max(...cat.models.map((m: Any) => catTarget(C, cat, m)));
  let gate = bestTarget * (1 + offerZone(C, cat));
  if (cat.offer_channel) gate = Math.max(gate, Math.max(...cat.models.map((m: Any) => offerTarget(C, cat, m) as number)) * (1 + C.offer_zone_pct));
  if (cat.extra_band) gate = Math.max(gate, bestTarget + cat.extra_band);
  if (allIn > gate) return no(ctx, cat.id, "too pricey");

  const junk = [...C.junk, ...(cat.phone ? C.phone_rules.junk : [])];
  if (junkWord(junk, t)) return no(ctx, cat.id, "faulty or parts");

  const seller = item.seller ?? {};
  const fb = parseInt(seller.feedbackScore ?? 0, 10) || 0;
  const pct = Number(seller.feedbackPercentage ?? 0) || 0;
  const zeroOk = !!C.zero_fb_lane && fb === 0 && !cat.phone;          // 9 Dec: 0-feedback sellers -> own channel
  if (!zeroOk && (fb < C.seller_min_feedback || pct < C.seller_min_pct)) return no(ctx, cat.id, "weak seller");
  if (cat.phone && (fb < C.phone_rules.min_feedback || pct < C.phone_rules.min_pct)) return no(ctx, cat.id, "weak seller");

  const bestOffer = (item.buyingOptions ?? []).includes("BEST_OFFER");
  const cand: Any = {
    item_id: item.itemId, category: cat.id, title: title.slice(0, 200),
    url: item.itemWebUrl ?? null, image_url: item.image?.imageUrl ?? null,
    price, shipping: ship, all_in: allIn, fee, coupon: null,
    best_offer: bestOffer, ship_known: shipKnown,
    seller: null, seller_feedback: fb, seller_pct: pct,
    listed_at: item.itemCreationDate ?? null,
    lane: null, model: null, condition: item.condition ?? null,
    item_location: item.itemLocation ?? {},
  };

  if (cat.must_have && !has(cat.must_have, t)) return no(ctx, cat.id, "not this product");
  if (cat.must_not && has(cat.must_not, t) && !has(cat.must_not_unless ?? "(?!)", t)) return no(ctx, cat.id, "older/other model");

  if (junkWord(C.junk_soft ?? [], t) || anyMatch([...cat.wrong, ...(C.junk_patterns ?? [])], t)) return soft(ctx, cat, cand, "junk/wrong item");
  if (cat.require && !cat.require.every((w: string) => t.includes(w))) return soft(ctx, cat, cand, "missing key word");
  if (cat.require_any && !has(cat.require_any, t)) return soft(ctx, cat, cand, "not the main product");
  const hints: string[] | undefined = cat.category_hint;
  const names = (item.categories ?? []).map((c: Any) => c.categoryName ?? "").join(" ").toLowerCase();
  if (hints && names && !hints.some((h) => names.includes(h))) return soft(ctx, cat, cand, "wrong eBay category");

  const model = modelFor(cat, t);
  if (model) {
    const target = catTarget(C, cat, model);
    if (allIn > target && !(bestOffer && allIn <= target * (1 + offerZone(C, cat))) && !inOfferLane(C, cat, model, allIn, bestOffer)
        && !(cat.extra_band && allIn <= target + cat.extra_band)) {
      return no(ctx, cat.id, "too pricey");
    }
    // over our price AND a loss at the asking price: not worth a look-up (it's judged again every time the price changes)
    if (allIn > target && allIn > netSale(model.typical ?? model.strong) - cat.post_out - C.packaging_cost) return no(ctx, cat.id, "a loss at the asking price");
    return { ...cand, lane: "EXACT", model: model.name };
  }
  if (has(cat.family, t)) return { ...cand, lane: "VAGUE" };
  return soft(ctx, cat, cand, "model not recognised");
}

// ---------- stage 5: confirm with item details, then score ----------
export const DROP = ["best_offer", "model", "condition", "ship_known", "fee", "soft_reason", "rescued", "item_location", "coupon"];
export function stripWorking(c: Any): Any {
  const o: Any = {};
  for (const [k, v] of Object.entries(c)) if (!DROP.includes(k)) o[k] = v;
  return o;
}
export function tooCheapToBeTrue(cat: Any, model: Any, allIn: number, condition: string): string | null {
  const typical = model.typical ?? model.strong;
  if (allIn < 0.75 * typical) return `£${fmt0(allIn)} is under 75% of the usual £${fmt0(typical)}.`;
  const shop = cat.new_shop_price;
  if (shop && /^(new|brand new|sealed)/.test(condition.toLowerCase()) && allIn < shop) {
    return `Listed as new at £${fmt0(allIn)}, well under the ~£${shop} shop price.`;
  }
  return null;
}
const pyTitle = (s: string) => s.toLowerCase().replace(/(^|[^a-z])([a-z])/g, (_m, a, b) => a + b.toUpperCase());
export function deliveryAndLocation(cand: Any, details: Any | null): [string, string | null] {
  const d = details ?? {};
  let shipKnown = cand.ship_known ?? true, ship = Number(cand.shipping ?? 0) || 0, extra = false;
  if (!shipKnown) {
    const costs = (d.shippingOptions ?? []).map((o: Any) => o.shippingCost).filter(Boolean);
    if (costs.length) { shipKnown = true; ship = Number(costs[0].value ?? 0) || 0; extra = true; }
  }
  const delivery = !shipKnown ? "collection" : ship === 0 ? "free" : `£${ship.toFixed(2)}` + (extra ? " extra" : "");
  const loc = (d.itemLocation && Object.keys(d.itemLocation).length ? d.itemLocation : null) ?? cand.item_location ?? {};
  const town = pyTitle((loc.city ?? "").trim());
  let pc = (loc.postalCode ?? "").trim().replace(/\*+$/, "").toUpperCase();
  pc = pc ? pc.split(/\s+/)[0] : "";
  const where = [town, pc].filter(Boolean).join(" · ") || null;
  return [delivery, where];
}
export function deliveryBadge(row: Any): string {
  const dl = row.delivery, loc = row.location;
  const where = loc ? `📍 ${loc}` : "";
  if (dl === "collection") return `⚠️ **COLLECTION ONLY** (no postage on the listing)${where ? " · " + where : ""}`;
  if (dl) {
    const head = dl === "free" ? "🚚 **FREE P&P**" : dl.endsWith(" extra") ? `🚚 **P&P ${dl.slice(0, -6)}** (add it to the price)`
      : `🚚 **P&P ${dl}** (in the all-in price)`;
    return head + (where ? ` · ${where}` : "");
  }
  return where;
}

export function score(ctx: Ctx, cat: Any, cand0: Any, details: Any | null): Any | null {
  const C = ctx.CONFIG;
  let cand = cand0;
  const notes: string[] = [];
  let aspects = "";
  let photos: number | null = null;
  if (details) {
    aspects = norm((details.localizedAspects ?? []).map((a: Any) => `${a.name} ${a.value}`).join(" "));
    photos = 1 + (details.additionalImages ?? []).length;
    if (anyMatch(cat.wrong_specs ?? [], aspects)) { ctx.REJECT_WHY.set(cand.item_id, "item specifics say another model"); return null; }
    if (damageIn(details.conditionDescription ?? "")) { ctx.REJECT_WHY.set(cand.item_id, "seller notes mention damage"); return null; }
    const dead = deadIn(details);
    if (dead) { ctx.REJECT_WHY.set(cand.item_id, `description says "${dead}"`); return null; }
    if (cat.needs_controller) {
      const blob = norm([details.conditionDescription || "", stripHtml(details.shortDescription || ""), stripHtml(details.description || "").slice(0, 4000)].join(" "));
      if (NO_PAD.test(blob)) { ctx.REJECT_WHY.set(cand.item_id, "sold without a controller"); return null; }
    }
  }
  if (details && details.seller?.sellerAccountType === "BUSINESS" && cand.fee) {
    cand = { ...cand, fee: 0 };
  }
  if (cand.coupon) notes.push(couponLine(cand.coupon));
  else { const m = maybeCode(details); if (m) notes.push(`🎟️ ${m}`); }
  let lane: string = cand.lane;
  let model: Any = cat.models.find((m: Any) => m.name === cand.model) ?? null;
  if (lane === "VAGUE") {
    model = aspects ? modelFor(cat, aspects) : null;
    if (model) {
      lane = "GEM";
      notes.push("💎 Vague title, but the listing details confirm the model (fewer buyers will spot it).");
    } else if (/\bmodel\b/.test(aspects)) {
      return null;
    } else {
      lane = "UNCONFIRMED";
      model = cat.models.reduce((a: Any, b: Any) => (b.strong < a.strong ? b : a));
      notes.push("❓ Model not confirmed: check the photos before buying.");
    }
  }

  const target = catTarget(C, cat, model);
  const allIn: number = cand.all_in, ship: number = cand.shipping;
  let suggestedOffer: number | null = null, offerLane = false, verdict: string;
  if (lane === "UNCONFIRMED") {
    if (allIn > target - C.unconfirmed_extra_margin) return null;
    verdict = "DEAL";
  } else if (allIn <= target) {
    verdict = "DEAL";
  } else if (cand.best_offer && allIn <= target * (1 + offerZone(C, cat))) {
    verdict = "OFFER";
    const ot = offerTarget(C, cat, model);
    const aim = ot ? Math.min(target, ot) : target;
    suggestedOffer = Math.trunc(aim - ship);            // what the buyer types: eBay says offers already include the buyer fee
  } else if (cat.extra_band && (lane === "EXACT" || lane === "GEM") && allIn <= target + cat.extra_band) {
    verdict = "OFFER";                                          // 1 Dec: a little over target -> 🟡 #send-an-offer
  } else if ((lane === "EXACT" || lane === "GEM") && inOfferLane(C, cat, model, allIn, cand.best_offer)) {
    verdict = "OFFER"; offerLane = true;
    const ot = offerTarget(C, cat, model) as number;
    const laneOffer = Math.trunc(ot - ship);
    suggestedOffer = laneOffer < cand.price ? laneOffer : null;
  } else {
    return null;
  }

  const pay = suggestedOffer ? suggestedOffer + ship : allIn;
  const profit = r2(netSale(model.strong) - cat.post_out - C.packaging_cost - pay);
  const safeProfit = r2(netSale(model.typical ?? model.strong) - cat.post_out - C.packaging_cost - pay);
  let need = Math.max(requiredProfit(pay), cat.min_safe_profit || 0);
  if (offerLane) need = cat.offer_channel.min_safe_profit;

  const tags: string[] = [];
  const acct = details?.seller?.sellerAccountType;
  if (acct) tags.push(acct === "BUSINESS" ? "🏢 BUSINESS SELLER" : "👤 PRIVATE SELLER");   // 1 Dec testers' ask
  const fb = cand.seller_feedback, pct = cand.seller_pct;
  const trusted = fb >= C.trusted_min_feedback && pct >= C.trusted_min_pct;
  if (fb < 10) tags.push(`LOW FB (${fb})`);
  else if (pct < C.trusted_min_pct) tags.push(`FB ${gNum(pct)}%`);
  if (photos !== null && photos < 3) tags.push(`${photos} PIC${photos !== 1 ? "S" : ""}`);
  const cond = (cand.condition || "").toLowerCase();
  if (/^(new|open|brand new)/.test(cond)) tags.push("NEW/OPEN BOX");
  if (cat.phone) tags.push("IMEI CHECK");
  if (details === null || details === undefined) tags.push("DETAILS NOT CHECKED");
  const tooCheap = tooCheapToBeTrue(cat, model, allIn, cond);
  if (tooCheap) notes.push(`⚠️ Too cheap to be true? ${tooCheap} Check for a scam or a hijacked account before paying.`);
  if (model.note) notes.push(model.note);
  if (model.net && lane !== "UNCONFIRMED") notes.push(`🛟 SAFETY NET: if it won't sell, Envirofone pays about £${model.net[0]} in excellent condition${model.net[1] ? `, £${model.net[1]} in fair` : ""}.`);

  const strongGross = model.strong;
  const businessProfit = r2(profit + (strongGross - netSale(strongGross)) - (strongGross * (C.business_fee_pct ?? 0.087) + (C.business_fee_fixed ?? 0.48)));
  tags.push(`~£${fmt0(businessProfit - profit + safeProfit)} WITH A BUSINESS ACCOUNT`);

  const fastSeller = (cat.weekly_sales || 0) >= 10;
  let rating: string;
  if ((lane === "EXACT" || lane === "GEM") && trusted && verdict === "DEAL" && (cand.ship_known ?? true)
      && profit >= need * C.hot_ratio && safeProfit >= need) {
    rating = "HOT";
    notes.unshift("Profitable even at an average price · trusted seller" + (fastSeller ? " · fast seller." : "."));
  } else if (lane === "UNCONFIRMED" || !trusted || safeProfit < need / 2) {
    rating = "CHECK";
  } else {
    rating = "SOLID";
  }
  if (tooCheap && rating === "HOT") rating = "CHECK";
  const risk = scamSignals(cand, details);
  if (risk.length) {
    // 30 days of cards: new seller + 30% under the usual price = 64% gone in 3 minutes, and half of those came back (cancelled)
    notes.unshift(fb < 10 && allIn < 0.7 * (model.typical ?? model.strong) ? `⚠️ OFTEN CANCELLED: new seller (${fb} feedback) and a very low price. Pay only through eBay checkout.` : "⚠️ SCAM/CANCEL RISK: " + risk.join("; ") + ".");
    if (rating === "HOT" || rating === "SOLID") rating = "CHECK";   // posted, but no @everyone ping
  }
  if (tags.length) notes.push("🏷️ " + tags.join(" · "));

  const [delivery, location] = deliveryAndLocation(cand, details);
  return {
    ...stripWorking(cand),
    safe_profit: safeProfit, variant: model.name, lane, verdict, rating,
    buy_target: target, expected_sell: model.strong, profit,
    required_profit: need, suggested_offer: suggestedOffer, delivery, location,
    notes: notes.join("\n") || null, flags: null,
  };
}

export function ended(details: Any, now = new Date()): boolean {
  if ((details.estimatedAvailabilities ?? []).some((a: Any) => a.estimatedAvailabilityStatus === "OUT_OF_STOCK")) return true;
  const end = details.itemEndDate;
  if (end) { const t = Date.parse(end); return Number.isFinite(t) ? t <= now.getTime() : false; }
  return false;
}

// ---------- routing (25 Dec 2026: two eBay channels instead of three) ----------
// 🔴 hot-deals = good DEALs (ping) · 🟢 deals = silent: offers that already make a little at the asking price, and thinner deals
// 🎲 risky-deals = 0-feedback sellers and collection only. An offer that LOSES money at the asking price is saved, not posted.
const dead = (row: Any) => ["ai_rejected", "gone_before_post"].includes(row.status);
// profit at an AVERAGE resale price if you simply pay the asking price
export function asListed(C: Any, row: Any): number {
  if (!row.suggested_offer && row.safe_profit !== null && row.safe_profit !== undefined) return Number(row.safe_profit);   // same sum, minus a controller if one is missing
  const c = catById(C, row.category), m = (c.models ?? []).find((x: Any) => x.name === row.variant);
  return m ? r2(netSale(m.typical ?? m.strong) - c.post_out - C.packaging_cost - Number(row.all_in ?? Number(row.price || 0) + Number(row.shipping || 0))) : -999;
}
export function quiet(C: Any, row: Any): boolean {
  const need = Number(row.required_profit || 50), avg = Number(row.safe_profit || 0), floor = (C.quiet_below ?? {})[row.category];
  return (row.rating === "CHECK" && avg < need / 2) || (floor !== undefined && avg < floor);
}
export function forOffers(C: Any, row: Any): boolean {
  if (isZero(C, row) || dead(row)) return false;
  if (row.verdict === "OFFER") return asListed(C, row) >= 0;
  return row.verdict === "DEAL" && (quiet(C, row) || !!catById(C, row.category).offers_only) && asListed(C, row) >= 15;
}
export function forDeals(C: Any, row: Any): boolean {
  return row.verdict === "DEAL" && !quiet(C, row) && !dead(row) && !catById(C, row.category).offers_only && !isZero(C, row);
}
// 9 Dec: listings from sellers with 0 feedback never go to the normal channels; real deals get their own pinging channel
export function isZero(C: Any, row: Any): boolean {
  return !!C.zero_fb_lane && row.seller_feedback !== null && row.seller_feedback !== undefined && Number(row.seller_feedback || 0) === 0;
}
export function forZero(C: Any, row: Any): boolean {
  return isZero(C, row) && row.verdict === "DEAL" && !quiet(C, row) && !dead(row);
}
export function catById(C: Any, id: string): Any {
  return C.categories.find((c: Any) => c.id === id) ?? {};
}

// ---------- AI ----------
export const AI_PROMPT = `You check eBay UK listings for a reseller. Product wanted: {product} ({model}).
Decide if this listing is a COMPLETE, WORKING {model} that can be resold as one.
Answer "no" if: it is an accessory, box, game, part, code or a different product/model; it is faulty, broken, for parts, untested, locked or banned; or the photo clearly shows a different item or serious damage.
READ THE WHOLE DESCRIPTION: sellers often hide the fault there while the title looks normal. If the seller notes or description say it is dead, won't turn on / no power, has a fault (e.g. no display/HDMI fault, disc drive not working, overheating, blue light, error codes), is for spares or repair, or the account/console is banned or locked, answer "no" with code "faulty", even if the title and photo look fine.
Answer "unsure" if key facts are missing (e.g. stock photo plus vague text, or main parts like controllers/charger missing).
{extra}Otherwise answer "yes".
If (and only if) you answer "no", also give "code", exactly one of: accessory, different_model, faulty, missing_essential_part, not_the_item, other.
Today is {today}. The PlayStation 5 Pro, Nintendo Switch 2 and Meta Quest 3 are real products on sale now: never say they are unreleased or don't exist.
Never answer "no" for normal wear, or because it is a better version (more storage, extra games) than the one wanted.
Never answer "no" because the price looks low, or because of your own beliefs about model numbers or serial numbers; use "unsure" if that is your only worry.
Reply with JSON only: {"verdict": "yes|no|unsure", "code": "reason code, only for no", "reason": "max 15 words"}

LISTING
Title: {title}
Price: £{price} (all-in £{all_in})
Condition: {condition}
Seller notes: {cond_desc}
Item specifics: {aspects}
Description: {desc}
`;
export const PAD_RULE = `It MUST come with at least one working controller (as standard in the box). Answer "no" if the text or photo shows it comes without one (e.g. "console only", "no controller"). If a controller is neither mentioned nor visible, answer "unsure" with reason "controller not confirmed".
`;
const fill = (tpl: string, v: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));
export function aiPrompt(cat: Any, row: Any, details: Any): string {
  const d = details ?? {};
  const aspects = (d.localizedAspects ?? []).slice(0, 15).map((a: Any) => `${a.name}: ${a.value}`).join("; ");
  return fill(AI_PROMPT, {
    product: cat.label ?? cat.id, model: row.variant || cat.label, extra: cat.needs_controller ? PAD_RULE : "",
    today: new Date().toISOString().slice(0, 10), title: row.title, price: String(row.price), all_in: String(row.all_in),
    condition: d.condition ?? "?", cond_desc: (d.conditionDescription || "-").slice(0, 400),
    aspects: aspects.slice(0, 600) || "-", desc: listingText(d).slice(0, 3000) || "-",
  });
}
const BLOCK_CODES = ["accessory", "different_model", "faulty", "missing_essential_part", "not_the_item"];
export function applyAiRules(verdict: string, code: string | null, reason: string): [string, string] {
  if (verdict === "no" && !BLOCK_CODES.includes((code || "").trim().toLowerCase())) {
    return ["unsure", ("(AI wanted to block for an unlisted reason) " + reason).slice(0, 160)];
  }
  return [verdict, reason];
}
export function parseAiCheck(text: string): [string, string] | null {
  try {
    const out = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    let v = String(out.verdict ?? "unsure").toLowerCase();
    v = ["yes", "no", "unsure"].includes(v) ? v : "unsure";
    return applyAiRules(v, String(out.code ?? ""), String(out.reason ?? "").slice(0, 120));
  } catch { return null; }
}
export const SCREEN_PROMPT = `You screen eBay UK listings for a reseller who buys and resells working units.
For each listing, decide if it is selling the PRODUCT for its category.
"yes" = the actual unit is for sale and presumably works. Bundles with extra games, controllers or accessories are fine.
Cosmetic wear, light scratches, no original box or missing manuals are fine.
"no" = only an accessory, game, part, case, strap, controller, charger or box; a different model or product;
faulty, broken, for parts, locked or banned; a "wanted" ad; or clearly not the product.
Also "no" if an essential part is missing (e.g. VR headset without its controllers, console or handheld without
its controller/power lead), because resale prices assume a complete unit.
If "yes", set "m" to the matching model from that product's list when the title makes it clear, otherwise "".

PRODUCTS
{products}

LISTINGS (index | product | all-in price | condition | title)
{listings}

Reply with a JSON array only, one object per listing:
[{"i": 0, "v": "yes|no", "m": "model or empty", "r": "reason, max 8 words"}]
`;
export function screenPrompt(part: [Any, Any][]): string {
  const cats = new Map<string, Any>();
  for (const [cat] of part) cats.set(cat.id, cat);
  const products = [...cats.entries()].map(([cid, c]) => `[${cid}] ${c.ai_hint || c.label || cid} Models: ` + c.models.map((m: Any) => m.name).join("; ")).join("\n");
  const listings = part.map(([cat, c], i) => `${i} | ${cat.id} | £${fmt0(c.all_in)} | ${c.condition || "?"} | ${c.title}`).join("\n");
  return fill(SCREEN_PROMPT, { products, listings });
}

// ---------- Discord cards ----------
const STYLE: Record<string, [string, number]> = {
  // 1 Dec: labels match the channel each card lands in (🔴 #hot-deals · 🟢 #deals · 🟡 #send-an-offer)
  HOT: ["🔥 HOT DEAL: buy fast", 0xE74C3C], GEM: ["💎 Hidden gem", 0x9B59B6], DEAL: ["🔴 Good deal", 0xE67E22],
  UNCONFIRMED: ["❓ Unconfirmed: check photos", 0x95A5A6],
  OFFER: ["🟢 Send an offer", 0x2ECC71], THIN: ["🟢 Smaller deal", 0x2ECC71],
  ZERO: ["🆕 0-feedback seller deal", 0x3498DB],
};
export const ZERO_NOTE = "⚠️ 0 FEEDBACK SELLER: higher scam risk. Pay ONLY through eBay checkout (Money Back Guarantee).";
// 9 Dec: link straight to eBay's checkout page for this item (the buyer still presses Confirm themselves)
export function checkoutLink(row: Any): string {
  const parts = String(row.item_id ?? "").split("|");
  const legacy = parts.length > 1 ? parts[1] : parts[0];
  if (!/^\d+$/.test(legacy)) return "";
  return `[⚡ Checkout](https://pay.ebay.co.uk/rxo?action=create&rypsvc=true&pagename=ryp&item=${legacy}&TransactionId=-1)`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function priceAge(checked: string | null | undefined, today: Date): [string, boolean] {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(checked ?? ""));
  if (!m) return ["", false];
  const d = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return [`prices checked ${+m[3]} ${MONTHS[+m[2] - 1]}`, (t - d) / 86400000 > 14];
}
export function short(row: Any): string {
  return `${String(row.title ?? "").slice(0, 60)} · £${fmt0(Number(row.all_in || 0))}`;
}
export function soldLink(row: Any): string {
  return `[Sold prices](https://www.ebay.co.uk/sch/i.html?_nkw=${encodeURIComponent(String(row.variant ?? "").replace(/ or .*$/, "").replace(/[·()]/g, " ").replace(/\boriginal\b/, "").replace(/^Series/, "Xbox Series").replace(/^Quest/, "Meta Quest").replace(/^Switch/, "Nintendo Switch").replace(/\s+/g, " ").trim())}&LH_Sold=1&LH_Complete=1&LH_BIN=1&LH_PrefLoc=1&LH_ItemCondition=3000)`;
}
// 25 Dec: a card answers four questions in this order: what do I pay, what does it sell for, what do I make, who is selling
export function alertPayload(C: Any, row: Any, offers = false, now = new Date(), zero = false): { payload: Any; ping: boolean } {
  const key = zero ? "ZERO" : offers ? (row.verdict === "OFFER" && row.suggested_offer ? "OFFER" : "THIN") : row.rating === "HOT" ? "HOT" : row.lane === "UNCONFIRMED" ? "UNCONFIRMED" : row.lane === "GEM" ? "GEM" : "DEAL";
  const [label, colour] = STYLE[key], cat = catById(C, row.category), m = (cat.models ?? []).find((x: Any) => x.name === row.variant);
  const now_ = asListed(C, row), avg = m ? `~£${m.typical ?? m.strong}` + (m.strong > (m.typical ?? m.strong) ? `\n(a great one ~£${m.strong})` : "") : `~£${row.expected_sell}`;
  const fields: Any[] = [
    { name: "Buy", value: `**£${fmt0(row.all_in)}** all in` + (row.suggested_offer ? `\n💬 Offer **£${row.suggested_offer}**${Number(row.shipping || 0) ? " + postage" : ""}` : row.verdict === "DEAL" ? `\n(pay £${fmt0(row.buy_target)} at most)` : ""), inline: true },
    { name: "Sells for", value: avg, inline: true },
    { name: "Profit", value: row.suggested_offer ? `**~£${fmt0(row.safe_profit || 0)}** if they accept\n~£${fmt0(now_)} at the asking price` : `**~£${fmt0(now_ > -999 ? now_ : row.safe_profit || 0)}**\n(after fees + postage)`, inline: true },
    { name: "Seller", value: `${row.seller_feedback} feedback · ${gNum(row.seller_pct)}%`, inline: true },
  ];
  const [checked, stale] = priceAge(cat.prices_checked, now);
  const cardNotes = (zero ? [ZERO_NOTE] : []).concat(row.notes ? String(row.notes).split("\n") : []).concat(stale ? ["⚠️ PRICES 2+ WEEKS OLD: check sold listings"] : []);
  if (cardNotes.length) fields.push({ name: "📝 Notes", value: cardNotes.join("\n").slice(0, 1000), inline: false });
  const embed: Any = {
    author: { name: `${label} · ${row.variant}` },
    title: String(row.title).slice(0, 250), url: row.url, color: colour, fields,
    footer: { text: [cat.label ?? row.category, checked].filter(Boolean).join(" · ") },
    timestamp: now.toISOString(),
  };
  const desc = [deliveryBadge(row), [checkoutLink(row), soldLink(row)].filter(Boolean).join(" · ")].filter((x) => x);
  if (desc.length) embed.description = desc.join("\n");
  if (row.image_url) embed.thumbnail = { url: row.image_url };
  const ping = zero || (!offers && (key === "HOT" || (row.verdict === "DEAL" && row.rating === "SOLID")));
  const payload: Any = { embeds: [embed], allowed_mentions: { parse: ping ? ["everyone"] : [] } };
  if (ping) payload.content = zero ? "@everyone 🆕 0-feedback seller deal (check carefully)" : `@everyone ${key === "HOT" ? "🔥" : "🟢"} ${row.variant} · £${fmt0(row.all_in)} · ~£${fmt0(now_ > -999 ? now_ : row.safe_profit || 0)} profit`;
  return { payload, ping };
}

// ---------- timing helpers ----------
export function newestAgeMin(items: Any[], now = new Date()): number | null {
  const ts = items.map((it) => Date.parse(String(it.itemCreationDate))).filter((x) => Number.isFinite(x));
  if (!ts.length) return null;
  return Math.round((now.getTime() - Math.max(...ts)) / 6000) / 10;
}
export function fullDueSince(lastIso: string | null, now: Date, everyMin: number): boolean {
  if (!everyMin || !lastIso) return true;
  const t = Date.parse(lastIso);
  if (!Number.isFinite(t)) return true;
  return now.getTime() - t >= everyMin * 60000;
}
export const SURVIVAL_MIN = [1, 3, 8, 20, 60, 180, 480];   // minutes after posting (25 Dec: up to 8 h, sold cards used to look live for 9 h)
export const SURVIVAL_WINDOW_MIN = 540;
export function survivalDue(postedAt: Date, checksDone: number, now: Date): boolean {
  return checksDone < SURVIVAL_MIN.length && now.getTime() >= postedAt.getTime() + SURVIVAL_MIN[checksDone] * 60000;
}

// ---------- usage card ----------
export const USAGE_NAMES: Record<string, string> = {
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite", "gemini-3.1-flash-lite": "Gemini 3.1 Flash-Lite", ebay: "eBay searches + lookups",
};
export function usageDay(now = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}
export function bar(used: number, limit: number, width = 12): string {
  const filled = limit ? Math.min(width, Math.round(width * used / limit)) : 0;
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}
export function renderUsage(C: Any, today: Record<string, [number, number]>, week: Record<string, number>, now = new Date()): string {
  // reset = next midnight Pacific
  const pac = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const msLeft = (24 * 3600 - (pac.getHours() * 3600 + pac.getMinutes() * 60 + pac.getSeconds())) * 1000;
  const reset = new Date(now.getTime() + msLeft);
  const h = Math.floor(msLeft / 3600000), m = Math.floor((msLeft % 3600000) / 60000);
  const ukHM = (d: Date) => d.toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
  const lines = [`Resets ${ukHM(reset)} UK (in ${h}h ${m}m)`, ""];
  let aiLeft = 0;
  const n = (x: number) => x.toLocaleString("en-GB");
  for (const [name, limit] of Object.entries(C.usage_limits ?? {}) as [string, number][]) {
    const [used, hit] = today[name] ?? [0, 0];
    lines.push(USAGE_NAMES[name] ?? name);
    lines.push(`${bar(used, limit)} ${n(used)} / ${n(limit)} · ${n(Math.max(0, limit - used))} left` + (hit ? ` · hit limit ${hit}x` : ""));
    if (name !== "ebay") aiLeft += Math.max(0, limit - used);
    lines.push("");
  }
  lines.push(`AI checks left today: ~${n(aiLeft)}`);
  const g7 = Object.entries(week).filter(([k]) => k !== "ebay").reduce((a, [, v]) => a + v, 0);
  lines.push(`Last 7 days: ${n(g7)} AI checks · ${n(week.ebay ?? 0)} eBay calls`);
  return "```\n" + lines.join("\n") + "\n```" + `\nUpdated ${ukHM(now)} UK · counted by the bot, no extra API calls`;
}
