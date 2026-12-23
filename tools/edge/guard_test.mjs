// node tools/edge/guard_test.mjs   (offline tests for the pre-post checks; examples are real listings from Dec 2026)
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../.."), dir = `${root}/supabase/functions/ebay-scanner`;
const out = mkdtempSync(path.join(tmpdir(), "guard-"));
for (const f of ["guards.ts", "logic.ts"]) writeFileSync(path.join(out, f), readFileSync(`${dir}/${f}`, "utf8").replaceAll('"./logic.ts"', '"./logic.js"'));
try { execSync(`tsc ${out}/guards.ts ${out}/logic.ts --target es2022 --module es2022 --skipLibCheck --outDir ${out}`, { stdio: "pipe" }); } catch (e) { console.log(String(e.stdout)); }
writeFileSync(path.join(out, "package.json"), '{"type":"module"}');
const G = await import(path.join(out, "guards.js")), L = await import(path.join(out, "logic.js"));
const C = JSON.parse(readFileSync(`${root}/categories.json`, "utf8")), cat = (id) => C.categories.find((c) => c.id === id);
let ok = 0, bad = 0;
const is = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log(`✗ ${n}: got ${JSON.stringify(g)}, want ${JSON.stringify(w)}`); } };
function go(id, title, allIn, description, extra = {}, aspects = []) {
  const ctx = L.newCtx(C), c = cat(id);
  const cand = L.triage(ctx, c, { itemId: "v1|1|0", title, price: { value: String(allIn) }, seller: { feedbackScore: 50, feedbackPercentage: "100" }, itemLocation: { country: "GB" }, shippingOptions: [{ shippingCost: { value: "0" } }], buyingOptions: ["FIXED_PRICE"], condition: "Used" });
  if (!cand) return { triage: false };
  const r = G.guard(C, c, cand, { conditionId: "3000", condition: "Used", description, localizedAspects: aspects.map(([name, value]) => ({ name, value })), ...extra });
  return { reject: !!r.reject, why: r.reject, model: r.cand.model, noPad: r.noPad };
}
const rej = (n, ...a) => is(n, go(...a).reject, true), keep = (n, ...a) => { const r = go(...a); is(n + (r.why ? ` (${r.why})` : ""), r.reject, false); };
rej("for parts condition", "ps5", "Sony PlayStation 5 PS5 Blu-Ray Home Console Wi-Fi 825GB", 200, "PS5 console", { conditionId: "7000" });
rej("photo scam 1", "ps5", "Sony PlayStation 5 White Home Console with Controller", 328, "This listing is for a printed photograph only. You will receive a photo.");
rej("photo scam 2", "ps5", "Sony PlayStation 5 PS5 Home Console 1TB HDMI DualSense Controller", 380, "Please note this is only a paper copy of a PS5.");
rej("photo scam 3", "ps5", "Sony PS5 PlayStation 5 White/Black with DualSense console", 328, "You are buying a picture of the console, not the actual console");
rej("crashes", "ps5", "PlayStation 5 Disc Edition 825GB", 300, "Console works but crashes while playing games.");
rej("overheats", "xboxsx", "Microsoft Xbox Series X Home Console Black 4K", 300, "It has an overheating issue after 20 minutes. Comes with controller");
rej("hdmi loose", "ps5", "PS5 Slim Digital 1TB console", 349, "The HDMI port is a bit loose and temperamental");
rej("hdmi slightly faulty", "xboxsx", "Microsoft Xbox Series X Black Blu-Ray Compatible console", 426, "Has a slightly faulty HDMI port. With controller.");
rej("shuts off", "ps5", "Sony PS5 Disc 1TB console", 296, "Turns on but shuts off after 5-10 minutes");
rej("safe mode", "ps5", "Sony PlayStation 5 PS5 Home Console White", 335, "stuck in safe mode");
rej("does not work", "ps5", "Sony PlayStation 5 Blu-Ray Edition Home Console", 327, "This PS5 does not work at all");
keep("no overheating", "ps5", "Sony PlayStation 5 Disc Edition 825GB console", 380, "Never overheats, no crashing or freezing. Works perfectly with controller and cables.");
keep("return wording", "ps5", "Sony PlayStation 5 Disc Edition 825GB console", 380, "Fully working. If it does not work contact me for a refund.");
keep("photo wording", "ps5", "Sony PlayStation 5 Disc Edition 825GB console", 380, "The photo is of the actual console. Please see the pictures. Photos are of the item you will receive. Includes controller.");
keep("disc won't be included", "ps5", "Sony PlayStation 5 Disc Edition 825GB console", 380, "Great condition, doesn't freeze. Games not included.");
is("digital in the description", go("ps5", "Sony PlayStation 5 Slim Console White/Black with DualSense Controller", 380, "This is the digital edition so no disc drive").model, "PS5 Slim Digital");
is("digital in item specifics", go("ps5", "PlayStation 5 Slim Console and Controller with box mint condition", 380, "Great console", {}, [["Model", "Sony PlayStation 5 Digital Edition"]]).model, "PS5 Slim Digital");
is("really a disc one", go("ps5", "Sony PlayStation 5 Slim Disc Edition Console 1TB", 380, "PS5 slim disc edition, can also play digital games", {}, [["Model", "Sony PlayStation 5 Slim Blu-Ray Edition"]]).model, "PS5 Slim Disc");
is("detachable drive mention stays disc", go("ps5", "Sony PlayStation 5 Slim Disc Edition Console 1TB", 380, "disc edition, not the digital version").model, "PS5 Slim Disc");
rej("no controller, thin", "ps5", "PS5 Slim Disc Edition 1TB", 450, "No controller included, console and wires only");
const np = go("ps5", "PS5 Slim Disc Edition 1TB", 380, "Console only, no controller"); is("no controller but cheap", [np.reject, np.noPad], [false, true]);
is("controller in title wins", go("ps5", "PS5 Slim Disc Edition 1TB with controller", 450, "console only used twice").noPad, false);
is("Stage Tour guitar dropped", go("ps5", "Ps5 Stage Tour Kramer Bundle NEW", 221, "").triage, false);
is("Xbox in the PS5 list dropped", go("ps5", "Xbox Series S Video Game Console With PS5 Controller and Brook Adapter", 322, "").triage, false);
is("distance", ["Sheffield · S10", "Leeds · LS6", "London · E3", "Glasgow · G12", null, "Doncaster · DN4", "Southampton · SO15"].map(G.distance), ["near", "near", "far", "far", null, "near", "far"]);
console.log(`${ok}/${ok + bad} guard tests passed`);
process.exit(bad ? 1 : 0);
