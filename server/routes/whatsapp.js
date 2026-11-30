// Twilio WhatsApp webhook + media files Twilio fetches for our voice notes.
const express = require("express");
const fs = require("fs");
const whatsapp = require("../whatsapp");

const router = express.Router();

router.post("/whatsapp/webhook", express.urlencoded({ extended: false, limit: "1mb" }), (req, res) => {
  if (!whatsapp.enabled()) return res.status(404).send("WhatsApp is not configured on this server.");
  if (!whatsapp.validSignature(req)) {
    console.warn("[whatsapp] invalid Twilio signature");
    return res.status(403).send("Forbidden");
  }
  // Reply to Twilio immediately (it times out after ~15 s), then do the work.
  res.type("text/xml").send("<Response/>");
  setImmediate(() => whatsapp.handleIncoming(req.body).catch((err) => {
    console.warn(`[whatsapp] unhandled: ${err?.code || err?.name}`);
  }));
});

router.get("/media/:id.mp3", (req, res) => {
  const file = whatsapp.mediaPath(req.params.id);
  if (!file || !fs.existsSync(file)) return res.status(404).end();
  res.type("audio/mpeg").sendFile(file);
});

module.exports = router;
