# Sample assets

These files power the "Use sample consultation" and sample-strip chips, and the offline demo.
All sample data is acted — no real patient information.

| File | What it is |
|---|---|
| `consultation.mp3` | Two teammates acting a consultation (Augmentin 625, Pan D, Dolo 650; ~51 s, phone mic) |
| `strip-correct.jpg` | Augmentin 625 Duo + Pan-D strips (both prescribed) |
| `strip-wrong.jpg` | Azithral Liquid 100 (not prescribed) |
| `sample-result.json` | Output of the real pipeline for `consultation.mp3` (+ English texts and Devanagari name spellings for the offline matcher) |
| `strip-correct.json`, `strip-wrong.json` | Outputs of the real strip check |
| `sample-answers.json` | Real answers to the sample questions |

Generated with `npm run generate-samples` (see `scripts/generate-samples.js`), which also writes the
pre-recorded voice files in `public/audio/`. The server loads these at startup, so the sample flow
uses **no AI quota**; the offline demo uses the same files.
