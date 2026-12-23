import { createHash } from "node:crypto";
import { classifyFlight } from "./charter-geo.mjs";
import { localDayOffset } from "./telegram-schedule.mjs";
import { resolvePublicationPrice } from "./pricing-engine.mjs";
import { freshPost, offerTtlHours } from "./offer-lifecycle.mjs";
import { fetchTelegramSourceOffers } from "./telegram-source-adapter.mjs";
import { shouldSkipParsedTelegramMessage } from "./telegram-publisher.mjs";

export function envNumber(name) {
  const raw = process.env[name];
  if (raw == null || raw === "") return null;
  const value = Number(String(raw).replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

function normalizeCity(value) {
  return String(value || "")
    .toLocaleLowerCase("ru-RU")
    .replace(/[^а-яёa-z0-9]/giu, "");
}

const ENTRY_REQUIREMENT_BY_COUNTRY = new Map([
  ["Таиланд", "TDAC обязательно"],
  ["Малайзия", "MDAC обязательно"],
  ["Вьетнам", "Arrival Card обязательно"],
  ["Мальдивы", "Health Declaration обязательно"],
  ["Китай", "Arrival Card обязательно"]
]);

function normalizeOfferForPublication(offer) {
  const trip = offer?.returnDate ? "RT" : String(offer?.trip || "OW");
  // Preserve the source's actual first leg, including inbound round trips.
  const from = offer?.from;
  const to = offer?.to;

  const classification = classifyFlight({
    from,
    to,
    trip,
    departureDate: offer?.departureDate,
    returnDate: offer?.returnDate
  });
  const requirement = ENTRY_REQUIREMENT_BY_COUNTRY.get(classification.country?.name);

  return {
    ...offer,
    // Canonical city names, once, at the point the public record is built.
    //
    // Whatever spelling the channel used - a Latin heading, a genitive, a
    // "Таиланд, Патонг" - the feed stores the catalogued name. The customer app
    // shows this string, and de-duplication keys on it, so leaving the raw form
    // in meant the app displayed "Таиланд, Патонг" and the same flight written
    // two ways survived as two offers. An unresolved city keeps its original
    // text so diagnostics can still quote what arrived.
    from: classification.fromCity?.name || from,
    to: classification.toCity?.name || to,
    trip,
    notice: requirement ? "❗ " + requirement : undefined
  };
}

/** Furthest departure we accept, in days. */
const MAX_DEPARTURE_HORIZON_DAYS = 365;

function stableId(flight) {
  const raw = [
    flight.from,
    flight.to,
    flight.departureDate,
    flight.returnDate || "",
    flight.trip,
    flight.airlineCode || flight.airline || "",
    flight.price
  ].join("|");
  return createHash("sha1").update(raw).digest("hex").slice(0, 16);
}

function publicFlight(input) {
  const flight = {
    id: "",
    from: input.from,
    to: input.to,
    offset: input.offset,
    price: input.price,
    trip: input.trip,
    hot: Boolean(input.hot),
    seats: input.seats || "Наличие уточняется",
    airline: input.airline || undefined,
    airlineCode: input.airlineCode || undefined,
    baggage: input.baggage || undefined,
    notice: input.notice || undefined,
    departureDate: input.departureDate,
    departureTime: input.departureTime || undefined,
    returnDate: input.returnDate || undefined,
    sourcePostedAt: input.sourcePostedAt
  };
  flight.id = stableId(flight);
  return flight;
}

/**
 * Combines the paginated public read with discovery's prefetch.
 *
 * `externalId` is stable per source and post, so the overlap collapses here
 * and the counts stay honest about where each offer came from.
 */
function mergeSourceReads({ source, paginated, prefetchedOffers }) {
  const byId = new Map();
  const add = offer => {
    const key = offer?.externalId
      || [offer?.from, offer?.to, offer?.departureDate, offer?.returnDate || "", offer?.trip, offer?.sourcePrice].join("|");
    if (!byId.has(key)) byId.set(key, offer);
  };

  // A live public post wins as a whole. Matching by row index alone
  // resurrected deleted rows after a supplier edited a list.
  const seen = new Set(paginated?.postIds);
  for (const offer of paginated?.offers || []) add(offer);
  for (const offer of prefetchedOffers || []) {
    if (!seen.has(offer.postId)) add(offer);
  }

  const withdrawals = [
    ...(paginated?.withdrawals || []),
    ...(source.prefetchedWithdrawals || []).filter(row => !seen.has(row.postId))
  ].map(normalizeOfferForPublication);
  const dropped = [...(paginated?.dropped || [])];
  const offers = [];
  for (const raw of byId.values()) {
    const offer = normalizeOfferForPublication(raw);
    const revoked = withdrawals.some(row =>
      row.from === offer.from && row.to === offer.to && row.trip === offer.trip
      && row.departureDate === offer.departureDate
      && (!row.returnDate || row.returnDate === offer.returnDate)
      && (!row.airlineCode || !offer.airlineCode || row.airlineCode === offer.airlineCode)
      && Date.parse(row.postedAt) >= Date.parse(offer.postedAt));
    if (revoked) dropped.push({ reason: "WITHDRAWN_BY_SOURCE", sourceId: source.id });
    else offers.push(offer);
  }
  return {
    offers,
    dropped,
    status: {
      id: source.id,
      kind: source.kind,
      status: paginated?.status?.status === "error" && !offers.length ? "error" : "ok",
      reason: paginated?.status?.reason,
      pages: paginated?.status?.pages ?? 0,
      posts: paginated?.status?.posts ?? 0,
      skippedOld: paginated?.status?.skippedOld ?? 0,
      skippedAuto: paginated?.status?.skippedAuto ?? 0,
      // Where the offers came from, so a shallow read is visible rather than
      // showing up as an unexplained shortfall.
      fromPaginated: paginated?.offers?.length || 0,
      fromDiscovery: prefetchedOffers?.length || 0,
      merged: offers.length
    }
  };
}

export async function syncTelegramSource(source, now, pricingConfig, fetchImpl = fetch) {
  const ttlHours = offerTtlHours();
  // 6 pages was roughly 120 posts, which does not cover a full day on a busy
  // channel: the page walk stops early on its own once it reaches posts older
  // than the TTL, so a higher ceiling costs nothing on a quiet channel and
  // stops a loud one from being truncated mid-day.
  const maxPages = Math.max(
    1,
    Math.min(20, Math.floor(envNumber("TELEGRAM_SOURCE_MAX_PAGES") || 12))
  );

  const prefetchedOffers = (source.prefetchedOffers || [])
    .filter(offer => freshPost(offer?.postedAt, now, ttlHours));

  // Discovery finds channels; it must not be the only thing that READS them.
  //
  // A discovered source arrives with `prefetchedOffers`, and taking those as
  // the whole of the channel meant the paginated reader never ran for it
  // (`pages: 0` in every production log). Discovery only looks at the last
  // TELEGRAM_DISCOVERY_RECENT_MESSAGES messages - 50 by default, 100 at the
  // old ceiling - so for a channel that posts more than that in a day, most of
  // the day was invisible. On 22.10.2026 production ingested 702 offers from
  // @charterticketsme this way; the paginated public feed yields about 1200
  // from the same channel over the same TTL.
  //
  // Both are read now and merged. The public feed goes deeper, the prefetch
  // can reach posts the public view omits, and de-duplication downstream
  // collapses the overlap.
  const paginated = source.url
    ? await fetchTelegramSourceOffers({
        source,
        now,
        ttlHours,
        maxPages,
        fetchImpl,
        shouldSkipText: shouldSkipParsedTelegramMessage
      }).catch(error => ({
        offers: [],
        dropped: [],
        status: {
          id: source.id,
          kind: source.kind,
          status: "error",
          reason: error instanceof Error ? error.message : String(error),
          pages: 0,
          posts: 0,
          offers: 0,
          skippedOld: 0,
          skippedAuto: 0
        }
      }))
    : null;

  const result = mergeSourceReads({ source, paginated, prefetchedOffers });

  const flights = [];
  const dropped = [...(result.dropped || [])];
  let pricingSkipped = 0;

  const drop = (reason, offer) => {
    dropped.push({
      reason,
      sourceId: source.id,
      from: offer?.from ?? null,
      to: offer?.to ?? null,
      departureDate: offer?.departureDate ?? null
    });
  };

  for (const offer of result.offers) {
    const priced = resolvePublicationPrice({
      sourcePrice: offer.sourcePrice,
      currency: offer.currency || "KZT",
      priceKind: source.priceKind || "cost",
      sourceId: source.id,
      offerId: offer.externalId,
      from: offer.from,
      to: offer.to,
      trip: offer.trip,
      rates: {},
      config: pricingConfig,
      roundingStep: envNumber("SALE_PRICE_ROUNDING") || 1000
    });

    if (!priced) {
      pricingSkipped += 1;
      drop("PRICING_RULE_REJECTED_OFFER", offer);
      continue;
    }

    // Asia/Almaty, and a departure today (`0`) is kept. The `offset <= 0`
    // guard that used to stand here silently deleted every same-day charter
    // seat - the most urgent inventory there is - and did so against the UTC
    // calendar day, which is a different day from the business's for most of
    // the working hours.
    const offset = localDayOffset(offer.departureDate, now);
    if (offset == null) {
      drop("INVALID_DEPARTURE_DATE", offer);
      continue;
    }
    if (offset < 0) {
      drop("DEPARTURE_IN_THE_PAST", offer);
      continue;
    }
    if (offset > MAX_DEPARTURE_HORIZON_DAYS) {
      drop("DEPARTURE_BEYOND_HORIZON", offer);
      continue;
    }

    flights.push({
      ...publicFlight({
        from: offer.from,
        to: offer.to,
        offset,
        price: priced.salePrice,
        trip: offer.trip,
        hot: offer.hot,
        seats: offer.seats,
        airline: offer.airline,
        airlineCode: offer.airlineCode,
        baggage: offer.baggage,
        notice: offer.notice,
        departureDate: offer.departureDate,
        departureTime: offer.departureTime,
        returnDate: offer.returnDate,
        sourcePostedAt: offer.postedAt
      }),
      supplierHandle: source.handle,
      sourceIds: [source.id]
    });
  }

  const droppedReasons = {};
  for (const item of dropped) {
    droppedReasons[item.reason] = (droppedReasons[item.reason] || 0) + 1;
  }

  return {
    flights,
    dropped,
    status: {
      ...result.status,
      rawOffers: (result.offers || []).length,
      offers: flights.length,
      pricingSkipped,
      dropped: dropped.length,
      droppedReasons
    }
  };
}

export function dedupeFlights(flights) {
  const map = new Map();

  for (const flight of flights) {
    const key = [
      normalizeCity(flight.from),
      normalizeCity(flight.to),
      flight.departureDate,
      flight.returnDate || "",
      flight.trip,
      normalizeCity(flight.airlineCode || flight.airline || "")
    ].join("|");

    const current = map.get(key);
    if (!current) {
      map.set(key, {
        ...flight,
        sourceIds: [...new Set(flight.sourceIds || [])]
      });
      continue;
    }

    const flightStamp = Date.parse(flight.sourcePostedAt || "") || 0;
    const currentStamp = Date.parse(current.sourcePostedAt || "") || 0;
    const newer = flightStamp > currentStamp;

    // The NEWEST observation wins, not the cheapest.
    //
    // The key above is route + dates + trip + carrier, so these are the same
    // offer seen twice, and for one offer the current price is whatever the
    // source said last. Preferring the cheaper copy meant an old post could
    // hold a price that had already moved - harmless while the source TTL was
    // a day, actively wrong once it covers several. Equal timestamps fall back
    // to the cheaper one, which is the across-channels case the old rule was
    // really for.
    const sameMoment = flightStamp === currentStamp;
    const winner =
      newer || (sameMoment && flight.price < current.price)
        ? { ...flight }
        : { ...current };

    winner.sourceIds = [
      ...new Set([...(current.sourceIds || []), ...(flight.sourceIds || [])])
    ];

    map.set(key, winner);
  }

  // No cap. There used to be a `.slice(0, 300)` here, which silently threw
  // away every offer past the 300th - and because the list is sorted by
  // departure date, what it cut was always the far end of the schedule, a
  // whole stretch of the season at a time, with nothing reported anywhere.
  // Digest size is handled where it belongs: a country's text is split into
  // "Часть N/M" parts, which never drops an offer.
  return dropAnonymousDuplicates([...map.values()])
    .sort((a, b) => a.offset - b.offset || a.price - b.price);
}

/**
 * Removes an offer that carries no airline when an otherwise identical one
 * does.
 *
 * The de-duplication key above includes the carrier, so the same fare picked up
 * from two channels - one naming the airline, one not - survived as two offers
 * and the digest printed the same row twice, once bare and once with its
 * letter. On one live sync that was 73 redundant rows.
 *
 * Two DIFFERENT carriers at the same price on the same date are a real pair and
 * are both kept; only the nameless one is dropped, and only when a named offer
 * for exactly the same route, dates, price and seat count exists. It therefore
 * carries nothing the kept offer does not.
 */
function dropAnonymousDuplicates(flights) {
  const fareKey = flight => [
    normalizeCity(flight.from),
    normalizeCity(flight.to),
    flight.trip,
    flight.departureDate,
    flight.returnDate || "",
    Math.round(Number(flight.price) || 0),
    String(flight.seats || "")
  ].join("|");

  const named = new Set();
  for (const flight of flights) {
    if (flight.airlineCode || flight.airline) named.add(fareKey(flight));
  }

  return flights.filter(flight =>
    Boolean(flight.airlineCode || flight.airline) || !named.has(fareKey(flight))
  );
}
