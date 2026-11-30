# Nuskha - your prescription, spoken in your language

**Nuskha** is a voice assistant for patients in India. Record your doctor's consultation, and Nuskha turns it into a short **voice note in your own language**, gives you a simple **medicine card**, **checks the medicines you bought** from a photo of the strips, and **answers your spoken questions** - using **only what your doctor actually said**.

> Not medical advice. Nuskha repeats only what your doctor said.

**Live demo:** https://nuskha-qlb0.onrender.com 

Built for Bharat · India Runs on Voice hackathon (Scaler × Wispr Flow) · Theme: Healthcare access

---

## Quick start (one command, no keys needed)

```bash
git clone https://github.com/ambitious-28/Nushka.git
cd Nushka
docker compose up --build
```

Open **http://localhost:3000** in **Chrome or Edge** (best microphone support).

- **No `.env` file and no API keys are needed.** The app starts and shows its main screen without them.
- Port: **3000** (set in `docker-compose.yml` → `ports: - "3000:3000"`).
- Landing page: `http://localhost:3000` · Web chat (the main app): `http://localhost:3000/chat`
- Health check: `http://localhost:3000/api/health`

### How it works without keys

The same Docker image runs in one of three modes, chosen automatically at startup and re-checked every 60 seconds. A badge in the chat header shows the current mode.

| Mode | When | What you get | Badge |
|---|---|---|---|
| **Gateway** (default for a fresh clone) | No keys locally, and our hosted server is reachable | Your local app forwards AI requests to our hosted server, so you get **real AI with zero setup** | 🟢 Live AI (via our server) |
| **Offline demo** | No keys and the hosted server can't be reached | A recorded sample consultation, pre-computed results and pre-recorded voices; questions still work with the browser's speech recognition | 🟡 Offline demo |
| **Direct** | Gemini keys are set in `.env` | Calls the AI providers directly (this is how our hosted server runs) | 🟢 Live AI |

So a judge running `docker compose up` always sees a working app - with live AI when our server is up, and a complete demo when it isn't.



---

## The problem

In a crowded OPD a patient gets about **two minutes** with the doctor and leaves with an English or handwritten prescription they often can't read. They guess, ask a neighbour, take the wrong dose, stop too early or miss the follow-up - and the family at home wasn't in the room.

## Features

- **Voice-first:** record the whole consultation as one voice message; ask questions by voice.
- **Understands any input:** the AI decides whether a recording is a consultation, a question, a greeting or noise - no fixed phrases or scripts.
- **Any Indian language:** Hindi, English, Bengali, Tamil, Telugu, Kannada, Malayalam, Marathi, Gujarati, Punjabi and Odia - the full chat, the voice and the medicine card, in the language's own script (Hinglish in Roman script). Bhojpuri, Maithili and Urdu use Hindi.
- **Medicine card:** each medicine, when to take it, before/after food, for how many days, and the follow-up date.
- **Strip check:** send a photo of the strips, boxes or syrup bottles; anything the doctor didn't prescribe is flagged.
- **Emergency first:** emergency words skip the AI entirely and return "Call 108".
- **Reminder** preview for the follow-up visit, and **"Delete my data"** at any time.
- **Landing page in 11 languages** with a language switcher; "Try it now" opens the chat in the same language.

## Safety - it never guesses

Nuskha is a voice for the doctor's own words, not a doctor. These rules are enforced **in code**, not only in the AI's instructions:

1. **Every fact needs a source.** Each medicine, instruction and sentence of the voice note must carry the doctor's exact words, and the code checks that those words really appear in the transcript. Anything without a valid source is dropped.
2. **No invented details.** A dose or a time of day the doctor didn't say is removed (e.g. "twice a day" is never turned into "morning and evening"). Medicine names are checked against a list of common Indian medicines; unknown names are marked unclear and the patient is asked for a strip photo.
3. **No answers from general knowledge.** If the doctor didn't cover a question, the reply is the fixed line "The doctor didn't say this. Please ask your doctor or pharmacist."
4. **Silence is not a consultation.** Recordings without speech are rejected before any AI call, and transcripts longer than the audio could hold are treated as not heard.
5. **Emergencies first.** A code-only phrase check (Hindi, English, Devanagari) runs before any AI call.
6. **Unclear questions are confirmed** ("Are you asking when to take Augmentin?") before answering.

## Architecture

```
 Browser (/ and /chat)
        │
        ▼
 Express app :3000 ──────────── one Docker image, behaviour set by env vars
   ├─ direct  → providers (keys set)          ┌──────────────────────────────────────────┐
   ├─ gateway → forwards /api/* to our server ─▶ Hosted server (same image, keys in env)   │
   └─ offline → bundled samples + browser voice│  STT: Wispr Flow (if key) → Gemini         │
                                               │  LLM: Gemini Flash-Lite (key pool)         │
                                               │  TTS: Sarvam Bulbul → Gemini TTS → browser │
                                               │  + rate limits + daily cap                 │
                                               └──────────────────────────────────────────┘
```

- **One AI call per consultation:** audio in → transcript + extracted instructions + voice-note script out (structured JSON), then validated in code.
- **Key pools** rotate across several free-tier keys, with cooldowns on rate limits and automatic retries when the AI service is busy.
- **Caches:** the sample consultation, sample photos and every fixed line are pre-computed and pre-recorded, so the demo flow uses no AI quota.
- **Protection on the hosted server:** per-IP rate limits and a daily cap on provider calls.

## Run with your own keys (optional)

```bash
cp .env.example .env     # then fill in your keys
docker compose up --build
```

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEYS` / `GEMINI_API_KEY` | Google Gemini keys (free tier). Use keys from **different Google Cloud projects** - limits are per project. |
| `GEMINI_TEXT_MODEL` | A current Flash-Lite model ID from Google AI Studio |
| `GEMINI_FALLBACK_MODEL` | Optional second model, used only if the main one is overloaded |
| `GEMINI_TTS_MODEL` | Optional Gemini text-to-speech model (backup voice) |
| `SARVAM_API_KEYS` | Sarvam AI keys for natural Indian-language voices (comma-separated) |
| `WISPR_API_KEY` | Optional Wispr Flow API key for speech-to-text |
| `GATEWAY_URL` | Our hosted server, used when no keys are set |
| `DAILY_CALL_CAP` | Daily limit on AI calls (default 1500) |
| `WHATSAPP_ENABLED`, `TWILIO_*`, `PUBLIC_BASE_URL` | WhatsApp channel (off by default, see below) |

All variables are listed with placeholder values in [`.env.example`](.env.example). Never commit a real `.env`.

## WhatsApp

The WhatsApp channel (Twilio webhook with signature checks, voice notes, photos, reminders, max 2 messages per step) is built and included in `server/whatsapp.js`, but **switched off by default**: patient data needs a verified WhatsApp Business sender, not a shared sandbox number. It can be enabled with `WHATSAPP_ENABLED=true` and a suitable Twilio WhatsApp sender. The web chat offers the same experience today.

## Tech stack

- **Backend:** Node.js 22, Express, ffmpeg (audio conversion) - no database (in-memory sessions, 24 h)
- **Frontend:** plain HTML, CSS and JavaScript - no frameworks, no build step, no CDNs
- **AI:** Google Gemini Flash-Lite (`@google/genai`), Sarvam AI Bulbul (text-to-speech), Wispr Flow API (optional speech-to-text)
- **Hosting:** Docker; the hosted server runs on Render's free tier

About **5,900 lines** of our own code: ~2,800 server, ~2,650 frontend, plus scripts.

## Project structure

```
├── docker-compose.yml      # one-command start, port 3000
├── Dockerfile              # node:22-slim + ffmpeg
├── .env.example            # every variable, placeholder values
├── server/
│   ├── index.js            # app setup, health, routes
│   ├── pipeline.js         # consultation, questions, strip check (shared logic)
│   ├── validate.js         # source-quote checks, name/dose/timing guards, card builder
│   ├── safety.js           # emergency detection (before any AI call)
│   ├── gemini.js  sarvam.js  wispr.js  stt.js  tts.js  keyPool.js
│   ├── mode.js  gateway.js  limits.js  sessions.js  audio.js  i18n.js
│   ├── whatsapp.js  routes/
│   ├── prompts/            # AI instructions (consultation, question, strip, translate)
│   └── data/               # medicines, emergency phrases, languages, all UI text + translations
├── public/
│   ├── index.html  chat.html  css/  js/
│   ├── audio/<lang>/       # pre-recorded voice lines in 11 languages
│   └── samples/            # acted sample consultation, strip photos, pre-computed results
└── scripts/                # sample generation, translation, tests
```

Tests: `node scripts/test-validate.js` (safety and validation checks, no keys needed).

## Privacy

- No audio, transcript, photo or phone number is logged or written to disk (temporary files are deleted right after processing).
- Sessions live only in memory and expire after 24 hours; "Delete my data" removes them immediately.
- The prototype uses **acted sample consultations only**. A production version would use paid, no-training API tiers and explicit doctor and patient consent.

