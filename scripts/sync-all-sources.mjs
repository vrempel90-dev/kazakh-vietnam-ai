import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ingestSources } from "./source-registry.mjs";
import { writeSourceStatus } from "./source-status.mjs";
import { discoverLargeTelegramSources } from "./telegram-channel-discovery.mjs";
import { loadPricingConfig } from "./pricing-engine.mjs";
import { feedValidUntil, offerTtlHours, reconcileLifecycle } from "./offer-lifecycle.mjs";
import { dedupeFlights, envNumber, syncTelegramSource } from "./flight-inventory.mjs";
import { validateFlightsForPublication } from "./flight-validator.mjs";
import { runTelegramPublication } from "./telegram-publish-run.mjs";
import { partitionOffersByPolicy, policyReasonCounts } from "./charter-publication-policy.mjs";
import { allowedCountryCodes } from "./telegram-schedule.mjs";

/**
 * The FX rates the customer feed publishes, from the operator-set
 * `FX_USD_KZT` / `FX_EUR_KZT` the pricing engine already reads.
 *
 * The feed never carried a `rates` field, so `payload.rates` was always
 * undefined in the client and the USD/EUR buttons were permanently disabled -
 * the currency switch has never worked in production. Nothing is invented
 * here: an unset variable means no rate, and the client keeps that currency
 * disabled rather than converting at a guessed rate.
 */
function publishedRates() {
  const rates = {};
  for (const [code, field] of [["USD", "USD_KZT"], ["EUR", "EUR_KZT"]]) {
    const rate = envNumber("FX_" + code + "_KZT");
    if (rate != null && rate > 0) rates[field] = rate;
  }
  return Object.keys(rates).length
    ? { ...rates, updatedAt: new Date().toISOString() }
    : undefined;
}

function sanitizePublicFlight(flight) {
  const {
    supplierHandle: _supplierHandle,
    sourceIds: _sourceIds,
    sourcePostedAt: _sourcePostedAt,
    ...publicFields
  } = flight;
  return publicFields;
}

const startedAt = new Date();
const collected = [];
const statuses = [];
/** Every offer refused before de-duplication, with the reason it was refused. */
const droppedAtIngestion = [];

const configuredSources = ingestSources();
const discovery = await discoverLargeTelegramSources({ env: process.env, now: startedAt });
statuses.push(discovery.status);

const largeChannelsOnly =
  String(process.env.TELEGRAM_LARGE_CHANNELS_ONLY || "false").toLowerCase() === "true";

const sourceMap = new Map();
for (const source of largeChannelsOnly
  ? discovery.sources
  : [...configuredSources, ...discovery.sources]) {
  if (!source?.id) continue;
  sourceMap.set(source.id, source);
}
const sources = [...sourceMap.values()];
const pricingConfig = await loadPricingConfig();

for (const source of sources) {
  try {
    const result = await syncTelegramSource(source, startedAt, pricingConfig);
    collected.push(...result.flights);
    droppedAtIngestion.push(...(result.dropped || []));
    statuses.push(result.status);
  } catch (error) {
    statuses.push({
      id: source.id,
      kind: source.kind,
      status: "error",
      reason: error instanceof Error ? error.message : String(error)
    });
  }
}

const now = new Date();
const dedupedFlights = dedupeFlights(collected);

// The allowed-route gate runs here, before anything is written anywhere: the
// customer feed and the Telegram digest are built from the same list, so a
// forbidden route filtered only at publication time still reached customers
// through the app. Uzbekistan, Saudi Arabia and every foreign-to-foreign
// route stop at this line, each with a named reason.
const routePolicy = partitionOffersByPolicy(dedupedFlights);
const freshFlights = routePolicy.allowed;

statuses.push({
  id: "route_policy",
  kind: "policy",
  status: routePolicy.refused.length ? "filtered" : "ok",
  allowedCountries: routePolicy.allowedCountries,
  checked: dedupedFlights.length,
  allowed: freshFlights.length,
  refused: routePolicy.refused.length,
  reasons: policyReasonCounts(routePolicy.refused),
  // Kept apart on purpose. A foreign-to-foreign refusal carries the
  // DESTINATION country, which is often an allowed one (Antalya -> Dubai is
  // refused for having no Kazakhstan endpoint, not because the UAE is
  // blocked), so merging the two lists reads as "the UAE is blocked".
  notAllowedCountries: [...new Set(
    routePolicy.refused
      .filter(item => item.reason === "COUNTRY_NOT_ALLOWED")
      .map(item => item.country)
      .filter(Boolean)
  )].sort(),
  foreignToForeignCountries: [...new Set(
    routePolicy.refused
      .filter(item => item.reason === "FOREIGN_TO_FOREIGN_ROUTE")
      .map(item => item.country)
      .filter(Boolean)
  )].sort()
});

const mirroredRouteMinSources = Math.max(
  1,
  Math.floor(envNumber("MIRRORED_ROUTE_MIN_SOURCES") || 2)
);
const validation = validateFlightsForPublication(freshFlights, {
  now,
  mirroredRouteMinSources
});
const validatedFreshFlights = validation.verified;

statuses.push({
  id: "flight_validator",
  kind: "validation",
  status:
    validation.needsReview.length || validation.rejected.length
      ? "review_required"
      : "ok",
  checked: validation.summary.checked,
  verified: validation.summary.verified,
  needsReview: validation.summary.needsReview,
  rejected: validation.summary.rejected,
  reasons: validation.summary.reasons
});

const outputPath = resolve(process.env.FLIGHT_FEED_OUTPUT || "public/flights.json");

// A disappeared or empty source can never be replaced by old inventory.
const expired = [];
const flights = reconcileLifecycle(validatedFreshFlights, now, offerTtlHours(), expired);
statuses.push({
  id: "offer_freshness", kind: "validation", status: expired.length ? "filtered" : "ok",
  checked: validatedFreshFlights.length, allowed: flights.length,
  refused: expired.length, reasons: policyReasonCounts(expired)
});

const sourceStatusPath = resolve(
  process.env.SOURCE_STATUS_PATH || "/tmp/charter-source-status.json"
);

async function persistSourceStatus() {
  try {
    await writeSourceStatus(sourceStatusPath, {
      statuses,
      summary: {
        mode: "telegram_public_only",
        ingestionSources: sources.length,
        sourceHandles: sources.map(source => source.handle).filter(Boolean).sort(),
        allowedCountries: allowedCountryCodes(),
        rawOffers: collected.length,
        deduplicatedOffers: dedupedFlights.length,
        routePolicyRefused: routePolicy.refused.length,
        droppedAtIngestion: droppedAtIngestion.length,
        droppedReasons: policyReasonCounts(droppedAtIngestion),
        validatedOffers: validatedFreshFlights.length,
        needsReviewOffers: validation.needsReview.length,
        rejectedOffers: validation.rejected.length,
        publishableOffers: flights.length,
        expiredOffers: expired.length,
        fallbackOffers: 0
      }
    });
  } catch (error) {
    console.warn(
      "Could not persist source diagnostics:",
      error instanceof Error ? error.message : String(error)
    );
  }
}

// Written once now, so the ingestion diagnostics survive even if publication
// throws, and once more after publication so the delivery outcome lands in the
// file too. It used to be written only here, which is why `telegram_publisher`
// never reached the status file or /health.
await persistSourceStatus();

const publicFlights = flights.map(sanitizePublicFlight);

const payload = {
  generatedAt: now.toISOString(),
  validUntil: feedValidUntil(now, process.env.SYNC_INTERVAL_MINUTES),
  mode: "telegram-public-only",
  note: "Public offers only. Price and seat availability require confirmation.",
  rates: publishedRates(),
  flights: publicFlights
};
await mkdir(dirname(outputPath), { recursive: true });
const temporary = outputPath + "." + process.pid + ".tmp";
await writeFile(temporary, JSON.stringify(payload, null, 2) + "\n", "utf8");
await rename(temporary, outputPath);
// Private origin lookup stays in memory. Never put it into public JSON.
if (process.send) {
  process.send({
    feed: payload,
    suppliers: Object.fromEntries(flights.map(flight => [flight.id, flight.supplierHandle]))
  });
}
console.log("Published", publicFlights.length, "fresh Telegram offers");

const publicationReport = await runTelegramPublication({
  flights,
  now,
  env: process.env,
  reason: process.env.SYNC_REASON || "scheduled",
  logger: console
});

if (publicationReport.skipped) {
  console.log("Telegram publication skipped:", JSON.stringify({
    status: publicationReport.publicationStatus,
    reason: publicationReport.reason,
    localDate: publicationReport.localDate,
    localTime: publicationReport.localTime,
    schedule: publicationReport.schedule
  }));
}

// A run that only edited is not a publication. This is the alert that was
// missing while three days of windows reported "ok" with sent=0.
if (publicationReport.health?.stale) {
  console.error("Telegram publication ALERT:", JSON.stringify({
    reason: publicationReport.health.reason,
    silentHours: publicationReport.health.silentHours,
    lastNewPostAt: publicationReport.health.lastNewPostAt,
    lastPlannedSendAt: publicationReport.health.lastPlannedSendAt,
    lastEditAt: publicationReport.health.lastEditAt,
    lastFailure: publicationReport.health.lastFailure
  }));
}

if (publicationReport.diagnostics?.length) {
  console.warn(
    "Offers held back for review (no country could be established):",
    JSON.stringify({
      total: publicationReport.diagnostics.length,
      sample: publicationReport.diagnostics.slice(0, 10).map(item =>
        item.reason + " " + item.from + " -> " + item.to
      )
    })
  );
}

statuses.push({
  id: "telegram_publisher",
  kind: "publication",
  // `status` is the delivery outcome, never "ok" for a run that only edited.
  status: publicationReport.publicationStatus,
  transport: publicationReport.skipped
    ? "skipped"
    : publicationReport.channels.some(channel => channel.status === "error")
      ? "error"
      : publicationReport.channels.some(channel => channel.status === "partial")
        ? "partial"
        : "ok",
  reason: publicationReport.reason,
  window: publicationReport.window?.id || null,
  region: publicationReport.window?.region?.id || null,
  allowedCountries: publicationReport.allowedCountries || null,
  localDate: publicationReport.localDate,
  totals: publicationReport.totals,
  stale: Boolean(publicationReport.health?.stale),
  lastNewPostAt: publicationReport.health?.lastNewPostAt || null,
  unclassified: publicationReport.diagnostics?.length || 0
});

await persistSourceStatus();

console.log("Source status:", JSON.stringify(statuses));
