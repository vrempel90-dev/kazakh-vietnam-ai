import { syncTelegramSource, dedupeFlights } from "./flight-inventory.mjs";
import { currentFeed, offerTtlHours, reconcileLifecycle } from "./offer-lifecycle.mjs";
import { loadPricingConfig } from "./pricing-engine.mjs";
import { sourceFromHandle } from "./telegram-source-adapter.mjs";

function matches(offer, latest) {
  // id covers route, dates, type, carrier code and sale price, but not seats
  // or departure time. Reject regressions to an older copy of a deleted post.
  return latest && offer.id === latest.id && offer.price === latest.price
    && Date.parse(latest.publishedAt) >= Date.parse(offer.publishedAt)
    && ["airline", "seats", "departureTime", "baggage"].every(field => offer[field] === latest[field]);
}

export function createInventory({ pricingPath, fetchImpl = fetch, clock = () => new Date() } = {}) {
  let snapshot;
  const reads = new Map();
  const active = () => currentFeed(snapshot?.feed, clock());

  // Only a supplier chosen by the sync process can be queried. Share bursts
  // of concurrent checks for the same channel, without ever invoking publishing.
  async function readSupplier(handle) {
    const now = clock();
    const cached = reads.get(handle);
    if (cached && cached.until > now.getTime()) return cached.promise;
    const timeout = AbortSignal.timeout(10000);
    const promise = (async () => {
      const result = await syncTelegramSource(sourceFromHandle(handle), now,
        await loadPricingConfig(pricingPath), (url, options) => fetchImpl(url, {
          ...options, signal: AbortSignal.any([timeout, options.signal])
        }));
      if (result.status.status === "error" || !result.status.pages) throw new Error("Source unavailable");
      return reconcileLifecycle(dedupeFlights(result.flights), clock(), offerTtlHours());
    })();
    reads.set(handle, { promise, until: now.getTime() + 20000 });
    return promise;
  }

  return {
    replace(next) {
      snapshot = next;
      reads.clear();
    },
    active,
    async check(id) {
      const current = snapshot;
      const offer = active().flights.find(flight => flight.id === id);
      if (!offer) return false;
      const handle = current.suppliers[id];
      if (!/^[a-z0-9_]+$/i.test(handle || "")) throw new Error("Missing supplier");
      const latest = (await readSupplier(handle)).find(flight => flight.id === id);
      if (snapshot !== current) throw new Error("Feed changed, retry");
      if (!matches(offer, latest) || !(Date.parse(latest.expiresAt) > clock().getTime())) {
        // Do not keep recommending a withdrawn fare until the next scan.
        current.feed.flights = current.feed.flights.filter(flight => flight.id !== id);
        return false;
      }
      return active().flights.some(flight => flight.id === id);
    }
  };
}
