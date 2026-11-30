// Chat UI components. Every builder returns a DOM node; text is always set with
// textContent (never innerHTML) because replies may contain transcribed speech.
import { playAudio, speak, stopAll, estimateSeconds } from "./player.js";
import { formatTime } from "./recorder.js";

/** Tiny DOM helper: el("div", { class: "x", onclick }, child, "text") */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (k === "html") node.innerHTML = v; // only used for our own static SVG strings
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const SVG = {
  play: '<svg class="play-ic" viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>',
  pause: '<svg class="pause-ic" viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path fill="currentColor" d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>',
  mic: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/></svg>',
  ticks: '<svg viewBox="0 0 17 11" width="17" height="11" aria-label="Read"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M1 5.8 4.4 9.2 11 1.8M7.4 7.6 9 9.2 15.6 1.8"/></svg>',
};

export function timeNow() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Time + (for outgoing) blue double ticks. */
function meta(dir) {
  return el("span", { class: "meta" }, timeNow(), dir === "out" ? el("span", { class: "ticks", html: SVG.ticks }) : null);
}

// ---------------------------------------------------------------------------

export function TextBubble(text, dir = "in") {
  return el("div", { class: "bubble" }, el("span", { class: "text" }, text), meta(dir));
}

export function ImageBubble(src, dir = "out", alt = "Photo") {
  return el("div", { class: "bubble image-bubble" }, el("img", { src, alt, loading: "lazy" }), meta(dir));
}

/** Deterministic pseudo-random bar heights (so the same audio always looks the same). */
function waveHeights(seed, count = 28) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  const out = [];
  for (let i = 0; i < count; i++) {
    h = Math.imul(h ^ (h >>> 13), 1103515245) + 12345;
    const r = ((h >>> 8) & 0xffff) / 0xffff;
    const envelope = 0.55 + 0.45 * Math.sin((i / (count - 1)) * Math.PI); // louder in the middle
    out.push(Math.round(18 + r * 82 * envelope));
  }
  return out;
}

// Whether the user has interacted with the page (browsers block autoplay before that).
let userInteracted = false;
for (const evt of ["pointerdown", "keydown"]) {
  window.addEventListener(evt, () => { userInteracted = true; }, { once: true, capture: true });
}

/**
 * Voice note bubble.
 * @param {object} o
 * @param {string} [o.audioSrc]   audio URL / blob URL
 * @param {string} [o.speakText]  spoken with the device voice if there is no audio (or audio fails)
 * @param {string} [o.speechLang] BCP-47 code for the device voice, e.g. "hi-IN"
 * @param {number} [o.duration]   seconds, if known
 * @param {"in"|"out"} [o.dir]
 * @param {string} [o.caption]    text shown under the voice note
 * @param {boolean} [o.autoplay]  play once if the user has already interacted with the page
 */
export function VoiceBubble({ audioSrc, speakText, speechLang = "hi-IN", duration, dir = "in", caption, autoplay = false }) {
  let useDevice = !audioSrc && Boolean(speakText);
  // Until the real audio's metadata loads, show the estimated spoken length of the text.
  let total = duration || (speakText ? estimateSeconds(speakText) : 0);
  let rate = 1;
  let handle = null;

  const bars = waveHeights(audioSrc && !audioSrc.startsWith("blob:") ? audioSrc : speakText || audioSrc || "x")
    .map((h) => el("span", { style: `height:${h}%` }));
  const wave = el("div", { class: "wave", "aria-hidden": "true" }, bars);
  const timeLabel = el("span", { class: "time" }, total ? formatTime(total) : "0:00");
  const speedBtn = el("button", { class: "speed", type: "button", "aria-label": "Playback speed" }, "1x");
  const deviceLabel = el("span", { class: "device-voice", hidden: !useDevice }, "🔈 device voice");
  const playBtn = el("button", { class: "play", type: "button", "aria-label": "Play voice message", html: SVG.play + SVG.pause });
  const micBadge = el("span", { class: "mic-badge", html: SVG.mic, "aria-hidden": "true" });

  const root = el("div", { class: "voice" },
    dir === "in" ? micBadge : null,
    playBtn,
    el("div", { class: "track" }, wave, el("div", { class: "info" }, timeLabel, deviceLabel, speedBtn)),
    dir === "out" ? micBadge : null,
  );

  const setProgress = (frac) => {
    const n = Math.round(frac * bars.length);
    bars.forEach((b, i) => b.classList.toggle("done", i < n));
    if (total) timeLabel.textContent = formatTime(frac >= 1 ? total : frac * total);
  };
  const reset = () => {
    root.classList.remove("playing");
    playBtn.setAttribute("aria-label", "Play voice message");
    handle = null;
    setTimeout(() => { if (!handle) { setProgress(0); timeLabel.textContent = total ? formatTime(total) : "0:00"; } }, 600);
  };

  const startDevice = () => {
    useDevice = true;
    deviceLabel.hidden = false;
    if (!duration) total = estimateSeconds(speakText);
    handle = speak(speakText, speechLang, { rate, onProgress: setProgress, onEnd: reset, onError: reset });
  };

  const start = () => {
    root.classList.add("playing");
    playBtn.setAttribute("aria-label", "Pause voice message");
    if (useDevice) return startDevice();
    handle = playAudio(audioSrc, {
      rate,
      onProgress: setProgress,
      onEnd: reset,
      onDuration: (d) => { if (!duration) total = d; },
      // Missing/broken audio file: fall back to the device voice if we have the text.
      onError: () => (speakText ? startDevice() : reset()),
    });
  };

  playBtn.addEventListener("click", () => {
    if (handle) { stopAll(); reset(); } else start();
  });
  speedBtn.addEventListener("click", () => {
    rate = rate === 1 ? 0.75 : 1;
    speedBtn.textContent = rate === 1 ? "1x" : "0.75x";
    handle?.setRate(rate);
  });

  // Read the real length up front so the bubble shows it before playing.
  if (audioSrc && !duration) {
    const probe = new Audio();
    probe.preload = "metadata";
    probe.addEventListener("loadedmetadata", () => {
      if (Number.isFinite(probe.duration) && probe.duration > 0 && !useDevice) {
        total = probe.duration;
        if (!handle) timeLabel.textContent = formatTime(total);
      }
    }, { once: true });
    probe.src = audioSrc;
  }

  const bubble = el("div", { class: "bubble" }, root, caption ? el("div", { class: "voice-caption" }, caption) : null, meta(dir));
  if (autoplay && userInteracted) setTimeout(() => { if (!handle) start(); }, 250);
  return bubble;
}

/** Medicine list card. */
export function CardBubble(lines, followUpLine, title = "Dawaiyon ki list 💊") {
  return el("div", { class: "bubble card" },
    el("h3", {}, title),
    el("ul", {}, (lines || []).map((l) => el("li", {}, l))),
    followUpLine ? el("div", { class: "follow-up" }, followUpLine) : null,
    meta("in"),
  );
}

/**
 * Red warning card. actions: [{ label, href }] or [{ label, onClick }]
 * Emergencies pass [{ label: "📞 Call 108", href: "tel:108" }].
 */
export function WarningCard(text, actions = []) {
  return el("div", { class: "bubble warning", role: "alert" },
    el("div", { class: "warn-text" }, text),
    actions.length ? el("div", { class: "actions" }, actions.map((a) =>
      a.href ? el("a", { class: "call-btn", href: a.href }, a.label)
             : el("button", { class: "call-btn", type: "button", onclick: a.onClick }, a.label))) : null,
    meta("in"),
  );
}

export function SystemBubble(text) {
  return el("div", { class: "system-bubble" }, text);
}

export function DaySeparator(label = "TODAY") {
  return el("div", { class: "day-sep" }, label);
}

export function GuideCard({ title, steps, disclaimer, bannerText, onBanner }) {
  return el("div", { class: "bubble guide" },
    el("h3", {}, title),
    el("ol", {}, steps.map((s) => el("li", {}, s))),
    bannerText ? el("button", { class: "wa-banner", type: "button", onclick: onBanner }, bannerText) : null,
    disclaimer ? el("p", { class: "disclaimer" }, disclaimer) : null,
    meta("in"),
  );
}

/** Horizontally scrollable chips; tapping one removes the row, then runs its action. */
export function ChipsRow(chips) {
  const row = el("div", { class: "chips", role: "group", "aria-label": "Suggestions" });
  for (const c of chips) {
    row.append(el("button", {
      class: "chip", type: "button",
      onclick: () => { row.remove(); c.onClick(); },
    }, c.label));
  }
  return row;
}

export function TypingIndicator(label) {
  return el("div", { class: "bubble typing" },
    el("span", { class: "dots", "aria-hidden": "true" }, el("i"), el("i"), el("i")),
    el("span", {}, label));
}

// ---------------------------------------------------------------------------

/** Manages the messages list: rows, WhatsApp-style tails, chips and auto-scroll. */
export class MessageList {
  constructor(container) {
    this.container = container;
    this.lastDir = null;
    this.chips = null;
    this.typing = null;
  }

  /** Add a bubble ("in"/"out") or a centered node ("center"). Returns the row. */
  add(node, dir = "in") {
    this.clearChips();
    const isBubble = dir === "in" || dir === "out";
    const row = el("div", { class: `row ${dir}${isBubble && dir !== this.lastDir ? " tail" : ""}` }, node);
    if (this.typing) this.container.insertBefore(row, this.typing);
    else this.container.append(row);
    this.lastDir = isBubble ? dir : null;
    this.scroll();
    return row;
  }

  showChips(chips) {
    this.clearChips();
    this.chips = ChipsRow(chips);
    this.container.append(this.chips);
    this.scroll();
  }

  clearChips() {
    this.chips?.remove();
    this.chips = null;
  }

  showTyping(label) {
    this.hideTyping();
    this.typing = el("div", { class: "row in tail" }, TypingIndicator(label));
    this.container.append(this.typing);
    this.lastDir = "in";
    this.scroll();
  }

  hideTyping() {
    if (this.typing) {
      this.typing.remove();
      this.typing = null;
      this.lastDir = this.container.lastElementChild?.classList.contains("in") ? "in" : null;
    }
  }

  clear() {
    stopAll();
    this.container.replaceChildren();
    this.lastDir = null;
    this.chips = null;
    this.typing = null;
  }

  scroll() {
    requestAnimationFrame(() => { this.container.scrollTop = this.container.scrollHeight; });
  }
}
