// Compatibility command for refreshing the public file without sending posts.
// Use the same source, expiry and withdrawal checks as production.
process.env.TELEGRAM_PUBLISH_ENABLED = "false";
await import("./sync-all-sources.mjs");
