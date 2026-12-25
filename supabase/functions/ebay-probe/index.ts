// Owner-only eBay search tool (official Browse API, read only): used by Claude to test ideas before building them.
// SQL: select public.owner_call('ebay-probe','','{"s":[{"q":"ps5 console","cat":"139971","filter":"price:[200..400],priceCurrency:GBP","sort":"price","limit":50,"show":10}],"items":["v1|123|0"]}'::jsonb);
// Up to 12 searches and 12 item look-ups a call; every eBay call is counted in api_usage like the live scanners.
// deno-lint-ignore-file no-explicit-any
type Any = any;
const SB_URL = Deno.env.get("SUPABASE_URL")!, SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const sb = async (p: string, init: RequestInit = {}) => { const r = await fetch(`${SB_URL}/rest/v1/${p}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } }), t = await r.text(); if (!r.ok) throw new Error(`db ${r.status}: ${t.slice(0, 160)}`); return t ? JSON.parse(t) : null; };
const day = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
Deno.serve(async (req) => {
  try {
    const st = Object.fromEntries((await sb("bot_state?select=key,value&key=in.(owner_key,ebay_app_token)")).map((r: Any) => [r.key, r.value]));
    if (!st.owner_key || req.headers.get("x-owner-key") !== st.owner_key) return Response.json({ error: "owner key needed" }, { status: 403 });
    const tk = JSON.parse(st.ebay_app_token ?? "{}"), b = await req.json().catch(() => ({}));
    if (!tk.t || Date.parse(tk.exp) < Date.now() + 30000) return Response.json({ error: "eBay token not fresh" });
    let calls = 0;
    const eb = (p: string) => { calls++; return fetch(`https://api.ebay.com/buy/browse/v1/${p}`, { headers: { Authorization: `Bearer ${tk.t}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB", ...(b.postcode ? { "X-EBAY-C-ENDUSERCTX": `contextualLocation=country%3DGB%2Czip%3D${encodeURIComponent(b.postcode)}` } : {}) }, signal: AbortSignal.timeout(20000) }); };
    const out: Any[] = await Promise.all((b.s ?? []).slice(0, 12).map(async (s: Any) => {
      const p = new URLSearchParams({ limit: String(s.limit ?? 50) });
      for (const [k, v] of [["q", s.q], ["category_ids", s.cat], ["filter", s.filter], ["sort", s.sort], ["offset", s.offset], ["fieldgroups", s.fg], ["aspect_filter", s.aspect]]) if (v) p.set(k as string, String(v));
      const r = await eb(`item_summary/search?${p}`), j = await r.json().catch(() => ({}));
      if (!r.ok) return { q: s.q ?? s.cat, http: r.status, err: JSON.stringify(j.errors ?? j).slice(0, 300) };
      const re = s.re ? new RegExp(s.re, "i") : null, no = s.no ? new RegExp(s.no, "i") : null;
      const all = (j.itemSummaries ?? []).filter((i: Any) => (!re || re.test(i.title)) && !(no && no.test(i.title)));
      return { q: s.q ?? s.cat, total: j.total, got: (j.itemSummaries ?? []).length, match: all.length, warn: j.warnings?.map((w: Any) => w.message), ref: s.fg ? j.refinement : undefined,
        rows: all.slice(0, s.show ?? 10).map((i: Any) => ({ id: i.itemId, t: String(i.title).slice(0, 90), p: Number(i.price?.value), s: Number(i.shippingOptions?.[0]?.shippingCost?.value ?? -1), was: Number(i.marketingPrice?.originalPrice?.value ?? 0) || undefined, c: i.condition, by: i.seller?.username ? `${i.seller.username} (${i.seller.feedbackScore}, ${i.seller.feedbackPercentage}%)` : undefined,
          bo: i.buyingOptions?.join("+"), at: i.itemLocation?.postalCode, d: i.itemCreationDate?.slice(0, 16), coupon: i.availableCoupons || undefined, dist: i.distanceFromPickupLocation?.value, end: i.itemEndDate?.slice(0, 16), bid: i.currentBidPrice?.value, bids: i.bidCount })) };
    }));
    const items = await Promise.all((b.items ?? []).slice(0, 12).map(async (id: string) => { const r = await eb(`item/${encodeURIComponent(id)}`), j = await r.json().catch(() => ({})); return r.ok ? (b.full ? j : { t: j.title, p: j.price?.value, sold: j.estimatedAvailabilities?.[0]?.estimatedSoldQuantity, left: j.estimatedAvailabilities?.[0]?.estimatedAvailableQuantity, st: j.estimatedAvailabilities?.[0]?.estimatedAvailabilityStatus, c: j.condition, coupons: j.availableCoupons, by: j.seller?.username, type: j.seller?.sellerAccountType, desc: String(j.shortDescription ?? "").slice(0, 300) }) : { id, http: r.status }; }));
    await sb("rpc/bump_usage", { method: "POST", body: JSON.stringify({ p_day: day(), p_rows: [{ name: "ebay", calls, limited: 0 }] }) }).catch(() => {});
    return Response.json({ calls, out, items });
  } catch (e) { return Response.json({ error: (e as Error).message }, { status: 500 }); }
});
