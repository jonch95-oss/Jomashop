/**
 * Tests for the Jomashop inventory gate, session/User-Agent rules, and
 * auto-create eligibility. Invoke with: npx tsx script/test-inventory-sync.ts
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDb = path.join(os.tmpdir(), `jomashop-inventory-test-${Date.now()}.db`);
process.env.DATA_DB_PATH = tmpDb;
process.env.NODE_ENV = "test";
process.env.JOMASHOP_EMAIL = "test@example.com";
process.env.JOMASHOP_PASSWORD = "secret";
process.env.JOMASHOP_API_BASE_URL = "https://api.vendor.jomashop.test";
process.env.AUTO_CREATE_ENABLED = "true";
delete process.env.JOMASHOP_SESSION_PATH;
delete process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;
delete process.env.SHOPIFY_SHOP_DOMAIN;

let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (cond) {
    console.log(`  ok  ${msg}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${msg}`);
  }
}

async function main() {
  const { storage } = await import("../server/storage");
  const {
    jomashopRequest,
    __resetSessionPathForTest,
    JOMASHOP_USER_AGENT,
  } = await import("../server/jomashop");
  const {
    extractInventorySkus,
    markSkuCarried,
    markSkuNotCarried,
    isSkuCarried,
    seedCarriedFromPushStatuses,
    __resetCarriedSkuStateForTest,
  } = await import("../server/carried_skus");
  const { pushInventoryUpdate } = await import("../server/webhooks");
  const { evaluateAutoCreateEligibility, getAutoCreateConfig } = await import("../server/auto_create");
  const { getSyncMetrics, __resetSyncMetricsForTest } = await import("../server/sync_metrics");

  console.log("\n[Jomashop User-Agent + POST-only session]");
  const realFetch = globalThis.fetch;
  const seen: Array<{ url: string; method: string; ua: string | null }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = String(init?.method || "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    seen.push({ url, method, ua: headers.get("user-agent") });
    if (url.includes("/v1/session") && method === "PUT") {
      return new Response("PUT session is forbidden", { status: 500 });
    }
    if (url.includes("/v1/session") && method === "POST") {
      return new Response("", { status: 200, headers: { authorization: "Bearer fake.jwt.token" } });
    }
    if (url.includes("/v1/inventory/")) {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
    if (url.includes("/v1/categories")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response("unexpected " + url, { status: 500 });
  }) as typeof fetch;

  try {
    __resetSessionPathForTest();
    const r = await jomashopRequest({ path: "/v1/categories" });
    assert(r.ok, "authenticated request succeeds after POST login");
    assert(seen.some((s) => s.method === "POST" && s.url.includes("/v1/session")), "login uses POST /v1/session");
    assert(!seen.some((s) => s.method === "PUT" && s.url.includes("/v1/session")), "never PUT /v1/session");
    assert(
      seen.every((s) => s.ua === JOMASHOP_USER_AGENT),
      "every Jomashop request sends the User-Agent header",
    );
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("\n[Carried SKU set]");
  __resetCarriedSkuStateForTest();
  const extracted = extractInventorySkus({
    items: [{ vendor_sku: "SKU-LIVE", jomashop_sku: "J-1" }, { sku: "SKU-TWO" }],
  });
  assert(extracted.includes("SKU-LIVE") && extracted.includes("J-1") && extracted.includes("SKU-TWO"), "extracts vendor and Jomashop SKUs from inventory listing");

  storage.upsertPushStatus({
    shopDomain: "luxe.myshopify.com",
    shopifyProductId: "111",
    shopifyVariantId: "222",
    shopifySku: "SKU-LIVE",
    jomashopSku: "SKU-LIVE",
    state: "pushed",
    lastStatus: 200,
    lastError: null,
    lastPayloadJson: JSON.stringify({ price: 100, variants: [{ vendor_sku: "SKU-LIVE", quantity: 2, price: 120 }] }),
    lastPushedAt: Date.now(),
    updatedAt: Date.now(),
  });
  storage.upsertPushStatus({
    shopDomain: "luxe.myshopify.com",
    shopifyProductId: "333",
    shopifyVariantId: "444",
    shopifySku: "SKU-REJECTED",
    jomashopSku: "SKU-REJECTED",
    state: "rejected",
    lastStatus: 422,
    lastError: "Brand must exist",
    lastPayloadJson: null,
    lastPushedAt: Date.now(),
    updatedAt: Date.now(),
  });
  seedCarriedFromPushStatuses();
  assert(isSkuCarried("SKU-LIVE"), "pushed SKU is seeded as carried before a live refresh");
  assert(!isSkuCarried("SKU-REJECTED"), "rejected listing is not seeded into the carried set");

  markSkuNotCarried("SKU-LIVE", "inventory-404", true);
  assert(!isSkuCarried("SKU-LIVE"), "404 marks a SKU not-carried");
  seedCarriedFromPushStatuses();
  assert(!isSkuCarried("SKU-LIVE"), "seed does not revive a SKU after a 404");
  markSkuCarried("SKU-LIVE", "product-create");
  assert(isSkuCarried("SKU-LIVE"), "successful create marks the SKU carried again");

  console.log("\n[Inventory PUT gate]");
  __resetSyncMetricsForTest();
  markSkuNotCarried("SKU-REJECTED", "never-listed", false);
  const skippedRejected = await pushInventoryUpdate({
    shopifySku: "SKU-REJECTED",
    quantity: 1,
    topic: "inventory_levels/update",
    shopDomain: "luxe.myshopify.com",
  });
  assert(skippedRejected.status === "skipped", "rejected SKU inventory update is skipped");
  assert(/not carried/i.test(skippedRejected.message), "skip reason mentions not carried");
  assert(
    Boolean((skippedRejected.details as any)?.shopifyVisibility),
    "Shopify visibility still runs when the SKU is not carried",
  );

  markSkuNotCarried("SKU-LIVE", "inventory-404", true);
  const puts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = String(init?.method || "GET").toUpperCase();
    if (url.includes("/v1/session") && method === "POST") {
      return new Response("", { status: 200, headers: { authorization: "Bearer fake.jwt.token" } });
    }
    if (method === "PUT" && url.includes("/v1/inventory/")) {
      puts.push(url);
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  try {
    __resetSessionPathForTest();
    const skipped = await pushInventoryUpdate({
      shopifySku: "SKU-LIVE",
      quantity: 3,
      topic: "inventory_levels/update",
      shopDomain: "luxe.myshopify.com",
    });
    assert(skipped.status === "skipped", "not-carried SKU is not PUT to Jomashop");
    assert(puts.length === 0, "no inventory PUT is sent for a not-carried SKU");

    markSkuCarried("SKU-LIVE", "jomashop-inventory");
    const missing = await pushInventoryUpdate({
      shopifySku: "SKU-LIVE",
      quantity: 3,
      topic: "inventory_levels/update",
      shopDomain: "luxe.myshopify.com",
    });
    assert(missing.status === "rejected", "carried SKU that 404s is reported as rejected");
    assert(puts.length === 1, "only the webhook SKU is PUT, not the rest of the catalog");
    assert(!isSkuCarried("SKU-LIVE"), "404 on inventory PUT removes the SKU from the carried set");
    const metrics = getSyncMetrics();
    assert(metrics.inventory.notFound >= 1, "metrics count inventory 404s");
    assert(metrics.inventory.skips >= 1, "metrics count inventory skips");
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("\n[Auto-create eligibility]");
  const cfg = getAutoCreateConfig();
  assert(cfg.enabled === true, "auto-create defaults to enabled");
  assert(cfg.denyTags.includes("no-jomashop"), "no-jomashop is denied by default");

  const base = {
    id: 9,
    title: "Test loafer",
    vendor: "Tods",
    status: "active",
    tags: ["shoes"],
    images: [{ src: "https://cdn.example/img.jpg" }],
    variants: [{ sku: "ABC-36", inventory_quantity: 2 }],
  };
  assert(evaluateAutoCreateEligibility(base as any, cfg).ok, "active in-stock product with images is eligible");
  assert(
    !evaluateAutoCreateEligibility({ ...base, status: "draft" } as any, cfg).ok,
    "draft products are not auto-created",
  );
  assert(
    !evaluateAutoCreateEligibility({ ...base, images: [] } as any, cfg).ok,
    "image-less products are not auto-created",
  );
  assert(
    !evaluateAutoCreateEligibility({ ...base, variants: [{ sku: "ABC-36", inventory_quantity: 0 }] } as any, cfg).ok,
    "out-of-stock products are not auto-created",
  );
  assert(
    !evaluateAutoCreateEligibility({ ...base, tags: ["no-jomashop"] } as any, cfg).ok,
    "no-jomashop tag blocks auto-create",
  );

  if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll inventory/auto-create tests passed.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => {
    try {
      fs.unlinkSync(tmpDb);
    } catch {
      /* ignore */
    }
  });
