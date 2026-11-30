// Web chat controller: first-run sequence, header menus, mic/photo/text input, and
// the conversation flow. Each step tries the live API first; if the server is offline,
// busy or out of quota, that step is completed with the offline demo (offline.js).
import {
  el, MessageList, TextBubble, VoiceBubble, ImageBubble, SystemBubble,
  DaySeparator, CardBubble, WarningCard,
} from "./ui.js";
import { Recorder, RecorderError, MIN_SECONDS, formatTime } from "./recorder.js";
import { stopAll } from "./player.js";
import { post, Fallback, blobToBase64, audioSrcOf } from "./api.js";
import * as offline from "./offline.js";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// ---- State -----------------------------------------------------------------
const state = {
  sessionId: null,
  language: sessionStorage.getItem("dnkb.lang") || "hi",
  // true once the user picks a language; until then replies follow the language they speak.
  languageChosen: sessionStorage.getItem("dnkb.langChosen") === "1",
  lastRecording: null,    // last question recording (in case it turns out to be a new consultation)
  mode: "offline",
  health: null,
  copy: null,
  languages: {},
  consultation: null,     // last consultation result shown to the user
  consultationAt: null,
  offlinePending: null,   // offline matcher's pending confirmation
  pendingRecording: null, // long recording waiting for "is this a new consultation?"
  chipTimer: null,        // question chip waiting for the user to speak
  busy: false,
};

// ---- DOM -------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const messages = new MessageList($("messages"));
const micBtn = $("micBtn");
const textInput = $("textInput");
const fileInput = $("fileInput");
const composeBar = $("compose");
const recordingBar = $("recordingBar");
const recTimer = $("recTimer");
const langChip = $("langChip");
const langMenu = $("langMenu");
const menuBtn = $("menuBtn");
const mainMenu = $("mainMenu");
const modeBadge = $("modeBadge");
const waSheet = $("waSheet");
const sheetBackdrop = $("sheetBackdrop");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Copy helpers ----------------------------------------------------------

/** Fixed lines exist in Hindi and English; every other language uses Hindi. */
/**
 * Language our words are shown in: the chosen language if it is fully translated, else its
 * fallback (Bhojpuri/Maithili/Urdu → Hindi), else Hindi.
 */
function lineLang(code = state.language) {
  const supported = state.copy?.supported || ["hi", "en"];
  if (supported.includes(code)) return code;
  const fb = state.languages[code]?.fallback;
  return fb && supported.includes(fb) ? fb : "hi";
}
const line = (key) => state.copy.lines[key]?.[lineLang()] ?? state.copy.lines[key]?.hi ?? "";
/** Interface words in the current language. */
const ui = () => state.copy.ui[lineLang()] || state.copy.ui.hi;
const speechLangFor = (code) => state.languages[code]?.speechRecognitionCode || "hi-IN";

/** Words that live in the HTML (header, input bar) follow the language too. */
function applyStaticText() {
  const u = ui();
  document.documentElement.lang = lineLang();
  document.querySelector(".subtitle").textContent = u.subtitle;
  textInput.placeholder = u.placeholder;
  textInput.setAttribute("aria-label", u.placeholder);
  $("cancelRecBtn").textContent = u.cancel;
  $("recHint").textContent = u.recordHint;
}

/** Incoming voice note (+ text) for a fixed line: pre-generated audio, device voice as fallback. */
function sayLine(key, { withText = true, autoplay = true } = {}) {
  const text = line(key);
  messages.add(VoiceBubble({
    audioSrc: `/audio/${lineLang()}/${key}.mp3`,
    speakText: text,
    speechLang: speechLangFor(state.language),
    autoplay,
  }), "in");
  if (withText) messages.add(TextBubble(text, "in"), "in");
}

/** Incoming voice note for any reply object { text, audio?, audioUrl? }. */
function sayReply(reply, { withText = true, language } = {}) {
  messages.add(VoiceBubble({
    audioSrc: audioSrcOf(reply),
    speakText: reply.text,
    speechLang: speechLangFor(language || state.language),
    autoplay: true,
  }), "in");
  if (withText) messages.add(TextBubble(reply.text, "in"), "in");
}

function system(text) {
  messages.add(SystemBubble(text), "center");
}

/** The server detected the language the user speaks; follow it unless they chose one. */
function followLanguage(code) {
  if (code && !state.languageChosen && code !== state.language && state.languages[code]) setLanguage(code);
}

/** Only send a language when the user explicitly chose it. */
const chosenLanguage = () => (state.languageChosen ? state.language : undefined);

// ---- Session ---------------------------------------------------------------
function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}
function ensureSession(fresh = false) {
  state.sessionId = (!fresh && sessionStorage.getItem("dnkb.sessionId")) || newId();
  sessionStorage.setItem("dnkb.sessionId", state.sessionId);
}

// ---- Mode badge ------------------------------------------------------------
function setMode(mode) {
  state.mode = ["direct", "gateway", "offline"].includes(mode) ? mode : "offline";
  const b = ui().badge[state.mode];
  modeBadge.dataset.mode = state.mode;
  modeBadge.querySelector(".label").textContent = b.label;
  modeBadge.querySelector(".tooltip").textContent = b.tooltip;
  modeBadge.setAttribute("aria-label", `${b.label}: ${b.tooltip}`);
}

async function refreshHealth() {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    state.health = await res.json();
    setMode(state.health.mode);
    // The server is still doing its first gateway check (up to 20 s): ask again soon.
    if (state.health.checking) setTimeout(refreshHealth, 3000);
  } catch {
    state.health = null;
    setMode("offline");
  }
}

modeBadge.addEventListener("click", () => modeBadge.classList.toggle("show-tip"));
modeBadge.addEventListener("blur", () => modeBadge.classList.remove("show-tip"));

/** A live step failed; tell the user (once per step) that demo data is being used. */
function noteFallback(f) {
  refreshHealth(); // the server may have switched mode (e.g. gateway went down)
  if (f.kind === "daily_limit") system(ui().dailyLimitFallback);
  else if (f.kind === "busy") system(ui().busyFallback);
  else if (f.kind === "offline" && state.mode !== "offline") {
    system(ui().busyFallback);
    setMode("offline");
  }
}

function showClientError(code) {
  system(ui().errors[code] || ui().errors.bad_audio);
}

// ---- Menus -----------------------------------------------------------------
function closeMenus() {
  for (const [menu, btn] of [[langMenu, langChip], [mainMenu, menuBtn]]) {
    menu.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  }
}
function toggleMenu(menu, btn) {
  const open = menu.hidden;
  closeMenus();
  if (open) {
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    menu.querySelector("button")?.focus();
  }
}
document.addEventListener("click", (e) => {
  if (!e.target.closest(".popup-menu, #langChip, #menuBtn, .chip")) closeMenus();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeMenus(); closeSheet(); }
});

function buildLanguageMenu() {
  langMenu.replaceChildren(...Object.entries(state.languages).map(([code, l]) =>
    el("button", {
      type: "button", role: "menuitemradio", "aria-checked": String(code === state.language),
      onclick: () => { closeMenus(); setLanguage(code, true); },
    }, el("span", {}, l.nativeName), el("span", { class: "sub" }, l.name))));
}

function setLanguage(code, announce = false) {
  if (!state.languages[code]) code = "hi";
  state.language = code;
  sessionStorage.setItem("dnkb.lang", code);
  langChip.textContent = `${state.languages[code].nativeName} ▾`;
  langChip.setAttribute("aria-label", `Language: ${state.languages[code].name}`);
  buildLanguageMenu();
  buildMainMenu();
  applyStaticText();
  if (announce) {
    state.languageChosen = true;
    sessionStorage.setItem("dnkb.langChosen", "1");
    if (!state.consultation) {
      // Nothing happened yet: start the conversation again, fully in the new language.
      firstRun();
    } else {
      system(ui().languageChanged + state.languages[code].nativeName);
      showNextChips();
    }
  }
}

function buildMainMenu() {
  const m = ui().menu;
  const items = [
    [m.newConsultation, newConsultation],
    [m.reminder, runReminder],
    [m.delete, deleteData],
    [m.whatsapp, openSheet],
  ];
  mainMenu.replaceChildren(...items.map(([label, fn]) =>
    el("button", { type: "button", role: "menuitem", onclick: () => { closeMenus(); fn(); } }, label)));
}

langChip.addEventListener("click", () => toggleMenu(langMenu, langChip));
menuBtn.addEventListener("click", () => toggleMenu(mainMenu, menuBtn));

// ---- WhatsApp sheet --------------------------------------------------------
function openSheet() {
  const w = ui().whatsapp;
  const wa = state.health?.whatsapp || {};
  const close = el("button", { class: "icon-btn close", type: "button", "aria-label": "Close", onclick: closeSheet }, "✕");
  const parts = [el("div", { class: "grabber" }), close, el("h2", { id: "waTitle" }, w.title)];

  if (wa.enabled && wa.number && wa.joinCode) {
    const digits = wa.number.replace(/\D/g, "");
    const link = `https://wa.me/${digits}?text=${encodeURIComponent(wa.joinCode)}`;
    const copyBtn = el("button", { type: "button" }, w.copy);
    copyBtn.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(wa.joinCode); copyBtn.textContent = w.copied; } catch { /* ignore */ }
    });
    parts.push(
      el("p", { class: "number" }, wa.number),
      el("p", {}, w.intro),
      el("div", { class: "copy-box" }, el("code", {}, wa.joinCode), copyBtn),
      el("a", { class: "wa-open", href: link, target: "_blank", rel: "noopener" }, w.open),
      el("img", { class: "qr", src: "/api/whatsapp-qr.svg", alt: "QR code to open WhatsApp" }),
      el("p", { class: "note" }, w.note),
    );
  } else {
    // WhatsApp is not switched on: short "coming soon" + the reason, then back to the chat.
    parts[2] = el("h2", { id: "waTitle" }, `🔒 ${w.soonTitle}`);
    parts.push(
      el("p", {}, w.soonReason),
      el("button", { class: "wa-open", type: "button", onclick: closeSheet }, w.soonCta),
    );
  }
  waSheet.replaceChildren(...parts);
  waSheet.hidden = false;
  sheetBackdrop.hidden = false;
  close.focus();
}
function closeSheet() {
  waSheet.hidden = true;
  sheetBackdrop.hidden = true;
}
sheetBackdrop.addEventListener("click", closeSheet);

// ---- Input: text -----------------------------------------------------------
textInput.addEventListener("input", () => {
  const has = textInput.value.trim().length > 0;
  micBtn.classList.toggle("has-text", has);
  micBtn.setAttribute("aria-label", has ? "Send message" : "Record voice message");
});
textInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); sendText(); }
});

function sendText() {
  const text = textInput.value.trim();
  if (!text) return;
  textInput.value = "";
  textInput.dispatchEvent(new Event("input"));
  messages.add(TextBubble(text, "out"), "out");
  onText(text);
}

// ---- Input: photo ----------------------------------------------------------
$("attachBtn").addEventListener("click", () => fileInput.click());
if (matchMedia("(pointer: coarse)").matches) fileInput.setAttribute("capture", "environment");
fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (!file) return;
  messages.add(ImageBubble(URL.createObjectURL(file), "out"), "out");
  runStrip({ blob: file, mimeType: file.type });
});

// ---- Input: microphone -----------------------------------------------------
const recorder = new Recorder({
  onTick: (s) => { recTimer.textContent = formatTime(s); },
  onAutoStop: () => { system(ui().recordingAutoStopped); stopRecording(); },
});
let recognition = null; // browser speech recognition running alongside question recordings
let recordTipShown = sessionStorage.getItem("dnkb.recordTip") === "1";

function showRecordingUI(on) {
  composeBar.hidden = on;
  recordingBar.hidden = !on;
  micBtn.classList.toggle("recording", on);
  micBtn.setAttribute("aria-label", on ? "Stop recording and send" : "Record voice message");
}

async function startRecording() {
  stopAll();
  clearChipTimer();
  try {
    await recorder.start();
    showRecordingUI(true);
    // After a consultation, recordings are usually questions: also run the browser's
    // speech recognition so the question can still be answered if live AI is unavailable.
    if (state.consultation) recognition = offline.startRecognition(speechLangFor(state.language));
  } catch (err) {
    showRecordingUI(false);
    const code = err instanceof RecorderError ? err.code : "failed";
    system(code === "unsupported" ? ui().noOfflineVoice : ui().micDenied);
    textInput.focus();
  }
}

async function stopRecording() {
  if (!recorder.active) return;
  const result = await recorder.stop();
  showRecordingUI(false);
  const rec = recognition;
  recognition = null;
  if (!result) { rec?.abort(); return; }
  if (result.durationSec < MIN_SECONDS || result.blob.size === 0) {
    rec?.abort();
    system(ui().recordingTooShort);
    return;
  }
  messages.add(VoiceBubble({
    audioSrc: URL.createObjectURL(result.blob),
    duration: result.durationSec,
    dir: "out",
  }), "out");
  result.recognizedText = rec ? await rec.stop() : null;
  onRecording(result);
}

$("cancelRecBtn").addEventListener("click", async () => {
  await recorder.cancel();
  recognition?.abort();
  recognition = null;
  showRecordingUI(false);
});

micBtn.addEventListener("click", () => {
  if (textInput.value.trim()) return sendText();
  if (recorder.active) return stopRecording();
  if (!recordTipShown && !state.consultation) {
    recordTipShown = true;
    sessionStorage.setItem("dnkb.recordTip", "1");
    system(ui().tipRecord);
  }
  startRecording();
});

/** Pulse the mic for ~3 s to invite the user to speak. */
function pulseMic() {
  micBtn.classList.remove("attention");
  void micBtn.offsetWidth; // restart the animation
  micBtn.classList.add("attention");
  setTimeout(() => micBtn.classList.remove("attention"), 3000);
}

function clearChipTimer() {
  if (state.chipTimer) {
    clearTimeout(state.chipTimer);
    state.chipTimer = null;
  }
}

// ---- Chips -----------------------------------------------------------------
function showStartChips() {
  const c = ui().chips;
  messages.showChips([
    { label: c.sample, onClick: useSample },
    { label: c.record, onClick: () => micBtn.click() },
    { label: c.language, onClick: () => toggleMenu(langMenu, langChip) },
  ]);
}

function showRetryChips() {
  const c = ui().chips;
  messages.showChips([
    { label: c.sample, onClick: useSample },
    { label: c.recordAgain, onClick: () => micBtn.click() },
  ]);
}

function showNextChips() {
  const c = ui().chips;
  messages.showChips([
    { label: c.stripCorrect, onClick: () => sampleStrip("correct") },
    { label: c.stripWrong, onClick: () => sampleStrip("wrong") },
    { label: c.ownPhoto, onClick: () => fileInput.click() },
    { label: c.qFood, onClick: () => askChip(c.qFood) },
    { label: c.qDays, onClick: () => askChip(c.qDays) },
    { label: c.qStop, onClick: () => askChip(c.qStop) },
    { label: c.reminder, onClick: runReminder },
  ]);
}

function showYesNoChips(onYes, onNo) {
  const c = ui().chips;
  messages.showChips([
    { label: c.yes, onClick: () => { messages.add(TextBubble(c.yes.replace(/^\S+\s/, ""), "out"), "out"); onYes(); } },
    { label: c.no, onClick: () => { messages.add(TextBubble(c.no.replace(/^\S+\s/, ""), "out"), "out"); onNo(); } },
  ]);
}

/** Question chip: show the question, invite the user to say it; send as text if they don't. */
function askChip(label) {
  const q = label.replace(/^❓\s*/, "");
  messages.add(TextBubble(q, "out"), "out");
  system(ui().askNow);
  pulseMic();
  clearChipTimer();
  state.chipTimer = setTimeout(() => {
    state.chipTimer = null;
    runQuestion({ text: q });
  }, 3000);
}

// ---- Steps: consultation ------------------------------------------------------

async function useSample() {
  messages.add(VoiceBubble({ audioSrc: "/samples/consultation.mp3", dir: "out", duration: null }), "out");
  let blob = null;
  if (state.mode !== "offline") {
    try { blob = await (await fetch("/samples/consultation.mp3")).blob(); } catch { /* use offline */ }
  }
  runConsultation({ blob, mimeType: "audio/mpeg", isSample: true });
}

async function runConsultation({ blob, mimeType, isSample = false }) {
  state.pendingRecording = null;
  messages.add(TextBubble(line("received"), "in"), "in");
  messages.showTyping(ui().typing.understanding);
  let result;
  try {
    if (!blob) throw new Fallback("offline");
    result = await post("/api/consultation", {
      sessionId: state.sessionId,
      audioBase64: await blobToBase64(blob),
      mimeType,
      patientLanguage: chosenLanguage(),
    }, state.mode);
  } catch (err) {
    if (!(err instanceof Fallback)) throw err;
    if (err.kind === "client") {
      messages.hideTyping();
      showClientError(err.code);
      showRetryChips();
      return;
    }
    noteFallback(err);
    if (!isSample) system(ui().offlineOwnRecording);
    await wait(1200); // let the "understanding" indicator be seen
    result = await offline.consultation();
  }
  messages.hideTyping();
  renderConsultation(result);
}

function renderConsultation(res) {
  followLanguage(res.language);
  if (res.needsRetry) {
    sayLine("retry");
    showRetryChips();
    return;
  }
  // The AI understood the message as something else (a greeting, a question…): reply to that.
  if (res.messageType && res.messageType !== "consultation") {
    sayReply(res.reply);
    showStartChips();
    return;
  }
  state.consultation = res;
  state.consultationAt = new Date();
  state.offlinePending = null;
  messages.add(VoiceBubble({
    audioSrc: audioSrcOf(res.explanation),
    speakText: res.explanation.script,
    speechLang: speechLangFor(res.explanation.language || state.language),
    caption: res.explanation.script,
    autoplay: true,
  }), "in");
  messages.add(CardBubble(res.card.lines, res.card.follow_up_line, ui().cardTitle), "in");
  showNextChips();
}

// ---- Steps: strip photo ---------------------------------------------------------

async function sampleStrip(kind) {
  const src = `/samples/strip-${kind}.jpg`;
  messages.add(ImageBubble(src, "out"), "out");
  let blob = null;
  if (state.mode !== "offline") {
    try { blob = await (await fetch(src)).blob(); } catch { /* use offline */ }
  }
  runStrip({ blob, mimeType: "image/jpeg", sampleKind: kind });
}

async function runStrip({ blob, mimeType, sampleKind = null }) {
  if (!state.consultation) {
    sayLine("no_consultation");
    showStartChips();
    return;
  }
  if (blob && (!/^image\//.test(mimeType || ""))) { showClientError("bad_image"); return; }
  if (blob && blob.size > MAX_IMAGE_BYTES) { showClientError("image_too_large"); return; }

  messages.showTyping(ui().typing.listening);
  let res;
  try {
    if (!blob) throw new Fallback("offline");
    res = await post("/api/check-strip", {
      sessionId: state.sessionId,
      imageBase64: await blobToBase64(blob),
      mimeType,
    }, state.mode);
  } catch (err) {
    if (!(err instanceof Fallback)) throw err;
    messages.hideTyping();
    if (err.kind === "client") { showClientError(err.code); return; }
    noteFallback(err);
    if (!sampleKind) {
      system(ui().offlineOwnPhoto);
      showNextChips();
      return;
    }
    await wait(800);
    res = await offline.strip(sampleKind, state.language);
  }
  messages.hideTyping();
  sayReply(res.reply, { withText: !res.warning });
  if (res.warning) messages.add(WarningCard(res.reply.text), "in");
  showNextChips();
}

// ---- Steps: questions -------------------------------------------------------------

function onRecording(result) {
  if (!state.consultation) {
    runConsultation({ blob: result.blob, mimeType: result.mimeType });
    return;
  }
  // No length rules: the AI decides whether this is a question or a new consultation.
  state.lastRecording = result;
  runQuestion({ blob: result.blob, mimeType: result.mimeType, recognizedText: result.recognizedText });
}

function onText(text) {
  clearChipTimer();
  state.lastRecording = null;
  if (state.pendingRecording) {
    const rec = state.pendingRecording;
    state.pendingRecording = null;
    messages.clearChips();
    if (offline.isYes(text)) return runConsultation({ blob: rec.blob, mimeType: rec.mimeType });
    if (offline.isNo(text)) return runQuestion({ blob: rec.blob, mimeType: rec.mimeType, recognizedText: rec.recognizedText });
  }
  runQuestion({ text });
}

async function runQuestion({ text, blob, mimeType, recognizedText }) {
  clearChipTimer();
  // Emergency words always win, in code, before anything else.
  const heard = text || recognizedText;
  if (heard && offline.isEmergency(heard)) {
    renderAnswer({ emergency: true, reply: { text: line("emergency"), audioUrl: `/audio/${lineLang()}/emergency.mp3` } });
    return;
  }
  if (!state.consultation) {
    sayLine("no_consultation");
    showStartChips();
    return;
  }
  messages.showTyping(ui().typing.listening);
  let res;
  try {
    const body = { sessionId: state.sessionId, patientLanguage: chosenLanguage() };
    if (text) body.text = text;
    else if (blob) Object.assign(body, { audioBase64: await blobToBase64(blob), mimeType });
    res = await post("/api/question", body, state.mode);
  } catch (err) {
    if (!(err instanceof Fallback)) throw err;
    if (err.kind === "client") {
      messages.hideTyping();
      showClientError(err.code);
      return;
    }
    noteFallback(err);
    const q = text || recognizedText;
    if (!q) {
      messages.hideTyping();
      if (!offline.recognitionSupported) system(ui().noOfflineVoice);
      else sayLine("ask_again");
      return;
    }
    await wait(600);
    res = offline.answer(q, {
      consultation: state.consultation,
      lang: state.language,
      lines: state.copy.lines,
      textLang: lineLang(),
      pending: state.offlinePending,
      consultationAt: state.consultationAt,
    });
    state.offlinePending = res.pending;
  }
  messages.hideTyping();
  renderAnswer(res);
}

function renderAnswer(res) {
  followLanguage(res.language);
  // The AI heard a doctor giving new instructions: confirm before replacing the consultation.
  if (res.suggestNewConsultation && state.lastRecording) {
    const rec = state.lastRecording;
    state.pendingRecording = rec;
    sayReply(res.reply);
    showYesNoChips(
      () => runConsultation({ blob: rec.blob, mimeType: rec.mimeType }),
      () => { state.pendingRecording = null; sayLine("ask_again"); showNextChips(); },
    );
    return;
  }
  if (res.emergency) {
    sayReply(res.reply, { withText: false });
    messages.add(WarningCard(res.reply.text, [{ label: ui().call108, href: "tel:108" }]), "in");
  } else {
    sayReply(res.reply);
  }
  if (res.needsConfirmation) {
    const answerYesNo = (word) => runQuestion({ text: word });
    showYesNoChips(() => answerYesNo("haan"), () => answerYesNo("nahi"));
  } else if (state.consultation) {
    showNextChips();
  } else {
    showStartChips();
  }
}

// ---- Menu actions -------------------------------------------------------------------

async function runReminder() {
  messages.showTyping(ui().typing.recording);
  let reply = null;
  try {
    reply = await post("/api/reminder-preview", { sessionId: state.sessionId }, state.mode);
  } catch (err) {
    if (!(err instanceof Fallback)) throw err;
    if (err.kind !== "offline") noteFallback(err);
  }
  await wait(500);
  messages.hideTyping();
  if (reply?.text) sayReply(reply);
  else sayLine("reminder");
  if (state.consultation) showNextChips();
}

function resetLocalState() {
  clearChipTimer();
  state.consultation = null;
  state.consultationAt = null;
  state.offlinePending = null;
  state.pendingRecording = null;
}

async function newConsultation() {
  resetLocalState();
  firstRun();
}

async function deleteData() {
  // Delete the server-side session (live modes); ignore failures — nothing is stored offline.
  post("/api/reset", { sessionId: state.sessionId }, state.mode).catch(() => {});
  resetLocalState();
  ensureSession(true);
  messages.clear();
  sayLine("deleted", { autoplay: false });
  await wait(800);
  firstRun({ keepMessages: true });
}

// ---- First run ---------------------------------------------------------------------
// The conversation goes step by step: greeting → (record) → explanation → photo/questions.
let runId = 0;
async function firstRun({ keepMessages = false } = {}) {
  const id = ++runId; // a newer run (e.g. language switched) cancels this one
  if (!keepMessages) messages.clear();
  messages.add(DaySeparator(ui().today), "center");
  messages.add(SystemBubble(ui().disclaimer), "center");
  await wait(300);
  if (id !== runId) return;
  sayLine("greeting", { autoplay: false });
  await wait(300);
  if (id !== runId) return;
  system(ui().tipBrowser);
  showStartChips();
}

/** First visit: use the browser's language if we speak it, else Hindi. */
function initialLanguage() {
  // Opened from the landing page in a chosen language: /chat?lang=ta
  const fromUrl = new URLSearchParams(location.search).get("lang");
  if (fromUrl && state.languages[fromUrl]) {
    if (fromUrl !== "en" || sessionStorage.getItem("dnkb.lang")) {
      state.languageChosen = true;
      sessionStorage.setItem("dnkb.langChosen", "1");
    }
    return fromUrl;
  }
  const stored = sessionStorage.getItem("dnkb.lang");
  if (stored) return stored;
  for (const l of navigator.languages || [navigator.language]) {
    const code = String(l || "").toLowerCase().split("-")[0];
    if (state.copy.supported.includes(code) && code !== "en") return code;
  }
  return "hi";
}

async function init() {
  ensureSession();
  const [copy, languages] = await Promise.all([
    fetch("/api/copy").then((r) => r.json()),
    fetch("/api/languages").then((r) => r.json()),
    offline.loadSafety().catch(() => {}),
    offline.loadSampleAnswers(),
  ]);
  state.copy = copy;
  state.languages = languages;
  setLanguage(initialLanguage());
  setMode("offline");
  await refreshHealth();
  setInterval(refreshHealth, 60_000);
  firstRun();
}

window.addEventListener("unhandledrejection", (e) => {
  console.error(e.reason);
  messages.hideTyping();
  system(line("busy"));
});

init().catch((err) => {
  console.error(err);
  document.getElementById("messages").textContent = "Could not load the chat. Please refresh the page.";
});
