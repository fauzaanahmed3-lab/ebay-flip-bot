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
// v13 (23 Dec 2026): the "sell new stock" upgrade.
//   - Console restocks: titles are matched against table restock_watch (hand-set shop price + resale) BEFORE the AI, so a
//     PS5 / Xbox at normal shop price during a shortage is posted at once (v12 threw these away as "0% under normal").
//   - Amazon price drops: camelcamelcamel's public RSS, one category a minute (20%+ drops on £40+ items only).
//   - Hot UK Deals "hot" feed: deals the crowd votes up very fast get a second look, whatever the category.
//   - Non-tech that resells (LEGO, Dyson/Shark/Ninja, power tools, hair tools, watches): own channel.
//   - LEGO retiring list (table lego_retiring): buy-and-hold cards. Easy cash (bank switches, cashback bonuses): own channel.
//   - The saved price is looked at before the "% under normal price" rule, and that rule only applies when eBay calls run low.
//   - Private profit now takes off eBay's buyer fee (it used to read ~4-7% too high).
//   - New channels are posted to by the Flip Tracker bot (DISCORD_BOT_TOKEN); ids in bot_state engine_channels / ping_roles.
//   - ?mode=discord (POST {action}) = owner tools: state, roles, assign, panel, say, edit, pin.
//
// v20 (25 Dec 2026, after the full audit):
//   - Shoes, perfume and other off-topic things are out (AI kind "other"). A "price error" needs the word in the post, or new + 60% off + 5 listings.
//   - eBay price is capped at 95% of the shop price (nobody pays more for something still in shops), except parts and consoles in short supply.
//   - Pinging cards get a sales check: eBay's own "sold" counters of the cheapest listings. No sales = no ping.
//   - New silent lane "look": big discount, but only 2-4 on eBay. eBay-wide discount codes go to free-money. Amazon drops are off (the site blocks us).
//   - Fees as a business seller are eBay's December 2026 rates incl. VAT. Every mode except the normal run needs the owner key.
//
// Secrets (Edge Function secrets): GEMINI_API_KEY, SHOP_DEALS_WEBHOOK_URL, DISCORD_BOT_TOKEN. SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are built in.

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GEMINI_KEY = () => Deno.env.get("GEMINI_API_KEY") ?? "";
const WEBHOOK = () => Deno.env.get("SHOP_DEALS_WEBHOOK_URL") ?? "";
const BOT = () => Deno.env.get("DISCORD_BOT_TOKEN") ?? "";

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
  // v13
  camel: true, camelDrop: 20, camelMin: 40,        // Amazon drops: at least this % down and this price
  hot: true, hotRate: 4, hotMin: 150, hotMaxAgeMin: 180,   // "going viral": degrees per minute, minimum heat, max age
  money: true,
  restockPing: 30,            // ping a console restock when private profit is at least this
  moreMin: 35,                // non-tech: ignore anything cheaper
  legoHoldPct: 0.70,          // retiring LEGO at or under this share of its shop price = buy-and-hold card
  // v14: second look at everything the word filter threw away (titles only, in batches, so it costs a few AI calls an hour)
  scout: true, scoutEveryMin: 10, scoutMin: 20, scoutMax: 900, scoutBatch: 70, scoutKeepEbay: 60,
  mathsGateBelow: 120,        // only use the "% under normal" rule when fewer engine eBay calls than this are left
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
  img?: string; heat?: number; was?: number; kind?: "money"; scout?: boolean;
};
type Read = {
  keep: boolean; why: string; product: string; condition: string; price: number; delivery: number;
  catches: string[]; ebay_query: string; must: string[]; not: string[]; rrp: number; size: string; glitch: boolean; kind?: string;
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
    const link = tag("link") || tag("guid");             // the id keeps the raw link (same ids as before v13)
    const priceText = merch?.[2] ?? title.match(/£\s?[\d,]+(?:\.\d\d)?/)?.[0] ?? desc.match(/^£\s?[\d,]+(?:\.\d\d)?/)?.[0] ?? "";
    const p = priceText.match(/[\d,]+(?:\.\d+)?/)?.[0];
    const price = /free/i.test(priceText) ? 0 : p ? Number(p.replace(/,/g, "")) : null;
    const pub = tag("pubDate");
    return {
      id: `hukd:${link.match(/-(\d+)$/)?.[1] ?? link}`, source: "hukd", title, link: link.split("?")[0],
      merchant: unxml(unxml(merch?.[1] ?? "")), price, category: tag("category"),
      posted_at: pub ? new Date(pub).toISOString() : null, desc,
      glitchWords: GLITCH.test(norm(`${title} ${desc}`)),
      img: it.match(/<media:content[^>]*url="([^"]+)"/)?.[1],
    };
  });
}
const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, "&");
async function getFeed(url: string): Promise<string[]> {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; deal-reader/1.0)" }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return [...(await r.text()).matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
}
// Hot UK Deals "hot" list: only deals climbing unusually fast. They come back under a new id so a deal the first look
// skipped (no price, unknown brand) gets judged again now the crowd says it's special.
async function readHot(): Promise<Deal[]> {
  const out: Deal[] = [];
  for (const it of await getFeed("https://www.hotukdeals.com/rss/hot")) {
    const cd = (t: string) => (it.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`))?.[1] ?? "").replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
    const raw = cd("title"), heat = Number(raw.match(/^(-?\d+)°/)?.[1] ?? 0), title = raw.replace(/^-?\d+°\s*-\s*/, "");
    const pub = cd("pubDate"), age = pub ? (Date.now() - Date.parse(pub)) / 60000 : 1e9;
    if (heat < CFG.hotMin || age > CFG.hotMaxAgeMin || heat / Math.max(age, 5) < CFG.hotRate) continue;
    const category = cd("category");
    if (/grocer|travel|contracts|broadband|finance/i.test(category)) continue;
    const link = cd("guid") || cd("link"), merch = it.match(/<pepper:merchant\s+name="([^"]*)"(?:\s+price="([^"]*)")?/);
    const p = (merch?.[2] ?? title.match(/£\s?[\d,]+(?:\.\d\d)?/)?.[0] ?? "").match(/[\d,]+(?:\.\d+)?/)?.[0];
    const desc = strip(cd("description")).slice(0, 700);
    out.push({ id: `hot:${link.match(/-(\d+)$/)?.[1] ?? link}`, source: "hot", title, link: link.split("?")[0], merchant: unxml(unxml(merch?.[1] ?? "")), price: p ? Number(p.replace(/,/g, "")) : null,
      category, posted_at: pub ? new Date(pub).toISOString() : null, desc, glitchWords: GLITCH.test(norm(`${title} ${desc}`)), heat, img: it.match(/<media:content[^>]*url="([^"]+)"/)?.[1] });
  }
  return out;
}
// Amazon UK price drops from camelcamelcamel's public RSS (made for feed readers). One category per minute.
const CAMEL = ["electronics-photo", "pc-video-games", "computers-accessories", "electronics-photo", "toys-games", "pc-video-games", "diy-tools", "home-garden", "computers-accessories", "health-personal-care"];
async function readCamel(): Promise<Deal[]> {
  const cat = CAMEL[new Date().getUTCMinutes() % CAMEL.length];
  const out: Deal[] = [];
  for (const it of await getFeed(`https://uk.camelcamelcamel.com/top_drops/feed?bn=${cat}`)) {
    const t = unxml(it.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? "").trim();
    const m = t.match(/^(.*) - down ([\d.]+)% \(£[\d,.]+\) to £([\d,.]+) from £([\d,.]+)$/);
    const asin = it.match(/\/product\/([A-Z0-9]{10})</)?.[1];
    if (!m || !asin) continue;
    const price = Number(m[3].replace(/,/g, "")), was = Number(m[4].replace(/,/g, "")), drop = Number(m[2]);
    if (drop < CFG.camelDrop || price < CFG.camelMin) continue;
    const pub = Date.parse(it.match(/<pubDate>([^<]+)/)?.[1] ?? "");
    out.push({ id: `camel:${asin}:${Math.round(price)}`, source: "camel", title: m[1], link: `https://www.amazon.co.uk/dp/${asin}`, merchant: "Amazon", price, was,
      category: `Amazon ${cat}`, posted_at: Number.isFinite(pub) ? new Date(pub).toISOString() : null,
      desc: `Amazon UK just dropped the price ${Math.round(drop)}%, from £${was} to £${price}. The title may be cut in the middle (...).`, glitchWords: false });
  }
  return out;
}
const SOURCES: Record<string, () => Promise<Deal[]>> = { hukd: readHotUKDeals, hot: readHot, camel: readCamel };
// Hot UK Deals every run; the slower feeds take turns: Amazon in the first half of each minute, "hot" in the second
function sourcesNow(all: boolean): string[] {
  if (all) return ["hukd", ...(CFG.hot ? ["hot"] : []), ...(CFG.camel ? ["camel"] : [])];
  const first = new Date().getUTCSeconds() < 30;
  return ["hukd", ...(first && CFG.camel ? ["camel"] : []), ...(!first && CFG.hot ? ["hot"] : [])];
}

// ---------------- stage 1: free keyword gate ----------------
const GLITCH = /price (error|glitch|mistake)|pricing (error|glitch|mistake)|\bglitch\b|mispriced|\berror\b.*\bprice\b|\b9\d% off\b/;
const TECH = new RegExp([
  "phone", "smartphone", "xiaomi", "poco", "redmi", "galaxy", "samsung", "pixel", "oneplus", "nothing phone", "motorola", "honor", "oppo", "vivo", "iphone",
  "earbuds", "airpods", "headphones", "headset", "wh-?1000", "wf-?1000", "bose", "sennheiser", "jbl", "beats", "soundbar", "speaker",
  "ps5", "playstation", "xbox", "nintendo", "switch 2", "switch oled", "steam deck", "rog ally", "legion go", "quest", "vr\\b",
  "rtx", "radeon", "\\brx ?\\d{4}", "graphics card", "gpu", "ryzen", "\\bintel core", "ssd", "nvme", "\\bram\\b", "ddr5",
  "monitor", "laptop", "macbook", "chromebook", "ipad", "tablet", "kindle", "smartwatch", "watch \\d", "garmin", "fitbit", "apple watch",
  "controller", "dualsense", "keyboard", "\\bmouse\\b", "cooler", "\\baio\\b", "\\bcpu\\b", "motherboard", "\\bpsu\\b", "power supply", "\\bwatts?\\b.*\\b(gold|platinum)\\b",
  "dash ?cam", "sonos", "\\bxps\\b", "surface pro", "thinkpad", "fujifilm", "\\bx100vi\\b", "powershot", "philips hue", "wheelbase",
  "dyson", "gopro", "dji", "drone", "camera", "lens", "projector", "\\btv\\b", "oled", "router", "mesh", "nas\\b", "e-?reader",
].join("|"));
const JUNK = new RegExp([
  "\\bcontract\\b", "sim only", "sim-only", "\\bsim\\b.*\\bdata\\b", "trade.?in", "broadband", "\\bfibre\\b", "airtime", "\\bper month\\b", "/month", "/mo\\b",
  "^(phone |silicone |leather )?case\\b", "screen protector", "tempered glass",
  "subscription", "game pass", "ps plus", "^(£?\\d+ )?[a-z ]*(gift ?card|voucher)s?\\b", "\\bcode\\b.*\\bdigital\\b", "\\bdlc\\b", "\\bebook\\b", "kindle edition",
].join("|"));
const TECH_CATS = /electronics|gaming|computers|games/i;
// non-tech brands with a steady resale market (own channel). Words people put in deal titles.
const MORE = new RegExp([
  "\\blego\\b", "\\bdyson\\b", "\\bshark\\b", "\\bninja\\b", "\\bghd\\b", "babyliss", "\\bsage\\b.*(coffee|espresso|barista|oracle|bambino)", "kitchenaid", "\\bsmeg\\b", "de'?longhi", "gaggia", "jura\\b", "nespresso", "thermomix",
  "le creuset", "staub", "\\booni\\b", "gozney", "meaco", "dehumidifier", "\\bdewalt\\b", "\\bmakita\\b", "milwaukee", "\\bbosch professional\\b", "festool", "hikoki", "\\beinhell\\b", "stihl", "husqvarna",
  "ecoflow", "jackery", "bluetti", "anker solix", "power station", "oral-?b io", "sonicare", "theragun", "therabody", "\\bbraun series\\b", "philips lumea", "braun silk.?expert",
  "\\bcasio\\b", "g-?shock", "\\bseiko\\b", "citizen eco", "tissot", "\\bhamilton\\b", "tonies|toniebox", "\\byoto\\b", "jellycat", "scalextric", "warhammer", "playmobil", "hot wheels.*(set|rlc)", "nerf", "traxxas",
  "\\bprs se\\b", "\\bfender\\b", "epiphone", "yamaha", "roland", "\\bkorg\\b", "focusrite", "celestron", "swarovski optik", "weber", "traeger", "kamado",
].join("|"));
const MORE_NO = /\b(sofa|bed frame|mattress|wardrobe|sideboard|fridge|freezer|washer|washing machine|dishwasher|cooker hood|built-?in|integrated|treadmill|shed|house|t-?shirt|jacket|jeans|hoodie|shoes|trainers|boots|dress|pyjamas|advent calendar|magazine|book\b)/;
// easy cash: bank switches, sign-up and cashback bonuses (never betting, loans, credit cards or crypto)
const MONEY = /(switch|bank account|current account|savings account).{0,60}£\s?\d+|£\s?\d+.{0,40}\b(switch(ing)? (bonus|offer)|sign ?-?up bonus|welcome bonus|cash ?back|bonus)\b|\bfree £\s?\d+|£\s?\d+ free\b|refer(ral)?.{0,30}£\s?\d+/;
const MONEY_NO = /\b(bet|bets|betting|casino|bingo|slots?|poker|lottery|loan|credit card|crypto|bitcoin|trading|forex|cfd|insurance|broadband|sim|contract|wine|gousto|hellofresh|hotel|holiday|flight|gym|surfshark|vpn)\b/;
const MONEY_SHOPS = /quidco|topcashback|cashback/i;
const RESELL_SHOPS = /\b(argos|ebay|currys|very|john lewis|lego|boots|smyths|amazon|\bao\b|game|asda|tesco|costco|screwfix|b&q|apple|samsung|dyson|ninja|shark)\b/i;
// memory shortage: these sell above "normal" prices, so the shop-price rules don't apply to them
const SHORTAGE = /\b(ddr[45]|(8|16|24|32|48|64|96|128) ?gb \(|\bram\b.*\b(kit|mhz)|nvme|\bssd\b|m\.2|rtx ?\d{4}|rx ?[79]\d{3}|graphics card|ps5|playstation ?5|xbox series|switch 2|steam deck|steam machine)\b/;

const NEVER = /pok[eé]mon/;                             // the owner doesn't do Pokémon (23 Dec 2026)
function gate(d: Deal): string | null {
  const t = norm(`${d.title}`);
  if (NEVER.test(t)) return "not wanted (Pokémon)";
  if (d.kind === "money") return null;
  if (d.glitchWords || d.source === "hot") return d.price !== null && d.price < 15 ? "price error but too cheap to resell" : null;
  if (MORE.test(t) && !TECH.test(t.replace(/smart/g, ""))) {
    if (MORE_NO.test(t) && !/\blego\b(?!.*\bbook\b)/.test(t)) return "not resellable";
    if (d.price !== null && d.price < CFG.moreMin) return `under £${CFG.moreMin}`;
    return null;
  }
  if (!TECH_CATS.test(d.category) && !TECH.test(t)) return "not tech";
  if (!TECH.test(t)) return "no tech product word";
  if (JUNK.test(t)) return `junk word: ${t.match(JUNK)?.[0]}`;
  if (d.price !== null && d.price < CFG.minPrice) return `under £${CFG.minPrice}`;
  return null;
}

// ---------------- stage 2: Gemini read ----------------
const READ_PROMPT = `You help a UK reseller who buys NEW products from shops and resells them on eBay UK for profit. Today is {TODAY}.
Products released after your training data are normal. NEVER reject, doubt or call a product "not real" or "fictional" because you don't recognise it.
For each deal below, read the title, price, shop and text, and return one JSON object per deal.

keep = true for one specific physical branded product sold outright that people buy on eBay:
- tech: phones, earbuds/headphones, speakers, consoles (also console bundles with games or gift cards), handhelds, VR headsets, controllers, PC parts (RAM, SSDs, memory cards of 512GB+, graphics cards, CPUs, motherboards, power supplies, coolers), laptops, tablets, monitors, keyboards, mice, smartwatches, cameras, drones, routers, Dyson
- non-tech with steady resale: LEGO sets, premium kitchen (Ninja, Sage, KitchenAid, De'Longhi, Smeg, Le Creuset), Shark, hair and beauty tools (ghd, Philips Lumea, Oral-B iO), power tools (DeWalt, Makita, Milwaukee), portable power stations, dehumidifiers, watches, musical gear, popular collectable toys
- if the note says "price error", "going viral" or "second look": any product of the kinds above, also less known brands and models
Pre-orders are fine: keep them and add the catch "pre-order".
keep = false for: video games, films, software, subscriptions, digital codes, cheap accessories (cases, cables, chargers, straps, mounts, tripods, stands), perfume, bike parts, baby gear, phone contracts or SIM deals, anything needing a trade-in, food, drink, clothes, shoes, furniture, books, TVs over 50 inch, fridges, washing machines and other things too big to post, custom-built PCs, store-wide sales without one specific product, or anything the text says is out of stock or expired.

Fields:
- "i": the deal number given
- "keep": true/false; "why": max 8 words
- "product": exact brand + model + storage/colour if stated (e.g. "Xiaomi Poco F7 Pro 12GB/512GB")
- "condition": "new", "refurb" (also "like new", "good as new", renewed, open box, graded) or "used". Refurbished and used tech is welcome: never reject it for that
- "price": the real price in £ after any stated code/voucher (number). If several prices, the one for that exact product.
- "delivery": delivery cost in £ (0 if free or not stated)
- "catches": short list, only if true: "needs code", "in-store only", "membership needed", "account specific", "limited stock", "ships from China", "China ROM", "pre-order", "cashback claim", "marketplace seller"
- "ebay_query": 2-6 words to find this exact model on eBay UK (brand + model + key spec, no colour, no "limited edition" colour names). LEGO: "LEGO" + the set number from the text, never a number you guessed
- "must": 1-3 short lowercase tokens that a correct eBay title must contain. Use the distinctive model name/number people actually write in eBay titles (e.g. ["xm5"], ["poco","f7","pro"], ["rtx","5070"]), never generic words like sizes, "4k", "wireless" or long manufacturer part codes
  For RAM kits and SSDs buyers care about size and type, not the brand's product line: ebay_query like "32GB DDR5 6000 kit" with must ["32gb","ddr5"], or "2TB NVMe Gen4 SSD" with must ["2tb","nvme"]
- "not": up to 4 lowercase tokens meaning a DIFFERENT model (e.g. ["xm4","xm6"] or ["lite","ultra"]; for desktop RAM ["sodimm","laptop","64gb"])
- "rrp": its normal UK shop price in £ right now (number). Use a "was" price from the text if there is one. Memory, SSD, graphics card and console prices rose a lot in 2026, so if you only know an old price give 0
- "kind": "tech", "lego", "home" (kitchen, cleaning, hair and beauty tools, air treatment), "tools" (power tools, portable power), "toys" (branded collectable toys), "watch", "music" (instruments, audio gear) or "other" (everything else)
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
    `#${i} | ${d.title} | price shown: ${d.price ?? "?"}${d.was ? ` (was ${d.was} on Amazon)` : ""} | shop: ${d.merchant || "?"}${d.glitchWords ? " | note: price error" : d.heat ? " | note: going viral" : d.scout ? " | note: second look" : ""} | ${d.desc.slice(0, 450)}`).join("\n");
  const res = await gemini(READ_PROMPT.replace("{TODAY}", ukDate()) + lines, 9000);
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
      rrp: Number(x.rrp ?? 0) || Number(d.was ?? 0), size: String(x.size ?? "medium"), glitch: !!x.glitch, kind: String(x.kind ?? "tech"),
    });
  }
  for (const d of deals) {
    const r = out.get(d.id); if (!r) continue;
    const want = norm([r.ebay_query, r.product, ...r.must].join(" "));
    r.not = r.not.filter((m) => !want.includes(m));
    if (r.condition === "new" && REFURB.test(norm(d.title))) r.condition = "refurb";
    ramFix(r);
  }
  return { reads: out, model: res.model };
}
// Desktop RAM is bought by size and type, not brand: always price "32GB DDR5" as a group (the AI picks too narrow a search)
function ramFix(r: Read) {
  const p = norm(r.product);
  const ddr = p.match(/\bddr[45]\b/)?.[0], gb = [...p.matchAll(/(?<!\d)(\d{1,3}) ?gb\b/g)].map((m) => Number(m[1])).filter((n) => n <= 256);
  if (!ddr || !gb.length || /laptop|sodimm|so-dimm|motherboard|\bpc\b|desktop|ssd|graphics|rtx|macbook|server|ecc/.test(p)) return;
  const kit = p.match(/\b(\d) ?x ?(\d{1,2}) ?gb\b/), total = kit ? Math.max(Number(kit[1]) * Number(kit[2]), ...gb) : Math.max(...gb);
  Object.assign(r, { ebay_query: `${total}GB ${ddr.toUpperCase()} desktop RAM`, must: [`${total}gb`, ddr], not: ["sodimm", "so-dimm", "laptop", "ecc", "server", "motherboard"], size: "small", kind: "tech" });
}

// ---------------- stage 3: maths gate ----------------
// v13: only rejects outright on what the AI said. The "% under normal price" rule is a budget saver, used when eBay calls run low.
function mathsGate(d: Deal, a: Read, tight = false): string | null {
  if (!a.keep) return `AI: ${a.why || "not wanted"}`;
  if (a.kind === "other" && !d.glitchWords) return "not our kind of product";
  if (SALE.test(norm(d.title)) && !a.must.every((m) => norm(d.title).includes(m))) return "sale announcement, not one product";
  if (!a.ebay_query) return "AI gave no search";
  if (!(a.price > 0)) return "no price";
  const src = norm(`${d.title} ${d.desc}`);
  // the AI may only price a LEGO set whose number is really in the post (it once guessed a £560 set for a £36 one)
  if (/lego/.test(src)) { const no = a.ebay_query.match(/\b\d{5,6}\b/)?.[0]; if (!no || !src.includes(no)) return "LEGO set number not in the post"; }
  // "A £36, B £42, C £13.80": several products in one post, so one price can't be matched to one item
  const pounds = new Set((norm(d.title).match(/£ ?[\d,.]+/g) ?? []).map((x) => x.replace(/[£ ,]/g, "").replace(/\.0*$/, "")));
  if (pounds.size >= 2 && !/\b(was|rrp|code|deliver\w*|app|account|off|with|from|save|cash ?back|voucher|members?|student|sign ?-?up)\b/.test(norm(d.title))) return "several products in one post";
  if (a.glitch || d.glitchWords || !tight || shortage(d, a)) return null;
  if (!(a.rrp > 0)) return "no normal price";
  if (a.price > a.rrp * CFG.mathsGate) return `only ${Math.round((1 - a.price / a.rrp) * 100)}% under normal (${money(a.rrp)})`;
  return null;
}
const SALE = /\b(sale|deals|offers|savings)\b.{0,30}\b(live|now|on now)\b|\b(big|biggest|winter|christmas|new year|boxing day|january) (epic )?(sale|deals|offers)\b/;
const WHOLE = /\b(laptop|notebook|macbook|imac|chromebook|all-in-one|mini pc|desktop pc|gaming pc|tablet|motherboard|controller|dualsense|headset|copilot|galaxy book\d*)\b/;
const shortage = (d: Deal, a: Read) => { const t = norm(`${d.title} ${a.product}`); return SHORTAGE.test(t) && !WHOLE.test(t); };

// ---------------- console restocks (hand-set prices, no AI, no eBay call: the fastest path) ----------------
// kind "console" (default) · "season" = stock up now, sell in a heatwave etc. · "drop" = limited release at shop price. buy_max / min_profit / note are per row.
type Watch = { id: string; name: string; match: string; not_match: string | null; rrp: number; resale: number; post: number; sold_query: string | null; checked_at: string; kind?: string; buy_max?: number | null; min_profit?: number | null; note?: string | null };
let WATCH: Watch[] | null = null;
async function loadWatch(): Promise<Watch[]> {
  if (!WATCH) WATCH = ((await sb("restock_watch?select=*&active=eq.true&order=sort.asc").catch(() => [])) ?? []).map((w: Watch & { adj?: number }) => {
    const k = Number(w.adj ?? 1);                       // the gem scanner re-checks asking prices and nudges resale up or down
    return k === 1 ? w : { ...w, resale: Math.round(Number(w.resale) * k), buy_max: w.buy_max ? Math.round(Number(w.buy_max) + Number(w.resale) * (k - 1) * 0.93) : w.buy_max };
  }) as Watch[];
  return WATCH;
}
function extrasOf(t: string): [number, string] {
  let v = 0; const what: string[] = [];
  const gc = t.match(/£ ?(\d+)[^£]{0,20}\b(gift ?card|game ?card|voucher)/) ?? t.match(/(?:gift ?card|game ?card) £ ?(\d+)/);
  if (gc) { v += Number(gc[1]) * 0.85; what.push(`£${gc[1]} gift card`); }
  if (/\bgta\b|grand theft auto/.test(t)) { v += 45; what.push("GTA VI"); }
  if (/\b(two|2|second|extra) (dualsense|wireless controllers?|controllers?)\b/.test(t)) { v += 40; what.push("2nd controller"); }
  if (/mario kart world/.test(t)) { v += 30; what.push("Mario Kart World"); }
  return [Math.round(v), what.join(" + ")];
}
type Restock = { w: Watch; extra: number; extraWhat: string; privateP: number; businessP: number };
function matchRestock(d: Deal, watch: Watch[]): Restock | null {
  if (d.price === null || d.source === "hot") return null;
  const t = norm(d.title).replace(/-/g, " ");
  for (const w of watch) {
    if (!new RegExp(w.match).test(t) || (w.not_match && new RegExp(w.not_match).test(t))) continue;
    if (d.price < w.rrp * 0.55) return null;                      // a game or accessory, or an error: let the AI read it
    const special = !!w.kind && w.kind !== "console";
    // trade shops often show prices without VAT
    const pay = special && /\b(cpc|farnell|rs components)\b/i.test(d.merchant) ? Math.round(d.price * 1.2) : d.price;
    if (w.buy_max && pay > Number(w.buy_max)) return null;
    const [extra, extraWhat] = special ? [0, ""] as [number, string] : extrasOf(t);
    const sell = Number(w.resale) + extra;
    const privateP = Math.round(netSale(sell) - Number(w.post) - CFG.pack - pay);
    const businessP = Math.round(sell * (special ? 0.87 : 0.913) - 0.48 - Number(w.post) - CFG.pack - pay);
    return privateP >= Number(w.min_profit ?? 10) ? { w, extra, extraWhat, privateP, businessP } : null;
  }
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
const REFURB = /\b(refurb\w*|renewed|good as new|like new|open box|pre-?owned|used - |\(used)/;
const has = (t: string, m: string) => /^\d{1,2}$/.test(m) ? new RegExp(`(?<![a-z0-9])${m}(?![a-z0-9])`).test(t) : t.includes(m);
const JUNK_LISTING = /\b(case|cover|box only|empty box|faulty|spares|parts|repair|broken|cracked|replacement|screen protector|cable|charger|read desc|untested|for parts|dummy|manual only)\b/;

type Check = { resale: number; n: number; low: number; median: number; query: string; sold_url: string; capped?: boolean; from_book?: string; ids?: string[]; sold?: number | null; few?: boolean };
const soldUrl = (query: string, condition: string) =>
  `https://www.ebay.co.uk/sch/i.html?_nkw=${encodeURIComponent(query)}&LH_Sold=1&LH_Complete=1&LH_PrefLoc=1${condition === "new" ? "&LH_ItemCondition=1000" : "&LH_ItemCondition=3000"}`;
async function ebayCheck(token: string, a: Read): Promise<Check> {
  const cond = a.condition === "new" ? "conditionIds:{1000|1500}" : "conditionIds:{2000|2010|2020|2030|2500|3000}";
  const base = Math.max(a.rrp, a.price);
  const lo = Math.max(5, Math.round(base * (a.rrp > 0 ? 0.35 : 0.5))), hi = Math.round(base * 2.2);
  const filter = ["buyingOptions:{FIXED_PRICE}", cond, "itemLocationCountry:GB", `price:[${lo}..${hi}]`, "priceCurrency:GBP"].join(",");
  const url = `https://api.ebay.com/buy/browse/v1/item_summary/search?q=${encodeURIComponent(a.ebay_query)}&filter=${encodeURIComponent(filter)}&limit=100`;
  bump("ebay");
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`eBay HTTP ${r.status}`);
  const items = (await r.json()).itemSummaries ?? [];
  const prices: number[] = [], hit: { p: number; id: string }[] = [];
  for (const it of items) {
    const t = norm(String(it.title ?? ""));
    if (a.must.length && !a.must.every((m) => has(t, m))) continue;
    if (a.not.some((m) => m && has(t, m))) continue;
    if (JUNK_LISTING.test(t)) continue;
    const p = Number(it.price?.value ?? 0) + Number(it.shippingOptions?.[0]?.shippingCost?.value ?? 0);
    if (p > 0) { prices.push(p); hit.push({ p, id: it.itemId }); }
  }
  prices.sort((x, y) => x - y);
  const q = (f: number) => prices.length ? prices[Math.min(prices.length - 1, Math.floor(f * (prices.length - 1)))] : 0;
  return {
    resale: q(CFG.resalePct), n: prices.length, low: prices[0] ?? 0, median: q(0.5), query: a.ebay_query,
    sold_url: soldUrl(a.ebay_query, a.condition), ids: hit.sort((x, y) => x.p - y.p).slice(0, 6).map((x) => x.id),
  };
}
// has it really sold? eBay's "sold" counters of the cheapest listings that stock more than one (single items never show a count).
// number = sold so far by those sellers · 0 = two or more of them and not one sale · null = can't tell
async function soldCount(token: string, ids: string[]): Promise<number | null> {
  const got = await Promise.all(ids.slice(0, 5).map(async (id) => {
    bump("ebay");
    try {
      const r = await fetch(`https://api.ebay.com/buy/browse/v1/item/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" }, signal: AbortSignal.timeout(6000) });
      if (!r.ok) { await r.body?.cancel(); return null; }
      const e = (await r.json()).estimatedAvailabilities?.[0] ?? {}, sold = Number(e.estimatedSoldQuantity ?? 0), left = Number(e.estimatedAvailableQuantity ?? e.availabilityThreshold ?? 1);
      return sold > 0 || left > 1 ? sold : null;
    } catch { return null; }
  }));
  const multi = got.filter((x): x is number => x !== null), sum = multi.reduce((x, y) => x + y, 0);
  return sum > 0 ? sum : multi.length >= 2 ? 0 : null;
}

// ---------------- price book ----------------
// key = new|used + the sorted words of the eBay search (exact wording).
// mkey = new|used + the sorted words minus filler words and colours (same product, different wording). Must match SQL price_book_mkey.
type BookRow = { key: string; mkey: string | null; query: string; condition: string; product: string | null; must: string[]; not: string[]; rrp: number | null;
  resale: number; median: number; low: number; n: number; source: string; checked_at: string; hits: number; sold_n?: number | null };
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
const isFresh = (r: BookRow) => r.n > 0 && ageDays(r.checked_at) < (r.hits >= CFG.bookHotHits ? CFG.bookHotDays : CFG.bookFreshDays);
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
    sold_url: soldUrl(r.query, r.condition), from_book: d < 1 ? "today" : `${d}d ago`, sold: r.sold_n ?? null };
}
async function saveBook(a: Read, c: Check, source = "ebay_browse") {
  await sb("price_book?on_conflict=key", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({
    key: bookKey(a), query: a.ebay_query, condition: a.condition === "new" ? "new" : "used", product: a.product, must: a.must, not: a.not,
    rrp: a.rrp || null, resale: c.resale, median: c.median, low: c.low, n: c.n, source, checked_at: new Date().toISOString() }) });
}

// ---------------- stage 5: profit + lane ----------------
// eBay adds a buyer fee to private sellers' prices, so a private seller keeps less than the price shown (same sums as the scanner)
const buyerFee = (p: number) => 0.10 + 0.07 * Math.min(p, 20) + 0.04 * Math.max(0, Math.min(p, 300) - 20) + 0.02 * Math.max(0, Math.min(p, 4000) - 300);
function netSale(shown: number): number { let p = shown; for (let i = 0; i < 4; i++) p = shown - buyerFee(p); return p; }
const isTech = (a: Read) => !a.kind || a.kind === "tech";
// what a business seller keeps, eBay UK Dec 2026 fees + 0.35% + VAT on the fee: consoles, computers, phones 8.7% · PC parts 12.3% · the rest about 13.5%
const PARTS = /\b(rtx|gtx|radeon|rx ?\d{4}|geforce|graphics card|ddr[45]|\bram\b|ryzen \d|core (i\d|ultra)|motherboard|\bpsu\b|power supply|cpu cooler|\baio\b)\b/;
const WHOLE_PC = /\b(laptop|notebook|macbook|imac|chromebook|all-in-one|mini pc|desktop|gaming pc|tablet|galaxy book\d*|vivobook|zenbook|aspire|legion|omen)\b/;
const keeps = (a: Read) => !isTech(a) ? 0.865 : PARTS.test(norm(a.product)) && !WHOLE_PC.test(norm(a.product)) ? 0.877 : 0.913;
function profitOf(a: Read, c: Check) {
  const cost = a.price + a.delivery;
  const post = CFG.post[a.size] ?? 7;
  const privateP = netSale(c.resale) - post - CFG.pack - cost;
  const businessP = c.resale * keeps(a) - 0.48 - post - CFG.pack - cost;
  return { cost, post, privateP: Math.round(privateP), businessP: Math.round(businessP) };
}
function laneOf(a: Read, d: Deal, c: Check, p: ReturnType<typeof profitOf>): { lane: string | null; why: string } {
  const thin = c.n < CFG.minListings;
  const big = p.privateP >= CFG.flipProfit && p.privateP >= p.cost * CFG.flipRoi && p.businessP >= 20;
  if (c.n === 0) return { lane: null, why: "no matching eBay listings" };
  const looksWrong = a.glitch && a.condition === "new" && a.rrp > 0 && a.price <= a.rrp * 0.4 && c.n >= 5;
  if ((d.glitchWords ? c.n >= 3 : looksWrong) && p.privateP >= CFG.flipProfit) return { lane: "error", why: "suspected price error" };
  if (thin && c.few && p.privateP >= CFG.flipProfit && p.privateP >= p.cost * CFG.flipRoi) return { lane: "look", why: "big discount, few on eBay" };
  if (thin) return { lane: null, why: `thin market (${c.n} listings): price not trustworthy` };
  if (big) return { lane: isTech(a) ? "flip" : "more", why: "profit clears the bar" };
  // memory-shortage items: thinner % but they sell fast and in quantity
  if (shortage(d, a) && p.privateP >= CFG.flipProfit && c.n >= 8) return { lane: "flip", why: "shortage item, solid profit" };
  if (p.privateP >= CFG.watchProfit && p.privateP >= p.cost * 0.1) return { lane: isTech(a) ? "watch" : "more_watch", why: "small profit" };
  return { lane: null, why: `profit ${money(p.privateP)}` };
}

// ---------------- Discord ----------------
function ago(iso: string | null, src = "hukd"): string {
  if (!iso) return "";
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  const w = src === "camel" ? "price dropped" : "posted on HUKD";
  return m < 1 ? `${w} <1 min ago` : m < 120 ? `${w} ${m} min ago` : `${w} ${Math.round(m / 60)}h ago`;
}
const SRC_NAME: Record<string, string> = { hukd: "Hot UK Deals", hot: "Hot UK Deals (going viral)", camel: "Amazon price drop (camelcamelcamel)", shop: "UK shop price cut", test: "Test" };
let CHANNELS: Record<string, string> = {}, ROLES: Record<string, string> = {};
async function loadChannels() {
  try { CHANNELS = JSON.parse((await getState("engine_channels")) ?? "{}"); } catch { CHANNELS = {}; }
  try { ROLES = JSON.parse((await getState("ping_roles")) ?? "{}"); } catch { ROLES = {}; }
}
// a role ping if that role is set up (members choose their pings), else @everyone as before
function pingOf(key: string): { text: string; allowed: Record<string, unknown> } {
  return ROLES[key] ? { text: `<@&${ROLES[key]}>`, allowed: { parse: [], roles: [ROLES[key]] } } : { text: "@everyone", allowed: { parse: ["everyone"] } };
}
const LANES: Record<string, { head: string; color: number; ch?: string; ping?: string }> = {
  flip: { head: "🔥 SHOP FLIP", color: 0xE74C3C, ping: "shop" },
  watch: { head: "🧾 Small one", color: 0x95A5A6 },
  error: { head: "🎟️ PRICE ERROR?", color: 0x9B59B6, ch: "errors", ping: "errors" },
  more: { head: "🛍️ FLIP", color: 0xE67E22, ch: "more", ping: "more" },
  more_watch: { head: "🧾 Small one", color: 0x95A5A6, ch: "more" },
  look: { head: "🔍 Worth a look", color: 0x5DADE2 },
  lego_hold: { head: "🧱 RETIRING LEGO: buy and hold", color: 0xF1C40F, ch: "more" },
};
const slow0 = (c: Check, d: Deal) => c.sold === 0 && !d.glitchWords;
function card(d: Deal, a: Read, c: Check, p: ReturnType<typeof profitOf>, lane: string, test = false, lego?: Lego) {
  const L = LANES[lane] ?? LANES.watch;
  const fields = [
    { name: "Buy", value: `${money(p.cost)} at ${d.merchant || "shop"}${a.condition !== "new" ? ` (${a.condition})` : ""}`, inline: true },
    { name: "eBay quick-sale", value: c.n ? `${money(c.resale)} ${c.few ? `(only ${c.n} on eBay, cheapest ${money(c.low)}, so this is a careful guess)` : `(near the cheapest of ${c.n}${c.n >= 90 ? "+" : ""} UK listings, lowest ${money(c.low)})`}${c.sold ? `\n✅ those sellers have sold ${c.sold} so far` : ""}${c.capped ? " · capped near shop price" : ""}${c.from_book ? ` · 📒 price book, checked ${c.from_book}` : ""}` : "no quick-sale price yet", inline: true },
    { name: "Profit", value: lane === "lego_hold" ? "Not a quick flip: see below" : `**${money(p.privateP)}** private · ${money(p.businessP)} as business\n(after ~${money(p.post)} postage + eBay fees)`, inline: true },
  ];
  if (lego) fields.push({ name: "🧱 Retiring set", value: `LEGO ${lego.set_no} ${lego.name}: shop price ${money(Number(lego.rrp))}, so this is **${Math.round((1 - (d.price ?? 0) / Number(lego.rrp)) * 100)}% off**. ${new Date(lego.retires) > new Date() ? `Due to stop being made ${new Date(lego.retires).toLocaleDateString("en-GB", { day: "numeric", month: "long" })}` : "No longer being made"}. Sealed retired sets often climb over 1-3 years, but it's slow and not certain.`, inline: false });
  if (!["lego_hold", "watch", "more_watch", "look"].includes(lane) && !slow0(c, d) && a.condition === "new" && c.n >= 20 && !a.catches.some((x) => /account|limited|in-store|membership/i.test(x))) {
    fields.push({ name: "📦 Good for several", value: `Busy market (${c.n}${c.n >= 90 ? "+" : ""} listed), so you could shift more than one. 3 sold ≈ **${money(p.privateP * 3)}**.`, inline: false });
  }
  if (a.catches.length) fields.push({ name: "Catches", value: a.catches.map((x) => x.toUpperCase()).join(" · "), inline: false });
  fields.push({ name: "Check before buying", value: `[eBay sold prices](${c.sold_url}) · [${d.source === "camel" ? "Amazon page" : "deal page"}](${d.link})${lane === "error" ? "\nPrice errors are often cancelled: buy only what you're happy to have refunded." : ""}${d.source === "camel" ? "\nCheck it's sold by Amazon and new, not a marketplace seller." : ""}`, inline: false });
  // 3.5x the price with nobody calling it a glitch is usually the wrong product: show it, don't ping
  const tooGood = c.resale > p.cost * 3.5 && !d.glitchWords && !d.heat;
  if (tooGood) fields.splice(3, 0, { name: "⚠️ Looks too good", value: "Make sure the shop's item is exactly the one in the eBay sold prices.", inline: false });
  const slow = c.sold === 0 && !d.glitchWords;
  if (slow) fields.splice(3, 0, { name: "🐌 No sales seen yet", value: "None of the cheapest sellers has sold one. Tap the sold prices before you buy.", inline: false });
  const ping = !!L.ping && !test && !tooGood && !slow && (c.n >= 8 || d.glitchWords), pg = L.ping ? pingOf(L.ping) : null;
  return {
    content: ping ? `${pg!.text} ${L.head}: ${a.product} · ${money(p.privateP)} profit` : (test ? "🧪 Test card (not a real alert)" : undefined),
    allowed_mentions: ping ? pg!.allowed : { parse: [] },
    flags: ping ? 0 : 4096,
    embeds: [{
      title: `${L.head} · ${a.product}`.slice(0, 250), url: d.link, color: L.color, fields,
      ...(d.img ? { thumbnail: { url: d.img } } : {}),
      footer: { text: `${SRC_NAME[d.source] ?? d.source}${d.heat ? ` · ${d.heat}°` : ""}${d.posted_at ? ` · ${ago(d.posted_at, d.source)}` : ""} · read by AI, priced on ${c.from_book ? "saved" : "live"} eBay listings${test ? " · TEST" : ""}` },
      timestamp: new Date().toISOString(),
    }],
  };
}
const SPECIAL: Record<string, { ch: string; ping: string; head: string; color: number; min: number }> = {
  season: { ch: "season", ping: "drops", head: "❄️ BUY NOW, SELL IN SUMMER", color: 0x3FA9F5, min: 60 },
  stock: { ch: "stock", ping: "drops", head: "📦 IN STOCK, WORTH RESELLING", color: 0xF39C12, min: 22 },
};
const chOf = (r: Restock) => SPECIAL[r.w.kind ?? ""]?.ch ?? "restocks";
function specialCard(d: Deal, r: Restock, test: boolean) {
  const K = SPECIAL[r.w.kind!], ping = !test && r.privateP >= K.min && !!ROLES[K.ping], pg = pingOf(K.ping), vat = /\b(cpc|farnell|rs components)\b/i.test(d.merchant);
  return {
    content: ping ? `${pg.text} ${K.head}: ${r.w.name} at ${money(d.price!)}` : (test ? "🧪 Test card (not a real alert)" : undefined),
    allowed_mentions: ping ? pg.allowed : { parse: [] }, flags: ping ? 0 : 4096,
    embeds: [{ title: `${K.head} · ${r.w.name}`.slice(0, 250), url: d.link, color: K.color, description: d.title.slice(0, 300),
      fields: [
        { name: "Buy", value: `**${money(d.price!)}** at ${d.merchant || "shop"}${vat ? "\n(may be before VAT: +20%)" : ""}`, inline: true },
        { name: r.w.kind === "season" ? "Sold for on eBay" : "Sells sealed for", value: `~${money(Number(r.w.resale))}\n(sold prices checked ${new Date(r.w.checked_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })})`, inline: true },
        { name: "Profit each", value: `**~${money(r.privateP)}** private · ~${money(r.businessP)} as business\n(after fees + ~${money(Number(r.w.post))} postage${vat ? " + VAT" : ""})`, inline: true },
        ...(r.w.note || d.source === "camel" ? [{ name: "Good to know", value: `${r.w.note ?? ""}${d.source === "camel" ? "\nCheck it's sold by Amazon and new, not a marketplace seller." : ""}`.trim(), inline: false }] : []),
        { name: "Links", value: `[deal page](${d.link}) · [eBay sold prices](${soldUrl(r.w.sold_query ?? r.w.name, "new")})`, inline: false }],
      ...(d.img ? { thumbnail: { url: d.img } } : {}),
      footer: { text: `${SRC_NAME[d.source] ?? d.source}${d.posted_at ? ` · ${ago(d.posted_at, d.source)}` : ""}${test ? " · TEST" : ""}` }, timestamp: new Date().toISOString() }],
  };
}
function restockCard(d: Deal, r: Restock, test = false) {
  if (SPECIAL[r.w.kind ?? ""]) return specialCard(d, r, test);
  const ping = r.privateP >= CFG.restockPing && !test, pg = pingOf("restocks");
  const q = r.w.sold_query ?? r.w.name;
  return {
    content: ping ? `${pg.text} 🎮 IN STOCK: ${r.w.name} at ${money(d.price!)} · ~${money(r.privateP)} profit each` : (test ? "🧪 Test card (not a real alert)" : undefined),
    allowed_mentions: ping ? pg.allowed : { parse: [] }, flags: ping ? 0 : 4096,
    embeds: [{
      title: `🎮 IN STOCK · ${r.w.name} · ${d.merchant || "shop"}`.slice(0, 250), url: d.link, color: 0x2ECC71,
      description: d.title.slice(0, 300),
      fields: [
        { name: "Buy", value: `**${money(d.price!)}** at ${d.merchant || "shop"} (normal ${money(Number(r.w.rrp))})`, inline: true },
        { name: "Sells new on eBay", value: `~${money(Number(r.w.resale))}${r.extra ? ` + ~${money(r.extra)} for ${r.extraWhat}` : ""}\n(sold prices checked ${new Date(r.w.checked_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })})`, inline: true },
        { name: "Profit each", value: `**~${money(r.privateP)}** private · ~${money(r.businessP)} as business`, inline: true },
        ...(d.price! < Number(r.w.rrp) * 0.93 ? [{ name: "⚠️ Cheaper than normal", value: "Check the shop itself is selling it (not a marketplace seller) and that it's new. Too-cheap console posts are sometimes fake or out of date.", inline: false }] : []),
        { name: "How to do it", value: `Keep it sealed, list it the same day, ship the box as it came. Shops limit how many you can order.\n[deal page](${d.link}) · [eBay sold prices](${soldUrl(q, "new")})`, inline: false },
      ],
      ...(d.img ? { thumbnail: { url: d.img } } : {}),
      footer: { text: `${SRC_NAME[d.source] ?? d.source}${d.posted_at ? ` · ${ago(d.posted_at, d.source)}` : ""} · may already be out of stock${test ? " · TEST" : ""}` },
      timestamp: new Date().toISOString(),
    }],
  };
}
// Discord API as the Flip Tracker bot (new channels need no webhook)
async function botApi(method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; j: any }> {
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`https://discord.com/api/v10${path}`, { method, headers: { Authorization: `Bot ${BOT()}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const t = await r.text(); let j: any = null; try { j = t ? JSON.parse(t) : null; } catch { j = t.slice(0, 300); }
    if (r.status === 429 && i === 0) { await new Promise((res) => setTimeout(res, (Number(j?.retry_after ?? 2) + 0.5) * 1000)); continue; }
    return { ok: r.ok, status: r.status, j };
  }
  return { ok: false, status: 429, j: null };
}
// returns "<channel>:<message>" for bot posts, or the plain message id for webhook posts
async function postLane(ch: string | undefined, payload: unknown): Promise<string | null> {
  const id = ch ? CHANNELS[ch] : undefined;
  if (id && BOT()) {
    const r = await botApi("POST", `/channels/${id}/messages`, payload);
    if (r.ok) return `${id}:${r.j?.id}`;
    AI_ERR.push(`discord ${ch} HTTP ${r.status}`);       // fall through to the old channel so a deal is never lost
  }
  return await postDiscord(payload);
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

// ---------------- LEGO retiring list ----------------
type Lego = { set_no: string; name: string; rrp: number; retires: string };
async function legoOf(d: Deal): Promise<Lego | null> {
  if (!/lego/i.test(d.title) || d.price === null) return null;
  const nums = [...new Set(d.title.match(/\b\d{5,6}\b/g) ?? [])];
  if (!nums.length) return null;
  const rows: Lego[] = (await sb(`lego_retiring?select=*&set_no=in.(${nums.join(",")})`).catch(() => [])) ?? [];
  return rows.length === 1 ? rows[0] : null;             // two sets in one title: can't tell which price is which
}

// ---------------- second look: the ~550 posts a day the word filter skips ----------------
// Every 10 min the AI reads just their titles + prices in one go and picks the few that could beat eBay prices.
// Picks go back into the normal pipeline (full read -> eBay price -> profit), so nothing is posted on the AI's word alone.
const SCOUT_NO = /\b(holiday|hotel|nights?|flights?|cottage|cruise|ferry|theme park|tickets?|spa day|restaurant|pizza|burger|meal|takeaway|deliveroo|uber|whisky|whiskey|vodka|\bgin\b|rum\b|wine|beer|lager|cider|tequila|prosecco|champagne|liqueur|laundry|detergent|toilet (roll|paper)|nappies|dishwasher tablets|sim only|broadband|insurance|gift ?cards?|vouchers?|magazine|kindle edition|\bebook\b|\[?pc\]?.{0,6}steam|steam key|download|subscription|membership|(up to|extra) \d+% off|sale (now )?on|off orders|mattress|wardrobe|sofa|bed frame|fence|shed|tyres?|carpet|flooring)\b/;
function scoutable(d: Deal, why: string): boolean {
  if (!CFG.scout || d.source === "hot" || !/^(not tech|no tech product word|not resellable)$/.test(why)) return false;
  if (d.price === null || d.price < CFG.scoutMin || d.price > CFG.scoutMax) return false;
  return !SCOUT_NO.test(norm(d.title)) && !/grocer|travel|broadband|finance|dining|contracts/i.test(d.category);
}
const SCOUT_PROMPT = `You are an expert UK eBay reseller. Below are shop deals (number | price in £ | shop | title). Pick ONLY the ones you believe would sell NEW on eBay UK for at least 30% more than the price shown, and at least £18 more, because the item is discontinued, sold out, limited, collectable, in short supply, a sought-after brand at a rare low price, or an obvious pricing mistake.
Good signs: retired or limited toys and collectables, premium kitchen, tools, music, camera, watch and tech brands far below their usual price, clearance of an in-demand model, seasonal items in short supply (portable air conditioners, heaters, dehumidifiers, fans).
Never pick: clothes, shoes, perfume, baby gear, bike parts, no-name brands, items that are always on offer, bulky furniture, food, drink, books, films, games, software, digital items, services, sales across a whole shop.
Most lists contain 0 to 5 good ones. Be strict.
Reply with JSON only: {"picks":[numbers]}

DEALS
`;
async function scoutPick(list: { title: string; price: number | null; merchant: string }[]): Promise<number[] | null> {
  const res = await gemini(SCOUT_PROMPT + list.map((d, i) => `${i} | ${d.price} | ${d.merchant || "?"} | ${d.title.slice(0, 140)}`).join("\n"), 1200);
  if (!res) return null;
  try { const m = res.text.match(/\[[\d,\s"]*\]/); return [...new Set((JSON.parse(m![0]) as unknown[]).map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < list.length); }
  catch { AI_ERR.push(`scout parse: ${res.text.slice(0, 120)}`); return null; }
}
async function scoutIfDue(log: string[]) {
  const last = Date.parse((await getState("engine_scout_at")) ?? "");
  if (Number.isFinite(last) && Date.now() - last < CFG.scoutEveryMin * 60000) return;
  await setState("engine_scout_at", new Date().toISOString());
  const rows: { id: string; ai: { deal: Deal }; reason: string }[] = (await sb(`shop_deals?select=id,ai,reason&stage=eq.scout&order=first_seen.desc&limit=${CFG.scoutBatch}`)) ?? [];
  if (!rows.length) return;
  const picks = await scoutPick(rows.map((r) => r.ai.deal));
  if (!picks) return;                                       // AI busy: the rows wait for the next look
  const now = new Date().toISOString(), yes = new Set(picks.slice(0, 12));
  const no = rows.filter((_, i) => !yes.has(i)).map((r) => `"${r.id.replace(/"/g, "")}"`);
  if (no.length) await sb(`shop_deals?id=in.(${encodeURIComponent(no.join(","))})`, { method: "PATCH", body: JSON.stringify({ stage: "gate_out", ai: null, updated_at: now }) });
  for (const [i, r] of rows.entries()) if (yes.has(i)) await sb(`shop_deals?id=eq.${encodeURIComponent(r.id)}`, { method: "PATCH", body: JSON.stringify({ stage: "pending_ai", reason: "second look", first_seen: now, ai: { deal: { ...r.ai.deal, scout: true } }, updated_at: now }) });
  log.push(`🔎 second look: ${rows.length} titles, ${yes.size} picked`);
}

// ---------------- easy cash ----------------
const MONEY_PROMPT = `You pick out easy-money offers for ordinary UK adults. Today is {TODAY}. For each offer return one JSON object:
- "i": number given
- "keep": true only if the person ends up with at least £10 of cash, cashback or gift card value (or a real £10+ freebie) for little work, and it is open to most people. A bonus that needs a spend counts only if the spend is at most 4 times the bonus. Cashback-site bonuses for spending at a shop that resellers use (Argos, eBay, Currys, Very, John Lewis, LEGO, Boots, Smyths, Amazon, AO) also count.
  An eBay UK discount code that works at many sellers also counts (value = the most it can take off; say the % and the end date in "do").
  keep = false for offers the text says have ended, betting, casino, lotteries, loans, credit cards, crypto, trading, investing, insurance, contracts, paid subscriptions, anything for one shop's existing account holders only, plain sales, news stories and vague chat.
- "name": what it is in at most 9 words
- "value": £ the person gains (number)
- "do": what to do, at most 30 words, plain English
- "catch": the main condition, at most 18 words, or ""
Use only what the text says. Never invent amounts, dates or conditions.
Reply with JSON only: {"deals": [ ... ]}

OFFERS
`;
async function runMoney(items: Deal[], write: boolean, log: string[]): Promise<void> {
  const res = await gemini(MONEY_PROMPT.replace("{TODAY}", ukDate()) + items.map((d, i) => `#${i} | ${d.title} | site: ${d.merchant || "?"} | ${d.desc.slice(0, 500)}`).join("\n"), 3000);
  let arr: any[] = [];
  try { const t = (res?.text ?? "").replace(/```(json)?/g, ""); const j = JSON.parse(t.slice(Math.min(...[t.indexOf("{"), t.indexOf("[")].filter((x) => x >= 0)), Math.max(t.lastIndexOf("}"), t.lastIndexOf("]")) + 1)); arr = Array.isArray(j) ? j : (j.deals ?? []); }
  catch { log.push("💷 money read failed: retries next run"); return; }
  for (const [i, d] of items.entries()) {
    const a = arr.find((x) => parseInt(String(x.i).replace(/\D/g, ""), 10) === i);
    const good = !!a?.keep && Number(a.value) >= 10;
    let msg: string | null = null;
    if (good && write) {
      msg = await postLane("money", { flags: 4096, allowed_mentions: { parse: [] }, embeds: [{
        title: `💷 ${money(Number(a.value))} · ${String(a.name ?? d.title)}`.slice(0, 250), url: d.link, color: 0x1ABC9C,
        fields: [{ name: "What to do", value: String(a.do || "Open the link for the steps.").slice(0, 500), inline: false },
          ...(a.catch ? [{ name: "Catch", value: String(a.catch).slice(0, 300), inline: false }] : []),
          { name: "Link", value: `[full details](${d.link})`, inline: false }],
        footer: { text: `${SRC_NAME[d.source] ?? d.source}${d.posted_at ? ` · ${ago(d.posted_at)}` : ""} · read by AI: check the terms on the site itself` }, timestamp: new Date().toISOString() }] });
      log.push(`💷 ${d.title.slice(0, 60)}`);
    }
    if (write) await sb(`shop_deals?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify({ stage: good ? "posted" : "money_out", lane: good ? "money" : null,
      reason: good ? "easy cash" : "AI: not easy cash", profit: good ? Number(a.value) : null, msg_id: msg, ai: { deal: d, money: a ?? null }, updated_at: new Date().toISOString() }) });
  }
}
const moneyKey = (d: Deal) => "money|" + norm(d.title).replace(/ ?- ?(first|1st) [\d,]+ (opt|claim|user).*$/, "").replace(/[^a-z0-9£]+/g, " ").trim();
// eBay-wide codes ("10% off at eBay with code ...") cut the price of every eBay deal we post, so members should know
const EBAY_CODE = /\b\d{1,2} ?% ?(off|discount)\b|£\d+ off (£\d+|when)/, EBAY_WIDE = /selected (sellers|es+l+ers|items)|entire site|eligible (items|sellers)|when you spend|get \d+ ?% off with code|\d{3,} ?\+? ?sellers|refurbished items/, NOT_OURS = /fashion|clothing|trainers|parts for|motors/;
function isMoney(d: Deal): boolean {
  if (!CFG.money || d.source !== "hukd") return false;
  const t = norm(d.title);
  if ((/^ebay/i.test(d.merchant) || /\bebay\b/.test(t)) && EBAY_CODE.test(t) && EBAY_WIDE.test(t) && !NOT_OURS.test(t)) return true;
  if (MONEY_NO.test(t) || !MONEY.test(t)) return false;
  if (MONEY_SHOPS.test(d.merchant) || /quidco|topcashback/.test(t)) return RESELL_SHOPS.test(t) && Number(t.match(/£ ?(\d+) bonus/)?.[1] ?? 0) >= 10;
  return /finance|services|broadband/i.test(d.category) || /bank|current account|switch/.test(t);
}

// ---------------- the pipeline ----------------
type Trace = { id: string; title: string; price: number | null; stage: string; reason: string; ai?: Read; check?: Check; profit?: unknown; lane?: string | null; pkey?: string };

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
  if (CFG.useBook && row && row.n > 0) return { c: fromBook(row), src: "stale_book", key: row.key };
  return null;
}

// same product at about the same price already posted in the last 36 h? (two people post it, or Amazon drop + HUKD post)
async function alreadyPosted(pkey: string, price: number): Promise<boolean> {
  const since = new Date(Date.now() - 36 * 3600_000).toISOString();
  const rows: { price: number | null }[] = (await sb(`shop_deals?select=price&stage=eq.posted&pkey=eq.${encodeURIComponent(pkey)}&updated_at=gte.${since}&limit=5`).catch(() => [])) ?? [];
  return rows.some((r) => r.price === null || price >= Number(r.price) * 0.95);
}
async function routeAndPost(d: Deal, a: Read, c0: Check, opts: { post: boolean; test: boolean; token?: string | null }): Promise<Trace> {
  const c = { ...c0 };
  // only 2-4 on eBay but the shop price is 25%+ down: judge it on the cheapest one minus 10%, and never ping
  if (a.condition === "new" && c.n >= 2 && c.n < CFG.minListings && a.rrp > 0 && a.price <= a.rrp * 0.75) { c.few = true; c.resale = Math.round(Math.min(c.low, a.rrp) * 0.9); }
  // new items: eBay buyers won't pay much over the shop price, so asking prices above ~RRP+15% are not trusted.
  // Not for memory-shortage items (they really do sell over the old shop price) or when the AI's shop price is below today's price.
  if (a.condition === "new" && a.rrp >= a.price && c.resale > a.rrp * 0.95 && !shortage(d, a)) { c.resale = Math.round(a.rrp * 0.95); c.capped = true; }
  const p = profitOf(a, c);
  let { lane, why } = laneOf(a, d, c, p);
  let lego: Lego | null = null;
  if (/lego/i.test(d.title)) {
    lego = await legoOf(d);
    if (lego && !(d.price! <= Number(lego.rrp) * CFG.legoHoldPct && Number(lego.rrp) >= 40)) lego = null;
    if (lego && (!lane || lane === "more_watch")) { lane = "lego_hold"; why = "retiring set, big discount"; }
  }
  const pkey = mkeyOf(a) ?? bookKey(a);
  const t: Trace = { id: d.id, title: d.title, price: d.price, stage: lane ? "posted" : "ebay_out", reason: why, ai: a, check: c, profit: p, lane, pkey };
  if (lane && opts.post && !opts.test && await alreadyPosted(pkey, a.price)) { t.stage = "dupe"; t.reason = "same product posted in the last 36h"; t.lane = null; return t; }
  if (lane && LANES[lane]?.ping && c.sold === undefined && opts.token && c.ids?.length) {
    c.sold = await soldCount(opts.token, c.ids).catch(() => null);
    if (c.sold !== null && opts.post && !opts.test) await sb(`price_book?key=eq.${encodeURIComponent(bookKey(a))}`, { method: "PATCH", body: JSON.stringify({ sold_n: c.sold }) }).catch(() => {});
  }
  if (lane && opts.post) {
    const msg = await postLane(lane === "look" && !isTech(a) ? "more" : LANES[lane]?.ch, card(d, a, c, p, lane, opts.test, lego ?? undefined));
    (t as Trace & { msg_id?: string | null }).msg_id = msg;
  } else if (lane) t.stage = "would_post";
  return t;
}

const secsSince = (iso: string | null) => iso ? Math.round((Date.now() - new Date(iso).getTime()) / 1000) : null;

async function run(mode: "run" | "dry", log: string[]): Promise<Trace[]> {
  await loadChannels();
  const write = mode === "run";
  const traces: Trace[] = [];
  let fresh: Deal[] = [];
  const names = sourcesNow(mode === "dry");
  const got0 = await Promise.all(names.map((n) => SOURCES[n]().then((x) => ({ x, e: null as string | null })).catch((e) => ({ x: [] as Deal[], e: (e as Error).message }))));
  for (const [i, n] of names.entries()) {
    if (got0[i].e) { log.push(`❌ ${n}: ${got0[i].e}`); await noteFailure(n, got0[i].e!, write); }
    else { fresh = fresh.concat(got0[i].x); log.push(`${n}: ${got0[i].x.length} items`); if (write && n !== "hukd") OKSRC.push(n); }
  }
  let seen = new Set<string>();
  if (write && fresh.length) {
    const ids = fresh.map((d) => `"${d.id.replace(/"/g, "")}"`).join(",");
    seen = new Set((await sb(`shop_deals?select=id&id=in.(${encodeURIComponent(ids)})`) ?? []).map((r: { id: string }) => r.id));
  }
  const newDeals = fresh.filter((d) => !seen.has(d.id));
  const passed: Deal[] = [];
  const rows: Record<string, unknown>[] = [];
  const watch = newDeals.length ? await loadWatch() : [];
  const restocks: { d: Deal; r: Restock }[] = [], moneyNew: Deal[] = [];
  for (const d of newDeals) {
    const base = { id: d.id, source: d.source, title: d.title, link: d.link, merchant: d.merchant, price: d.price, category: d.category, posted_at: d.posted_at };
    const rs = matchRestock(d, watch);
    if (rs) { restocks.push({ d, r: rs }); rows.push({ ...base, stage: "restock", reason: rs.w.id, ai: { deal: d } }); continue; }
    if (isMoney(d)) { d.kind = "money"; moneyNew.push(d); rows.push({ ...base, stage: "pending_money", reason: null, ai: { deal: d } }); continue; }
    const why = gate(d);
    if (why && scoutable(d, why)) { rows.push({ ...base, stage: "scout", reason: why, ai: { deal: d } }); traces.push({ id: d.id, title: d.title, price: d.price, stage: "scout", reason: why }); }
    else if (why) { rows.push({ ...base, stage: "gate_out", reason: why, ai: null }); traces.push({ id: d.id, title: d.title, price: d.price, stage: "gate_out", reason: why }); }
    else { passed.push(d); rows.push({ ...base, stage: "pending_ai", reason: d.glitchWords ? "price-error words" : null, ai: { deal: d } }); }
  }
  if (write && rows.length) await sb("shop_deals?on_conflict=id", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify(rows) });

  // console restocks first: no AI, no eBay call
  for (const { d, r } of restocks) {
    const key = `restock|${r.w.id}|${(d.merchant || "shop").toLowerCase()}`;
    try {
      const dupe = write && await alreadyPosted(key, d.price!);
      const msg = write && !dupe ? await postLane(chOf(r), restockCard(d, r)) : null;
      traces.push({ id: d.id, title: d.title, price: d.price, stage: dupe ? "dupe" : write ? "posted" : "would_post", reason: `${r.w.name} in stock`, lane: "restock", profit: r });
      log.push(`${SPECIAL[r.w.kind ?? ""] ? "📦" : "🎮"} ${r.w.name} ${money(d.price!)} at ${d.merchant}: ~${money(r.privateP)} each${dupe ? " (already posted)" : ""}`);
      if (write) await sb(`shop_deals?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify({ stage: dupe ? "dupe" : "posted", lane: dupe ? null : (SPECIAL[r.w.kind ?? ""] ? r.w.kind : "restock"), reason: `${r.w.name} in stock`, resale: Number(r.w.resale) + r.extra,
        profit: r.privateP, msg_id: msg, pkey: key, updated_at: new Date().toISOString() }) });
    } catch (e) { log.push(`❌ restock ${d.title.slice(0, 40)}: ${(e as Error).message}`); }
  }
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
  // eBay budget first: it decides how strict the maths gate has to be
  let token: string | null = null, budget = 0, engineLeft = CFG.ebayPerDay;
  if (pending.length || write) {
    token = await ebayToken();
    const today = write ? await ebayCallsToday() : 0;
    const mine = write ? Number(JSON.parse((await getState("engine_ebay_today")) ?? "{}")[usageDay()] ?? 0) : 0;
    engineLeft = Math.min(CFG.ebayPerDay - mine, CFG.ebayDayStop - today);
    budget = Math.min(CFG.ebayPerRun, engineLeft);
    if (budget <= 0) log.push(`⚠️ eBay budget used (engine ${mine}/${CFG.ebayPerDay}, account ${today}): only price-book prices`);
  }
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
        const why = mathsGate(d, a, engineLeft < CFG.mathsGateBelow);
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
    // a deal that waited 3+ hours for a price is stale news: drop it instead of pinging late
    await sb(`shop_deals?stage=eq.wait_ebay&first_seen=lt.${new Date(Date.now() - 3 * 3600_000).toISOString()}`, { method: "PATCH", body: JSON.stringify({ stage: "error", reason: "no eBay price in time", updated_at: new Date().toISOString() }) });
    const waiting = await sb(`shop_deals?select=ai&stage=eq.wait_ebay&order=first_seen.asc&limit=20`) ?? [];
    const have = new Set(toPrice.map((x) => x.d.id));
    for (const w of waiting) if (w.ai?.read && !have.has(w.ai.deal.id)) toPrice.push({ d: w.ai.deal, a: w.ai.read });
  }
  if (toPrice.length && !token) log.push("⚠️ eBay token not fresh: only price-book prices this run");
  if (toPrice.length) {
    const book = await loadBook(toPrice.map((x) => x.a)).catch((e) => { log.push(`book: ${e.message}`); return { byKey: new Map(), byM: new Map() } as Book; });
    const hits: string[] = [];
    toPrice.sort((x, y) => Number(y.a.glitch) - Number(x.a.glitch) || (x.a.price / (x.a.rrp || 1)) - (y.a.price / (y.a.rrp || 1)));
    for (const { d, a } of toPrice) {
      try {
        const got = await getPrice(a, book, token, budget > 0, write);
        if (!got) continue;                                  // no book price and no eBay call left: stays wait_ebay
        if (got.src === "ebay") budget--; else hits.push(got.key ?? bookKey(a));
        const t = await routeAndPost(d, a, got.c, { post: write, test: false, token });
        traces.push(t);
        const tm = { ...(timing[d.id] ?? {}), done_s: secsSince(d.posted_at), price_src: got.src };
        if (t.lane) log.push(`📣 ${t.lane}: ${d.title.slice(0, 50)} · ${tm.done_s}s after the HUKD post (${got.src})`);
        if (write) await sb(`shop_deals?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify({
          stage: t.stage, reason: t.reason, resale: t.check?.resale, ebay_n: t.check?.n,
          profit: (t.profit as { privateP: number })?.privateP, lane: t.lane,
          msg_id: (t as Trace & { msg_id?: string }).msg_id ?? null, pkey: t.pkey ?? null, ai: { deal: d, read: a, check: t.check, timing: tm }, updated_at: new Date().toISOString() }) });
      } catch (e) {
        log.push(`❌ ${d.title.slice(0, 40)}: ${(e as Error).message}`);
        if (write) await sb(`shop_deals?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify({ stage: "error", reason: (e as Error).message.slice(0, 200), updated_at: new Date().toISOString() }) });
      }
    }
    const nb = hits.length, ne = toPrice.length - nb;
    log.push(`📒 price book: ${nb} from book, ${ne} live/waiting`);
    if (write && hits.length) await sb("rpc/price_book_hit", { method: "POST", body: JSON.stringify({ p_keys: hits }) }).catch(() => {});
  }
  // easy cash: not urgent, so it goes after the flips
  let cash: Deal[] = moneyNew;
  if (write) cash = ((await sb(`shop_deals?select=ai&stage=eq.pending_money&order=first_seen.asc&limit=15`)) ?? []).map((r: { ai: { deal: Deal } }) => r.ai.deal);
  if (cash.length && write) {
    const uniq: Deal[] = [];
    for (const d of cash) {
      const k = moneyKey(d);
      const dupe = uniq.some((x) => moneyKey(x) === k) || await alreadyPosted(k, 0).catch(() => false) || (await sb(`shop_deals?select=id&pkey=eq.${encodeURIComponent(k)}&id=neq.${encodeURIComponent(d.id)}&first_seen=gte.${new Date(Date.now() - 7 * 86400000).toISOString()}&limit=1`).catch(() => []))?.length;
      await sb(`shop_deals?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify({ pkey: k, ...(dupe ? { stage: "dupe", reason: "same offer seen this week" } : {}) }) });
      if (!dupe) uniq.push(d);
    }
    if (uniq.length) await runMoney(uniq, write, log);
  } else for (const d of cash) traces.push({ id: d.id, title: d.title, price: d.price, stage: "would_check_money", reason: "easy cash candidate" });
  if (write && CFG.scout) await scoutIfDue(log).catch((e) => log.push(`scout: ${e.message}`));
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
  const old = new Date(Date.now() - CFG.bookFreshDays * 86400000).toISOString();
  const window = new Date(Date.now() - CFG.bookRefreshWindowDays * 86400000).toISOString();
  const rows: BookRow[] = (await sb(`price_book?select=*&n=gt.0&hits=gte.1&last_hit_at=gte.${window}&or=(checked_at.lt.${old},and(hits.gte.${CFG.bookHotHits},checked_at.lt.${oldest}))&order=last_hit_at.desc&limit=${n * 5}`)) ?? [];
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
const OKSRC: string[] = [];
async function noteFailure(source: string, msg: string, write: boolean) {
  if (!write) return;
  const key = `engine_fail_${source}`;
  const n = Number((await getState(key)) ?? 0) + 1;
  await setState(key, String(n));
  if (n === 10) {
    const logs = (await sb("rpc/scanner_hooks", { method: "POST", body: "{}" }).catch(() => null))?.logs;
    if (logs) await fetch(logs, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: `⚠️ Deal engine: can't read ${source} (10 tries in a row): ${msg}`, flags: 4096 }) }).then((r) => r.body?.cancel()).catch(() => {});
  }
}
async function clearFailures() {
  for (const s of ["hukd", ...OKSRC]) {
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
  const flips = c((r) => r.lane === "flip"), errs = c((r) => r.lane === "error"), small = c((r) => r.lane === "watch" || r.lane === "more_watch");
  const more = c((r) => r.lane === "more"), rest = c((r) => r.lane === "restock"), lego = c((r) => r.lane === "lego_hold"), cash = c((r) => r.lane === "money");
  await postDiscord({ flags: 4096, embeds: [{ title: "📋 Shop deals: last 24 hours", color: 0x5865F2,
    description: `Read **${read}** deals → **${tech}** worth a look → AI kept **${kept}** → **${priced}** priced\n🔥 ${flips} tech flips · 🛍️ ${more} other flips · 🎮 ${rest} console restocks · 🎟️ ${errs} price errors · 🧱 ${lego} retiring LEGO · 💷 ${cash} easy cash · 🔍 ${c((r) => r.lane === "look")} worth a look · 🧾 ${small} small ones` }] });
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
  try { h.camel = `ok: ${(await getFeed("https://uk.camelcamelcamel.com/top_drops/feed?bn=electronics-photo")).length} Amazon drops in feed`; } catch (e) { h.camel = `FAIL ${(e as Error).message}`; }
  try { h.hot = `ok: ${(await readHot()).length} going viral right now`; } catch (e) { h.hot = `FAIL ${(e as Error).message}`; }
  await loadChannels();
  h.channels = CHANNELS; h.ping_roles = Object.keys(ROLES); h.restock_watch = (await loadWatch()).length; h.ebay_limit = await getState("ebay_limit").catch(() => null);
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
  await loadChannels();
  if (body.source) d.source = String(body.source);
  if (body.was) d.was = Number(body.was);
  const rs = matchRestock(d, await loadWatch());
  if (rs) { const pay = restockCard(d, rs, true); return { restock: rs, card: pay, msg: post ? await postLane(chOf(rs), pay) : null }; }
  if (d.source === "test" && isMoney({ ...d, source: "hukd" })) return { money: true, key: moneyKey(d) };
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
  const t = await routeAndPost(d, a, got.c, { post, test: true, token });
  return { ...trace, check: t.check, profit: t.profit, lane: t.lane, result: t.reason };
}

// ---------------- owner tools for the Discord server (JWT-protected like every mode here) ----------------
const GUILD = "1567311167477518338";
async function discordAdmin(b: Record<string, any>): Promise<unknown> {
  if (!BOT()) return { error: "no DISCORD_BOT_TOKEN" };
  switch (b.action) {
    case "state": {
      const [roles, me, ch] = await Promise.all([botApi("GET", `/guilds/${GUILD}/roles`), botApi("GET", `/applications/@me`), botApi("GET", `/guilds/${GUILD}/channels`)]);
      const mem = await botApi("GET", `/guilds/${GUILD}/members/${me.j?.id}`);
      return { roles: (roles.j ?? []).map((r: any) => ({ id: r.id, name: r.name, pos: r.position, perms: r.permissions, managed: r.managed, mentionable: r.mentionable })), my_roles: mem.j?.roles,
        channels: (ch.j ?? []).map((c: any) => ({ id: c.id, name: c.name, type: c.type, parent: c.parent_id, pos: c.position })) };
    }
    case "roles": {                                      // [{key, name, color}] -> creates missing ones, saves ids in ping_roles
      const have = (await botApi("GET", `/guilds/${GUILD}/roles`)).j ?? [];
      const ids: Record<string, string> = JSON.parse((await getState("ping_roles")) ?? "{}"), res: unknown[] = [];
      for (const r of b.roles ?? []) {
        let x = have.find((h: any) => h.name === r.name);
        if (!x) { const c = await botApi("POST", `/guilds/${GUILD}/roles`, { name: r.name, permissions: "0", color: r.color ?? 0, mentionable: true, hoist: false }); x = c.ok ? c.j : null; res.push({ name: r.name, status: c.status }); }
        if (x) ids[r.key] = x.id;
      }
      if (b.save !== false) await setState("ping_roles", JSON.stringify(ids));
      return { ids, res };
    }
    case "find_members": { const r = await botApi("GET", `/guilds/${GUILD}/members/search?limit=25&query=${encodeURIComponent(b.query ?? "")}`); return (r.j ?? []).map?.((m: any) => ({ id: m.user.id, name: m.user.username, bot: !!m.user.bot, roles: m.roles })) ?? r; }
    case "assign": { const out: unknown[] = []; for (const u of b.users ?? []) for (const r of b.roles ?? []) out.push((await botApi("PUT", `/guilds/${GUILD}/members/${u}/roles/${r}`)).status); return out; }
    case "role_edit": { const out: unknown[] = []; for (const id of b.ids ?? []) out.push((await botApi("PATCH", `/guilds/${GUILD}/roles/${id}`, b.payload)).status); return out; }
    case "say": return await botApi("POST", `/channels/${b.channel}/messages`, b.payload);
    case "edit": return await botApi("PATCH", `/channels/${b.channel}/messages/${b.message}`, b.payload);
    case "pin": return await botApi("PUT", `/channels/${b.channel}/pins/${b.message}`);
    case "delete": return await botApi("DELETE", `/channels/${b.channel}/messages/${b.message}`);
    case "channel": return await botApi("POST", `/guilds/${GUILD}/channels`, b.payload);
    case "channel_edit": return await botApi("PATCH", `/channels/${b.channel}`, b.payload);
    case "messages": { const r = await botApi("GET", `/channels/${b.channel}/messages?limit=${b.limit ?? 5}`); return (r.j ?? []).map?.((m: any) => ({ id: m.id, at: m.timestamp, by: m.author?.username, text: (m.content ?? "").slice(0, 200), embed: m.embeds?.[0]?.title, ...(b.full ? { content: m.content, embeds: m.embeds } : {}) })) ?? r; }
  }
  return { error: "unknown action" };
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
    // the scanner checks eBay's real daily limit and saves it; a bigger limit is used straight away
    const lim = Number((await getState("ebay_limit").catch(() => null)) ?? 0);
    if (lim >= 9000) { CFG.ebayDayStop = Math.round(lim * 0.95); CFG.ebayPerDay = Math.max(CFG.ebayPerDay, 1500); CFG.bookRefreshPerDay = 200; }
    await loadExhausted();
    let out: unknown;
    if (mode !== "run") {                                  // SQL: public.owner_tool / public.owner_call('deal-engine','?mode=health','{}') add the key
      const k = await getState("owner_key");
      if (!k || req.headers.get("x-owner-key") !== k) return Response.json({ error: "owner key needed" }, { status: 403 });
    }
    if (mode === "discord") out = await discordAdmin(await req.json().catch(() => ({})));
    else if (mode === "unpost") {
      const id = u.searchParams.get("msg") ?? "";
      if (!/^(\d{5,25}:)?\d{5,25}$/.test(id)) return Response.json({ error: "bad message id" }, { status: 400 });
      const [ch, m] = id.split(":");
      const r = m ? await botApi("DELETE", `/channels/${ch}/messages/${m}`) : await fetch(`${WEBHOOK()}/messages/${id}`, { method: "DELETE" });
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
    else if (mode === "scouttest") {                       // POST {list:[{title,price,merchant}]}: which would the second look pick? (no posts, no writes)
      const b = await req.json().catch(() => ({})), list = (b.list ?? []).slice(0, 100);
      const p = await scoutPick(list);
      out = { n: list.length, picks: (p ?? []).map((i) => list[i]), failed: !p };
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

// for tests (tools/edge/engine_test.mjs)
export const _t = { READ_PROMPT, soldCount, routeAndPost, keeps, scoutable, ramFix, gate, matchRestock, isMoney, moneyKey, netSale, buyerFee, profitOf, laneOf, mathsGate, card, restockCard, extrasOf, sourcesNow, readCamel, readHot, mkeyOf };
