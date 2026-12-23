import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exercise both the CLI and the child-to-server snapshot. Never access Telegram.
const dir = await mkdtemp(join(tmpdir(), "charter-fallback-"));
const path = join(dir, "flights.json");
Object.assign(process.env, {
  ALLOW_CACHED_FALLBACK: "true", TELEGRAM_DISCOVERY_ENABLED: "false",
  TELEGRAM_LARGE_CHANNELS_ONLY: "false", TELEGRAM_PUBLISH_ENABLED: "false",
  TELEGRAM_SOURCE_CHANNELS: "", FLIGHT_FEED_OUTPUT: path, SOURCE_STATUS_PATH: join(dir, "status.json")
});
let snapshot;
process.send = value => { snapshot = value; };
const now = Date.now();
const day = new Date(now + 3 * 86400000).toISOString().slice(0, 10).split("-").reverse().join(".");
const post = '<div class="tgme_widget_message_wrap"><div data-post="partner/7">' +
  '<div class="tgme_widget_message_text">Алматы → Нячанг<br>' + day + ' — 150 000 ₸</div>' +
  '<time datetime="' + new Date(now - 60000).toISOString() + '"></time></div></div>';
try {
  await writeFile(path, JSON.stringify({ flights: [{ id: "stale" }] }));
  globalThis.fetch = async url => new Response(url.endsWith("/bilettu") ? post : "");
  await import("../scripts/sync-all-sources.mjs?active");
  const data = JSON.parse(await readFile(path, "utf8"));
  assert.equal(data.flights.length, 1);
  assert.equal(data.flights[0].price, 150000);
  assert.equal(snapshot.suppliers[data.flights[0].id], "bilettu");
  assert.ok(!/sourceIds|supplierHandle|bilettu|sourcePrice|externalId|postId/.test(JSON.stringify(data)));
  globalThis.fetch = async () => new Response("", { status: 503 });
  await import("../scripts/sync-all-sources.mjs?unavailable");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).flights, []);
  assert.deepEqual(snapshot.feed.flights, []);
  assert.deepEqual(snapshot.suppliers, {});
  console.log("No cached reissue during outages, no supplier identifiers in customer JSON: passed");
} finally {
  await rm(dir, { recursive: true, force: true });
}
