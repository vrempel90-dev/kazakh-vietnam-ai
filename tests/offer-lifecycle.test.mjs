import test from "node:test";
import assert from "node:assert/strict";
import { currentFeed, feedValidUntil, offerTtlHours, reconcileLifecycle } from "../scripts/offer-lifecycle.mjs";
import { sourceFromHandle, parseTelegramPost, parseOfferLine } from "../scripts/telegram-source-adapter.mjs";
import { syncTelegramSource, dedupeFlights } from "../scripts/flight-inventory.mjs";
import { createInventory } from "../scripts/booking-check.mjs";
import { loadPricingConfig } from "../scripts/pricing-engine.mjs";

const now = new Date("2026-12-23T07:00:00Z");
const base = {
  from: "Алматы", to: "Нячанг", trip: "OW", price: 100000,
  departureDate: "2026-12-24", sourcePostedAt: "2026-12-23T06:00:00+00:00"
};
const fare = (overrides, time = now) => reconcileLifecycle([{ ...base, ...overrides }], time)[0];
const source = sourceFromHandle("partner");
const pricing = await loadPricingConfig();
const row = "24.12 — 100 000 ₸ (3)";
const post = (id, body, stamp = base.sourcePostedAt) =>
  '<div class="tgme_widget_message_wrap"><div data-post="partner/' + id + '">' +
  '<div class="tgme_widget_message_text">Алматы → Нячанг<br>' + body +
  '</div><time datetime="' + stamp + '"></time></div></div>';
const read = html => async url => new Response(url.includes("?before=") ? "" : html);
const scan = async (html, options = {}) =>
  syncTelegramSource({ ...source, ...options }, now, pricing, read(html));

test("a repeat scan or a price change never renews an old post", () => {
  assert.equal(offerTtlHours({ OFFER_TTL_HOURS: "24", TELEGRAM_SOURCE_TTL_HOURS: "48" }), 12);
  assert.equal(offerTtlHours({ TELEGRAM_SOURCE_TTL_HOURS: "4" }), 4);
  const later = new Date("2026-12-23T17:59:00Z");
  for (const f of [fare({}), fare({}, later), fare({ price: 120000 }, later)]) {
    assert.equal(f.expiresAt, "2026-12-23T18:00:00.000Z");
    assert.equal(f.updatedAt, "2026-12-23T06:00:00.000Z");
    assert.equal(f.publishedAt, f.updatedAt);
  }
  assert.equal(fare({}, new Date("2026-12-23T18:00:00Z")), undefined);
  assert.equal(fare({ departureDate: "2026-12-25", sourcePostedAt: "2026-12-23T17:00:00Z" }, later).expiresAt, "2026-12-24T05:00:00.000Z");
});

test("an undated, malformed, future, or cached post cannot be republished", async () => {
  for (const sourcePostedAt of [null, "bad", "2026-12-23", "2026-12-23T08:00:00Z", "2026-12-22T12:00:00Z"]) {
    assert.equal(fare({ sourcePostedAt }), undefined);
    assert.equal((await scan(post(1, row, sourcePostedAt))).flights.length, 0);
  }
  assert.equal(fare({ cachedFallback: true }), undefined);
  assert.equal(fare({ departureDate: "2026-12-22" }), undefined);
});

test("same-day flights respect the local departure clock and untimed fares age out in two hours", () => {
  const today = { departureDate: "2026-12-23" };
  assert.equal(fare(today).expiresAt, "2026-12-23T08:00:00.000Z");
  assert.equal(fare(today, new Date("2026-12-23T08:00:00Z")), undefined);
  assert.equal(fare({ ...today, departureTime: "12:00" }), undefined);
  assert.equal(fare({ ...today, departureTime: "12:01" }).expiresAt, "2026-12-23T07:01:00.000Z");
  assert.equal(fare({ ...today, from: "Нячанг", to: "Алматы", departureTime: "13:59" }), undefined);
  assert.equal(fare({ ...today, from: "Дубай", to: "Алматы", departureTime: "11:01" }).expiresAt, "2026-12-23T07:01:00.000Z");
  assert.equal(fare({ ...today, departureTime: "25:01" }), undefined);
  const late = new Date("2026-12-23T18:55:00Z");
  assert.equal(fare({ ...today, sourcePostedAt: late.toISOString() }, late).expiresAt, "2026-12-23T19:00:00.000Z");
  assert.equal(fare({ sourcePostedAt: "2026-12-23T15:00:00Z" }, late).expiresAt, "2026-12-23T19:00:00.000Z");
});

test("expiry is checked again when the feed is served, even during a stalled sync", () => {
  const feed = { mode: "telegram-public-only", generatedAt: now.toISOString(),
    validUntil: feedValidUntil(now), flights: [fare({}), fare({ departureDate: "2026-12-23", departureTime: "12:02" })] };
  assert.equal(currentFeed(feed, now).flights.length, 2);
  assert.equal(currentFeed(feed, new Date("2026-12-23T07:03:00Z")).flights.length, 1);
  assert.equal(currentFeed(feed, new Date("2026-12-23T07:35:00Z")).flights.length, 0);
  assert.equal(currentFeed({ ...feed, validUntil: undefined }, now).flights.length, 0);
  assert.equal(currentFeed({ ...feed, mode: "telegram-public-cached" }, now).flights.length, 0);
});

test("an old day is not rolled into next year, but December to January works", () => {
  const flights = parseTelegramPost("Алматы → Нячанг\n10.12 - 100 000 ₸\n03.01 - 120 000 ₸", { now });
  assert.deepEqual(flights.map(f => f.departureDate), ["2027-01-03"]);
  const overnight = parseTelegramPost("Алматы → Нячанг\n31.12 - 110 000 ₸\n02.01 - 150 000 ₸",
    { postedAt: "2026-12-31T18:00:00Z", now: new Date("2026-12-31T20:00:00Z") });
  assert.deepEqual(overnight.map(f => f.departureDate), ["2027-01-02"]);
});

test("withdrawals include zero seats, crossed-out HTML, split lines, and blocked headings", async () => {
  for (const mark of ["нет мест", "0 мест", "(0)", "Мест: 0", "всё продано", "отменён", "не актуально",
    "продажи закрыты", "стоп продаж", "SOLD OUT", "орын жоқ", "❌", "распродано", "недоступно"]) {
    assert.equal(parseOfferLine("24.12 — 100 000 ₸ " + mark, now), null, mark);
  }
  assert.equal(parseOfferLine("24.12 — 100 000 ₸ 10 мест", now).seats, "10 мест");
  const result = await scan(post(1, "<s>" + row + "</s><br>25.12 — 105 000 ₸<br>26.12<br>нет мест<br>цена 98 000 ₸"));
  assert.deepEqual(result.flights.map(f => f.departureDate), ["2026-12-25"]);
  assert.equal((await scan(post(1, row + "<br>мест нет"))).flights.length, 0);
  assert.equal(parseTelegramPost("Алматы → Нячанг ❌\n" + row, { now }).length, 0);
});

test("a newer closure supersedes older fares only for that route, date and carrier", async () => {
  const older = post(1, "V " + row + "<br>S " + row + "<br>V 25.12 — 103 000 ₸");
  const closed = post(2, "V 24.12 нет мест", "2026-12-23T06:10:00Z");
  const result = await scan(closed + older);
  assert.deepEqual(result.flights.map(f => [f.departureDate, f.airlineCode]), [["2026-12-24", "S"], ["2026-12-25", "V"]]);
  assert.equal(result.status.droppedReasons.WITHDRAWN_BY_SOURCE, 1);
  const reopened = post(3, "V " + row, "2026-12-23T06:25:00Z");
  assert.equal((await scan(older + closed + reopened)).flights.length, 3);
  const prefetchedOffers = parseTelegramPost("Алматы → Нячанг\n" + row, { postId: 1, sourceId: source.id, postedAt: base.sourcePostedAt, now });
  assert.equal((await scan(post(1, "25.12 — 103 000 ₸"), { prefetchedOffers })).flights.length, 1);
});

async function inventoryWith(fetchImpl) {
  const inventory = createInventory({ fetchImpl, clock: () => now });
  const [item] = reconcileLifecycle(dedupeFlights((await scan(post(1, row))).flights), now);
  inventory.replace({
    feed: { mode: "telegram-public-only", generatedAt: now.toISOString(), validUntil: feedValidUntil(now), flights: [item] },
    suppliers: { [item.id]: source.handle }
  });
  return { inventory, id: item.id };
}

test("booking checks the original channel. Price, seat, time changes or removal block handoff", async () => {
  for (const html of ["", post(1, row + " ❌"), post(1, row.replace("100", "105")),
    post(1, row.replace("(3)", "(1)")), post(1, row + " вылет в 15:00"), post(1, row, "2026-12-23T05:55:00Z")]) {
    const { inventory, id } = await inventoryWith(read(html));
    assert.equal(await inventory.check(id), false);
    assert.equal(inventory.active().flights.length, 0);
  }
});

test("a source error blocks booking, unknown ids trigger no reads, simultaneous checks share reads", async () => {
  const failed = await inventoryWith(async () => new Response("", { status: 503 }));
  await assert.rejects(failed.inventory.check(failed.id), /unavailable/);
  let requests = 0;
  const { inventory, id } = await inventoryWith(async url => {
    requests++;
    assert.ok(url.startsWith("https://t.me/s/partner"));
    return read(post(1, row))(url);
  });
  assert.equal(await inventory.check("unknown"), false);
  assert.equal(requests, 0);
  assert.deepEqual(await Promise.all([inventory.check(id), inventory.check(id)]), [true, true]);
  assert.equal(requests, 2, "one read and end of pagination");
});
