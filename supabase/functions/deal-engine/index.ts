// Deal Engine: one hub, many sources. Sources turn "something new" into Deal rows; the engine does the rest:
//   keyword gate (free) -> Gemini read -> maths gate (free) -> price (PRICE BOOK first, else eBay) -> profit -> Discord.
// Every deal gets a row in public.shop_deals with its stage + reason, so anything can be debugged with SQL.
//
// Modes (query string ?mode=...):
//   run (default, pg_cron every 30 s)   normal work, writes rows, posts cards
//   health                               checks feed, Gemini, eBay token, Discord webhook, DB, today's usage, price book
//   models                               lists the AI models this key can use and tries a tiny prompt on each candidate
//   dry                                  whole pipeline on the live feed: no posts, no DB writes, returns a report
//   test  (POST {title, price, merchant, description, nobook?})  one deal through every stage, returns the trace
//   unpost &msg=<discord message id>     deletes one of our cards and marks its row
//   add &post=1 to health/test to also post a card to Discord.
//
// v7 (25 Nov 2026): speed. No AI batching wait, runs every 30 s with a lock, exhausted AI models skipped for the day.
// v11 (9 Dec 2026): PRICE BOOK (table public.price_book). Each product's eBay resale is researched once and saved.
//   The same product next time = instant, no eBay call, no daily cap. Entries go stale after bookFreshDays (hot ones
//   after bookHotDays); stale ones are re-checked with spare eBay calls after each run (bookRefreshPerDay).
//   If eBay calls run out, a stale book price is used rather than no price.
// v12 (9 Dec 2026): the book also matches the SAME product worded differently (price_book.mkey: the eBay search words
//   minus filler words and colours, sorted; storage, model letters and variant names are kept). mkeyOf() below must
//   match the SQL function public.price_book_mkey exactly. Source now kept in GitHub (supabase/functions/deal-engine).
//
// Secrets (Edge Function secrets): GEMINI_API_KEY, SHOP_DEALS_WEBHOOK_URL. SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are built in.

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GEMINI_KEY = () => Deno.env.get("GEMINI_API_KEY") ?? "";
const WEBHOOK = () => Deno.env.get("SHOP_DEALS_WEBHOOK_URL") ?? "";

const CFG = {
  aiModels: ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemma-4-26b-a4b-it", "gemma-4-31b-it"],
  aiBatchMin: 1,
  aiMaxWaitMin: 0,
  aiBatchMax: 25,
  gemmaTimeoutMs: 20000,
  lockSec: 100,
  mathsGate: 0.8,
  minPrice: 25,
  ebayPerRun: 8,
  ebayPerDay: 120,
  ebayDayStop: 4800,
  minListings: 5,
  resalePct: 0.15,
  flipProfit: 40,
  flipRoi: 0.2,
  watchProfit: 15,
  pack: 1,
  post: { small: 4, medium: 7, large: 12, xl: 25 } as Record<string, number>,
  recapHourUK: 21,
  // price book
  useBook: true,
  bookFreshDays: 7,           // a saved price is trusted for this long
  bookHotDays: 3,             // ...or this long for products that keep coming up
  bookHotHits: 5,
  bookRefreshPerRun: 1,       // stale entries re-checked after each run, using spare eBay calls only
  bookRefreshPerDay: 60,
  bookRefreshWindowDays: 30,  // only refresh products seen/checked in the last 30 days
};

// ---------------- helpers ----------------
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbH, ...(init.headers ?? {}) } });
  if (!r.ok) throw new Error(`db ${path.split("?")[0]} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const getState = async (key: string) => (await sb(`bot_state?select=value&key=eq.${key}`))?.[0]?.value ?? null;
const setState = (key: string, value: string) =>
  sb("bot_state", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key, value }) });
const usageDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const ukHour = () => Number(new Date().toLocaleString("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }));
const ukDate = () => new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const money = (n: number) => `£${Math.round(n).toLocaleString("en-GB")}`;
const norm = (s: string) => s.toLowerCase().replace(/[‐-–—]/g, "-").replace(/\s+/g, " ");
const strip = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, " ").trim();
const USAGE: Record<string, number> = {};
const LIMITED: Record<string, number> = {};
const AI_ERR: string[] = [];
const bump = (name: string, n = 1) => (USAGE[name] = (USAGE[name] ?? 0) + n);

let EXHAUSTED = new Set<string>();
let EXHAUSTED_DIRTY = false;
async function loadExhausted() {
  try {
    const s = JSON.parse((await getState("ai_exhausted")) ?? "{}");
    EXHAUSTED = new Set(s.day === usageDay() ? (s.models ?? []) : []);
  } catch { EXHAUSTED = new Set(); }
}
async function saveExhausted() {
  if (!EXHAUSTED_DIRTY) return;
  try {
    const s = JSON.parse((await getState("ai_exhausted")) ?? "{}");
    if (s.day === usageDay()) for (const m of s.models ?? []) EXHAUSTED.add(m);
  } catch { /* */ }
  await setState("ai_exhausted", JSON.stringify({ day: usageDay(), models: [...EXHAUSTED] }));
}

type Deal = {
  id: string; source: string; title: string; link: string; merchant: string; price: number | null;
  category: string; posted_at: string | null; desc: string; glitchWords: boolean;
};
type Read = {
  keep: boolean; why: string; product: string; condition: string; price: number; delivery: number;
  catches: string[]; ebay_query: string; must: string[]; not: string[]; rrp: number; size: string; glitch: boolean;
};

// ---------------- sources (plug-ins) ----------------
async function readHotUKDeals(): Promise<Deal[]> {
  const r = await fetch(`https://www.hotukdeals.com/rss/new?_=${Math.floor(Date.now() / 15000)}`, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; deal-reader/1.0)", "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`hotukdeals feed HTTP ${r.status}`);
  const xml = await r.text();
  const cdata = (s: string | undefined) => (s ?? "").replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  return items.map((it) => {
    const tag = (t: string) => cdata(it.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`))?.[1]);
    const merch = it.match(/<pepper:merchant\s+name="([^"]*)"(?:\s+price="([^"]*)")?/);
    const title = tag("title");
    const desc = strip(tag("description")).slice(0, 700);
    const link = tag("link") || tag("guid");
    const priceText = merch?.[2] ?? title.match(/£\s?[\d,]+(?:\.\d\d)?/)?.[0] ?? "";
    const p = priceText.match(/[\d,]+(?:\.\d+)?/)?.[0];
    const price = /free/i.test(priceText) ? 0 : p ? Number(p.replace(/,/g, "")) : null;
    const pub = tag("pubDate");
    return {
      id: `hukd:${link.match(/-(\d+)$/)?.[1] ?? link}`, source: "hukd", title, link,
      merchant: merch?.[1] ?? "", price, category: tag("category"),
      posted_at: pub ? new Date(pub).toISOString() : null, desc,
      glitchWords: GLITCH.test(norm(`${title} ${desc}`)),
    };
  });
}
const SOURCES: Record<string, () => Promise<Deal[]>> = { hukd: readHotUKDeals };

// ---------------- stage 1: free keyword gate ----------------
const GLITCH = /price (error|glitch|mistake)|pricing (error|glitch|mistake)|\bglitch\b|mispriced|\berror\b.*\bprice\b|\b9\d% off\b/;
const TECH = new RegExp([
  "phone", "smartphone", "xiaomi", "poco", "redmi", "galaxy", "samsung", "pixel", "oneplus", "nothing phone", "motorola", "honor", "oppo", "vivo", "iphone",
  "earbuds", "airpods", "headphones", "headset", "wh-?1000", "wf-?1000", "bose", "sennheiser", "jbl", "beats", "soundbar", "speaker",
  "ps5", "playstation", "xbox", "nintendo", "switch 2", "switch oled", "steam deck", "rog ally", "legion go", "quest", "vr\\b",
  "rtx", "radeon", "\\brx ?\\d{4}", "graphics card", "gpu", "ryzen", "\\bintel core", "ssd", "nvme", "\\bram\\b", "ddr5",
  "monitor", "laptop", "macbook", "chromebook", "ipad", "tablet", "kindle", "smartwatch", "watch \\d", "garmin", "fitbit", "apple watch",
  "controller", "dualsense", "keyboard", "\\bmouse\\b", "cooler", "\\baio\\b", "\\bcpu\\b", "motherboard", "\\bpsu\\b", "power supply", "\\bwatts?\\b.*\\b(gold|platinum)\\b",
  "dyson", "gopro", "dji", "drone", "camera", "lens", "projector", "\\btv\\b", "oled", "router", "mesh", "nas\\b", "e-?reader",
].join("|"));
const JUNK = new RegExp([
  "\\bcontract\\b", "sim only", "sim-only", "\\bsim\\b.*\\bdata\\b", "trade.?in", "broadband", "\\bfibre\\b", "airtime", "\\bper month\\b", "/month", "/mo\\b",
  "^(phone |silicone |leather )?case\\b", "screen protector", "tempered glass",
  "subscription", "game pass", "ps plus", "gift card", "voucher", "\\bcode\\b.*\\bdigital\\b", "\\bdlc\\b", "\\bebook\\b", "\\bapp\\b",
].join("|"));
const TECH_CATS = /electronics|gaming/i;

function gate(d: Deal): string | null {
  const t = norm(`${d.title}`);
  if (d.glitchWords) return null;
  if (!TECH_CATS.test(d.category) && !TECH.test(t)) return "not tech";
  if (!TECH.test(t)) return "no tech product word";
  if (JUNK.test(t)) return `junk word: ${t.match(JUNK)?.[0]}`;
  if (d.price !== null && d.price < CFG.minPrice) return `under £${CFG.minPrice}`;
  return null;
}

// ---------------- stage 2: Gemini read ----------------
const READ_PROMPT = `You help a UK reseller who buys NEW tech from shops and resells it on eBay UK for profit.
For each deal below, read the title, price, shop and text, and return one JSON object per deal.

keep = true for a physical tech product that is sold outright: phones, earbuds/headphones, consoles, handhelds, VR headsets, game controllers (DualSense, Xbox, Pro controllers), PC parts (graphics cards, CPUs, motherboards, RAM, SSDs, power supplies, CPU coolers), laptops, tablets, monitors, gaming keyboards and mice, smartwatches, cameras, drones, Dyson and similar branded tech.
keep = false for: video games, software, subscriptions, digital codes, cheap accessories (cases, cables, chargers, straps, mounts, tripods, stands, enclosures), phone contracts or SIM deals, anything needing a trade-in to get the price, food, clothes, furniture, toys, tools, books, general store-wide sales without one specific product.

Fields:
- "i": the deal number given
- "keep": true/false; "why": max 8 words
- "product": exact brand + model + storage/colour if stated (e.g. "Xiaomi Poco F7 Pro 12GB/512GB")
- "condition": "new", "refurb" or "used"
- "price": the real price in £ after any stated code/voucher (number). If several prices, the one for that exact product.
- "delivery": delivery cost in £ (0 if free or not stated)
- "catches": short list, only if true: "needs code", "in-store only", "membership needed", "limited stock", "ships from China", "China ROM", "pre-order", "cashback claim", "marketplace seller"
- "ebay_query": 2-6 words to find this exact model on eBay UK (brand + model + key spec, no colour)
- "must": 1-3 short lowercase tokens that a correct eBay title must contain. Use the distinctive model name/number people actually write in eBay titles (e.g. ["xm5"], ["poco","f7","pro"], ["rtx","5070"]), never generic words like sizes, "4k", "wireless" or long manufacturer part codes
- "not": up to 4 lowercase tokens meaning a DIFFERENT model (e.g. ["xm4","xm6"] or ["lite","ultra"])
- "rrp": your best guess of its normal UK shop price in £ (number)
- "size": parcel size "small" (phone, earbuds, watch, SSD), "medium" (headphones, handheld, tablet, camera), "large" (console, laptop, GPU), "xl" (monitor, TV)
- "glitch": true if the price looks like a pricing mistake (well under half the normal price)

Reply with JSON only: {"deals": [ ... ]}

DEALS
`;

async function gemini(prompt: string, maxTokens = 4000): Promise<{ text: string; model: string } | null> {
  const key = GEMINI_KEY();
  if (!key) return null;
  const busy = new Set<string>();
  for (let pass = 0; pass < 2; pass++) {
   if (pass === 1) { if (!busy.size) break; await new Promise((res) => setTimeout(res, 1500)); }
   for (const model of CFG.aiModels) {
    if (EXHAUSTED.has(model)) continue;
    if (pass === 1 && !busy.has(model)) continue;
    const gemma = model.startsWith("gemma");
    const body = { contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0, maxOutputTokens: maxTokens, ...(gemma ? {} : { responseMimeType: "application/json" }) } };
    let r: Response;
    try {
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST", headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(gemma ? CFG.gemmaTimeoutMs : 25000),
      });
    } catch { AI_ERR.push(`${model} timeout/network`); busy.add(model); continue; }
    if (r.status === 429) LIMITED[model] = (LIMITED[model] ?? 0) + 1;
    else if (r.ok) bump(model);
    if (!r.ok) {
      const t = (await r.text()).slice(0, 600);
      if (r.status === 429 && /PerDay|per day|daily/i.test(t)) { EXHAUSTED.add(model); EXHAUSTED_DIRTY = true; }
      if (r.status === 503 || r.status === 500) busy.add(model);
      AI_ERR.push(`${model} HTTP ${r.status}: ${t.slice(0, 200)}`);
      continue;
    }
    try {
      const j = await r.json();
      const parts = j.candidates[0].content.parts as { text?: string; thought?: boolean }[];
      return { text: parts.filter((p) => !p.thought).map((p) => p.text ?? "").join(""), model };
    } catch (e) { AI_ERR.push(`${model} empty answer: ${(e as Error).message}`); continue; }
   }
  }
  return null;
}

async function aiRead(deals: Deal[]): Promise<{ reads: Map<string, Read>; model: string } | null> {
  const lines = deals.map((d, i) =>
    `#${i} | ${d.title} | price shown: ${d.price ?? "?"} | shop: ${d.merchant || "?"} | ${d.desc.slice(0, 450)}`).join("\n");
  const res = await gemini(READ_PROMPT + lines, 9000);
  if (!res) return null;
  let arr: Partial<Read & { i: unknown }>[];
  try {
    const t = res.text.replace(/```(json)?/g, "");
    const start = Math.min(...[t.indexOf("{"), t.indexOf("[")].filter((x) => x >= 0));
    const j = JSON.parse(t.slice(start, Math.max(t.lastIndexOf("}"), t.lastIndexOf("]")) + 1));
    arr = Array.isArray(j) ? j : (j.deals ?? j.results ?? []);
  } catch {
    AI_ERR.push(`parse failed (${res.model}): ${res.text.slice(0, 300)}`);
    return null;
  }
  const out = new Map<string, Read>();
  for (const [k, x] of arr.entries()) {
    const n = parseInt(String(x.i ?? "").replace(/\D/g, ""), 10);
    const d = deals[Number.isFinite(n) ? n : k];
    if (!d) continue;
    out.set(d.id, {
      keep: !!x.keep, why: String(x.why ?? ""), product: String(x.product ?? d.title),
      condition: ["new", "refurb", "used"].includes(String(x.condition)) ? String(x.condition) : "new",
      price: Number(x.price ?? d.price ?? 0), delivery: Number(x.delivery ?? 0),
      catches: Array.isArray(x.catches) ? x.catches.map(String).slice(0, 6) : [],
      ebay_query: String(x.ebay_query ?? ""), must: (Array.isArray(x.must) ? x.must : []).map((s) => norm(String(s))).filter(Boolean),
      not: (Array.isArray(x.not) ? x.not : []).map((s) => norm(String(s))).filter(Boolean),
      rrp: Number(x.rrp ?? 0), size: String(x.size ?? "medium"), glitch: !!x.glitch,
    });
  }
  return { reads: out, model: res.model };
}

// ---------------- stage 3: maths gate ----------------
function mathsGate(d: Deal, a: Read): string | null {
  if (!a.keep) return `AI: ${a.why || "not wanted"}`;
  if (!a.ebay_query) return "AI gave no search";
  if (a.glitch || d.glitchWords) return null;
  if (!(a.rrp > 0) || !(a.price > 0)) return "no price";
  if (a.price > a.rrp * CFG.mathsGate) return `only ${Math.round((1 - a.price / a.rrp) * 100)}% under normal (${money(a.rrp)})`;
  return null;
}

// ---------------- stage 4: eBay price check ----------------
async function ebayToken(): Promise<string | null> {
  const v = await getState("ebay_app_token");
  if (!v) return null;
  try {
    const s = JSON.parse(v);
    return new Date(s.exp).getTime() > Date.now() + 2 * 60_000 ? s.t : null;
  } catch { return null; }
}
async function ebayCallsToday(): Promise<number> {
  const rows = await sb(`api_usage?select=calls&name=eq.ebay&day=eq.${usageDay()}`);
  return rows?.[0]?.calls ?? 0;
}
const JUNK_LISTING = /\b(case|cover|box only|empty box|faulty|spares|parts|repair|broken|cracked|replacement|screen protector|cable|charger|read desc|untested|for parts|dummy|manual only)\b/;

type Check = { resale: number; n: number; low: number; median: number; query: string; sold_url: string; capped?: boolean; from_book?: string };
const soldUrl = (query: string, condition: string) =>
  `https://www.ebay.co.uk/sch/i.html?_nkw=${encodeURIComponent(query)}&LH_Sold=1&LH_Complete=1&LH_PrefLoc=1${condition === "new" ? "&LH_ItemCondition=1000" : "&LH_ItemCondition=3000"}`;
async function ebayCheck(token: string, a: Read): Promise<Check> {
  const cond = a.condition === "new" ? "conditionIds:{1000|1500}" : "conditionIds:{2000|2010|2020|2030|2500|3000}";
  const lo = Math.max(5, Math.round(a.rrp * 0.35)), hi = Math.round(Math.max(a.rrp, a.price) * 2.2);
  const filter = ["buyingOptions:{FIXED_PRICE}", cond, "itemLocationCountry:GB", `price:[${lo}..${hi}]`, "priceCurrency:GBP"].join(",");
  const url = `https://api.ebay.com/buy/browse/v1/item_summary/search?q=${encodeURIComponent(a.ebay_query)}&filter=${encodeURIComponent(filter)}&limit=100`;
  bump("ebay");
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`eBay HTTP ${r.status}`);
  const items = (await r.json()).itemSummaries ?? [];
  const prices: number[] = [];
  for (const it of items) {
    const t = norm(String(it.title ?? ""));
    if (a.must.length && !a.must.every((m) => t.includes(m))) continue;
    if (a.not.some((m) => m && t.includes(m))) continue;
    if (JUNK_LISTING.test(t)) continue;
    const p = Number(it.price?.value ?? 0) + Number(it.shippingOptions?.[0]?.shippingCost?.value ?? 0);
    if (p > 0) prices.push(p);
  }
  prices.sort((x, y) => x - y);
  const q = (f: number) => prices.length ? prices[Math.min(prices.length - 1, Math.floor(f * (prices.length - 1)))] : 0;
  return {
    resale: q(CFG.resalePct), n: prices.length, low: prices[0] ?? 0, median: q(0.5), query: a.ebay_query,
    sold_url: soldUrl(a.ebay_query, a.condition),
  };
}

// ---------------- price book ----------------
// key = new|used + the sorted words of the eBay search (exact wording).
// mkey = new|used + the sorted words minus filler words and colours (same product, different wording). Must match SQL price_book_mkey.
type BookRow = { key: string; mkey: string | null; query: string; condition: string; product: string | null; must: string[]; not: string[]; rrp: number | null;
  resale: number; median: number; low: number; n: number; source: string; checked_at: string; hits: number };
const BOOK_STOP = new Set(["the", "and", "with", "for", "uk"]);
function bookKey(a: { condition: string; ebay_query: string }): string {
  const toks = [...new Set(norm(a.ebay_query).replace(/-/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((t) => t && !BOOK_STOP.has(t)))].sort();
  return `${a.condition === "new" ? "new" : "used"}|${toks.join(" ")}`;
}
const FILLER = new Set(["the", "and", "with", "for", "uk", "new", "sealed", "boxed", "bluetooth", "noise", "cancelling", "canceling", "anc",
  "headphones", "headphone", "smartphone", "phone", "mobile", "unlocked", "5g", "console", "cordless", "vacuum", "cleaner", "version", "model",
  "black", "white", "silver", "grey", "gray", "blue", "red", "green", "pink", "purple", "gold", "sandstone", "midnight", "graphite", "beige", "cream", "navy", "orange", "yellow"]);
function mkeyOf(a: { condition: string; ebay_query: string }): string | null {
  const toks = [...new Set(a.ebay_query.toLowerCase().replace(/-/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((t) => t && !FILLER.has(t)))].sort();
  return toks.length ? `${a.condition === "new" ? "new" : "used"}|${toks.join(" ")}` : null;
}
const ageDays = (iso: string) => (Date.now() - new Date(iso).getTime()) / 86400000;
const isFresh = (r: BookRow) => ageDays(r.checked_at) < (r.hits >= CFG.bookHotHits ? CFG.bookHotDays : CFG.bookFreshDays);
type Book = { byKey: Map<string, BookRow>; byM: Map<string, BookRow> };
async function loadBook(reads: Read[]): Promise<Book> {
  const byKey = new Map<string, BookRow>(), byM = new Map<string, BookRow>();
  const keys = [...new Set(reads.map(bookKey))], mkeys = [...new Set(reads.map(mkeyOf).filter((x): x is string => !!x))];
  if (!CFG.useBook || !keys.length) return { byKey, byM };
  const q = (xs: string[]) => xs.map((k) => `"${k.replace(/"/g, "")}"`).join(",");
  const filter = mkeys.length ? `or=${encodeURIComponent(`(key.in.(${q(keys)}),mkey.in.(${q(mkeys)}))`)}` : `key=in.(${encodeURIComponent(q(keys))})`;
  for (const r of (await sb(`price_book?select=*&${filter}`)) ?? []) {
    byKey.set(r.key, r);
    // several wordings of one product: use the most recently checked one
    if (r.mkey) { const o = byM.get(r.mkey); if (!o || o.checked_at < r.checked_at) byM.set(r.mkey, r); }
  }
  return { byKey, byM };
}
function pick(a: Read, book: Book): BookRow | undefined {
  const exact = book.byKey.get(bookKey(a));
  const m = mkeyOf(a);
  const same = m ? book.byM.get(m) : undefined;
  if (exact && isFresh(exact)) return exact;
  if (same && isFresh(same)) return same;
  return exact ?? same;
}
function fromBook(r: BookRow): Check {
  const d = Math.floor(ageDays(r.checked_at));
  return { resale: Number(r.resale), n: r.n, low: Number(r.low), median: Number(r.median), query: r.query,
    sold_url: soldUrl(r.query, r.condition), from_book: d < 1 ? "today" : `${d}d ago` };
}
async function saveBook(a: Read, c: Check, source = "ebay_browse") {
  await sb("price_book?on_conflict=key", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({
    key: bookKey(a), query: a.ebay_query, condition: a.condition === "new" ? "new" : "used", product: a.product, must: a.must, not: a.not,
    rrp: a.rrp || null, resale: c.resale, median: c.median, low: c.low, n: c.n, source, checked_at: new Date().toISOString() }) });
}

// ---------------- stage 5: profit + lane ----------------
function profitOf(a: Read, c: Check) {
  const cost = a.price + a.delivery;
  const post = CFG.post[a.size] ?? 7;
  const privateP = c.resale - post - CFG.pack - cost;
  const businessP = c.resale * 0.872 - 0.3 - post - CFG.pack - cost;
  return { cost, post, privateP: Math.round(privateP), businessP: Math.round(businessP) };
}
function laneOf(a: Read, d: Deal, c: Check, p: ReturnType<typeof profitOf>): { lane: string | null; why: string } {
  const thin = c.n < CFG.minListings;
  const big = p.privateP >= CFG.flipProfit && p.privateP >= p.cost * CFG.flipRoi;
  if (c.n === 0) return { lane: null, why: "no matching eBay listings" };
  if ((a.glitch || d.glitchWords) && p.privateP >= CFG.flipProfit && c.n >= 3) return { lane: "error", why: "suspected price error" };
  if (thin) return { lane: null, why: `thin market (${c.n} listings): price not trustworthy` };
  if (big) return { lane: "flip", why: "profit clears the bar" };
  if (p.privateP >= CFG.watchProfit) return { lane: "watch", why: "small profit" };
  return { lane: null, why: `profit ${money(p.privateP)}` };
}

// ---------------- Discord ----------------
function ago(iso: string | null): string {
  if (!iso) return "";
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 1 ? "posted on HUKD <1 min ago" : `posted on HUKD ${m} min ago`;
}
function card(d: Deal, a: Read, c: Check, p: ReturnType<typeof profitOf>, lane: string, test = false) {
  const head = lane === "flip" ? "🔥 SHOP FLIP" : lane === "error" ? "🎟️ PRICE ERROR?" : "🧾 Small one";
  const color = lane === "flip" ? 0xE74C3C : lane === "error" ? 0x9B59B6 : 0x95A5A6;
  const fields = [
    { name: "Buy", value: `${money(p.cost)} at ${d.merchant || "shop"}${a.condition !== "new" ? ` (${a.condition})` : ""}`, inline: true },
    { name: "eBay quick-sale", value: `${money(c.resale)} (near the cheapest of ${c.n} UK listings, lowest ${money(c.low)})${c.capped ? " · capped near shop price" : ""}${c.from_book ? ` · 📒 price book, checked ${c.from_book}` : ""}`, inline: true },
    { name: "Profit", value: `**${money(p.privateP)}** private · ${money(p.businessP)} as business\n(after ~${money(p.post)} postage)`, inline: true },
  ];
  if (a.catches.length) fields.push({ name: "Catches", value: a.catches.map((x) => x.toUpperCase()).join(" · "), inline: false });
  fields.push({ name: "Check before buying", value: `[eBay sold prices](${c.sold_url}) · [deal page](${d.link})${lane === "error" ? "\nPrice errors are often cancelled: buy only what you're happy to have refunded." : ""}`, inline: false });
  const ping = (lane === "flip" || lane === "error") && !test;
  return {
    content: ping ? `@everyone ${head}: ${a.product} · ${money(p.privateP)} profit` : (test ? "🧪 Test card (not a real alert)" : undefined),
    allowed_mentions: { parse: ping ? ["everyone"] : [] },
    flags: ping ? 0 : 4096,
    embeds: [{
      title: `${head} · ${a.product}`.slice(0, 250), url: d.link, color, fields,
      footer: { text: `Hot UK Deals${d.posted_at ? ` · ${ago(d.posted_at)}` : ""} · read by AI, priced on ${c.from_book ? "saved" : "live"} eBay listings${test ? " · TEST" : ""}` },
      timestamp: new Date().toISOString(),
    }],
  };
}
async function postDiscord(payload: unknown): Promise<string | null> {
  const url = WEBHOOK();
  if (!url) return null;
  let r = await fetch(`${url}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  if (r.status === 429) {
    const wait = Number((await r.json().catch(() => ({}))).retry_after ?? 2);
    await new Promise((res) => setTimeout(res, (wait + 0.5) * 1000));
    r = await fetch(`${url}?wait=true`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  }
  if (!r.ok) throw new Error(`Discord HTTP ${r.status}`);
  return (await r.json().catch(() => ({}))).id ?? null;
}

// ---------------- the pipeline ----------------
type Trace = { id: string; title: string; price: number | null; stage: string; reason: string; ai?: Read; check?: Check; profit?: unknown; lane?: string | null };

// get a price for one deal: fresh book entry -> live eBay (saved to the book) -> stale book entry -> nothing (waits)
type Priced = { c: Check; src: "book" | "ebay" | "stale_book"; key?: string } | null;
async function getPrice(a: Read, book: Book, token: string | null, canCall: boolean, save: boolean, nobook = false): Promise<Priced> {
  const row = nobook ? undefined : pick(a, book);
  if (CFG.useBook && row && isFresh(row)) return { c: fromBook(row), src: "book", key: row.key };
  if (token && canCall) {
    const c = await ebayCheck(token, a);
    if (save && CFG.useBook) await saveBook(a, c).catch(() => {});
    return { c, src: "ebay" };
  }
  if (CFG.useBook && row) return { c: fromBook(row), src: "stale_book", key: row.key };
  return null;
}

async function routeAndPost(d: Deal, a: Read, c0: Check, opts: { post: boolean; test: boolean }): Promise<Trace> {
  const c = { ...c0 };
  // new items: eBay buyers won't pay much over the shop price, so asking prices above ~RRP+15% are not trusted
  if (a.condition === "new" && a.rrp > 0 && c.resale > a.rrp * 1.15) { c.resale = Math.round(a.rrp * 1.15); c.capped = true; }
  const p = profitOf(a, c);
  const { lane, why } = laneOf(a, d, c, p);
  const t: Trace = { id: d.id, title: d.title, price: d.price, stage: lane ? "posted" : "ebay_out", reason: why, ai: a, check: c, profit: p, lane };
  if (lane && opts.post) {
    const msg = await postDiscord(card(d, a, c, p, lane, opts.test));
    (t as Trace & { msg_id?: string | null }).msg_id = msg;
  } else if (lane) t.stage = "would_post";
  return t;
}

const secsSince = (iso: string | null) => iso ? Math.round((Date.now() - new Date(iso).getTime()) / 1000) : null;

async function run(mode: "run" | "dry", log: string[]): Promise<Trace[]> {
  const write = mode === "run";
  const traces: Trace[] = [];
  let fresh: Deal[] = [];
  for (const [name, read] of Object.entries(SOURCES)) {
    try { fresh = fresh.concat(await read()); log.push(`${name}: ${fresh.length} items`); }
    catch (e) { log.push(`❌ ${name}: ${(e as Error).message}`); await noteFailure(name, (e as Error).message, write); }
  }
  let seen = new Set<string>();
  if (write && fresh.length) {
    const ids = fresh.map((d) => `"${d.id.replace(/"/g, "")}"`).join(",");
    seen = new Set((await sb(`shop_deals?select=id&id=in.(${encodeURIComponent(ids)})`) ?? []).map((r: { id: string }) => r.id));
  }
  const newDeals = fresh.filter((d) => !seen.has(d.id));
  const passed: Deal[] = [];
  const rows: Record<string, unknown>[] = [];
  for (const d of newDeals) {
    const why = gate(d);
    const base = { id: d.id, source: d.source, title: d.title, link: d.link, merchant: d.merchant, price: d.price, category: d.category, posted_at: d.posted_at };
    if (why) { rows.push({ ...base, stage: "gate_out", reason: why, ai: null }); traces.push({ id: d.id, title: d.title, price: d.price, stage: "gate_out", reason: why }); }
    else { passed.push(d); rows.push({ ...base, stage: "pending_ai", reason: d.glitchWords ? "price-error words" : null, ai: { deal: d } }); }
  }
  if (write && rows.length) await sb("shop_deals?on_conflict=id", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify(rows) });

  let pending: Deal[] = passed;
  if (write) {
    const rowsP = await sb(`shop_deals?select=ai,first_seen&stage=eq.pending_ai&order=first_seen.asc&limit=${CFG.aiBatchMax * 2}`) ?? [];
    const stale = rowsP.filter((r: { first_seen: string }) => Date.now() - new Date(r.first_seen).getTime() > 90 * 60000);
    for (const r of stale) await sb(`shop_deals?id=eq.${encodeURIComponent(r.ai.deal.id)}`, { method: "PATCH", body: JSON.stringify({ stage: "error", reason: "AI never answered", updated_at: new Date().toISOString() }) });
    const staleIds = new Set(stale.map((r: { ai: { deal: Deal } }) => r.ai.deal.id));
    pending = rowsP.filter((r: { ai: { deal: Deal } }) => !staleIds.has(r.ai.deal.id)).map((r: { ai: { deal: Deal } }) => r.ai.deal);
    const oldest = rowsP[0] ? (Date.now() - new Date(rowsP[0].first_seen).getTime()) / 60000 : 0;
    const urgent = pending.some((d) => d.glitchWords);
    if (pending.length < CFG.aiBatchMin && oldest < CFG.aiMaxWaitMin && !urgent) {
      log.push(`⏳ ${pending.length} waiting for the AI batch`);
      pending = [];
    }
  }
  pending.sort((x, y) => Number(y.glitchWords) - Number(x.glitchWords));
  pending = pending.slice(0, CFG.aiBatchMax);
  const toPrice: { d: Deal; a: Read }[] = [];
  const timing: Record<string, Record<string, unknown>> = {};
  if (pending.length) {
    for (const d of pending) timing[d.id] = { seen_s: secsSince(d.posted_at) };
    if (!GEMINI_KEY()) log.push("⚠️ no GEMINI_API_KEY: deals wait");
    const got = GEMINI_KEY() ? await aiRead(pending) : null;
    if (!got) log.push("⚠️ AI read failed: will retry next run");
    else {
      const reads = got.reads;
      log.push(`🤖 AI read ${pending.length} (${got.model}), kept ${[...reads.values()].filter((a) => a.keep).length}`);
      for (const d of pending) {
        const a = reads.get(d.id);
        if (!a) continue;
        timing[d.id] = { ...timing[d.id], ai_s: secsSince(d.posted_at), ai_model: got.model };
        const why = mathsGate(d, a);
        if (why) {
          traces.push({ id: d.id, title: d.title, price: d.price, stage: a.keep ? "maths_out" : "ai_out", reason: why, ai: a });
          if (write) await sb(`shop_deals?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify({ stage: a.keep ? "maths_out" : "ai_out", reason: why, ai: { deal: d, read: a, timing: timing[d.id] }, updated_at: new Date().toISOString() }) });
        } else {
          toPrice.push({ d, a });
          if (write) await sb(`shop_deals?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify({ stage: "wait_ebay", reason: null, ai: { deal: d, read: a, timing: timing[d.id] }, updated_at: new Date().toISOString() }) });
        }
      }
    }
  }
  if (write) {
    const waiting = await sb(`shop_deals?select=ai&stage=eq.wait_ebay&order=first_seen.asc&limit=20`) ?? [];
    const have = new Set(toPrice.map((x) => x.d.id));
    for (const w of waiting) if (w.ai?.read && !have.has(w.ai.deal.id)) toPrice.push({ d: w.ai.deal, a: w.ai.read });
  }
  let token: string | null = null;
  let budget = 0;
  if (toPrice.length || write) {
    token = await ebayToken();
    const today = write ? await ebayCallsToday() : 0;
    const mine = write ? Number(JSON.parse((await getState("engine_ebay_today")) ?? "{}")[usageDay()] ?? 0) : 0;
    budget = Math.min(CFG.ebayPerRun, CFG.ebayPerDay - mine, CFG.ebayDayStop - today);
    if (toPrice.length && !token) log.push("⚠️ eBay token not fresh: only price-book prices this run");
    if (toPrice.length && budget <= 0) log.push(`⚠️ eBay budget used (engine ${mine}/${CFG.ebayPerDay}, account ${today}): only price-book prices`);
  }
  if (toPrice.length) {
    const book = await loadBook(toPrice.map((x) => x.a)).catch((e) => { log.push(`book: ${e.message}`); return { byKey: new Map(), byM: new Map() } as Book; });
    const hits: string[] = [];
    toPrice.sort((x, y) => Number(y.a.glitch) - Number(x.a.glitch) || (x.a.price / (x.a.rrp || 1)) - (y.a.price / (y.a.rrp || 1)));
    for (const { d, a } of toPrice) {
      try {
        const got = await getPrice(a, book, token, budget > 0, write);
        if (!got) continue;                                  // no book price and no eBay call left: stays wait_ebay
        if (got.src === "ebay") budget--; else hits.push(got.key ?? bookKey(a));
        const t = await routeAndPost(d, a, got.c, { post: write, test: false });
        traces.push(t);
        const tm = { ...(timing[d.id] ?? {}), done_s: secsSince(d.posted_at), price_src: got.src };
        if (t.lane) log.push(`📣 ${t.lane}: ${d.title.slice(0, 50)} · ${tm.done_s}s after the HUKD post (${got.src})`);
        if (write) await sb(`shop_deals?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify({
          stage: t.stage, reason: t.reason, resale: t.check?.resale, ebay_n: t.check?.n,
          profit: (t.profit as { privateP: number })?.privateP, lane: t.lane,
          msg_id: (t as Trace & { msg_id?: string }).msg_id ?? null, ai: { deal: d, read: a, check: t.check, timing: tm }, updated_at: new Date().toISOString() }) });
      } catch (e) {
        log.push(`❌ ${d.title.slice(0, 40)}: ${(e as Error).message}`);
        if (write) await sb(`shop_deals?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify({ stage: "error", reason: (e as Error).message.slice(0, 200), updated_at: new Date().toISOString() }) });
      }
    }
    const nb = hits.length, ne = toPrice.length - nb;
    log.push(`📒 price book: ${nb} from book, ${ne} live/waiting`);
    if (write && hits.length) await sb("rpc/price_book_hit", { method: "POST", body: JSON.stringify({ p_keys: hits }) }).catch(() => {});
  }
  // timed refresh: re-check stale book entries with spare eBay calls (after posting, so it never slows a deal)
  if (write && CFG.useBook && token && budget > 0) await refreshBook(token, budget, log).catch((e) => log.push(`book refresh: ${e.message}`));
  return traces;
}

async function refreshBook(token: string, budget: number, log: string[]) {
  const st = JSON.parse((await getState("book_refresh_today")) ?? "{}");
  const done = Number(st[usageDay()] ?? 0);
  let n = Math.min(CFG.bookRefreshPerRun, budget, CFG.bookRefreshPerDay - done);
  if (n <= 0) return;
  const oldest = new Date(Date.now() - CFG.bookHotDays * 86400000).toISOString();
  const window = new Date(Date.now() - CFG.bookRefreshWindowDays * 86400000).toISOString();
  const rows: BookRow[] = (await sb(`price_book?select=*&checked_at=lt.${oldest}&or=(last_hit_at.gte.${window},checked_at.gte.${window})&order=hits.desc,checked_at.asc&limit=${n * 5}`)) ?? [];
  let did = 0;
  for (const r of rows.filter((x) => !isFresh(x))) {
    if (n-- <= 0) break;
    const a: Read = { keep: true, why: "", product: r.product ?? r.query, condition: r.condition, price: Number(r.rrp ?? r.median ?? 0), delivery: 0,
      catches: [], ebay_query: r.query, must: r.must ?? [], not: r.not ?? [], rrp: Number(r.rrp ?? r.median ?? 0), size: "medium", glitch: false };
    try {
      const c = await ebayCheck(token, a);
      await saveBook(a, c, "ebay_browse (refresh)");
      did++;
    } catch (e) { log.push(`book refresh ${r.key}: ${(e as Error).message}`); break; }
  }
  if (did) {
    await setState("book_refresh_today", JSON.stringify({ [usageDay()]: done + did }));
    log.push(`📒 refreshed ${did} old price(s)`);
  }
}

// ---------------- run lock ----------------
async function takeLock(): Promise<boolean> {
  const r = await sb("rpc/engine_try_lock", { method: "POST", body: JSON.stringify({ p_secs: CFG.lockSec }) });
  return r === true;
}
async function releaseLock() {
  await sb("rpc/engine_release_lock", { method: "POST", body: "{}" }).catch(() => {});
}

// ---------------- upkeep ----------------
async function saveUsage() {
  const rows = Object.keys({ ...USAGE, ...LIMITED }).map((name) => ({ name, calls: USAGE[name] ?? 0, limited: LIMITED[name] ?? 0 }));
  if (!rows.length) return;
  await sb("rpc/bump_usage", { method: "POST", body: JSON.stringify({ p_day: usageDay(), p_rows: rows }) });
  if (USAGE.ebay) {
    const st = JSON.parse((await getState("engine_ebay_today")) ?? "{}");
    await setState("engine_ebay_today", JSON.stringify({ [usageDay()]: (st[usageDay()] ?? 0) + USAGE.ebay }));
  }
}
async function noteFailure(source: string, msg: string, write: boolean) {
  if (!write) return;
  const key = `engine_fail_${source}`;
  const n = Number((await getState(key)) ?? 0) + 1;
  await setState(key, String(n));
  if (n === 10) await postDiscord({ content: `⚠️ Deal engine: can't read ${source} (10 tries in a row): ${msg}`, flags: 4096 }).catch(() => {});
}
async function clearFailures() {
  for (const s of Object.keys(SOURCES)) {
    if ((await getState(`engine_fail_${s}`)) !== "0") await setState(`engine_fail_${s}`, "0");
  }
}
async function recapIfDue() {
  if (ukHour() < CFG.recapHourUK || (await getState("engine_recap_day")) === ukDate()) return;
  await setState("engine_recap_day", ukDate());
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const rows: { stage: string; lane: string | null }[] = await sb(`shop_deals?select=stage,lane&first_seen=gte.${since}`) ?? [];
  const c = (f: (r: { stage: string; lane: string | null }) => boolean) => rows.filter(f).length;
  const read = rows.length, tech = read - c((r) => r.stage === "gate_out"), kept = c((r) => !["gate_out", "ai_out", "pending_ai"].includes(r.stage));
  const priced = c((r) => ["posted", "ebay_out", "error"].includes(r.stage));
  const flips = c((r) => r.lane === "flip"), errs = c((r) => r.lane === "error"), small = c((r) => r.lane === "watch");
  await postDiscord({ flags: 4096, embeds: [{ title: "📋 Shop deals: last 24 hours", color: 0x5865F2,
    description: `Read **${read}** deals → **${tech}** tech → AI kept **${kept}** → **${priced}** priced\n🔥 ${flips} flips · 🎟️ ${errs} price errors · 🧾 ${small} small ones` }] });
}

// ---------------- health, model list + single-deal test ----------------
async function health(post: boolean) {
  const h: Record<string, unknown> = {};
  try { const d = await readHotUKDeals(); h.hukd = `ok: ${d.length} items, newest ${d[0]?.posted_at}`; } catch (e) { h.hukd = `FAIL ${(e as Error).message}`; }
  if (!GEMINI_KEY()) h.gemini = "FAIL no GEMINI_API_KEY secret";
  else { const g = await gemini('Reply with JSON {"ok": true}', 20); h.gemini = g ? `ok (${g.model})` : "FAIL key rejected or quota used"; }
  h.ai_exhausted_today = [...EXHAUSTED];
  h.ebay_token = (await ebayToken()) ? "ok (fresh, from the GitHub bot)" : "WAIT not fresh right now";
  if (!WEBHOOK()) h.discord = "FAIL no SHOP_DEALS_WEBHOOK_URL secret";
  else {
    const r = await fetch(WEBHOOK());
    const j = await r.json().catch(() => ({}));
    h.discord = r.ok ? `ok: webhook "${j.name}" in channel ${j.channel_id}` : `FAIL HTTP ${r.status}`;
    if (r.ok && post) await postDiscord({ content: "✅ Deal engine health check: everything connected.", flags: 4096 });
  }
  try { h.db = `ok: ${(await sb("shop_deals?select=id&limit=1"))?.length >= 0 ? "table ready" : "?"}`; } catch (e) { h.db = `FAIL ${(e as Error).message}`; }
  try {
    const r = await fetch(`${SB_URL}/rest/v1/price_book?select=key`, { headers: { ...sbH, Prefer: "count=exact", Range: "0-0" } });
    const cut = new Date(Date.now() - CFG.bookFreshDays * 86400000).toISOString();
    const r2 = await fetch(`${SB_URL}/rest/v1/price_book?select=key&checked_at=gte.${cut}`, { headers: { ...sbH, Prefer: "count=exact", Range: "0-0" } });
    h.price_book = `ok: ${r.headers.get("content-range")?.split("/")[1]} products, ${r2.headers.get("content-range")?.split("/")[1]} fresh`;
    h.book_refresh_today = JSON.parse((await getState("book_refresh_today")) ?? "{}")[usageDay()] ?? 0;
  } catch (e) { h.price_book = `FAIL ${(e as Error).message}`; }
  try { h.ebay_calls_today = await ebayCallsToday(); h.engine_ebay_today = JSON.parse((await getState("engine_ebay_today")) ?? "{}")[usageDay()] ?? 0; } catch { /* */ }
  h.last_run = await getState("engine_last_run").catch(() => null);
  return h;
}
async function models() {
  const key = GEMINI_KEY();
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200`, { headers: { "x-goog-api-key": key } });
  const j = await r.json().catch(() => ({}));
  const names: string[] = (j.models ?? []).filter((m: { supportedGenerationMethods?: string[] }) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
    .map((m: { name: string }) => m.name.replace("models/", ""));
  const tries: Record<string, string> = {};
  for (const m of names.filter((n) => /gemma|flash-lite/.test(n)).slice(0, 14)) {
    const gemma = m.startsWith("gemma");
    const t0 = Date.now();
    const rr = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: "POST", headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with JSON {"ok": true} only.' }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 30, ...(gemma ? {} : { responseMimeType: "application/json" }) } }),
      signal: AbortSignal.timeout(30000),
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) } as unknown as Response));
    tries[m] = `${rr.status} ${Date.now() - t0}ms ${rr.ok ? "" : (await rr.text()).slice(0, 120)}`;
  }
  return { all: names, tried: tries };
}
async function testOne(body: Record<string, unknown>, post: boolean) {
  const d: Deal = { id: "test", source: "test", title: String(body.title ?? ""), link: String(body.link ?? "https://www.hotukdeals.com"),
    merchant: String(body.merchant ?? ""), price: body.price != null ? Number(body.price) : null, category: String(body.category ?? "Electronics"),
    posted_at: null, desc: String(body.description ?? ""), glitchWords: false };
  d.glitchWords = GLITCH.test(norm(`${d.title} ${d.desc}`));
  const trace: Record<string, unknown> = { gate: gate(d) ?? "pass" };
  if (trace.gate !== "pass") return trace;
  if (Array.isArray(body.models)) CFG.aiModels = body.models.map(String);
  let a: Read | undefined;
  if (body.read && typeof body.read === "object") a = body.read as Read;     // skip the AI: give the read directly
  else {
    const t0 = Date.now();
    const got = await aiRead([d]);
    a = got?.reads.get(d.id);
    trace.ai_model = got?.model;
    trace.ai_ms = Date.now() - t0;
  }
  trace.ai = a ?? "AI read failed";
  if (!a) return trace;
  trace.maths = mathsGate(d, a) ?? "pass";
  if (trace.maths !== "pass" && !body.force) return trace;
  const token = await ebayToken();
  trace.book_key = bookKey(a);
  trace.book_mkey = mkeyOf(a);
  const t0 = Date.now();
  const book = await loadBook([a]);
  const got = await getPrice(a, book, token, !body.nocall, !body.nosave, !!body.nobook);
  trace.price_src = got?.src ?? "none";
  trace.price_row = got?.key ?? null;
  trace.price_ms = Date.now() - t0;
  if (!got) { trace.ebay = "token not fresh and nothing in the book"; return trace; }
  const t = await routeAndPost(d, a, got.c, { post, test: true });
  return { ...trace, check: t.check, profit: t.profit, lane: t.lane, result: t.reason };
}

// ---------------- entry ----------------
Deno.serve(async (req) => {
  const u = new URL(req.url);
  const mode = u.searchParams.get("mode") ?? "run";
  const post = u.searchParams.get("post") === "1";
  const log: string[] = [];
  const started = Date.now();
  let locked = false;
  try {
    try { Object.assign(CFG, JSON.parse((await getState("engine_config")) ?? "{}")); } catch { log.push("⚠️ engine_config ignored (bad JSON)"); }
    await loadExhausted();
    let out: unknown;
    if (mode === "unpost") {
      const id = u.searchParams.get("msg") ?? "";
      const r = await fetch(`${WEBHOOK()}/messages/${id}`, { method: "DELETE" });
      if (r.ok) await sb(`shop_deals?msg_id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ stage: "ebay_out", lane: null, reason: "card removed (bad price data)", updated_at: new Date().toISOString() }) });
      out = { deleted: r.ok, status: r.status };
    } else if (mode === "health") out = await health(post);
    else if (mode === "models") out = await models();
    else if (mode === "bench") {
      const b = await req.json().catch(() => ({}));
      const t0 = Date.now();
      const rr = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${b.model}:generateContent`, {
        method: "POST", headers: { "x-goog-api-key": GEMINI_KEY(), "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: b.prompt === "READ" ? READ_PROMPT + "#0 | Asrock challenger 360 AIO Digital Cooler | price shown: 27.99 | shop: CCL Computers | price error?" : String(b.prompt) }] }], generationConfig: b.gen ?? {} }),
        signal: AbortSignal.timeout(Number(b.timeout ?? 60000)),
      }).catch((e) => ({ ok: false, status: 0, text: async () => String(e), json: async () => ({}) } as unknown as Response));
      const txt = await rr.text();
      out = { status: rr.status, ms: Date.now() - t0, head: txt.slice(0, 1500) };
    }
    else if (mode === "test") out = await testOne(await req.json().catch(() => ({})), post);
    else if (mode === "dry") {
      const traces = await run("dry", log);
      const by = (s: string) => traces.filter((t) => t.stage === s).length;
      out = { log, summary: { gate_out: by("gate_out"), ai_out: by("ai_out"), maths_out: by("maths_out"), ebay_out: by("ebay_out"), would_post: by("would_post") },
        interesting: traces.filter((t) => t.stage !== "gate_out"), gated: traces.filter((t) => t.stage === "gate_out").map((t) => `${t.title.slice(0, 60)} → ${t.reason}`) };
    } else {
      locked = await takeLock();
      if (!locked) return Response.json({ skipped: "previous run still going" });
      const traces = await run("run", log);
      if (!log.some((l) => l.startsWith("❌ hukd"))) await clearFailures();
      await recapIfDue().catch((e) => log.push(`recap: ${e.message}`));
      out = { log, done: traces.length };
      await setState("engine_last_run", JSON.stringify({ at: new Date().toISOString(), ms: Date.now() - started, log: log.slice(0, 8) }));
    }
    await saveUsage().catch((e) => log.push(`usage: ${e.message}`));
    await saveExhausted().catch(() => {});
    if (AI_ERR.length) await setState("engine_last_ai_error", JSON.stringify({ at: new Date().toISOString(), errors: AI_ERR.slice(0, 5) })).catch(() => {});
    if (mode === "test" && AI_ERR.length) (out as Record<string, unknown>).ai_errors = AI_ERR;
    return Response.json(out);
  } catch (e) {
    await saveUsage().catch(() => {});
    return Response.json({ error: (e as Error).message, log }, { status: 500 });
  } finally {
    if (locked) await releaseLock();
  }
});
