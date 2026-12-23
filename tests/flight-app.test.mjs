import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const server = await createServer({ server: { host: "127.0.0.1", port: 4178, strictPort: true } });
await server.listen();
// CHROME_PATH wins when set. Without it, Playwright resolves its own browser,
// which is what works on Linux and CI; the hardcoded Windows path that used to
// be the default meant this suite could not start anywhere else.
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {})
});
const screenshots = resolve(process.env.SCREENSHOT_DIR || "screenshots");
const page = await browser.newPage({ viewport: { width: 375, height: 812 } });

try {
  await mkdir(screenshots, { recursive: true });
  // A checked-in feed goes stale. Exercise the real UI against a deterministic
  // supplier snapshot and stub only network calls, including WhatsApp.
  const now = Date.now();
  const flight = { id: "1234567890abcdef", from: "Алматы", to: "Нячанг", trip: "OW", airline: "SCAT",
    price: 110000, seats: "3 мест", departureDate: new Date(now + 3 * 86400000).toISOString().slice(0, 10),
    offset: 3, publishedAt: new Date(now - 60000).toISOString(), expiresAt: new Date(now + 3600000).toISOString() };
  const feed = { mode: "telegram-public-only", generatedAt: new Date(now).toISOString(),
    validUntil: new Date(now + 1800000).toISOString(), rates: { USD_KZT: 500, EUR_KZT: 550 },
    flights: [flight, { ...flight, id: "expired", expiresAt: new Date(now - 1).toISOString() },
      { ...flight, id: "invalid", expiresAt: "invalid" }, { ...flight, id: "cached", cachedFallback: true }] };
  let verification = 503;
  await page.route("**/flights.json?*", route => route.fulfill({ json: feed }));
  await page.route("**/api/flights/check?*", route => {
    assert.equal(new URL(route.request().url()).searchParams.get("id"), flight.id);
    return route.fulfill({ status: verification, json: { available: verification === 200 && feed.flights.length > 0, offer: feed.flights[0] } });
  });
  await page.goto("http://127.0.0.1:4178/");
  await page.getByText("Чартерные авиабилеты", { exact: true }).waitFor();
  await page.getByText("Цену и места уточнит менеджер").waitFor();

  assert.equal(await page.locator(".phone-stage,.phone-bezel,.device-picker-trigger").count(), 0, "Production must not mount device chrome");
  assert.equal(await page.locator(".bottom-nav button").count(), 4);
  for (const currency of ["KZT", "USD", "EUR"]) assert.ok(await page.getByRole("button", { name: currency }).isEnabled());
  assert.equal(await page.locator(".deal-card").count(), 1, "Only fresh offers should render");

  await page.getByRole("button", { name: "Город" }).click();
  await page.locator(".picker-sheet").waitFor();
  assert.ok(await page.locator(".picker-list button").count() > 0);
  await page.getByRole("button", { name: "Закрыть" }).click();
  await page.getByRole("button", { name: "Страна" }).click();
  await page.locator(".picker-sheet").waitFor();
  await page.getByRole("button", { name: "Закрыть" }).click();

  for (const [width, height] of [[320, 700], [360, 780], [375, 812], [390, 844], [430, 932]]) {
    await page.setViewportSize({ width, height });
    if (width >= 375) await page.screenshot({ path: resolve(screenshots, `search-${width}x${height}.png`) });
    const layout = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
      card: document.querySelector(".deal-card")?.getBoundingClientRect().toJSON(),
      price: document.querySelector(".deal-card .price")?.getBoundingClientRect().toJSON(),
      action: document.querySelector(".deal-card .select-flight")?.getBoundingClientRect().toJSON(),
    }));
    assert.ok(layout.page <= layout.viewport + 1, `${width}px page overflows horizontally`);
    assert.ok(layout.card && layout.price && layout.action);
    assert.ok(layout.price.right <= layout.card.right && layout.action.right <= layout.card.right, `${width}px price or button clipped`);
  }

  await page.setViewportSize({ width: 375, height: 812 });
  const vietnamCard = page.locator(".deal-card").filter({ has: page.locator("img.deal-photo") }).first();
  await (await vietnamCard.count() ? vietnamCard : page.locator(".deal-card").first()).getByRole("button", { name: "Выбрать" }).click();
  await page.getByRole("button", { name: "Отправить заявку" }).waitFor();
  assert.ok(await page.getByText("Опубликовано", { exact: false }).count());
  assert.ok(await page.getByRole("button", { name: "Следить за направлением" }).count());
  await page.screenshot({ path: resolve(screenshots, "booking-375x812.png") });

  await page.getByLabel("Количество пассажиров").selectOption("3");
  await page.getByLabel("Взрослые").selectOption("2");
  await page.getByLabel("Ваше имя").fill("Виктор");
  await page.getByLabel(/Номер телефона/).fill("+7 777 123 45 67");
  await page.evaluate(() => {
    window.__openedUrl = "";
    window.open = url => { window.__openedUrl = String(url || ""); return null; };
  });
  await page.getByRole("button", { name: "Отправить заявку" }).click();
  await page.getByText("Не удалось проверить рейс.", { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.__openedUrl), "");
  verification = 200;
  await page.getByRole("button", { name: "Отправить заявку" }).click();
  await page.getByText("Заявка подготовлена!", { exact: false }).waitFor();
  const openedUrl = await page.evaluate(() => window.__openedUrl || "");
  assert.ok(openedUrl.startsWith("https://wa.me/77007772414?text="), "Existing manager WhatsApp number must be used");
  const message = new URL(openedUrl).searchParams.get("text") || "";
  for (const field of ["Направление:", "Дата:", "Ночей:", "Авиакомпания:", "Цена:", "Пассажиры: 3", "Взрослые: 2", "Дети: 1", "Имя: Виктор", "Телефон: +7 777 123 45 67"]) {
    assert.ok(message.includes(field), `WhatsApp message is missing ${field}`);
  }
  await page.screenshot({ path: resolve(screenshots, "booking-success-375x812.png") });

  await page.getByRole("button", { name: "Следить за направлением" }).click();
  await page.locator(".bottom-nav").getByRole("button", { name: "Уведомления" }).click();
  assert.ok(await page.locator(".notice-offer").isVisible());
  assert.ok(await page.locator(".alert-row").count() >= 1);
  await page.screenshot({ path: resolve(screenshots, "notifications-375x812.png") });

  await page.locator(".bottom-nav").getByRole("button", { name: "Избранное" }).click();
  assert.ok(await page.locator(".bottom-nav").getByRole("button", { name: "Избранное" }).evaluate(element => element.classList.contains("active")));
  await page.locator(".bottom-nav").getByRole("button", { name: "Рейсы" }).click();
  assert.ok(await page.locator(".bottom-nav").getByRole("button", { name: "Рейсы" }).evaluate(element => element.classList.contains("active")));

  await page.getByRole("button", { name: "Выбрать" }).click();
  await page.evaluate(() => { window.__openedUrl = ""; });
  feed.flights = [{ ...flight, seats: "1 мест" }];
  await page.getByRole("button", { name: "Отправить заявку" }).click();
  await page.getByText("Предложение изменилось или снято с продажи").waitFor();
  assert.equal(await page.evaluate(() => window.__openedUrl), "");
  await page.getByRole("button", { name: "Выбрать" }).click();
  assert.equal(await page.getByLabel("Количество пассажиров").locator("option").count(), 1);
  feed.flights = [];
  await page.getByRole("button", { name: "Отправить заявку" }).click();
  await page.getByText("Актуальных рейсов пока нет").waitFor();
  assert.equal(await page.evaluate(() => window.__openedUrl), "");
  assert.equal(await page.locator(".deal-card").count(), 0);

  await page.goto("http://127.0.0.1:4178/?preview=1");
  assert.equal(await page.locator(".phone-stage").count(), 1, "Preview keeps the isolated device frame");
  await page.goto("http://127.0.0.1:4178/?admin=1");
  await page.getByText("Панель агентства", { exact: true }).waitFor();

  console.log("Feed expiry, verified and blocked handoffs, filters, currencies, alerts, preview, admin and responsive widths: passed");
} finally {
  await browser.close();
  await server.close();
}
