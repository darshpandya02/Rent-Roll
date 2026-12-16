const express = require("express");
const router = express.Router();
const webhookController = require("../Controllers/webhookController");

// Stripe signs the exact bytes it sends, so this route takes the raw body and
// has to be mounted before the global express.json() parser.
router.post("/stripe", express.raw({ type: "*/*", limit: "1mb" }), webhookController.handleStripeWebhook);

module.exports = router;
