// Offline unit checks for validate.js and safety.js (no keys, no network).
//   node scripts/test-validate.js
const assert = require("assert");
const v = require("../server/validate");
const safety = require("../server/safety");

let passed = 0;
function check(name, fn) {
  try { fn(); passed++; } catch (err) { console.error(`✗ ${name}\n  ${err.message}`); process.exitCode = 1; }
}

const transcript = "Doctor: Main Augmentin 625 likh raha hoon — twice a day, after food, five days. Aur Pan D — once daily, subah breakfast se pehle.";

check("quote found (exact)", () => assert(v.quoteFound("Augmentin 625 likh raha hoon — twice a day, after food", transcript)));
check("quote found (small spelling diff)", () => assert(v.quoteFound("Augmentin 625 likh rahaa hun twice a day after food", transcript)));
check("quote not found (invented)", () => assert(!v.quoteFound("Paracetamol 650 TDS for three days", transcript)));

check("frequency BD → 2", () => assert.strictEqual(v.normaliseFrequency({ source_quote: "Augmentin BD x 5 days", times_per_day: null }).times_per_day, 2));
check("frequency TDS → 3", () => assert.strictEqual(v.normaliseFrequency({ source_quote: "Dolo TDS", times_per_day: null }).times_per_day, 3));
check("'twice a day' does not invent morning/evening", () => assert.deepStrictEqual(v.normaliseFrequency({ source_quote: "Augmentin twice a day after food", timing: ["morning", "evening"] }).timing, []));
check("'subah breakfast se pehle' keeps morning", () => assert.deepStrictEqual(v.normaliseFrequency({ source_quote: "Pan D once daily subah breakfast se pehle", timing: ["morning"] }).timing, ["morning"]));
check("SOS → when_needed", () => assert.strictEqual(v.normaliseFrequency({ source_quote: "Dolo 650 SOS", times_per_day: null }).when_needed, true));

check("known name high", () => assert(v.knownNameScore("Augmentin 625") >= 0.8));
check("unknown name low", () => assert(v.knownNameScore("Zorbatex 300") < 0.8));

check("strip: Augmentin 625 Duo ≈ Augmentin 625", () => assert(v.namesMatch("Augmentin 625 Duo", "Augmentin 625")));
check("strip: Pan-D ≈ Pan D", () => assert(v.namesMatch("Pan-D", "Pan D")));
check("strip: Pan 40 ≠ Pan D", () => assert(!v.namesMatch("Pan 40", "Pan D")));
check("strip: Azithral 500 ≠ Augmentin 625", () => assert(!v.namesMatch("Azithral 500", "Augmentin 625")));

check("plausible: 60 words in 30 s", () => assert(v.transcriptPlausible("word ".repeat(60), 30)));
check("implausible: 60 words in 2 s", () => assert(!v.transcriptPlausible("word ".repeat(60), 2)));

check("validation drops item without source", () => {
  const { result, dropped } = v.validateConsultation({
    transcript,
    instructions: {
      medicines: [
        { name: "Augmentin 625", spoken_as: "Augmentin 625", times_per_day: 2, timing: ["morning", "night"], food: "after", days: 5, when_needed: false, source_quote: "Augmentin 625 likh raha hoon — twice a day, after food, five days", confidence: "high", dose: "1 tablet" },
        { name: "Paracetamol", spoken_as: "Paracetamol", times_per_day: 3, timing: [], food: null, days: 3, when_needed: false, source_quote: "Paracetamol TDS three days", confidence: "high" },
      ],
      avoid: [], warning_signs: [], follow_up: null, unclear: [],
    },
    explanation: { language: "hi", script: "Doctor ne bola — Augmentin 625 aur Paracetamol." },
  }, "hi", { voicedSecs: 20 });
  assert.strictEqual(dropped, 1);
  assert.strictEqual(result.instructions.medicines.length, 1);
  assert.strictEqual(result.instructions.medicines[0].dose, null, "invented dose removed");
  assert(!/Paracetamol/.test(result.explanation.script), "script rebuilt without dropped item");
  assert(result.explanation.script.endsWith("Kuch poochna ho toh mic dabakar boliye."));
});

check("low-confidence name → low_confidence line", () => {
  const { result } = v.validateConsultation({
    transcript: "Doctor: Zorbatex 300 twice a day for five days.",
    instructions: { medicines: [{ name: "Zorbatex 300", spoken_as: "Zorbatex 300", times_per_day: 2, timing: [], food: null, days: 5, when_needed: false, source_quote: "Zorbatex 300 twice a day for five days", confidence: "high" }], avoid: [], warning_signs: [], follow_up: null, unclear: [] },
    explanation: { language: "hi", script: "Doctor ne bola — Zorbatex 300, din mein do baar, paanch din." },
  }, "hi", { voicedSecs: 5 });
  assert.strictEqual(result.instructions.medicines[0].confidence, "low");
  assert(result.explanation.script.includes("Ek dawai ka naam saaf nahi suna."));
});

check("shortened name restored from the doctor's words (Pan → Pan D)", () => {
  const { result } = v.validateConsultation({
    transcript: "Doctor: Aur Pan D bhi, once daily subah breakfast se pehle, paanch din.",
    instructions: { medicines: [{ name: "Pan", spoken_as: "Pan", times_per_day: 1, timing: ["morning"], food: "before", days: 5, when_needed: false, source_quote: "Pan D bhi, once daily subah breakfast se pehle, paanch din", confidence: "high" }], avoid: [], warning_signs: [], follow_up: null, unclear: [] },
    explanation: { language: "hi", sentences: [] },
  }, "hi", { voicedSecs: 10 });
  assert.strictEqual(result.instructions.medicines[0].name, "Pan D");
});

check("no medicines → needsRetry", () => {
  const { result } = v.validateConsultation({ transcript: "", instructions: { medicines: [] }, explanation: { script: "" } }, "hi");
  assert.strictEqual(result.needsRetry, true);
});

check("script capped at 110 words", () => {
  const long = "Doctor ne bola — " + "Augmentin 625 khaane ke baad lena hai. ".repeat(40);
  assert(v.wordCount(v.finaliseScript(long, { medicines: [] }, "hi")) <= 110);
});

check("emergency: seene mein dard", () => assert(safety.isEmergency("Mujhe seene mein dard ho raha hai")));
check("emergency: Devanagari साँस नहीं", () => assert(safety.isEmergency("मुझे साँस नहीं आ रही")));
check("emergency: chest pain", () => assert(safety.isEmergency("I have chest pain")));
check("not emergency", () => assert(!safety.isEmergency("Badi goli kab leni hai?")));
check("yes/no", () => assert(safety.isYes("Haan ji") && safety.isNo("nahi") && !safety.isYes("nahi")));

console.log(`${passed} checks passed${process.exitCode ? " (some failed)" : ""}`);
