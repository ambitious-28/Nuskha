// Nuskha landing page: language switcher (whole page), scroll reveals, counters,
// the phone mock-up animation and the WhatsApp "coming soon" sheet.
const $ = (id) => document.getElementById(id);
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const STORE = "nuskha.lang";

let languages = {};
let available = ["en"];
let current = "en";

// ---- Language -------------------------------------------------------------------

const get = (obj, path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);

function applyStrings(dict) {
  for (const el of document.querySelectorAll("[data-i18n]")) {
    const v = get(dict, el.dataset.i18n);
    if (typeof v === "string") el.textContent = v;
  }
  if (dict.meta?.title) document.title = dict.meta.title;
  const desc = document.querySelector('meta[name="description"]');
  if (desc && dict.meta?.description) desc.setAttribute("content", dict.meta.description);
}

/** Every "open the chat" link opens it in the language chosen here. */
function updateChatLinks() {
  for (const a of document.querySelectorAll("[data-chat-link]")) a.href = `/chat?lang=${current}`;
}

async function setLanguage(code, { save = true } = {}) {
  if (!available.includes(code)) code = "en";
  try {
    const dict = await (await fetch(`/api/landing/${code}`)).json();
    applyStrings(dict);
  } catch { return; }
  current = code;
  document.documentElement.lang = code;
  $("langLabel").textContent = languages[code]?.nativeName || "English";
  if (save) localStorage.setItem(STORE, code);
  updateChatLinks();
  buildMenu();
  replayPhone();
}

function buildMenu() {
  const menu = $("langMenu");
  menu.replaceChildren(...available.map((code) => {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", String(code === current));
    const n = document.createElement("span");
    n.textContent = languages[code]?.nativeName || code;
    const s = document.createElement("span");
    s.className = "sub";
    s.textContent = languages[code]?.name || "";
    b.append(n, s);
    b.addEventListener("click", () => { toggleMenu(false); setLanguage(code); });
    return b;
  }));
}

function toggleMenu(open) {
  const menu = $("langMenu");
  const show = open ?? menu.hidden;
  menu.hidden = !show;
  $("langBtn").setAttribute("aria-expanded", String(show));
  if (show) menu.querySelector('[aria-checked="true"]')?.focus();
}
$("langBtn").addEventListener("click", () => toggleMenu());
document.addEventListener("click", (e) => { if (!e.target.closest(".lang")) toggleMenu(false); });

// ---- Phone mock-up -----------------------------------------------------------------

const mock = $("mock");
function replayPhone() {
  if (reduced) return;
  mock.classList.remove("play");
  void mock.offsetWidth; // restart the CSS animations
  mock.classList.add("play");
}
if (!reduced) setInterval(replayPhone, 9000);

// ---- Scroll reveal + counters -----------------------------------------------------------

function countUp(el) {
  const to = Number.parseFloat(el.dataset.to);
  const decimals = Number.parseInt(el.dataset.decimals || "0", 10);
  const prefix = el.dataset.prefix || "";
  if (reduced) return;
  const start = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - start) / 1200);
    const eased = 1 - Math.pow(1 - k, 3);
    el.textContent = prefix + (to * eased).toFixed(decimals);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    e.target.classList.add("in");
    e.target.querySelectorAll(".count").forEach(countUp);
    io.unobserve(e.target);
  }
}, { threshold: 0.15 });
document.querySelectorAll(".reveal").forEach((el, i) => {
  el.style.transitionDelay = `${(i % 3) * 80}ms`;
  io.observe(el);
});

// ---- How it works: the green line draws itself as you scroll; current step lights up -----

const stepsEl = $("steps");
const stepEls = [...stepsEl.querySelectorAll(".step")];
const track = stepsEl.querySelector(".track");
const progress = $("stepsProgress");

function updateSteps() {
  const box = stepsEl.getBoundingClientRect();
  const nums = stepEls.map((s) => s.querySelector(".num").getBoundingClientRect());
  const start = nums[0].top + nums[0].height / 2 - box.top;
  const end = nums.at(-1).top + nums.at(-1).height / 2 - box.top;
  track.style.top = progress.style.top = `${start}px`;
  track.style.height = `${end - start}px`;
  track.style.bottom = "auto";
  const mid = innerHeight * 0.55; // reading line, a little below the middle of the screen
  const p = Math.max(0, Math.min(1, (mid - (box.top + start)) / (end - start)));
  progress.style.height = `${(reduced ? 1 : p) * (end - start)}px`;
  // The active step is the last one whose number has passed the reading line.
  let active = null;
  for (const [i, s] of stepEls.entries()) if (nums[i].top + nums[i].height / 2 <= mid + 1) active = s;
  for (const s of stepEls) s.classList.toggle("active", s === active);
}
let ticking = false;
addEventListener("scroll", () => {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(() => { ticking = false; updateSteps(); });
}, { passive: true });
addEventListener("resize", updateSteps);
updateSteps();

// ---- WhatsApp: coming soon ---------------------------------------------------------------

const sheet = $("waSheet");
const backdrop = $("sheetBackdrop");
function closeSheet() { sheet.hidden = true; backdrop.hidden = true; }
$("waBtn").addEventListener("click", () => { sheet.hidden = false; backdrop.hidden = false; $("waClose").focus(); });
$("waClose").addEventListener("click", closeSheet);
backdrop.addEventListener("click", closeSheet);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeSheet(); toggleMenu(false); } });

// ---- Start ----------------------------------------------------------------------------------

(async () => {
  try {
    const [langs, avail] = await Promise.all([
      fetch("/api/languages").then((r) => r.json()),
      fetch("/api/landing").then((r) => r.json()),
    ]);
    languages = langs;
    available = avail.available;
  } catch { /* stay in English */ }
  const saved = localStorage.getItem(STORE);
  await setLanguage(saved && available.includes(saved) ? saved : "en", { save: false });
})();
