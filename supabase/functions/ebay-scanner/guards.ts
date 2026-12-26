// Edge-only checks added 23 Dec 2026 (scanner.py, the frozen GitHub fallback, does not have these).
// They read the listing details we already fetch before posting, so they add no eBay call, no AI call and no delay.
// Why: 42% of PS5 "deals" posted 9-23 Dec were greyed out by the AI afterwards (digital sold as disc, faults, no controller, photo scams).
// deno-lint-ignore-file no-explicit-any
import * as L from "./logic.ts";
type Any = any;

const OK_BEFORE = /(\bif\b|in case|should|\bnot\b|\bnever\b|\bno\b|\bnone\b|\bwithout\b|\bzero\b|\bisn'?t\b|n'?t\b|\bfree (of|from)\b|\bavoid\b|\bprevent|\bstops?\b|return|refund|contact|previously|\bwas\b[^.!|]{0,12}(fixed|replaced)|\bany\b)[^.!|]{0,32}$/;
export function found(src: string, text: string): string | null {
  const re = new RegExp(src, "g"); let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (!OK_BEFORE.test(text.slice(Math.max(0, m.index - 45), m.index))) return m[0];
    if (!m[0].length) re.lastIndex++;
  }
  return null;
}
// the listing sells a picture of the item
export const PHOTO = String.raw`\b(photo(graph)?|picture|image|jpe?g|paper copy|printed? ?(copy|photo|image)?) only\b|\bonly (a|an|the) (printed )?(photo(graph)?|picture|image|print|paper copy)\b|\b(buying|purchasing|receiv\w+|bidding on|listing is for|sale is for|for sale is) (just )?(a|an|the|one)? ?(\w+ )?(photo(graph)?|picture|image|print|jpe?g|paper copy)\b|\bpaper copy of\b|\b(photo(graph)?|picture|print) of (a|the) (ps ?5|playstation|xbox|console|item)\b|\bnot (the|an?) (actual|real|physical) (console|item|ps ?5|playstation|xbox)\b`;
// faults the older "dead" list missed
export const FAULT = String.raw`\b(crash(es|ing)|freez(es|ing))\b|\boverheat(s|ing)\b|\b(shuts?|turns?|switches|cuts) (itself |its self )?(off|down) (after|when|during|randomly|by itself|mid|while)|\b(stuck (in|on)|goes (in)?to|boots? (in)?to|only in) (the )?safe ?mode\b|\bhdmi( port)? (is |has |seems |can be |a |bit |little |slightly |quite |very |been )*(loose|temperamental|dodgy|damaged|faulty|bent|broken|snapped|intermittent)\b|\b(loose|damaged|faulty|bent|broken|dodgy) hdmi\b|\b(does ?n'?t|does not|did ?n'?t|not) (fully |properly |currently |really )?work(ing)?( properly| at all| anymore)?\b(?! for (me|us)| with ps4)|\b(disc|disk) drive (does ?n'?t|does not|won'?t|not|is ?n'?t|faulty|broken)\b|\bneeds? (a )?(new )?(hdmi|apu|motherboard|power supply|disc drive|disk drive|fixing|repair(ing)?)\b|\bas (is|spares)[, ]+(for )?(spares|parts|repair)|\bapu (fault|failure|issue)|\bliquid metal (leak|spill)`;
const NOPAD = String.raw`console only\b(?! (used|been|had|played|ever|a few|once|twice))|\bbody only\b|\b(no|zero|without|excluding|minus) (a |the |any )?(controllers?|pads?|dualsense)\b(?! (stick )?(drift|issues?|faults?|problems?|damage))|\b(controllers?|pads?|dualsense) (is |are )?(not|n't) (included|supplied|provided|with)|\b(does ?n'?t|does not|will not|won'?t) (come|include|be supplied)( with)? (a |the |any )?(controllers?|pads?)|\bjust the console\b|\bconsole and (power |hdmi )?(cables?|wires?|leads?) only\b`;
const PAD_YES = /\b(with|includes?|including|comes with|and|plus|\+|&|x|1|2|one|two) (a |an |the |1 |2 |one |two |original |official |genuine |white |black |wireless |dualsense |sony |ps5 |xbox )*(controllers?|dualsense|pads?)\b/;

export type Guard = { cand: Any; reject: string | null; noPad: boolean };
export function guard(C: Any, cat: Any, cand0: Any, details: Any): Guard {
  let cand = cand0;
  const console_ = ["ps5", "ps5pro", "xboxsx", "xboxss", "switch2", "steamdeck", "quest3"].includes(cat.id);
  if (!details || !console_) return { cand, reject: null, noPad: false };
  // eBay's own "For parts or not working" condition slips through the USED filter
  if (String(details.conditionId ?? "") === "7000" || /for parts|not working/i.test(details.condition ?? "")) return { cand, reject: "condition is 'for parts or not working'", noPad: false };
  const title = L.norm(cand.title), text = L.norm(L.listingText(details)).replaceAll("’", "'");
  const aspects = L.norm((details.localizedAspects ?? []).map((a: Any) => `${a.name} ${a.value}`).join(" "));
  const photo = new RegExp(PHOTO).exec(text);
  if (photo) return { cand, reject: `sells a picture, not the console ("${photo[0]}")`, noPad: false };
  const fault = found(FAULT, text);
  if (fault) return { cand, reject: `description says "${fault}"`, noPad: false };

  // the Japan-only Switch 2 is locked to Japanese and Japanese accounts, so it sells for a lot less here
  if (cat.id === "switch2") {
    const jp = found(String.raw`\bjapan(ese)?[ -]+(language|version|model|edition|region|only|system|import|console|domestic)\b|\b(only|just|locked) (\w+ ){0,3}japanese\b|\bjapanese[ -]language\b`, `${title}. ${text}`);
    if (jp && !/\bmulti[ -]?(language|lingual)\b/.test(`${title} ${text}`)) return { cand, reject: `Japanese-only version ("${jp}")`, noPad: false };
  }

  // PS5 Digital listed (or titled) as the dearer Disc version: price it as Digital
  if (cat.id === "ps5" && cand.lane === "EXACT" && /disc/i.test(cand.model ?? "")) {
    const saysDisc = /\b(dis[ck] (edition|version|model|drive)|blu ?ray)\b/;
    const noDrive = /\b(digital (edition|version|console|only|ps5|slim)|slim digital|all digital|non ?dis[ck]|no dis[ck] drive|dis[ck] ?(free|less))\b/;
    const titleDisc = /\b(dis[ck]|blu ?ray)\b/.test(title);
    const digital = (/\bdigital\b/.test(aspects) && !/blu ?ray|\bdis[ck]\b/.test(aspects) && !titleDisc) ||
      (noDrive.test(text) && !(titleDisc && saysDisc.test(text.replace(/no dis[ck] drive/g, ""))));
    if (digital) {
      const slim = /slim/i.test(cand.model) || /\bslim\b/.test(text);
      const m = cat.models.find((x: Any) => x.name === (slim ? "PS5 Slim Digital" : "PS5 Digital (original)"));
      if (m) cand = { ...cand, model: m.name, reworded: "listing says it's the DIGITAL version (priced as Digital)" };
    }
  }
  // sold without a controller: only worth it if it still works after buying one
  const noPad = !["quest3", "steamdeck", "switch2"].includes(cat.id) && new RegExp(`${NOPAD}|${L.NOPAD_LIST}`).test(text) && !PAD_YES.test(title);
  if (noPad && cat.needs_controller) return { cand, reject: "sold without a controller", noPad };
  if (noPad) {
    const m = cat.models.find((x: Any) => x.name === cand.model);
    if (m && cand.all_in + PAD_COST > L.catTarget(C, cat, m)) return { cand, reject: "no controller, and no profit left after buying one", noPad };
  }
  return { cand, reject: null, noPad };
}
export const PAD_COST = 40;

// ---------- collection-only deals: how far from Sheffield? ----------
const NEAR = new Set(["S", "DN", "WF", "HD", "LS", "BD", "HX", "DE", "NG", "SK", "OL", "M"]);    // roughly within an hour's drive
export function distance(location: string | null | undefined): "near" | "far" | null {
  const pc = (location ?? "").split("·").pop()?.trim() ?? "";
  const area = pc.match(/^([A-Z]{1,2})\d/)?.[1];
  return area ? (NEAR.has(area) ? "near" : "far") : null;
}
