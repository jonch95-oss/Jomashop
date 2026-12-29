// Shopify webhook endpoints.
//
// Webhooks are mounted outside the /api prefix so they bypass the admin
// token gate (Shopify must be able to deliver to them publicly). HMAC is
// verified against SHOPIFY_CLIENT_SECRET using the X-Shopify-Hmac-Sha256
// header against the raw request body.
//
// Topics handled:
//   - inventory_levels/update — updates Jomashop inventory for the SKU
//     resolved from that webhook only, and only if Jomashop currently
//     carries it. Shopify draft/active toggling still runs for recorded SKUs.
//   - products/update / products/create — refresh inventory for that
//     product's variants, and auto-create a Jomashop listing when eligible.

import crypto from "node:crypto";
import type { Express, Request, Response } from "express";
import { storage } from "./storage";
import { jomashopConfigured, jomashopRequest } from "./jomashop";
import { getActiveShopifyConnection, fetchVariantUnitCost } from "./shopify";
import { charmRetailWithMarginFloor } from "./mapping";
import {
  isSkuCarried,
  markSkuCarried,
  markSkuNotCarried,
  seedCarriedFromPushStatuses,
} from "./carried_skus";
import {
  recordInventoryError,
  recordInventoryPush,
  recordInventorySkip,
} from "./sync_metrics";
import { scheduleAutoCreateFromWebhook } from "./auto_create";

type RawBodyRequest = Request & { rawBody?: Buffer | string | unknown };

function rawBodyBuffer(req: RawBodyRequest): Buffer | null {
  const rb = req.rawBody;
  if (!rb) return null;
  if (Buffer.isBuffer(rb)) return rb;
  if (typeof rb === "string") return Buffer.from(rb, "utf8");
  return null;
}

function verifyShopifyWebhookHmac(req: RawBodyRequest): { ok: boolean; reason?: string } {
  const secret = process.env.SHOPIFY_CLIENT_SECRET?.trim();
  if (!secret) return { ok: false, reason: "SHOPIFY_CLIENT_SECRET not set" };
  const headerHmac =
    (req.headers["x-shopify-hmac-sha256"] as string | undefined) ||
    (req.headers["X-Shopify-Hmac-Sha256"] as unknown as string | undefined);
  if (!headerHmac) return { ok: false, reason: "missing X-Shopify-Hmac-Sha256 header" };
  const buf = rawBodyBuffer(req);
  if (!buf) return { ok: false, reason: "raw request body unavailable" };
  const digest = crypto.createHmac("sha256", secret).update(buf).digest("base64");
  try {
    const a = Buffer.from(digest);
    const b = Buffer.from(headerHmac);
    if (a.length !== b.length) return { ok: false, reason: "hmac length mismatch" };
    return crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: "hmac mismatch" };
  } catch {
    return { ok: false, reason: "hmac comparison error" };
  }
}

function hashBody(req: RawBodyRequest): string | null {
  const buf = rawBodyBuffer(req);
  if (!buf) return null;
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Statuses that mean "Jomashop was unavailable", not "this product is wrong".
 * 0 is our own client's code for a network-level failure. Mirrors the retry
 * set in jomashop.ts.
 */
function isTransientStatus(status: number): boolean {
  return status === 0 || status === 429 || status === 502 || status === 503 || status === 504;
}

type PushStatusPayload = {
  price?: number | null;
  msrp?: number | null;
  /** "operator" when the price came from an explicit import of the operator's
   *  own price file, rather than being derived from Shopify retail. Such a
   *  price is authoritative and must never be recomputed away. */
  price_source?: string | null;
  category?: string;
  variants?: Array<{
    vendor_sku: string;
    price?: number | null;
    jomashop_price?: number | null;
    quantity?: number;
    status?: string;
  }>;
};

function inventoryStatusFor(qty: number | undefined | null): "active" | "out_of_stock" | "inactive" {
  if (qty === undefined || qty === null) return "inactive";
  if (qty <= 0) return "out_of_stock";
  return "active";
}

function numericShopifyId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const m = String(raw).match(/(\d+)$/);
  return m ? m[1] : null;
}

async function syncShopifyProductVisibilityForInventory(opts: {
  shopDomain: string | null;
  shopifyProductId: string | number | null | undefined;
  fallbackQuantity: number | null;
}): Promise<{ ok: boolean; desiredStatus?: "ACTIVE" | "DRAFT"; currentStatus?: string; totalQuantity?: number; message: string; error?: string }> {
  const productId = numericShopifyId(opts.shopifyProductId);
  if (!productId) {
    return { ok: false, message: "No Shopify product id on pushed SKU; visibility unchanged." };
  }
  const conn = getActiveShopifyConnection();
  if (!conn) {
    return { ok: false, message: "No Shopify connection; visibility unchanged." };
  }
  if (opts.shopDomain && conn.shopDomain !== opts.shopDomain) {
    return { ok: false, message: `Active Shopify connection is ${conn.shopDomain}, not ${opts.shopDomain}; visibility unchanged.` };
  }

  let totalQuantity = opts.fallbackQuantity ?? 0;
  let currentStatus = "";
  try {
    const productResp = await fetch(
      `https://${conn.shopDomain}/admin/api/2024-10/products/${encodeURIComponent(productId)}.json?fields=id,status,variants`,
      { headers: { "X-Shopify-Access-Token": conn.accessToken } },
    );
    if (productResp.ok) {
      const body = (await productResp.json()) as {
        product?: { status?: string; variants?: Array<{ inventory_quantity?: number | null }> };
      };
      currentStatus = String(body.product?.status || "");
      const variants = Array.isArray(body.product?.variants) ? body.product!.variants! : [];
      if (variants.length > 0) {
        totalQuantity = variants.reduce((sum, v) => {
          const q = typeof v.inventory_quantity === "number" ? v.inventory_quantity : 0;
          return sum + q;
        }, 0);
      }
    }
  } catch {
    // Fall back to the webhook/manual-sync quantity for a best-effort status.
  }

  const desiredStatus: "ACTIVE" | "DRAFT" = totalQuantity > 0 ? "ACTIVE" : "DRAFT";
  const normalizedCurrent = currentStatus.toUpperCase();
  if (normalizedCurrent === desiredStatus) {
    return {
      ok: true,
      desiredStatus,
      currentStatus,
      totalQuantity,
      message: `Shopify product already ${desiredStatus.toLowerCase()} (total qty=${totalQuantity}).`,
    };
  }
  if (normalizedCurrent === "ARCHIVED") {
    return {
      ok: false,
      desiredStatus,
      currentStatus,
      totalQuantity,
      message: "Shopify product is archived; visibility unchanged.",
    };
  }

  const gid = `gid://shopify/Product/${productId}`;
  const mutation = `
    mutation UpdateProductStatus($input: ProductInput!) {
      productUpdate(input: $input) {
        product { id status }
        userErrors { field message }
      }
    }
  `;
  try {
    const resp = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": conn.accessToken,
      },
      body: JSON.stringify({ query: mutation, variables: { input: { id: gid, status: desiredStatus } } }),
    });
    const body = (await resp.json().catch(() => null)) as
      | { errors?: Array<{ message: string }>; data?: { productUpdate?: { userErrors?: Array<{ message: string }>; product?: { status?: string } } } }
      | null;
    const userErrors = body?.data?.productUpdate?.userErrors ?? [];
    if (!resp.ok || (body?.errors && body.errors.length > 0) || userErrors.length > 0) {
      const error =
        body?.errors?.map((e) => e.message).join("; ") ||
        userErrors.map((e) => e.message).join("; ") ||
        `Shopify productUpdate failed (${resp.status})`;
      return { ok: false, desiredStatus, currentStatus, totalQuantity, message: error, error };
    }
    return {
      ok: true,
      desiredStatus,
      currentStatus: body?.data?.productUpdate?.product?.status ?? desiredStatus,
      totalQuantity,
      message:
        desiredStatus === "DRAFT"
          ? `Shopify product drafted because total quantity is ${totalQuantity}.`
          : `Shopify product reactivated because total quantity is ${totalQuantity}.`,
    };
  } catch (err) {
    const error = (err as Error).message;
    return { ok: false, desiredStatus, currentStatus, totalQuantity, message: error, error };
  }
}

export async function pushInventoryUpdate(opts: {
  shopifySku: string;
  quantity: number | null;
  topic: string;
  shopDomain: string | null;
  /** New Shopify retail price from a products/update webhook. When set, the
   *  outbound Jomashop price is recomputed from it (stored discount ratio +
   *  charm + 50% margin guard) so price changes propagate automatically. */
  newShopifyPrice?: number | null;
  /** Explicit already-computed outbound Jomashop price (e.g. from a re-push
   *  of an existing product). When set it is sent as-is, overriding the
   *  stored snapshot and any newShopifyPrice recompute. */
  outboundPrice?: number | null;
  /** Explicit MSRP / list price to send as `map_price`. Overrides the stored
   *  snapshot, which is often stale or null on re-pushes — that left the
   *  Jomashop portal's MSRP column blank. */
  outboundMsrp?: number | null;
}): Promise<{ status: "applied" | "skipped" | "rejected"; message: string; details?: unknown }> {
  const { shopifySku, quantity, topic, shopDomain, newShopifyPrice, outboundPrice, outboundMsrp } = opts;
  if (!shopifySku) {
    return { status: "skipped", message: "Webhook had no SKU to map" };
  }
  const lookup =
    (shopDomain && storage.getPushStatusBySku(shopDomain, shopifySku)) ||
    storage.listPushStatuses().find((r) => r.shopifySku === shopifySku);
  if (!lookup) {
    recordInventorySkip("never-pushed");
    return {
      status: "skipped",
      message: `SKU ${shopifySku} has not been pushed to Jomashop yet — skipping inventory update`,
    };
  }
  let stored: PushStatusPayload | null = null;
  if (lookup.lastPayloadJson) {
    try {
      stored = JSON.parse(lookup.lastPayloadJson) as PushStatusPayload;
    } catch {
      // Corrupt/legacy payload JSON — proceed without the snapshot rather than
      // crashing the webhook handler. quantity falls back to the webhook value.
      stored = null;
    }
  }
  const variantSnapshot = stored?.variants?.find((v) => v.vendor_sku === shopifySku);
  const qty = quantity ?? variantSnapshot?.quantity ?? 0;
  const visibility = await syncShopifyProductVisibilityForInventory({
    shopDomain: lookup.shopDomain,
    shopifyProductId: lookup.shopifyProductId,
    fallbackQuantity: qty,
  });
  if (!jomashopConfigured()) {
    recordInventorySkip("jomashop-unconfigured");
    return {
      status: "skipped",
      message: "Jomashop credentials not configured — cannot apply inventory webhook",
      details: { shopifyVisibility: visibility },
    };
  }
  seedCarriedFromPushStatuses();
  const targetSkuPreview = lookup.jomashopSku || lookup.shopifySku;
  const carried =
    isSkuCarried(targetSkuPreview) ||
    isSkuCarried(lookup.shopifySku) ||
    (lookup.jomashopSku ? isSkuCarried(lookup.jomashopSku) : false);
  // Shopify draft/active toggling already ran above. Inventory PUTs are
  // gated on the carried-SKU set so rejected/failed/unknown listings are
  // never retried until Jomashop lists them again.
  if (!carried) {
    recordInventorySkip("not-carried");
    return {
      status: "skipped",
      message: `SKU ${targetSkuPreview} is not carried on Jomashop — skipping inventory update`,
      details: { shopifyVisibility: visibility, carried: false },
    };
  }
  let price =
    variantSnapshot?.jomashop_price ??
    variantSnapshot?.price ??
    stored?.price ??
    null;
  // Live price change from products/update: recompute the outbound Jomashop
  // price using the stored discount ratio, then charm + 50% margin guard.
  //
  // Skipped when the stored price came from an operator price import. That
  // price IS the decision — recomputing it from Shopify retail silently threw
  // away a deliberate bulk update, which is exactly how an imported price
  // reverted hours later with no failure anywhere to show for it.
  const operatorPriced = stored?.price_source === "operator";
  if (
    !operatorPriced &&
    typeof newShopifyPrice === "number" &&
    Number.isFinite(newShopifyPrice) &&
    newShopifyPrice > 0
  ) {
    const priorShopify =
      (typeof variantSnapshot?.price === "number" ? variantSnapshot.price : null) ??
      (typeof stored?.price === "number" ? stored.price : null);
    const priorPayout =
      (typeof variantSnapshot?.jomashop_price === "number" ? variantSnapshot.jomashop_price : null) ??
      (typeof stored?.price === "number" ? stored.price : null);
    let ratio = 1;
    if (priorShopify && priorShopify > 0 && priorPayout && priorPayout > 0) {
      ratio = Math.min(1, Math.max(0, priorPayout / priorShopify));
    }
    const rawPayout = newShopifyPrice * ratio;
    let cost: number | null = null;
    try {
      if (lookup.shopifyVariantId) cost = await fetchVariantUnitCost(lookup.shopifyVariantId);
    } catch {
      /* best-effort */
    }
    price = charmRetailWithMarginFloor({ retail: rawPayout, cost, payoutRatio: 1, marginFloor: 0.5 });
  }
  if (typeof outboundPrice === "number" && Number.isFinite(outboundPrice) && outboundPrice > 0) {
    price = outboundPrice;
  }
  const status = inventoryStatusFor(qty);
  const body: Record<string, unknown> = { status, quantity: qty };
  // Persist MSRP across inventory updates so the Jomashop portal keeps a
  // populated MSRP column when only stock/price changes are pushed. The
  // Jomashop inventory API calls this field `map_price` (while product create
  // uses `msrp`).
  const msrp =
    typeof outboundMsrp === "number" && Number.isFinite(outboundMsrp) && outboundMsrp > 0
      ? outboundMsrp
      : stored?.msrp;
  if (msrp !== null && msrp !== undefined && Number.isFinite(Number(msrp))) {
    body.map_price = msrp;
  }
  // A payout above list price is never right. The margin floor in the
  // recompute above can raise a price past MSRP to clear a high cost, which
  // put "Price 559.99 / MSRP 500.00" on the portal. Clamp instead: a margin
  // problem is for the operator to price, not for us to publish upside down.
  if (
    price !== null &&
    price !== undefined &&
    Number.isFinite(Number(price)) &&
    msrp !== null &&
    msrp !== undefined &&
    Number.isFinite(Number(msrp)) &&
    Number(price) > Number(msrp)
  ) {
    storage.appendLog({
      level: "warn",
      message: `Clamped ${shopifySku} outbound price ${price} to MSRP ${msrp} (price exceeded list)`,
      detailsJson: JSON.stringify({ shopifySku, price, msrp, topic }),
      createdAt: Date.now(),
    });
    price = Number(msrp);
  }
  if (price !== null && price !== undefined && Number.isFinite(Number(price))) {
    body.price = price;
  }
  const targetSku = lookup.jomashopSku || lookup.shopifySku;
  const resp = await jomashopRequest({
    method: "PUT",
    path: `/v1/inventory/${encodeURIComponent(targetSku)}`,
    body,
  });
  if (resp.ok) {
    recordInventoryPush();
    markSkuCarried(targetSku, "inventory-put");
    if (lookup.shopifySku !== targetSku) markSkuCarried(lookup.shopifySku, "inventory-put");
  } else if (resp.status === 404) {
    recordInventoryError({ notFound: true });
    markSkuNotCarried(targetSku, "inventory-404", true);
    if (lookup.shopifySku !== targetSku) markSkuNotCarried(lookup.shopifySku, "inventory-404", true);
  } else {
    recordInventoryError();
  }
  // Update the stored push status row so subsequent webhooks have a current
  // snapshot.
  //
  // The snapshot MUST absorb the price/MSRP/quantity we just sent. It is the
  // source every later inventory write replays, so leaving it stale meant a
  // deliberate price change was silently undone by the next stock webhook,
  // which would replay the superseded figures. That is precisely how a price
  // uploaded straight to Jomashop got reverted.
  let nextPayloadJson = lookup.lastPayloadJson;
  if (resp.ok) {
    try {
      const snap = (stored ? { ...stored } : {}) as PushStatusPayload & Record<string, unknown>;
      if (price !== null && price !== undefined && Number.isFinite(Number(price))) {
        snap.price = Number(price);
      }
      // An explicitly supplied price is the operator's decision; mark it so a
      // later products/update webhook leaves it alone.
      if (typeof outboundPrice === "number" && Number.isFinite(outboundPrice) && outboundPrice > 0) {
        snap.price_source = "operator";
      }
      if (msrp !== null && msrp !== undefined && Number.isFinite(Number(msrp))) {
        snap.msrp = Number(msrp);
      }
      if (Array.isArray(snap.variants)) {
        snap.variants = snap.variants.map((v) =>
          v?.vendor_sku === shopifySku
            ? {
                ...v,
                quantity: qty,
                ...(price !== null && price !== undefined && Number.isFinite(Number(price))
                  ? { jomashop_price: Number(price) }
                  : {}),
              }
            : v,
        );
      }
      nextPayloadJson = JSON.stringify(snap);
    } catch {
      // Never let snapshot bookkeeping fail the push that already succeeded.
      nextPayloadJson = lookup.lastPayloadJson;
    }
  }
  storage.upsertPushStatus({
    shopDomain: lookup.shopDomain,
    shopifyProductId: lookup.shopifyProductId,
    shopifyVariantId: lookup.shopifyVariantId,
    shopifySku: lookup.shopifySku,
    jomashopSku: lookup.jomashopSku,
    // A transient refusal (429 / 5xx / network) says nothing about the
    // product — only that Jomashop was busy. Demoting it to "failed" was
    // permanent damage: "failed" rows are excluded from inventory sync and
    // from price imports, both of which filter on state === "pushed", so one
    // busy moment silently dropped a live SKU out of every future run.
    // Only a real rejection changes the state.
    // 404 means Jomashop does not carry this SKU. Keep the local row so
    // Shopify visibility can still run, but do not keep PUTting it.
    state: resp.ok
      ? lookup.state === "failed" || lookup.state === "rejected"
        ? "pushed"
        : lookup.state
      : resp.status === 404
        ? lookup.state
        : isTransientStatus(resp.status)
          ? lookup.state
          : "failed",
    lastStatus: resp.status,
    lastError: resp.ok ? null : resp.error ?? null,
    lastPayloadJson: nextPayloadJson,
    lastPushedAt: lookup.lastPushedAt,
    updatedAt: Date.now(),
  });
  return {
    status: resp.ok ? "applied" : "rejected",
    message: resp.ok
      ? `PUT /v1/inventory/${targetSku} ok (qty=${qty}, status=${status}); ${visibility.message}`
      : `PUT /v1/inventory/${targetSku} failed (${resp.status}): ${resp.error ?? "unknown"}`,
    details: { topic, body, response: resp.data ?? resp.error, shopifyVisibility: visibility },
  };
}

const INVENTORY_DEBOUNCE_MS = Math.max(
  250,
  Number(process.env.INVENTORY_WEBHOOK_DEBOUNCE_MS) || 2500,
);

type PendingInventory = {
  shopifySku: string;
  quantity: number | null;
  topic: string;
  shopDomain: string | null;
  newShopifyPrice?: number | null;
  bodyHash: string | null;
  payload: unknown;
  resolvers: Array<(result: { status: string; message: string; details?: unknown }) => void>;
};

const pendingInventory = new Map<string, PendingInventory>();
const pendingTimers = new Map<string, NodeJS.Timeout>();
const recentBodyHashes = new Map<string, number>();
const BODY_HASH_TTL_MS = 60_000;

function rememberBodyHash(hash: string | null): boolean {
  if (!hash) return false;
  const now = Date.now();
  recentBodyHashes.forEach((at, k) => {
    if (now - at > BODY_HASH_TTL_MS) recentBodyHashes.delete(k);
  });
  if (recentBodyHashes.has(hash)) return true;
  recentBodyHashes.set(hash, now);
  return false;
}

function enqueueInventoryUpdate(job: Omit<PendingInventory, "resolvers">): Promise<{
  status: string;
  message: string;
  details?: unknown;
}> {
  return new Promise((resolve) => {
    const key = `${job.shopDomain ?? ""}::${job.shopifySku}`;
    const existing = pendingInventory.get(key);
    if (existing) {
      existing.quantity = job.quantity;
      existing.topic = job.topic;
      existing.newShopifyPrice = job.newShopifyPrice ?? existing.newShopifyPrice;
      existing.bodyHash = job.bodyHash;
      existing.payload = job.payload;
      existing.resolvers.push(resolve);
    } else {
      pendingInventory.set(key, { ...job, resolvers: [resolve] });
    }
    const prev = pendingTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      pendingTimers.delete(key);
      const pending = pendingInventory.get(key);
      pendingInventory.delete(key);
      if (!pending) return;
      void pushInventoryUpdate({
        shopifySku: pending.shopifySku,
        quantity: pending.quantity,
        topic: pending.topic,
        shopDomain: pending.shopDomain,
        newShopifyPrice: pending.newShopifyPrice,
      })
        .then((result) => {
          storage.appendWebhookEvent({
            topic: pending.topic,
            shopDomain: pending.shopDomain,
            bodyHash: pending.bodyHash,
            hmacVerified: true,
            status: result.status,
            message: result.message,
            detailsJson: JSON.stringify({ payload: pending.payload, result: result.details ?? null, sku: pending.shopifySku }),
            receivedAt: Date.now(),
          });
          storage.appendLog({
            level: result.status === "applied" ? "info" : result.status === "rejected" ? "warn" : "info",
            message: `inventory webhook for ${pending.shopifySku}: ${result.message}`,
            detailsJson: JSON.stringify(result.details ?? null),
            createdAt: Date.now(),
          });
          for (const r of pending.resolvers) r(result);
        })
        .catch((err) => {
          const result = { status: "rejected", message: (err as Error).message };
          for (const r of pending.resolvers) r(result);
        });
    }, INVENTORY_DEBOUNCE_MS);
    timer.unref();
    pendingTimers.set(key, timer);
  });
}

export function __pendingInventoryCountForTest(): number {
  return pendingInventory.size;
}

export function registerWebhookRoutes(app: Express): void {
  // Inventory level update — fires whenever Shopify changes a variant's
  // on-hand quantity at any location. Payload format (Admin REST):
  //   { inventory_item_id, location_id, available, ... }
  // The product/variant we need is fetched via the Shopify Admin API on
  // demand because the webhook doesn't include the variant SKU directly.
  app.post("/webhooks/shopify/inventory-levels-update", async (req: RawBodyRequest, res: Response) => {
    const hmac = verifyShopifyWebhookHmac(req);
    const shopDomain =
      (req.headers["x-shopify-shop-domain"] as string | undefined) ??
      (req.headers["X-Shopify-Shop-Domain"] as unknown as string | undefined) ??
      null;
    const topic =
      (req.headers["x-shopify-topic"] as string | undefined) ?? "inventory_levels/update";
    const bodyHash = hashBody(req);

    if (!hmac.ok) {
      storage.appendWebhookEvent({
        topic,
        shopDomain,
        bodyHash,
        hmacVerified: false,
        status: "rejected",
        message: `HMAC verification failed: ${hmac.reason}`,
        detailsJson: null,
        receivedAt: Date.now(),
      });
      return res.status(401).json({ ok: false, error: "HMAC verification failed" });
    }

    const payload = (req.body ?? {}) as {
      inventory_item_id?: number | string;
      available?: number | null;
    };

    const inventoryItemId = payload.inventory_item_id;
    const available =
      typeof payload.available === "number"
        ? payload.available
        : payload.available === null
          ? 0
          : null;

    if (!inventoryItemId) {
      storage.appendWebhookEvent({
        topic,
        shopDomain,
        bodyHash,
        hmacVerified: true,
        status: "skipped",
        message: "Payload missing inventory_item_id",
        detailsJson: JSON.stringify(payload),
        receivedAt: Date.now(),
      });
      return res.json({ ok: true, skipped: "missing inventory_item_id" });
    }

    // Resolve variant SKU from inventory_item_id by calling the Shopify
    // Admin API. Without a Shopify connection we cannot map the webhook to
    // a Jomashop SKU.
    const conn = getActiveShopifyConnection();
    if (!conn) {
      storage.appendWebhookEvent({
        topic,
        shopDomain,
        bodyHash,
        hmacVerified: true,
        status: "skipped",
        message: "No Shopify connection — cannot resolve inventory_item_id to SKU",
        detailsJson: JSON.stringify(payload),
        receivedAt: Date.now(),
      });
      return res.json({ ok: true, skipped: "no shopify connection" });
    }

    let sku: string | null = null;
    try {
      const r = await fetch(
        `https://${conn.shopDomain}/admin/api/2024-10/inventory_items/${encodeURIComponent(String(inventoryItemId))}.json`,
        { headers: { "X-Shopify-Access-Token": conn.accessToken } },
      );
      if (r.ok) {
        const j = (await r.json()) as { inventory_item?: { sku?: string } };
        sku = j.inventory_item?.sku ?? null;
      }
    } catch {
      sku = null;
    }

    if (!sku) {
      storage.appendWebhookEvent({
        topic,
        shopDomain,
        bodyHash,
        hmacVerified: true,
        status: "skipped",
        message: `Could not resolve inventory_item_id=${inventoryItemId} to a SKU`,
        detailsJson: JSON.stringify(payload),
        receivedAt: Date.now(),
      });
      return res.json({ ok: true, skipped: "sku lookup failed" });
    }

    if (rememberBodyHash(bodyHash)) {
      return res.json({ ok: true, deduped: true, sku });
    }

    // ACK immediately and coalesce bursts for the same SKU. Only this SKU
    // is ever pushed — never the rest of the recorded catalog.
    void enqueueInventoryUpdate({
      shopifySku: sku,
      quantity: available,
      topic,
      shopDomain,
      bodyHash,
      payload,
    });

    return res.json({ ok: true, queued: true, sku });
  });

  const handleProductWebhook = async (req: RawBodyRequest, res: Response, defaultTopic: string) => {
    const hmac = verifyShopifyWebhookHmac(req);
    const shopDomain =
      (req.headers["x-shopify-shop-domain"] as string | undefined) ?? null;
    const topic = (req.headers["x-shopify-topic"] as string | undefined) ?? defaultTopic;
    const bodyHash = hashBody(req);
    if (!hmac.ok) {
      storage.appendWebhookEvent({
        topic,
        shopDomain,
        bodyHash,
        hmacVerified: false,
        status: "rejected",
        message: `HMAC verification failed: ${hmac.reason}`,
        detailsJson: null,
        receivedAt: Date.now(),
      });
      return res.status(401).json({ ok: false, error: "HMAC verification failed" });
    }
    const product = (req.body ?? {}) as {
      id?: number | string;
      variants?: Array<{ sku?: string; inventory_quantity?: number; price?: string }>;
    };
    if (rememberBodyHash(bodyHash)) {
      return res.json({ ok: true, deduped: true, productId: product.id ?? null });
    }
    const variants = product.variants ?? [];
    const queued: string[] = [];
    for (const v of variants) {
      const sku = (v.sku ?? "").trim();
      if (!sku) continue;
      const parsedPrice = v.price !== undefined && v.price !== null ? parseFloat(String(v.price)) : NaN;
      void enqueueInventoryUpdate({
        shopifySku: sku,
        quantity: v.inventory_quantity ?? null,
        topic,
        shopDomain,
        newShopifyPrice: Number.isFinite(parsedPrice) ? parsedPrice : null,
        bodyHash,
        payload: { productId: product.id, sku },
      });
      queued.push(sku);
    }
    if (product.id !== undefined && product.id !== null) {
      scheduleAutoCreateFromWebhook({
        productId: String(product.id),
        shopDomain,
        topic,
        webhookProduct: req.body,
      });
    }
    storage.appendWebhookEvent({
      topic,
      shopDomain,
      bodyHash,
      hmacVerified: true,
      status: "received",
      message: `${topic} queued ${queued.length} variant inventory update(s); auto-create evaluated separately`,
      detailsJson: JSON.stringify({ productId: product.id, queued }),
      receivedAt: Date.now(),
    });
    return res.json({ ok: true, queued, productId: product.id ?? null });
  };

  // Product update — refresh inventory for THIS product's variants only, and
  // consider auto-creating a Jomashop listing when the product is active.
  app.post("/webhooks/shopify/products-update", (req: RawBodyRequest, res: Response) =>
    handleProductWebhook(req, res, "products/update"),
  );
  app.post("/webhooks/shopify/products-create", (req: RawBodyRequest, res: Response) =>
    handleProductWebhook(req, res, "products/create"),
  );
}

// ---------- Register webhooks via Shopify Admin API ----------
//
// Lets the user trigger webhook registration with one click from Setup
// instead of doing it via the Partner Dashboard / CLI. Idempotent: existing
// webhooks for the same topic+address are reused.
export async function registerShopifyWebhooks(opts: {
  appUrl: string;
}): Promise<{
  ok: boolean;
  shopDomain?: string;
  created: Array<{ topic: string; address: string; id?: string | number }>;
  existing: Array<{ topic: string; address: string; id?: string | number }>;
  errors: Array<{ topic: string; error: string }>;
}> {
  const conn = getActiveShopifyConnection();
  if (!conn) {
    return {
      ok: false,
      created: [],
      existing: [],
      errors: [{ topic: "*", error: "No connected Shopify store with an access token" }],
    };
  }
  const base = opts.appUrl.replace(/\/$/, "");
  const targets = [
    { topic: "inventory_levels/update", address: `${base}/webhooks/shopify/inventory-levels-update` },
    { topic: "products/update", address: `${base}/webhooks/shopify/products-update` },
    { topic: "products/create", address: `${base}/webhooks/shopify/products-create` },
  ];

  // List existing webhooks for this shop.
  const listResp = await fetch(
    `https://${conn.shopDomain}/admin/api/2024-10/webhooks.json`,
    { headers: { "X-Shopify-Access-Token": conn.accessToken } },
  );
  type ExistingWebhook = { id: number; topic: string; address: string };
  const existingList: ExistingWebhook[] = listResp.ok
    ? ((await listResp.json()) as { webhooks: ExistingWebhook[] }).webhooks ?? []
    : [];

  const created: Array<{ topic: string; address: string; id?: number }> = [];
  const existing: Array<{ topic: string; address: string; id?: number }> = [];
  const errors: Array<{ topic: string; error: string }> = [];

  for (const t of targets) {
    const match = existingList.find((w) => w.topic === t.topic && w.address === t.address);
    if (match) {
      existing.push({ ...t, id: match.id });
      continue;
    }
    const create = await fetch(
      `https://${conn.shopDomain}/admin/api/2024-10/webhooks.json`,
      {
        method: "POST",
        headers: {
          "X-Shopify-Access-Token": conn.accessToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ webhook: { topic: t.topic, address: t.address, format: "json" } }),
      },
    );
    if (!create.ok) {
      const text = await create.text().catch(() => "");
      errors.push({ topic: t.topic, error: `${create.status}: ${text.slice(0, 300)}` });
      continue;
    }
    const j = (await create.json()) as { webhook?: { id?: number } };
    created.push({ ...t, id: j.webhook?.id });
  }

  return {
    ok: errors.length === 0,
    shopDomain: conn.shopDomain,
    created,
    existing,
    errors,
  };
}
