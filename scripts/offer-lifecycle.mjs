import { originTimeZone } from "./charter-geo.mjs";
import { localClock, localDayOffset, PUBLICATION_TIME_ZONE } from "./telegram-schedule.mjs";

const HOUR = 3600000;
const MAX_HOURS = 12;
const SAME_DAY_UNTIMED_HOURS = 2;

export function offerTtlHours(env = process.env) {
  const limits = [env.TELEGRAM_SOURCE_TTL_HOURS, env.OFFER_TTL_HOURS]
    .map(Number).filter(value => Number.isFinite(value) && value > 0);
  return Math.min(MAX_HOURS, ...limits);
}

export function freshPost(postedAt, now, hours) {
  if (typeof postedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/i.test(postedAt)) return false;
  const age = now.getTime() - Date.parse(postedAt);
  return age >= 0 && age < hours * HOUR;
}

// Resolve a wall-clock time with the UTC offset at that instant. Try both
// sides of a DST transition. A repeated hour uses the earlier departure;
// an impossible clock time is withheld.
function localInstant(date, time, zone) {
  const wall = Date.parse(date + "T" + time + ":00Z");
  if (!zone || !Number.isFinite(wall)) return NaN;
  const asWall = ms => {
    const clock = localClock(new Date(ms), zone);
    return Date.parse(clock.date + "T00:00Z") + (clock.hour * 60 + clock.minute) * 60000;
  };
  for (const probe of [wall - 12 * HOUR, wall + 12 * HOUR]) {
    const candidate = wall - (asWall(probe) - probe);
    if (asWall(candidate) === wall) return candidate;
  }
  return NaN;
}

export function reconcileLifecycle(flights, now, ttlHours = MAX_HOURS, dropped = []) {
  const times = new Map();
  const instant = (date, time, zone) => {
    const key = [date, time, zone].join("|");
    if (!times.has(key)) times.set(key, localInstant(date, time, zone));
    return times.get(key);
  };
  const ttl = Math.min(MAX_HOURS, ttlHours);
  const result = [];
  for (const flight of flights) {
    const drop = reason => dropped.push({ id: flight.id, reason });
    const { sourcePostedAt, departureDate, departureTime } = flight;
    if (flight.cachedFallback || !freshPost(sourcePostedAt, now, ttl)) {
      drop("STALE_OR_UNDATED_SOURCE");
      continue;
    }
    const offset = localDayOffset(departureDate, now);
    if (offset == null || offset < 0 || new Date(departureDate + "T00:00Z").toISOString().slice(0, 10) !== departureDate) {
      drop("INVALID_OR_PAST_DEPARTURE");
      continue;
    }
    const zone = originTimeZone(flight.from);
    const posted = Date.parse(sourcePostedAt);
    const tomorrow = new Date(Date.parse(departureDate + "T12:00Z") + 86400000).toISOString().slice(0, 10);
    let expiry = Math.min(posted + ttl * HOUR, instant(tomorrow, "00:00", PUBLICATION_TIME_ZONE));
    if (departureTime) {
      expiry = Math.min(expiry, instant(departureDate, departureTime, zone));
    } else {
      // A fare from yesterday cannot retain its long TTL after midnight,
      // even when the server has missed a sync or the app stays open.
      const dayStart = Math.min(instant(departureDate, "00:00", PUBLICATION_TIME_ZONE),
        instant(departureDate, "00:00", zone));
      expiry = Math.min(expiry, instant(tomorrow, "00:00", zone),
        Math.max(dayStart, posted + SAME_DAY_UNTIMED_HOURS * HOUR));
    }
    if (!(expiry > now.getTime())) {
      drop(departureTime ? "DEPARTURE_PASSED_OR_INVALID" : "SAME_DAY_OFFER_EXPIRED");
      continue;
    }
    const publishedAt = new Date(posted).toISOString();
    result.push({
      ...flight, offset, publishedAt, updatedAt: publishedAt,
      lastSeenAt: now.toISOString(), expiresAt: new Date(expiry).toISOString()
    });
  }
  return result;
}

// A successful scan is valid for two polling intervals plus a small grace
// period. It never renews a fare. Reject legacy snapshots without this bound.
export function feedValidUntil(now, interval = 15) {
  const minutes = Math.max(5, Number(interval) || 15);
  return new Date(now.getTime() + (2 * minutes + 5) * 60000).toISOString();
}

export function currentFeed(feed, now = new Date()) {
  const ms = now.getTime();
  if (feed?.mode !== "telegram-public-only" || !(Date.parse(feed.validUntil) > ms)
      || !(Date.parse(feed.generatedAt) <= ms) || !Array.isArray(feed.flights)) {
    return { mode: "unavailable", flights: [] };
  }
  const flights = feed.flights.filter(flight => flight && !flight.cachedFallback
    && freshPost(flight.publishedAt, now, MAX_HOURS) && Date.parse(flight.expiresAt) > ms);
  return { ...feed, flights };
}
