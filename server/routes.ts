import type { Express } from "express";
import type { Server } from "node:http";
import crypto from "node:crypto";
import multer from "multer";
import { storage } from "./storage";
import {
  getJomashopConfig,
  jomashopConfigured,
  jomashopRequest,
  getCategories,
  resolveCategorySchema,
  clearToken,
  currentToken,
  getManufacturers,
  getCategoriesI1,
  getCategoryPropertiesI1,
  resolveManufacturer,
  resolveCategoryRecord,
  createManufacturer,
  clearI1Cache,
  clearV1SchemaCache,
  getV1CategoryDescriptors,
} from "./jomashop";
import {
  FALLBACK_CATEGORY_SCHEMAS,
  SUPPORTED_CATEGORIES,
  canonicalJomashopCategory,
  type SupportedCategory,
} from "@shared/schema";
import {
  mapShopifyToJomashop,
  buildJomashopProductPayload,
  buildI1ProductEnvelope,
  charmPrice,
  charmRetailWithMarginFloor,
  isSampleProduct,
  normalizeCategoryCode,
  normalizeI1CategorySchema,
  SAMPLE_SHOPIFY_PRODUCTS,
  type PushOverrides,
  type ShopifyProduct,
  type SchemaPropertyDescriptor,
} from "./mapping";
import {
  encryptToken,
  fetchShopifyProductImages,
  fetchShopifyProductContext,
  fetchVariantUnitCost,
  fetchShopifyProducts,
  streamShopifyProducts,
  getActiveShopifyConnection,
  MAPPER_VERSION,
} from "./shopify";
import { registerBulkRepairRoutes } from "./bulk_repair";
import { registerCategoryMappingRoutes, lookupCategoryOverride } from "./category_mapping";
import { registerBrandMappingRoutes, lookupBrandOverride, normalizeBrandKey } from "./brand_mapping";
import {
  registerEnumMappingRoutes,
  lookupEnumOverride,
  normalizeEnumSourceValue,
  normalizeEnumCategoryKey,
  normalizeEnumFieldKey,
  BUILT_IN_ENUM_OVERRIDES,
  listBuiltInSeeds,
} from "./enum_mapping";
import { registerResolutionAuditRoutes } from "./resolution_audit";
import { registerJomashopMappingExcelRoutes } from "./jomashop_mapping_excel";
import {
  productFieldSessionStats,
  registerJomashopProductFieldExcelRoutes,
} from "./jomashop_product_field_excel";
import { registerInlineFieldRepairRoutes } from "./inline_field_repair";
import { registerMappingMemoryRoutes } from "./mapping_memory";
import {
  registerPortalRoutes,
  buildCatalogIndex,
  coercePortalRecord,
  recordsFromBuffer,
  buildPortalLiveLookup,
  catalogEntriesFromProducts,
  matchPortalStyle,
  normMatchKey,
  portalCandidatesForProduct,
  portalLiveStateFor,
  type CatalogIndex,
  type PortalRowInput,
} from "./portal_reconcile";
import { registerAutoSyncRoutes, startAutoSyncScheduler } from "./auto_sync";
import { pushInventoryUpdate, registerWebhookRoutes, registerShopifyWebhooks } from "./webhooks";
import {
  registerAutoCreateRoutes,
  setPushProductInvoker,
  startAutoCreateScheduler,
} from "./auto_create";
import { startCarriedSkuRefresh, refreshCarriedSkus, carriedSetState } from "./carried_skus";
import { getSyncMetrics } from "./sync_metrics";
import { markSkuCarried } from "./carried_skus";
import { heapMb, logMemory, rssMb } from "./memlog";
import { lockStatus, releaseLock, withLockOr409 } from "./stability";
import { compactifyMapped, type CompactMappedProduct } from "./compact_mapped";

// -------------------- helpers --------------------

// Server-side caps for product list endpoints. These keep responses small
// enough to render in the operator UI without ever shipping the full 3000+
// item array over the wire (which is what was driving the Render OOM during
// initial cache load). Heavy per-product detail (raw metafields, full image
// list, debug echo) is moved behind /api/products/full/:id so a list view
// only ever ships the compact projection.
const DEFAULT_LIST_LIMIT = 200;
// Raised from 500 → 5000 so ?limit=all on /api/products/cache returns the
// full cached catalog for shops with thousands of products. The cache stores
// "compact" rows (no debug payloads, no image arrays), so a 3000+ product
// store fits comfortably in a single JSON response. Operators on multi-
// thousand stores can still keep the default 200/page if they prefer.
const MAX_LIST_LIMIT = 5000;

function clampLimit(raw: unknown, fallback = DEFAULT_LIST_LIMIT, max = MAX_LIST_LIMIT): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const s = String(raw).toLowerCase();
  if (s === "all") return max;
  const n = parseInt(s, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(n, 1), max);
}

function clampOffset(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  const n = parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

/**
 * Live progress of the most recent "Refresh from Shopify" build. Exposed via
 * GET /api/products/refresh-progress so the UI can show real feedback while
 * a multi-thousand-product catalog is fetched + mapped (previously the only
 * signal was a spinner and server logs).
 */
const refreshProgress: {
  active: boolean;
  phase: "idle" | "starting" | "fetching" | "resolving-schemas" | "mapping" | "done" | "failed";
  startedAt: number | null;
  finishedAt: number | null;
  fetchedProducts: number;
  pages: number;
  mappedProducts: number;
  totalProducts: number | null;
  lastError: string | null;
} = {
  active: false,
  phase: "idle",
  startedAt: null,
  finishedAt: null,
  fetchedProducts: 0,
  pages: 0,
  mappedProducts: 0,
  totalProducts: null,
  lastError: null,
};

/** Live progress of the background Jomashop price sync kicked off by
 *  POST /api/products/set-discount-bulk. */
let setDiscountProgress: {
  active: boolean;
  total: number;
  done: number;
  applied: number;
  skipped: number;
  rejected: number;
  startedAt: number | null;
  finishedAt: number | null;
} = { active: false, total: 0, done: 0, applied: 0, skipped: 0, rejected: 0, startedAt: null, finishedAt: null };

/** Live progress of the background "push missing size variants" job. */
let pushMissingProgress: {
  active: boolean;
  total: number;
  done: number;
  created: number;
  alreadyLive: number;
  failed: number;
  startedAt: number | null;
  finishedAt: number | null;
  lastError: string | null;
} = { active: false, total: 0, done: 0, created: 0, alreadyLive: 0, failed: 0, startedAt: null, finishedAt: null, lastError: null };

/** Fallback vendor-code -> Jomashop manufacturer name for the push-missing
 *  job, used only when no saved/built-in brand override matches. Keys are
 *  uppercased alphanumerics of the raw brand. */
const PUSH_BRAND_ALIAS: Record<string, string> = {
  "SCOTCHSO": "Scotch & Soda", "SCOTCHSODA": "Scotch & Soda",
  "PALMANGEL": "Palm Angels", "PALMANGELS": "Palm Angels",
  "TOMFORD": "Tom Ford", "OFFWHITE": "Off White", "TODS": "Tod's",
  "TODDSNYDE": "Todd Snyder", "TODDSNYDER": "Todd Snyder",
  "ROGERVIVI": "Roger Vivier", "ROGERVIVIER": "Roger Vivier",
  "ORLBROWN": "Orlebar Brown", "GOSHA": "Gosha Rubchinskiy",
  "CAVALLICLASS": "Roberto Cavalli",
};

/** Live progress of the background manufacturer_number update job (regroups
 *  existing Jomashop products by setting the size-free manufacturer #). */
let updateMfrProgress: {
  active: boolean; total: number; done: number; ok: number; failed: number;
  startedAt: number | null; finishedAt: number | null; lastError: string | null;
} = { active: false, total: 0, done: 0, ok: 0, failed: 0, startedAt: null, finishedAt: null, lastError: null };

/** Progress of the background "upload provided images to Shopify" job. Uploads
 *  local image bytes to each Shopify product via staged upload + productCreateMedia,
 *  polls until the CDN url is ready, and records url list per product id so a
 *  follow-up set-title-bulk can push those Shopify CDN urls to Jomashop. */
let attachImgProgress: {
  active: boolean; total: number; done: number; ok: number; failed: number;
  startedAt: number | null; finishedAt: number | null; lastError: string | null;
  results: Record<string, string[]>;
} = { active: false, total: 0, done: 0, ok: 0, failed: 0, startedAt: null, finishedAt: null, lastError: null, results: {} };

/** Progress of the background "dedupe product media" job — removes duplicate
 *  image media from Shopify products (keeps the clean originals) and records
 *  the surviving canonical image urls per product id. */
let dedupMediaProgress: {
  active: boolean; total: number; done: number; ok: number; deleted: number; failed: number;
  startedAt: number | null; finishedAt: number | null; lastError: string | null;
  results: Record<string, string[]>;
} = { active: false, total: 0, done: 0, ok: 0, deleted: 0, failed: 0, startedAt: null, finishedAt: null, lastError: null, results: {} };

/** Progress of the background "set images only on Jomashop" job (PUTs
 *  product.images WITHOUT name, so it works on already-approved products
 *  where name/title changes are rejected). */
let setImagesProgress: {
  active: boolean; total: number; done: number; ok: number; failed: number;
  startedAt: number | null; finishedAt: number | null; lastError: string | null;
} = { active: false, total: 0, done: 0, ok: 0, failed: 0, startedAt: null, finishedAt: null, lastError: null };

/** Progress of the background set-title job (updates Shopify product title AND
 *  the Jomashop listing name so titles go live and never revert to the old
 *  Shopify title on a future sync). */
let setTitleProgress: {
  active: boolean; total: number; done: number; shopifyOk: number; jomashopOk: number; failed: number;
  startedAt: number | null; finishedAt: number | null; lastError: string | null;
} = { active: false, total: 0, done: 0, shopifyOk: 0, jomashopOk: 0, failed: 0, startedAt: null, finishedAt: null, lastError: null };

/** Progress of the background "zero out inventory by SKU list" job (used to
 *  pull image-less products off sale on Jomashop until images exist). */
let zeroSkusProgress: {
  active: boolean; total: number; done: number; ok: number; failed: number;
  startedAt: number | null; finishedAt: number | null; lastError: string | null;
} = { active: false, total: 0, done: 0, ok: 0, failed: 0, startedAt: null, finishedAt: null, lastError: null };

/** Throttle between Jomashop-bound iterations in background jobs so we stay
 *  under Jomashop's rate limits (120 GET/min, 600 PUT/POST/min). Each push
 *  is ~2 writes, so ~350ms/iteration keeps writes well under the cap. */
const JOMASHOP_THROTTLE_MS = Number(process.env.JOMASHOP_THROTTLE_MS) || 350;
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Integer cents (how portal rows are stored) → dollars, or null. */
function centsToDollarsNum(c: number | null | undefined): number | null {
  if (c === null || c === undefined || !Number.isFinite(c)) return null;
  return Math.round(c) / 100;
}

/**
 * Build a vendor-sku → live push-status overlay so cached rows reflect the
 * latest push state without requiring a full /api/products/refresh. The push
 * handler upserts into the push_statuses table on every success/failure;
 * this lets the cache fast-path surface "pushed" / "rejected" as soon as
 * the next list fetch happens.
 */
function buildPushStatusOverlay(shopDomain: string | null): Map<
  string,
  {
    state: string;
    jomashopSku: string | null;
    lastError: string | null;
    lastPushedAt: number | null;
    lastInvalidParams: string[] | null;
    lastRejectedCategory: string | null;
    lastRejectedBrand: string | null;
  }
> {
  const overlay = new Map<
    string,
    {
      state: string;
      jomashopSku: string | null;
      lastError: string | null;
      lastPushedAt: number | null;
      lastInvalidParams: string[] | null;
      lastRejectedCategory: string | null;
      lastRejectedBrand: string | null;
    }
  >();
  for (const ps of storage.listPushStatuses(shopDomain ?? undefined)) {
    let invalidParams: string[] | null = null;
    if (ps.lastInvalidParams) {
      try {
        const parsed = JSON.parse(ps.lastInvalidParams);
        if (Array.isArray(parsed)) invalidParams = parsed.map(String);
      } catch {
        // ignore
      }
    }
    overlay.set(ps.shopifySku, {
      state: ps.state,
      jomashopSku: ps.jomashopSku,
      lastError: ps.lastError,
      lastPushedAt: ps.lastPushedAt,
      lastInvalidParams: invalidParams,
      lastRejectedCategory: ps.lastRejectedCategory,
      lastRejectedBrand: ps.lastRejectedBrand,
    });
  }
  return overlay;
}

/**
 * Slice + project a cache payload for transport. Always returns compact
 * mapped rows (never debug_raw / full metafields), and applies pagination so
 * we don't ship the full 3000-item list to a single client.
 *
 * Overlays the latest push_statuses table contents over the cached payload
 * so a freshly-pushed SKU moves to the "Pushed" group on the very next
 * fetch without needing a full Shopify refresh.
 */
function paginateCachePayload(
  payload: any,
  opts: { limit: number; offset: number; cachedAt: number | null; shopDomain: string | null },
): Record<string, unknown> {
  const allMapped: any[] = Array.isArray(payload?.mapped) ? payload.mapped : [];
  const totalCount = allMapped.length;
  const start = Math.min(opts.offset, totalCount);
  const end = Math.min(start + opts.limit, totalCount);
  const overlay = buildPushStatusOverlay(opts.shopDomain);
  // Portal truth overlay: whether the Vendor Portal already has this style and
  // whether Jomashop has assigned it a SKU. Read once per request; it is what
  // the Products page uses to show "Live on Jomashop" and what stops the same
  // item being pushed a second time.
  const portalLookup = buildPortalLiveLookup();
  const slice = allMapped
    .slice(start, end)
    .map((m) => {
      const compact = compactifyMapped(m);
      const portalHit = portalLiveStateFor(portalLookup, portalCandidatesForProduct(m));
      const portal = {
        portal_state: portalHit.state,
        portal_jomashop_sku: portalHit.jomashopSku,
        portal_vendor_sku: portalHit.vendorSku,
        portal_matched_on: portalHit.matchedOn,
      };
      const live = overlay.get(compact.vendor_sku);
      if (!live) return { ...compact, ...portal };
      return {
        ...compact,
        ...portal,
        push_state: live.state ?? compact.push_state,
        jomashop_sku: live.jomashopSku ?? compact.jomashop_sku,
        last_push_error: live.lastError ?? null,
        last_pushed_at: live.lastPushedAt ?? compact.last_pushed_at,
        last_invalid_params: live.lastInvalidParams ?? compact.last_invalid_params,
        last_rejected_category: live.lastRejectedCategory ?? compact.last_rejected_category,
        last_rejected_brand: live.lastRejectedBrand ?? compact.last_rejected_brand,
      };
    });
  return {
    mapperVersion: payload?.mapperVersion ?? null,
    schemas: payload?.schemas ?? null,
    mapped: slice,
    count: slice.length,
    totalCount,
    page: { offset: start, limit: opts.limit, hasMore: end < totalCount },
    usingSamples: Boolean(payload?.usingSamples),
    shopifyConnected: Boolean(payload?.shopifyConnected),
    dataSource: payload?.dataSource ?? "sample",
    shopDomain: payload?.shopDomain ?? opts.shopDomain,
    fetchedCount: payload?.fetchedCount ?? totalCount,
    pageCount: payload?.pageCount ?? 0,
    hasMore: payload?.hasMore ?? false,
    fallbackReason: payload?.fallbackReason ?? null,
    fetchError: payload?.fetchError ?? null,
    liveCategoryNames: payload?.liveCategoryNames ?? null,
    jomashopManufacturers: payload?.jomashopManufacturers ?? null,
    jomashopI1Categories: payload?.jomashopI1Categories ?? null,
    note: payload?.note ?? null,
    fromCache: true,
    lastRefreshedAt: opts.cachedAt,
  };
}

function envBool(key: string): boolean {
  return Boolean(process.env[key] && process.env[key]!.trim().length > 0);
}

function envValue(key: string): string | undefined {
  const v = process.env[key];
  return v && v.trim().length > 0 ? v : undefined;
}

function appBaseUrl(req?: { protocol?: string; get?: (h: string) => string | undefined }): string {
  const fromEnv = envValue("APP_URL");
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  if (req?.get) {
    const host = req.get("host");
    const proto = (req.protocol || "https") as string;
    if (host) return `${proto}://${host}`;
  }
  return "http://localhost:5000";
}

function refreshCredentialStatus(): void {
  const now = Date.now();
  const keys = [
    "SHOPIFY_CLIENT_ID",
    "SHOPIFY_CLIENT_SECRET",
    "SHOPIFY_APP_URL",
    "SHOPIFY_SCOPES",
    "JOMASHOP_API_BASE_URL",
    "JOMASHOP_EMAIL",
    "JOMASHOP_PASSWORD",
    "APP_URL",
    "SESSION_SECRET",
  ];
  for (const k of keys) {
    storage.upsertCredentialStatus({
      key: k.toLowerCase(),
      source: envBool(k) ? "env" : "missing",
      configured: envBool(k),
      lastCheckedAt: now,
    });
  }
}

// In-memory OAuth state store (state → { createdAt, shop }). Replaces cookies/sessions
// for the scaffold. Persist to DB or signed JWT in production.
const oauthStates = new Map<string, { createdAt: number; shop: string }>();
const STATE_TTL_MS = 10 * 60 * 1000;

function newState(shop: string): string {
  // Periodic cleanup
  const now = Date.now();
  oauthStates.forEach((v, k) => {
    if (now - v.createdAt > STATE_TTL_MS) oauthStates.delete(k);
  });
  const state = crypto.randomBytes(24).toString("hex");
  oauthStates.set(state, { createdAt: now, shop });
  return state;
}

function consumeState(state: string): { ok: boolean; shop?: string } {
  const entry = oauthStates.get(state);
  if (!entry) return { ok: false };
  oauthStates.delete(state);
  if (Date.now() - entry.createdAt > STATE_TTL_MS) return { ok: false };
  return { ok: true, shop: entry.shop };
}

/** Verify Shopify HMAC of query parameters (placeholder: requires SHOPIFY_CLIENT_SECRET). */
function verifyShopifyHmac(query: Record<string, string | string[] | undefined>): boolean {
  const secret = envValue("SHOPIFY_CLIENT_SECRET");
  if (!secret) return false;
  const { hmac, ...rest } = query;
  if (!hmac || typeof hmac !== "string") return false;
  const message = Object.keys(rest)
    .sort()
    .map((k) => `${k}=${Array.isArray(rest[k]) ? (rest[k] as string[]).join(",") : rest[k]}`)
    .join("&");
  const digest = crypto.createHmac("sha256", secret).update(message).digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmac));
  } catch {
    return false;
  }
}

type JomashopOrderLine = {
  sku?: string;
  jomashop_sku?: string;
  quantity?: number | string;
  price?: number | string;
};

type JomashopOrder = {
  sales_order_number?: string;
  placed_at?: string;
  status?: string;
  gift_message?: string | null;
  ship_method?: string | null;
  shipping_address?: Record<string, unknown> | null;
  line_items?: JomashopOrderLine[];
};

function extractJomashopOrders(data: unknown): JomashopOrder[] {
  const d: any = data;
  if (Array.isArray(d)) return d as JomashopOrder[];
  if (Array.isArray(d?.orders)) return d.orders as JomashopOrder[];
  if (Array.isArray(d?.data?.orders)) return d.data.orders as JomashopOrder[];
  if (Array.isArray(d?.items)) return d.items as JomashopOrder[];
  if (Array.isArray(d?.data)) return d.data as JomashopOrder[];
  if (d?.order && typeof d.order === "object") return [d.order as JomashopOrder];
  return [];
}

function numericShopifyId(raw: unknown): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  const m = String(raw).match(/(\d+)$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function shopifyAddressFromJomashop(addr: Record<string, unknown> | null | undefined): Record<string, unknown> | undefined {
  if (!addr || typeof addr !== "object") return undefined;
  const fullName = String(addr.name ?? "").trim();
  const [firstName, ...lastParts] = fullName.split(/\s+/).filter(Boolean);
  return {
    first_name: firstName || undefined,
    last_name: lastParts.join(" ") || undefined,
    address1: addr.address1 ? String(addr.address1) : undefined,
    address2: addr.address2 ? String(addr.address2) : undefined,
    city: addr.city ? String(addr.city) : undefined,
    province: addr.state ? String(addr.state) : undefined,
    zip: addr.zip ? String(addr.zip) : undefined,
    country_code: addr.country ? String(addr.country) : undefined,
    name: fullName || undefined,
  };
}

async function createShopifyOrderFromJomashop(
  conn: { shopDomain: string; accessToken: string },
  order: JomashopOrder,
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string; shopifyOrderId?: string }> {
  const salesOrderNumber = String(order.sales_order_number || "").trim();
  if (!salesOrderNumber) {
    return { ok: false, status: 422, error: "Missing sales_order_number" };
  }

  const pushed = storage.listPushStatuses(conn.shopDomain);
  const byShopifySku = new Map(pushed.map((p) => [p.shopifySku, p]));
  const byJomashopSku = new Map(
    pushed
      .filter((p) => p.jomashopSku)
      .map((p) => [String(p.jomashopSku), p]),
  );

  const lineItems = (Array.isArray(order.line_items) ? order.line_items : []).map((li) => {
    const sku = String(li.sku || "").trim();
    const jomashopSku = String(li.jomashop_sku || "").trim();
    const push = byShopifySku.get(sku) || byJomashopSku.get(jomashopSku);
    const variantId = numericShopifyId(push?.shopifyVariantId);
    const quantity = Math.max(parseInt(String(li.quantity ?? "1"), 10) || 1, 1);
    const priceNumber = Number(li.price ?? 0);
    const base: Record<string, unknown> = {
      quantity,
      price: Number.isFinite(priceNumber) ? String(priceNumber) : "0.00",
      sku: sku || push?.shopifySku || jomashopSku || undefined,
      title: sku || push?.shopifySku || jomashopSku || "Jomashop item",
      requires_shipping: true,
    };
    if (variantId !== undefined) {
      base.variant_id = variantId;
      delete base.title;
      delete base.price;
      delete base.sku;
    }
    return base;
  });

  if (lineItems.length === 0) {
    return { ok: false, status: 422, error: "Order has no line_items to import" };
  }

  const address = shopifyAddressFromJomashop(order.shipping_address);
  const body = {
    order: {
      source_name: "jomashop",
      financial_status: "pending",
      inventory_behaviour: "decrement_obeying_policy",
      tags: "jomashop,jomashop-import",
      note: [
        `Imported from Jomashop sales order ${salesOrderNumber}.`,
        order.gift_message ? `Gift message: ${order.gift_message}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
      note_attributes: [
        { name: "jomashop_sales_order_number", value: salesOrderNumber },
        { name: "jomashop_status", value: String(order.status || "") },
        { name: "jomashop_ship_method", value: String(order.ship_method || "") },
      ],
      processed_at: order.placed_at || undefined,
      shipping_address: address,
      billing_address: address,
      shipping_lines: order.ship_method
        ? [{ title: String(order.ship_method), code: String(order.ship_method), price: "0.00" }]
        : undefined,
      line_items: lineItems,
    },
  };

  const resp = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/orders.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": conn.accessToken,
    },
    body: JSON.stringify(body),
  });
  const text = await resp.text().catch(() => "");
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      error: typeof data === "string" ? data : JSON.stringify(data),
      data,
    };
  }
  const shopifyOrderId = data?.order?.admin_graphql_api_id || data?.order?.id;
  return {
    ok: true,
    status: resp.status,
    data,
    shopifyOrderId: shopifyOrderId !== undefined && shopifyOrderId !== null ? String(shopifyOrderId) : undefined,
  };
}

// -------------------- routes --------------------

export async function registerRoutes(httpServer: Server, app: Express): Promise<Server> {
  refreshCredentialStatus();

  // ---------- Public embedded-app config ----------
  // Unauthenticated ON PURPOSE (exempted in requireAdminToken): the client
  // needs the App Bridge api key BEFORE it can mint a session token. Only
  // the public client id is exposed - never the secret.
  app.get("/api/public/embedded-config", (_req, res) => {
    const apiKey = process.env.SHOPIFY_CLIENT_ID?.trim() || "";
    const secretSet = Boolean(process.env.SHOPIFY_CLIENT_SECRET?.trim());
    res.json({
      embeddedEnabled: Boolean(apiKey && secretSet),
      apiKey,
    });
  });

  // ---------- Config status (never exposes raw secrets) ----------
  app.get("/api/config/status", (req, res) => {
    refreshCredentialStatus();
    const base = appBaseUrl(req);
    const scopes =
      envValue("SHOPIFY_SCOPES") ||
      "read_products,write_products,read_inventory,write_inventory,read_orders,write_orders,read_locations,read_fulfillments,write_fulfillments,read_assigned_fulfillment_orders,write_assigned_fulfillment_orders";

    res.json({
      app: {
        baseUrl: base,
        env: process.env.NODE_ENV || "development",
      },
      shopify: {
        clientIdConfigured: envBool("SHOPIFY_CLIENT_ID"),
        clientSecretConfigured: envBool("SHOPIFY_CLIENT_SECRET"),
        appUrlConfigured: envBool("SHOPIFY_APP_URL"),
        scopes: scopes.split(",").map((s) => s.trim()).filter(Boolean),
        callbackUrl: `${base}/auth/shopify/callback`,
        startUrl: `${base}/auth/shopify/start`,
        embeddedAppPlaceholder: !envBool("SHOPIFY_APP_URL"),
      },
      jomashop: {
        baseUrl: envValue("JOMASHOP_API_BASE_URL") || "https://api.vendor.jomashop.com",
        emailConfigured: envBool("JOMASHOP_EMAIL"),
        passwordConfigured: envBool("JOMASHOP_PASSWORD"),
        sessionActive: Boolean(currentToken()),
      },
      credentialStatuses: storage.listCredentialStatuses(),
    });
  });

  // ---------- Diagnostics (admin-token protected; health stays public/lightweight) ----------
  app.get("/api/diagnostics/status", (_req, res) => {
    const stores = storage.listStores();
    const connectedStore = stores.find((s) => s.oauthStatus === "connected");
    const cache = connectedStore ? storage.getProductCache(connectedStore.shopDomain) : undefined;
    const locks = [
      "products.refresh",
      "productFieldExport",
      "productFieldSummary",
      "import.product-fields",
      "bulkRepair.export",
      "import.bulk-repair",
      "orders.import-to-shopify",
    ];
    res.json({
      ok: true,
      time: new Date().toISOString(),
      env: process.env.NODE_ENV || "development",
      memory: {
        rssMb: rssMb(),
        heapMb: heapMb(),
      },
      locks: locks.map((name) => ({ name, ...lockStatus(name) })),
      sessions: {
        productFields: productFieldSessionStats(),
      },
      shopify: {
        activeConnection: Boolean(getActiveShopifyConnection()),
        connectedStore: connectedStore?.shopDomain ?? null,
        storeCount: stores.length,
      },
      cache: cache
        ? {
            shopDomain: connectedStore?.shopDomain ?? null,
            fetchedCount: cache.fetchedCount,
            pageCount: cache.pageCount,
            hasMore: cache.hasMore,
            fetchedAt: cache.fetchedAt,
            payloadBytes: Buffer.byteLength(cache.payloadJson, "utf8"),
          }
        : null,
      jomashop: {
        configured: jomashopConfigured(),
        sessionActive: Boolean(currentToken()),
      },
    });
  });

  // ---------- Shopify OAuth ----------
  // /auth/shopify/start?shop=luxesupply.myshopify.com
  app.get("/auth/shopify/start", (req, res) => {
    const shop = String(req.query.shop || "herbiemissry.myshopify.com");
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(shop)) {
      return res.status(400).json({ error: "Invalid shop domain" });
    }
    const clientId = envValue("SHOPIFY_CLIENT_ID");
    if (!clientId) {
      return res.status(500).json({
        error:
          "SHOPIFY_CLIENT_ID not configured. Set it in .env, then restart the server.",
      });
    }
    const scopes =
      envValue("SHOPIFY_SCOPES") ||
      "read_products,write_products,read_inventory,write_inventory,read_orders,write_orders,read_locations,read_fulfillments,write_fulfillments,read_assigned_fulfillment_orders,write_assigned_fulfillment_orders";
    const redirectUri = `${appBaseUrl(req)}/auth/shopify/callback`;
    const state = newState(shop);

    // Record the in-progress store
    storage.upsertStore({
      shopDomain: shop,
      displayName: "LuxeSupply",
      oauthStatus: "pending",
      scopes,
      installedAt: null,
      tokenStorage: "env",
    });

    storage.appendLog({
      level: "info",
      message: `Shopify OAuth start for ${shop}`,
      detailsJson: JSON.stringify({ redirectUri }),
      createdAt: Date.now(),
    });

    const authUrl =
      `https://${shop}/admin/oauth/authorize` +
      `?client_id=${encodeURIComponent(clientId)}` +
      `&scope=${encodeURIComponent(scopes)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&state=${encodeURIComponent(state)}` +
      `&grant_options[]=`;
    res.redirect(authUrl);
  });

  app.get("/auth/shopify/callback", async (req, res) => {
    const { shop, code, state, hmac } = req.query as Record<string, string>;
    if (!shop || !code || !state || !hmac) {
      return res.status(400).send("Missing required Shopify OAuth params.");
    }
    const stateCheck = consumeState(state);
    if (!stateCheck.ok || stateCheck.shop !== shop) {
      storage.appendLog({
        level: "error",
        message: `OAuth state mismatch for ${shop}`,
        detailsJson: null,
        createdAt: Date.now(),
      });
      return res.status(400).send("OAuth state mismatch. Please retry the install.");
    }
    if (!verifyShopifyHmac(req.query as Record<string, string>)) {
      storage.appendLog({
        level: "error",
        message: `OAuth HMAC verification failed for ${shop}`,
        detailsJson: null,
        createdAt: Date.now(),
      });
      return res.status(400).send("HMAC verification failed.");
    }

    const clientId = envValue("SHOPIFY_CLIENT_ID");
    const clientSecret = envValue("SHOPIFY_CLIENT_SECRET");
    if (!clientId || !clientSecret) {
      return res
        .status(500)
        .send("Server is missing Shopify client credentials. Set env vars and retry.");
    }

    // Exchange code for access token (scaffold — token NOT persisted to disk).
    try {
      const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
      });
      if (!tokenRes.ok) {
        const text = await tokenRes.text();
        storage.appendLog({
          level: "error",
          message: `Shopify token exchange failed (${tokenRes.status}) for ${shop}`,
          detailsJson: JSON.stringify({ body: text }),
          createdAt: Date.now(),
        });
        return res.status(502).send("Shopify token exchange failed.");
      }
      const body = (await tokenRes.json()) as { access_token: string; scope: string };
      // Persist the access token encrypted at rest (AES-256-GCM keyed off
      // SESSION_SECRET) so the Products preview can query the Shopify Admin
      // API on subsequent requests. The plaintext token is never written to
      // disk and never leaves this process in a response body.
      const encrypted = encryptToken(body.access_token);
      storage.upsertStore({
        shopDomain: shop,
        displayName: "LuxeSupply",
        oauthStatus: "connected",
        scopes: body.scope,
        installedAt: Date.now(),
        tokenStorage: "db_encrypted",
        accessTokenEnc: encrypted,
      });
      storage.appendLog({
        level: "info",
        message: `Shopify OAuth completed for ${shop}`,
        detailsJson: JSON.stringify({ scopes: body.scope }),
        createdAt: Date.now(),
      });
      // Redirect back into the admin dashboard
      return res.redirect(`/#/setup?installed=${encodeURIComponent(shop)}`);
    } catch (err) {
      storage.appendLog({
        level: "error",
        message: `Shopify OAuth callback error: ${(err as Error).message}`,
        detailsJson: null,
        createdAt: Date.now(),
      });
      return res.status(500).send("OAuth callback error.");
    }
  });

  // ---------- Offline-token persistence helper ----------
  // POST /api/shopify/reveal-offline-token { confirm: true }
  //
  // Returns the decrypted offline Admin API access token for the connected
  // store so the operator can persist it as SHOPIFY_ADMIN_ACCESS_TOKEN in
  // the hosting platform's env (the SQLite row is wiped on ephemeral-disk
  // redeploys; env vars survive). Equivalent to "reveal token" on a legacy
  // Shopify custom app. Admin/session gated like every /api route, requires
  // an explicit confirm flag, and the reveal is audit-logged.
  app.post("/api/shopify/reveal-offline-token", (req, res) => {
    if (req.body?.confirm !== true) {
      return res.status(400).json({
        ok: false,
        error: "Missing confirmation. Set confirm: true to reveal the access token.",
      });
    }
    const conn = getActiveShopifyConnection();
    if (!conn) {
      return res.status(404).json({
        ok: false,
        error: "No connected Shopify store. Run Begin install first.",
      });
    }
    storage.appendLog({
      level: "warn",
      message: `Offline Shopify access token revealed for ${conn.shopDomain} (for env persistence)`,
      detailsJson: null,
      createdAt: Date.now(),
    });
    res.json({ ok: true, shopDomain: conn.shopDomain, accessToken: conn.accessToken });
  });

  // ---------- Variant costs (for margin-based discount planning) ----------
  // POST /api/shopify/variant-costs { variantIds: string[] }
  // Returns unit costs (inventoryItem.unitCost) for up to 250 variants so
  // operators/tools can compute margin-safe commercial discounts.
  app.post("/api/shopify/variant-costs", async (req, res) => {
    const conn = getActiveShopifyConnection();
    if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store." });
    const raw = Array.isArray(req.body?.variantIds) ? req.body.variantIds : [];
    const ids = raw
      .map((v: unknown) => String(v).match(/(\d+)$/)?.[1])
      .filter((v: string | undefined): v is string => Boolean(v))
      .slice(0, 250)
      .map((n: string) => `gid://shopify/ProductVariant/${n}`);
    if (ids.length === 0) return res.status(400).json({ ok: false, error: "variantIds required" });
    const q = `
      query Costs($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on ProductVariant {
            id
            sku
            inventoryItem { unitCost { amount currencyCode } }
          }
        }
      }
    `;
    try {
      const resp = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn.accessToken },
        body: JSON.stringify({ query: q, variables: { ids } }),
      });
      const body = (await resp.json()) as {
        data?: { nodes?: Array<{ id?: string; sku?: string; inventoryItem?: { unitCost?: { amount?: string } | null } | null } | null> };
        errors?: Array<{ message: string }>;
      };
      if (body.errors?.length) {
        return res.status(502).json({ ok: false, error: body.errors.map((e) => e.message).join("; ") });
      }
      const costs = (body.data?.nodes ?? [])
        .filter((n): n is NonNullable<typeof n> => Boolean(n && n.id))
        .map((n) => ({
          variantId: String(n.id).match(/(\d+)$/)?.[1] ?? n.id,
          sku: n.sku ?? null,
          unitCost: n.inventoryItem?.unitCost?.amount ? Number(n.inventoryItem.unitCost.amount) : null,
        }));
      res.json({ ok: true, costs });
    } catch (err) {
      res.status(502).json({ ok: false, error: (err as Error).message });
    }
  });

  // ---------- Margin audit ----------
  // POST /api/products/margin-audit { threshold?, scope?, limit? }
  //   threshold: minimum gross margin on the Jomashop payout (default 0.50)
  //   scope: "pushed" (default) | "all"
  //
  // For each in-scope product, compares the Jomashop payout price
  // (shopify_price * (1 - commercial_discount)) against the variant's
  // Shopify unit cost (inventoryItem.unitCost). Margin = (payout - cost)/
  // payout. Returns every product whose margin is below the threshold,
  // with the discount % that WOULD hit the threshold, so the operator can
  // reprice. Read-only — writes nothing.
  app.post("/api/products/margin-audit", async (req, res) => {
    const threshold =
      typeof req.body?.threshold === "number" && req.body.threshold > 0 && req.body.threshold < 1
        ? req.body.threshold
        : 0.5;
    const scope = req.body?.scope === "all" ? "all" : "pushed";
    const conn = getActiveShopifyConnection();
    if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store." });
    const cache = storage.getProductCache(conn.shopDomain);
    if (!cache) return res.status(409).json({ ok: false, error: "No product cache. Refresh first." });
    let payload: any;
    try {
      payload = JSON.parse(cache.payloadJson);
    } catch {
      return res.status(500).json({ ok: false, error: "Corrupt product cache." });
    }
    const mapped: any[] = Array.isArray(payload?.mapped) ? payload.mapped : [];
    const rows = mapped.filter((m) => (scope === "all" ? true : m?.push_state === "pushed"));

    // Collect the representative variant id per product (first variant).
    type Row = { m: any; variantId: string | null; payout: number | null };
    const work: Row[] = rows.map((m) => {
      const vid = m?.source?.shopify_variant_ids?.[0];
      const payout =
        typeof m?.variants?.[0]?.jomashop_price === "number"
          ? m.variants[0].jomashop_price
          : typeof m?.jomashop_price === "number"
            ? m.jomashop_price
            : null;
      return { m, variantId: vid ? String(vid) : null, payout };
    });

    // Batch-fetch unit costs.
    const idList = Array.from(new Set(work.map((w) => w.variantId).filter((v): v is string => Boolean(v))));
    const costById = new Map<string, number>();
    for (let i = 0; i < idList.length; i += 200) {
      const gids = idList.slice(i, i + 200).map((n) => `gid://shopify/ProductVariant/${n}`);
      const q = `query C($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id inventoryItem { unitCost { amount } } } } }`;
      try {
        const resp = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn.accessToken },
          body: JSON.stringify({ query: q, variables: { ids: gids } }),
        });
        const body = (await resp.json()) as { data?: { nodes?: Array<{ id?: string; inventoryItem?: { unitCost?: { amount?: string } | null } | null } | null> } };
        for (const n of body.data?.nodes ?? []) {
          const id = n?.id?.match(/(\d+)$/)?.[1];
          const amt = n?.inventoryItem?.unitCost?.amount;
          if (id && amt) costById.set(id, Number(amt));
        }
      } catch {
        /* continue with what we have */
      }
    }

    const below: Array<Record<string, unknown>> = [];
    let evaluated = 0;
    let missingCost = 0;
    let negative = 0;
    for (const w of work) {
      const cost = w.variantId ? costById.get(w.variantId) : undefined;
      if (!cost || cost <= 0) {
        missingCost += 1;
        continue;
      }
      if (w.payout === null || w.payout <= 0) {
        missingCost += 1;
        continue;
      }
      evaluated += 1;
      const margin = (w.payout - cost) / w.payout;
      if (margin < threshold) {
        if (margin < 0) negative += 1;
        // Payout needed for the target margin, and the discount that yields it.
        const payoutForTarget = cost / (1 - threshold); // margin = threshold
        const shopifyPrice =
          typeof w.m?.price === "number" ? w.m.price : typeof w.m?.variants?.[0]?.price === "number" ? w.m.variants[0].price : null;
        const discountForTarget =
          shopifyPrice && shopifyPrice > 0 ? Math.max(0, Math.round((1 - payoutForTarget / shopifyPrice) * 100)) : null;
        below.push({
          shopify_product_id: w.m?.source?.shopify_product_id ?? null,
          sku: w.m?.vendor_sku ?? w.m?.sku ?? null,
          title: w.m?.name ?? "",
          brand: w.m?.brand ?? "",
          category: w.m?.category ?? "",
          shopify_price: shopifyPrice,
          unit_cost: Math.round(cost * 100) / 100,
          current_discount_pct: typeof w.m?.commercial_discount === "number" ? Math.round(w.m.commercial_discount * 100) : null,
          jomashop_payout: Math.round(w.payout * 100) / 100,
          margin_pct: Math.round(margin * 1000) / 10,
          target_payout: Math.round(payoutForTarget * 100) / 100,
          max_discount_pct_for_target: discountForTarget,
        });
      }
    }
    below.sort((a, b) => (a.margin_pct as number) - (b.margin_pct as number));
    res.json({
      ok: true,
      threshold: Math.round(threshold * 100),
      scope,
      counts: {
        inScope: rows.length,
        evaluated,
        belowThreshold: below.length,
        negativeMargin: negative,
        skippedNoCostOrPrice: missingCost,
      },
      below,
    });
  });

  // ---------- Reprice below-margin products to a target margin ----------
  // POST /api/products/reprice-to-margin
  //   { threshold?, confirm, setRetail?: [{ shopify_product_id, price }] }
  //
  // For each pushed product below the margin threshold, computes the highest
  // commercial_discount that still yields >= threshold margin (payout =
  // price*(1-discount) >= cost/(1-threshold)) and writes it to the Shopify
  // jomashop.commercial_discount metafield. `setRetail` first forces the
  // Shopify variant price (and compareAtPrice) for the given products — used
  // to fix data-error items (e.g. the two $1 dresses -> $5000). Products
  // whose retail is still below cost/(1-threshold) at 0% discount are
  // reported as `unfixable` (raise retail further). Read+write; requires
  // confirm:true. Does NOT re-push — call the bulk push afterward.
  app.post("/api/products/reprice-to-margin", async (req, res) => {
    if (req.body?.confirm !== true) {
      return res.status(400).json({ ok: false, error: "Set confirm:true to write discounts to Shopify." });
    }
    const threshold =
      typeof req.body?.threshold === "number" && req.body.threshold > 0 && req.body.threshold < 1
        ? req.body.threshold
        : 0.5;
    const setRetail: Array<{ shopify_product_id: string; price: number }> = Array.isArray(req.body?.setRetail)
      ? req.body.setRetail
          .map((r: any) => ({ shopify_product_id: String(r?.shopify_product_id ?? ""), price: Number(r?.price) }))
          .filter((r: any) => r.shopify_product_id && Number.isFinite(r.price) && r.price > 0)
      : [];
    const conn = getActiveShopifyConnection();
    if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store." });
    const cache = storage.getProductCache(conn.shopDomain);
    if (!cache) return res.status(409).json({ ok: false, error: "No product cache. Refresh first." });
    let payload: any;
    try { payload = JSON.parse(cache.payloadJson); } catch { return res.status(500).json({ ok: false, error: "Corrupt cache." }); }
    const mapped: any[] = Array.isArray(payload?.mapped) ? payload.mapped : [];
    const byId = new Map(mapped.map((m) => [String(m?.source?.shopify_product_id), m]));

    const gql = async (query: string, variables: Record<string, unknown>) => {
      const r = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn.accessToken },
        body: JSON.stringify({ query, variables }),
      });
      return (await r.json()) as any;
    };

    const retailOverride = new Map<string, number>();
    const retailResults: Array<{ id: string; ok: boolean; price: number; error?: string }> = [];
    for (const r of setRetail) {
      const m = byId.get(r.shopify_product_id);
      const variantIds: string[] = (m?.source?.shopify_variant_ids ?? []).map((v: any) => String(v)).filter(Boolean);
      if (variantIds.length === 0) { retailResults.push({ id: r.shopify_product_id, ok: false, price: r.price, error: "no variant ids in cache" }); continue; }
      try {
        const variants = variantIds.map((vid) => ({
          id: `gid://shopify/ProductVariant/${vid.match(/(\d+)$/)?.[1] ?? vid}`,
          price: r.price.toFixed(2),
          compareAtPrice: r.price.toFixed(2),
        }));
        const q = `mutation U($pid: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $pid, variants: $v) { userErrors { message } } }`;
        const j = await gql(q, { pid: `gid://shopify/Product/${r.shopify_product_id}`, v: variants });
        const ue = j?.data?.productVariantsBulkUpdate?.userErrors ?? [];
        if (j?.errors?.length || ue.length) { retailResults.push({ id: r.shopify_product_id, ok: false, price: r.price, error: [...(j.errors ?? []), ...ue].map((e: any) => e.message).join("; ") }); }
        else { retailResults.push({ id: r.shopify_product_id, ok: true, price: r.price }); retailOverride.set(r.shopify_product_id, r.price); }
      } catch (err) { retailResults.push({ id: r.shopify_product_id, ok: false, price: r.price, error: (err as Error).message }); }
    }

    // Evaluate every pushed product; collect those below threshold.
    const targets = mapped.filter((m) => m?.push_state === "pushed" || retailOverride.has(String(m?.source?.shopify_product_id)));
    const repriced: Array<Record<string, unknown>> = [];
    const unfixable: Array<Record<string, unknown>> = [];
    let metafieldWrites = 0;
    const metaBatch: Array<{ ownerId: string; namespace: string; key: string; type: string; value: string }> = [];
    const decideList: Array<{ m: any; retail: number; cost: number; discount: number }> = [];

    // Fetch costs in batches.
    const ids = Array.from(new Set(targets.map((m) => String(m?.source?.shopify_variant_ids?.[0] ?? "")).filter(Boolean)));
    const costById = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 200) {
      const gids = ids.slice(i, i + 200).map((n) => `gid://shopify/ProductVariant/${n.match(/(\d+)$/)?.[1] ?? n}`);
      const j = await gql(`query C($ids:[ID!]!){nodes(ids:$ids){... on ProductVariant{id inventoryItem{unitCost{amount}}}}}`, { ids: gids });
      for (const n of j?.data?.nodes ?? []) { const vid = n?.id?.match(/(\d+)$/)?.[1]; const amt = n?.inventoryItem?.unitCost?.amount; if (vid && amt) costById.set(vid, Number(amt)); }
    }

    for (const m of targets) {
      const pid = String(m?.source?.shopify_product_id ?? "");
      const vid = String(m?.source?.shopify_variant_ids?.[0] ?? "").match(/(\d+)$/)?.[1] ?? "";
      const cost = costById.get(vid);
      if (!cost || cost <= 0) continue;
      const retail = retailOverride.get(pid) ?? (typeof m?.price === "number" ? m.price : (typeof m?.variants?.[0]?.price === "number" ? m.variants[0].price : null));
      if (!retail || retail <= 0) continue;
      const curDiscount = typeof m?.commercial_discount === "number" ? m.commercial_discount : 0;
      const curPayout = retail * (1 - curDiscount);
      const curMargin = curPayout > 0 ? (curPayout - cost) / curPayout : -1;
      const forced = retailOverride.has(pid);
      if (curMargin >= threshold && !forced) continue; // already fine
      // Max discount keeping margin >= threshold: payout >= cost/(1-threshold)
      const minPayout = cost / (1 - threshold);
      if (retail < minPayout) {
        // Even 0% discount can't reach target — retail too low.
        unfixable.push({ shopify_product_id: pid, title: m?.name, brand: m?.brand, retail, unit_cost: Math.round(cost * 100) / 100, needed_retail: Math.round(minPayout * 100) / 100 });
        // Still set discount to 0 so we don't sell below cost with a discount.
        metaBatch.push({ ownerId: `gid://shopify/Product/${pid}`, namespace: "jomashop", key: "commercial_discount", type: "single_line_text_field", value: "0" });
        continue;
      }
      const discountPct = Math.max(0, Math.floor((1 - minPayout / retail) * 100));
      metaBatch.push({ ownerId: `gid://shopify/Product/${pid}`, namespace: "jomashop", key: "commercial_discount", type: "single_line_text_field", value: String(discountPct) });
      repriced.push({ shopify_product_id: pid, title: m?.name, brand: m?.brand, retail, unit_cost: Math.round(cost * 100) / 100, old_discount_pct: Math.round(curDiscount * 100), new_discount_pct: discountPct, new_payout: Math.round(retail * (1 - discountPct / 100) * 100) / 100 });
      void decideList;
    }

    // Write metafields in batches of 25 (Shopify metafieldsSet cap).
    for (let i = 0; i < metaBatch.length; i += 25) {
      const chunk = metaBatch.slice(i, i + 25);
      const j = await gql(`mutation S($m:[MetafieldsSetInput!]!){metafieldsSet(metafields:$m){userErrors{message}}}`, { m: chunk });
      const ue = j?.data?.metafieldsSet?.userErrors ?? [];
      if (!(j?.errors?.length) && ue.length === 0) metafieldWrites += chunk.length;
    }

    storage.appendLog({
      level: "info",
      message: `Reprice-to-margin: ${repriced.length} repriced, ${unfixable.length} need higher retail, ${retailResults.filter((r) => r.ok).length} retail sets`,
      detailsJson: JSON.stringify({ threshold, sample: repriced.slice(0, 20) }),
      createdAt: Date.now(),
    });
    res.json({ ok: true, threshold: Math.round(threshold * 100), counts: { repriced: repriced.length, unfixable: unfixable.length, metafieldWrites, retailSet: retailResults.filter((r) => r.ok).length }, retailResults, repriced: repriced.slice(0, 500), unfixable, note: "Discounts written to Shopify jomashop.commercial_discount. Refresh from Shopify, then re-push to apply on Jomashop." });
  });

  // ---------- Bulk set explicit discounts (operator rules / vendor file) ----------
  // POST /api/products/set-discount-bulk
  //   { items:[{shopify_product_id, discount_pct}], confirm, dryRun, syncToJomashop }
  // Writes the jomashop.commercial_discount metafield in Shopify for each
  // product (source of truth), then kicks off a BACKGROUND job that propagates
  // the new price to Jomashop for already-pushed SKUs. Discounts are honored
  // EXACTLY — no 50% margin floor is applied here (operator override
  // 2026-07-23: "discounts win"). Progress at GET /api/products/set-discount-progress.
  app.post("/api/products/set-discount-bulk", async (req, res) => {
    if (req.body?.confirm !== true) {
      return res.status(400).json({ ok: false, error: "Set confirm:true to write discounts." });
    }
    const dryRun = req.body?.dryRun === true;
    const syncToJomashop = req.body?.syncToJomashop !== false; // default true
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    const items: Array<{ pid: string; pct: number }> = rawItems
      .map((r: any) => ({ pid: String(r?.shopify_product_id ?? "").trim(), pct: Number(r?.discount_pct) }))
      .filter((r: { pid: string; pct: number }) => r.pid && Number.isFinite(r.pct) && r.pct >= 0 && r.pct < 100);
    if (items.length === 0) return res.status(400).json({ ok: false, error: "No valid items." });
    const conn = getActiveShopifyConnection();
    if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store." });
    const cache = storage.getProductCache(conn.shopDomain);
    if (!cache) return res.status(409).json({ ok: false, error: "No product cache. Refresh first." });
    let cachePayload: any;
    try { cachePayload = JSON.parse(cache.payloadJson); } catch { return res.status(500).json({ ok: false, error: "Corrupt cache." }); }
    const mappedRows: any[] = Array.isArray(cachePayload?.mapped) ? cachePayload.mapped : [];
    const byId = new Map(mappedRows.map((m) => [String(m?.source?.shopify_product_id), m]));
    // push_state is NOT reliably stored in the cache payload — it is overlaid
    // at read-time by vendor_sku. Use the same overlay so we correctly detect
    // which products are live on Jomashop and need a price push.
    const pushOverlay = buildPushStatusOverlay(conn.shopDomain);
    const isPushedProduct = (m: any): boolean => {
      if (!m) return false;
      const skus: string[] = [];
      if (Array.isArray(m.variants)) for (const v of m.variants) if (v?.vendor_sku) skus.push(String(v.vendor_sku));
      const fb = m.jomashop_sku || m.sku || m.vendor_sku;
      if (fb) skus.push(String(fb));
      return skus.some((sk) => pushOverlay.get(sk)?.state === "pushed");
    };

    const gql = async (query: string, variables: Record<string, unknown>) => {
      const r = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn.accessToken },
        body: JSON.stringify({ query, variables }),
      });
      return (await r.json()) as any;
    };

    if (dryRun) {
      const preview = items.slice(0, 25).map((it) => {
        const m = byId.get(it.pid);
        return { pid: it.pid, sku: m?.sku, brand: m?.brand, pushed: isPushedProduct(m), old_pct: Math.round((m?.commercial_discount || 0) * 100), new_pct: it.pct };
      });
      return res.json({ ok: true, dryRun: true, count: items.length, wouldSync: items.filter((it: { pid: string; pct: number }) => isPushedProduct(byId.get(it.pid))).length, preview });
    }

    // 1) Write metafields synchronously (fast).
    const metaBatch = items.map((it) => ({
      ownerId: `gid://shopify/Product/${it.pid}`,
      namespace: "jomashop", key: "commercial_discount", type: "single_line_text_field",
      value: String(it.pct),
    }));
    let metafieldWrites = 0;
    const metaErrors: string[] = [];
    for (let i = 0; i < metaBatch.length; i += 25) {
      const chunk = metaBatch.slice(i, i + 25);
      const j = await gql(`mutation S($m:[MetafieldsSetInput!]!){metafieldsSet(metafields:$m){userErrors{message}}}`, { m: chunk });
      const ue = j?.data?.metafieldsSet?.userErrors ?? [];
      if (!(j?.errors?.length) && ue.length === 0) metafieldWrites += chunk.length;
      else metaErrors.push(...[...(j.errors ?? []), ...ue].map((e: any) => String(e.message)));
    }
    storage.appendLog({ level: "info", message: `Set-discount-bulk: wrote ${metafieldWrites}/${items.length} commercial_discount metafields`, detailsJson: JSON.stringify({ metaErrors: metaErrors.slice(0, 10) }), createdAt: Date.now() });

    // 2) Background job: propagate new prices to Jomashop for pushed SKUs.
    if (syncToJomashop && !setDiscountProgress.active) {
      const toSync = items.map((it: { pid: string; pct: number }) => ({ it, m: byId.get(it.pid) })).filter((x: { it: { pid: string; pct: number }; m: any }) => isPushedProduct(x.m));
      setDiscountProgress = { active: true, total: toSync.length, done: 0, applied: 0, skipped: 0, rejected: 0, startedAt: Date.now(), finishedAt: null };
      const shopDomain = conn.shopDomain;
      void (async () => {
        for (const { it, m } of toSync) {
          try {
            const retail = typeof m?.price === "number" ? m.price : (typeof m?.variants?.[0]?.price === "number" ? m.variants[0].price : null);
            if (!retail || retail <= 0) { setDiscountProgress.skipped++; setDiscountProgress.done++; continue; }
            const payout = retail * (1 - it.pct / 100);
            const charmed = charmPrice(payout) ?? Math.round(payout * 100) / 100;
            const fallbackSku = m?.jomashop_sku || m?.sku || m?.vendor_sku;
            const variants = Array.isArray(m?.variants) && m.variants.length ? m.variants : [{ vendor_sku: fallbackSku, quantity: null }];
            for (const v of variants) {
              const vsku = v?.vendor_sku || fallbackSku;
              if (!vsku) { setDiscountProgress.skipped++; continue; }
              const r = await pushInventoryUpdate({
                shopifySku: vsku,
                quantity: typeof v?.quantity === "number" ? v.quantity : null,
                topic: "discount-bulk",
                shopDomain,
                outboundPrice: charmed,
                outboundMsrp: retail,
              });
              if (r.status === "applied") setDiscountProgress.applied++;
              else if (r.status === "skipped") setDiscountProgress.skipped++;
              else setDiscountProgress.rejected++;
              await sleepMs(JOMASHOP_THROTTLE_MS);
            }
          } catch { setDiscountProgress.rejected++; }
          setDiscountProgress.done++;
        }
        setDiscountProgress.active = false;
        setDiscountProgress.finishedAt = Date.now();
        storage.appendLog({ level: "info", message: `Set-discount-bulk sync done: applied ${setDiscountProgress.applied}, skipped ${setDiscountProgress.skipped}, rejected ${setDiscountProgress.rejected}`, detailsJson: "{}", createdAt: Date.now() });
      })();
    }

    res.json({ ok: true, items: items.length, metafieldWrites, metaErrors: metaErrors.slice(0, 10), syncStarted: syncToJomashop, note: "Discounts written to Shopify. Jomashop price sync running in background — poll GET /api/products/set-discount-progress." });
  });

  app.get("/api/products/set-discount-progress", (_req, res) => {
    res.json({ ok: true, progress: setDiscountProgress });
  });

  // ---------- Background push of MISSING size variants ----------
  // POST /api/products/push-missing-variants  { confirm, dryRun }
  // For every product that is NOT blocked by missing required fields, pushes
  // each size variant that is not already live on Jomashop — each as its own
  // child (unique vendor_sku) sharing the size-free manufacturer number +
  // parent SKU (base-P), so Jomashop groups the full size run under one
  // parent. Reuses the existing single-variant push via internal calls (no
  // logic duplicated). Runs in the background; poll GET
  // /api/products/push-missing-progress. Dry-run returns the worklist size.
  app.post("/api/products/push-missing-variants", async (req, res) => {
    if (req.body?.confirm !== true) {
      return res.status(400).json({ ok: false, error: "Set confirm:true to push missing sizes to Jomashop." });
    }
    const dryRun = req.body?.dryRun === true;
    const conn = getActiveShopifyConnection();
    if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store." });
    const cache = storage.getProductCache(conn.shopDomain);
    if (!cache) return res.status(409).json({ ok: false, error: "No product cache. Refresh first." });
    let cachePayload: any;
    try { cachePayload = JSON.parse(cache.payloadJson); } catch { return res.status(500).json({ ok: false, error: "Corrupt cache." }); }
    const mappedRows: any[] = Array.isArray(cachePayload?.mapped) ? cachePayload.mapped : [];
    const overlay = buildPushStatusOverlay(conn.shopDomain);

    // Worklist: pushable products (no missing required/top-level), variants
    // not already live on Jomashop.
    type Item = { pid: string; variantSku: string };
    const work: Item[] = [];
    let blockedProducts = 0;
    let noImageProducts = 0;
    for (const m of mappedRows) {
      const blocked = (m?.missing_required?.length ?? 0) > 0 || (m?.missing_top_level?.length ?? 0) > 0;
      const pid = String(m?.source?.shopify_product_id ?? "");
      if (!pid) continue;
      if (blocked) { blockedProducts++; continue; }
      // Never create an image-less product on Jomashop — it would be
      // unsellable / high-return. Skip until it has an image.
      if (!Array.isArray(m?.images) || m.images.length === 0) { noImageProducts++; continue; }
      const variants = Array.isArray(m?.variants) ? m.variants : [];
      for (const v of variants) {
        const vsku = String(v?.vendor_sku ?? "").trim();
        if (!vsku) continue;
        if (overlay.get(vsku)?.state === "pushed") continue; // already live
        work.push({ pid, variantSku: vsku });
      }
    }

    if (dryRun) {
      const byProduct = new Set(work.map((w) => w.pid)).size;
      return res.json({ ok: true, dryRun: true, missingVariants: work.length, productsAffected: byProduct, blockedProducts, noImageProducts });
    }
    if (pushMissingProgress.active) {
      return res.status(409).json({ ok: false, error: "A push-missing job is already running.", progress: pushMissingProgress });
    }

    pushMissingProgress = { active: true, total: work.length, done: 0, created: 0, alreadyLive: 0, failed: 0, startedAt: Date.now(), finishedAt: null, lastError: null };
    const base = `http://127.0.0.1:${process.env.PORT || "5000"}`;
    const adminToken = process.env.ADMIN_TOKEN || "";
    const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` };

    void (async () => {
      const fullCache = new Map<string, any>(); // pid -> { product, mapped }
      for (const item of work) {
        try {
          let full = fullCache.get(item.pid);
          if (!full) {
            const fr = await fetch(`${base}/api/products/full/${item.pid}`, { headers: authHeaders });
            full = await fr.json();
            fullCache.set(item.pid, full);
          }
          const product = full?.product;
          const mapped = full?.mapped;
          if (!product) { pushMissingProgress.failed++; pushMissingProgress.done++; continue; }
          // Resolve the brand to its Jomashop manufacturer name. Passing the
          // raw vendor code (e.g. "SCOTCH&SO") bypasses the brand mapping and
          // aborts with "Brand not found". Prefer the saved/built-in override,
          // then a known-alias fallback, then the raw value.
          const rawBrand = String(mapped?.brand || "").trim();
          const aliasKey = rawBrand.toUpperCase().replace(/[^A-Z0-9&]/g, "");
          const brandResolved =
            lookupBrandOverride(rawBrand)?.jomashopBrand ||
            PUSH_BRAND_ALIAS[aliasKey] ||
            rawBrand;
          const overrides = {
            // Use the canonical Jomashop category (e.g. "Footwear"), NOT the
            // suggested subtype ("Sneakers"/"Boots") — those are not valid
            // Jomashop category names and abort the push.
            category: String(mapped?.category || mapped?.suggested_category || "").trim(),
            brand: brandResolved,
            sku: item.variantSku,
            manufacturer_number: String(mapped?.manufacturer_number || "").trim(),
          };
          const pr = await fetch(`${base}/api/jomashop/push-product`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ product, variantSku: item.variantSku, confirm: true, pushInventory: true, overrides }),
          });
          const pj = await pr.json().catch(() => ({ ok: false }));
          if (pj?.ok && pj?.alreadyExists) pushMissingProgress.alreadyLive++;
          else if (pj?.ok) pushMissingProgress.created++;
          else pushMissingProgress.failed++;
        } catch (err) {
          pushMissingProgress.failed++;
          pushMissingProgress.lastError = (err as Error).message;
        }
        pushMissingProgress.done++;
        await sleepMs(JOMASHOP_THROTTLE_MS);
      }
      pushMissingProgress.active = false;
      pushMissingProgress.finishedAt = Date.now();
      storage.appendLog({
        level: "info",
        message: `Push-missing-variants done: created ${pushMissingProgress.created}, alreadyLive ${pushMissingProgress.alreadyLive}, failed ${pushMissingProgress.failed}`,
        detailsJson: "{}",
        createdAt: Date.now(),
      });
    })();

    res.json({ ok: true, started: true, missingVariants: work.length, blockedProducts, noImageProducts, note: "Pushing missing sizes in the background — poll GET /api/products/push-missing-progress." });
  });

  app.get("/api/products/push-missing-progress", (_req, res) => {
    res.json({ ok: true, progress: pushMissingProgress });
  });

  // ---------- Update manufacturer_number on EXISTING Jomashop products ----------
  // POST /api/jomashop/update-manufacturer
  //   { items: [{ jomashop_sku, manufacturer_number }], confirm, dryRun }
  // Jomashop has NO parent-sku field; it groups variations by
  // manufacturer_number. This regroups already-live products by PUTting the
  // size-free manufacturer # onto each (keyed by its Jomashop SKU). Small
  // batches (<=5) run synchronously and return the raw Jomashop responses so
  // a single item can be safely tested; larger runs go to a background job
  // (poll GET /api/jomashop/update-manufacturer-progress).
  app.post("/api/jomashop/update-manufacturer", async (req, res) => {
    if (req.body?.confirm !== true) {
      return res.status(400).json({ ok: false, error: "Set confirm:true to update manufacturer numbers on Jomashop." });
    }
    if (!jomashopConfigured()) {
      return res.status(503).json({ ok: false, error: "Jomashop credentials not configured." });
    }
    const dryRun = req.body?.dryRun === true;
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    const items = rawItems
      .map((r: any) => ({ jomashop_sku: String(r?.jomashop_sku ?? "").trim(), manufacturer_number: String(r?.manufacturer_number ?? "").trim() }))
      .filter((r: any) => r.jomashop_sku && r.manufacturer_number);
    if (items.length === 0) return res.status(400).json({ ok: false, error: "No valid { jomashop_sku, manufacturer_number } items." });

    if (dryRun) {
      return res.json({ ok: true, dryRun: true, count: items.length, sample: items.slice(0, 20) });
    }

    const doOne = async (it: { jomashop_sku: string; manufacturer_number: string }) => {
      const r = await jomashopRequest({
        method: "PUT",
        path: `/v1/products/${encodeURIComponent(it.jomashop_sku)}`,
        body: { product: { manufacturer_number: it.manufacturer_number } },
      });
      return { jomashop_sku: it.jomashop_sku, manufacturer_number: it.manufacturer_number, ok: r.ok, status: r.status, error: r.ok ? null : (r.errorData ?? r.error ?? null) };
    };

    // Small batch (test): run synchronously and return raw results.
    if (items.length <= 5) {
      const results = [];
      for (const it of items) {
        try { results.push(await doOne(it)); }
        catch (err) { results.push({ jomashop_sku: it.jomashop_sku, ok: false, error: (err as Error).message }); }
      }
      return res.json({ ok: true, mode: "sync", results });
    }

    // Bulk: background job.
    if (updateMfrProgress.active) {
      return res.status(409).json({ ok: false, error: "An update-manufacturer job is already running.", progress: updateMfrProgress });
    }
    updateMfrProgress = { active: true, total: items.length, done: 0, ok: 0, failed: 0, startedAt: Date.now(), finishedAt: null, lastError: null };
    void (async () => {
      for (const it of items) {
        try { const r = await doOne(it); if (r.ok) updateMfrProgress.ok++; else { updateMfrProgress.failed++; updateMfrProgress.lastError = JSON.stringify(r.error).slice(0, 200); } }
        catch (err) { updateMfrProgress.failed++; updateMfrProgress.lastError = (err as Error).message; }
        updateMfrProgress.done++;
        await sleepMs(JOMASHOP_THROTTLE_MS);
      }
      updateMfrProgress.active = false;
      updateMfrProgress.finishedAt = Date.now();
      storage.appendLog({ level: "info", message: `Update-manufacturer done: ${updateMfrProgress.ok} ok / ${updateMfrProgress.failed} failed`, detailsJson: "{}", createdAt: Date.now() });
    })();
    res.json({ ok: true, mode: "background", total: items.length, note: "Updating in background — poll GET /api/jomashop/update-manufacturer-progress." });
  });

  app.get("/api/jomashop/update-manufacturer-progress", (_req, res) => {
    res.json({ ok: true, progress: updateMfrProgress });
  });

  // ---------- Set product TITLE (Shopify source + Jomashop listing) ----------
  // POST /api/products/set-title-bulk
  //   { items: [{ shopify_product_id, jomashop_skus: string[], title }], confirm, dryRun }
  // Updates the Shopify product title (the source of truth, so the new title
  // never reverts on a future re-map/re-push) AND PUTs the Jomashop listing
  // name for each live SKU (so it goes live now). Background + throttled.
  app.post("/api/products/set-title-bulk", async (req, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: "Set confirm:true to update titles." });
    const dryRun = req.body?.dryRun === true;
    const raw = Array.isArray(req.body?.items) ? req.body.items : [];
    const items = raw
      .map((r: any) => ({ pid: String(r?.shopify_product_id ?? "").trim(), title: String(r?.title ?? "").trim(), jskus: Array.isArray(r?.jomashop_skus) ? r.jomashop_skus.map((x: any) => String(x).trim()).filter(Boolean) : [], images: Array.isArray(r?.images) ? r.images.map((x: any) => String(x).trim()).filter(Boolean) : [] }))
      .filter((r: any) => r.pid && r.title);
    if (items.length === 0) return res.status(400).json({ ok: false, error: "No valid { shopify_product_id, title } items." });
    const conn = getActiveShopifyConnection();
    if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store." });
    if (dryRun) return res.json({ ok: true, dryRun: true, products: items.length, jomashopSkus: items.reduce((n: number, it: any) => n + it.jskus.length, 0) });
    if (setTitleProgress.active) return res.status(409).json({ ok: false, error: "A set-title job is already running.", progress: setTitleProgress });

    setTitleProgress = { active: true, total: items.length, done: 0, shopifyOk: 0, jomashopOk: 0, failed: 0, startedAt: Date.now(), finishedAt: null, lastError: null };
    const shopGql = async (query: string, variables: Record<string, unknown>) => {
      const r = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn.accessToken },
        body: JSON.stringify({ query, variables }),
      });
      return (await r.json()) as any;
    };
    void (async () => {
      for (const it of items) {
        try {
          // 1) Shopify product title (source of truth -> no revert).
          const q = `mutation U($input: ProductInput!){ productUpdate(input: $input){ product { id } userErrors { message } } }`;
          const j = await shopGql(q, { input: { id: `gid://shopify/Product/${it.pid}`, title: it.title } });
          const ue = j?.data?.productUpdate?.userErrors ?? [];
          if (!(j?.errors?.length) && ue.length === 0) setTitleProgress.shopifyOk++;
          else { setTitleProgress.failed++; setTitleProgress.lastError = [...(j.errors ?? []), ...ue].map((e: any) => e.message).join("; ").slice(0, 200); }
          await sleepMs(JOMASHOP_THROTTLE_MS);
          // 2) Jomashop listing name for each live SKU (goes live now).
          for (const sku of it.jskus) {
            const prod: Record<string, unknown> = { name: it.title };
            if (it.images && it.images.length > 0) prod.images = it.images; // absolute URLs or base64 data URIs
            const r = await jomashopRequest({ method: "PUT", path: `/v1/products/${encodeURIComponent(sku)}`, body: { product: prod } });
            if (r.ok) setTitleProgress.jomashopOk++; else { setTitleProgress.failed++; setTitleProgress.lastError = JSON.stringify(r.errorData ?? r.error ?? "").slice(0, 200); }
            await sleepMs(JOMASHOP_THROTTLE_MS);
          }
        } catch (err) { setTitleProgress.failed++; setTitleProgress.lastError = (err as Error).message; }
        setTitleProgress.done++;
      }
      setTitleProgress.active = false;
      setTitleProgress.finishedAt = Date.now();
      storage.appendLog({ level: "info", message: `Set-title done: shopify ${setTitleProgress.shopifyOk}, jomashop ${setTitleProgress.jomashopOk}, failed ${setTitleProgress.failed}`, detailsJson: "{}", createdAt: Date.now() });
    })();
    res.json({ ok: true, started: true, products: items.length, note: "Updating Shopify titles + Jomashop names in background — poll GET /api/products/set-title-progress." });
  });

  app.get("/api/products/set-title-progress", (_req, res) => {
    res.json({ ok: true, progress: setTitleProgress });
  });

  app.get("/api/products/attach-shopify-images-progress", (_req, res) => {
    res.json({ ok: true, progress: attachImgProgress });
  });

  // POST /api/products/attach-shopify-images
  //   { items: [{ shopify_product_id, images: [{ filename, b64 }] }], confirm }
  // Uploads the provided image bytes to each Shopify product via staged upload +
  // productCreateMedia, polls until the CDN url is READY, and records the url
  // list per product id in attachImgProgress.results. A follow-up set-title-bulk
  // then pushes those Shopify CDN urls to Jomashop so the listings go live.
  app.post("/api/products/attach-shopify-images", async (req, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: "Set confirm:true to upload images." });
    const raw = Array.isArray(req.body?.items) ? req.body.items : [];
    const items = raw
      .map((r: any) => ({
        pid: String(r?.shopify_product_id ?? "").trim(),
        images: Array.isArray(r?.images)
          ? r.images.map((im: any) => ({ filename: String(im?.filename ?? "img.jpg"), b64: String(im?.b64 ?? "") })).filter((im: any) => im.b64)
          : [],
      }))
      .filter((r: any) => r.pid && r.images.length > 0);
    if (items.length === 0) return res.status(400).json({ ok: false, error: "No valid { shopify_product_id, images } items." });
    const conn = getActiveShopifyConnection();
    if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store." });
    if (attachImgProgress.active) return res.status(409).json({ ok: false, error: "An attach-images job is already running.", progress: attachImgProgress });

    attachImgProgress = { active: true, total: items.length, done: 0, ok: 0, failed: 0, startedAt: Date.now(), finishedAt: null, lastError: null, results: {} };
    const shopGql = async (query: string, variables: Record<string, unknown>) => {
      const r = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn.accessToken },
        body: JSON.stringify({ query, variables }),
      });
      return (await r.json()) as any;
    };
    void (async () => {
      for (const it of items) {
        try {
          const productGid = `gid://shopify/Product/${it.pid}`;
          // 1) Stage uploads for all images.
          const stagedQ = `mutation S($input:[StagedUploadInput!]!){ stagedUploadsCreate(input:$input){ stagedTargets{ url resourceUrl parameters{ name value } } userErrors{ message } } }`;
          const stagedInput = it.images.map((im: any) => ({ filename: im.filename, mimeType: "image/jpeg", resource: "IMAGE", httpMethod: "POST" }));
          const sj = await shopGql(stagedQ, { input: stagedInput });
          const targets = sj?.data?.stagedUploadsCreate?.stagedTargets ?? [];
          const sErr = sj?.data?.stagedUploadsCreate?.userErrors ?? [];
          if (targets.length !== it.images.length || sErr.length) throw new Error("stagedUploadsCreate: " + JSON.stringify(sErr).slice(0, 160));
          // 2) Upload bytes to each staged target.
          const sources: string[] = [];
          for (let i = 0; i < targets.length; i++) {
            const t = targets[i];
            const form = new FormData();
            for (const prm of (t.parameters ?? [])) form.append(prm.name, prm.value);
            const buf = Buffer.from(it.images[i].b64, "base64");
            form.append("file", new Blob([buf], { type: "image/jpeg" }), it.images[i].filename);
            const up = await fetch(t.url, { method: "POST", body: form as any });
            if (!up.ok) throw new Error(`staged upload HTTP ${up.status}`);
            sources.push(t.resourceUrl);
          }
          // 3) Attach to product.
          const cmQ = `mutation C($productId:ID!,$media:[CreateMediaInput!]!){ productCreateMedia(productId:$productId, media:$media){ media{ ... on MediaImage { id status } } mediaUserErrors{ message } } }`;
          const media = sources.map((src) => ({ originalSource: src, mediaContentType: "IMAGE" }));
          const cj = await shopGql(cmQ, { productId: productGid, media });
          const cErr = cj?.data?.productCreateMedia?.mediaUserErrors ?? [];
          if (cErr.length) throw new Error("productCreateMedia: " + JSON.stringify(cErr).slice(0, 160));
          // 4) Poll product media until CDN urls are READY.
          const pollQ = `query P($id:ID!){ product(id:$id){ media(first:30){ nodes{ ... on MediaImage { status image { url } } } } } }`;
          let urls: string[] = [];
          for (let attempt = 0; attempt < 15; attempt++) {
            await sleepMs(2000);
            const pj = await shopGql(pollQ, { id: productGid });
            const nodes = pj?.data?.product?.media?.nodes ?? [];
            const ready = nodes.filter((n: any) => n?.status === "READY" && n?.image?.url);
            if (ready.length >= sources.length) { urls = ready.map((n: any) => n.image.url); break; }
            urls = ready.map((n: any) => n?.image?.url).filter(Boolean);
          }
          if (urls.length === 0) throw new Error("no READY media urls after polling");
          attachImgProgress.results[it.pid] = urls;
          attachImgProgress.ok++;
        } catch (err) {
          attachImgProgress.failed++;
          attachImgProgress.lastError = (err as Error).message;
        }
        attachImgProgress.done++;
      }
      attachImgProgress.active = false;
      attachImgProgress.finishedAt = Date.now();
      storage.appendLog({ level: "info", message: `Attach-images done: ok ${attachImgProgress.ok}, failed ${attachImgProgress.failed}`, detailsJson: "{}", createdAt: Date.now() });
    })();
    res.json({ ok: true, started: true, products: items.length, note: "Uploading images to Shopify in background — poll GET /api/products/attach-shopify-images-progress." });
  });

  app.get("/api/products/set-images-progress", (_req, res) => {
    res.json({ ok: true, progress: setImagesProgress });
  });

  // POST /api/products/set-images-bulk  { items:[{ jomashop_skus:string[], images:string[] }], confirm }
  // PUTs product.images ONLY (no name) to each Jomashop SKU — works on approved
  // products where a name/title change is rejected. Background + throttled.
  app.post("/api/products/set-images-bulk", async (req, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: "Set confirm:true." });
    const raw = Array.isArray(req.body?.items) ? req.body.items : [];
    const items = raw
      .map((r: any) => ({
        jskus: Array.isArray(r?.jomashop_skus) ? r.jomashop_skus.map((x: any) => String(x).trim()).filter(Boolean) : [],
        images: Array.isArray(r?.images) ? r.images.map((x: any) => String(x).trim()).filter(Boolean) : [],
      }))
      .filter((r: any) => r.jskus.length > 0 && r.images.length > 0);
    if (items.length === 0) return res.status(400).json({ ok: false, error: "No valid { jomashop_skus, images } items." });
    if (setImagesProgress.active) return res.status(409).json({ ok: false, error: "A set-images job is already running.", progress: setImagesProgress });
    setImagesProgress = { active: true, total: items.reduce((n: number, it: any) => n + it.jskus.length, 0), done: 0, ok: 0, failed: 0, startedAt: Date.now(), finishedAt: null, lastError: null };
    void (async () => {
      for (const it of items) {
        for (const sku of it.jskus) {
          try {
            const r = await jomashopRequest({ method: "PUT", path: `/v1/products/${encodeURIComponent(sku)}`, body: { product: { images: it.images } } });
            if (r.ok) setImagesProgress.ok++; else { setImagesProgress.failed++; setImagesProgress.lastError = JSON.stringify(r.errorData ?? r.error ?? "").slice(0, 200); }
          } catch (err) { setImagesProgress.failed++; setImagesProgress.lastError = (err as Error).message; }
          setImagesProgress.done++;
          await sleepMs(JOMASHOP_THROTTLE_MS);
        }
      }
      setImagesProgress.active = false;
      setImagesProgress.finishedAt = Date.now();
    })();
    res.json({ ok: true, started: true, skus: setImagesProgress.total, note: "Setting Jomashop images in background — poll GET /api/products/set-images-progress." });
  });

  app.get("/api/products/dedup-media-progress", (_req, res) => {
    res.json({ ok: true, progress: dedupMediaProgress });
  });

  // POST /api/products/dedup-media  { items:[{ shopify_product_id }], confirm }
  // For each product, keep only image media whose filename matches the clean
  // "<name>_<n>.jpg" pattern (no Shopify UUID suffix) and delete the rest.
  // Records surviving canonical urls per product id in dedupMediaProgress.results.
  app.post("/api/products/dedup-media", async (req, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: "Set confirm:true to dedupe media." });
    const raw = Array.isArray(req.body?.items) ? req.body.items : [];
    const pids = raw.map((r: any) => String(r?.shopify_product_id ?? "").trim()).filter(Boolean);
    if (pids.length === 0) return res.status(400).json({ ok: false, error: "No shopify_product_id items." });
    const conn = getActiveShopifyConnection();
    if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store." });
    if (dedupMediaProgress.active) return res.status(409).json({ ok: false, error: "A dedup job is already running.", progress: dedupMediaProgress });

    dedupMediaProgress = { active: true, total: pids.length, done: 0, ok: 0, deleted: 0, failed: 0, startedAt: Date.now(), finishedAt: null, lastError: null, results: {} };
    const shopGql = async (query: string, variables: Record<string, unknown>) => {
      const r = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn.accessToken },
        body: JSON.stringify({ query, variables }),
      });
      return (await r.json()) as any;
    };
    // clean filename: "<anything>_<digits>.jpg" with no 8-4-4-4-12 uuid segment.
    const isClean = (url: string): boolean => {
      const fn = (url.split("/").pop() || "").split("?")[0];
      if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(fn)) return false;
      return /_\d+\.(jpg|jpeg|png|webp)$/i.test(fn);
    };
    void (async () => {
      for (const pid of pids) {
        try {
          const gid = `gid://shopify/Product/${pid}`;
          const q = `query P($id:ID!){ product(id:$id){ media(first:50){ nodes{ ... on MediaImage { id image { url } } } } } }`;
          const j = await shopGql(q, { id: gid });
          const nodes = (j?.data?.product?.media?.nodes ?? []).filter((n: any) => n?.id && n?.image?.url);
          const keep = nodes.filter((n: any) => isClean(n.image.url));
          const del = nodes.filter((n: any) => !isClean(n.image.url));
          // Fallback: if nothing matches the clean pattern, keep the first 3 and delete the rest.
          let keepFinal = keep, delFinal = del;
          if (keep.length === 0 && nodes.length > 0) { keepFinal = nodes.slice(0, 3); delFinal = nodes.slice(3); }
          if (delFinal.length > 0) {
            const dm = `mutation D($productId:ID!,$mediaIds:[ID!]!){ productDeleteMedia(productId:$productId, mediaIds:$mediaIds){ deletedMediaIds mediaUserErrors{ message } } }`;
            const dj = await shopGql(dm, { productId: gid, mediaIds: delFinal.map((n: any) => n.id) });
            const derr = dj?.data?.productDeleteMedia?.mediaUserErrors ?? [];
            if (derr.length) throw new Error("productDeleteMedia: " + JSON.stringify(derr).slice(0, 160));
            dedupMediaProgress.deleted += (dj?.data?.productDeleteMedia?.deletedMediaIds ?? []).length;
          }
          dedupMediaProgress.results[pid] = keepFinal.map((n: any) => n.image.url);
          dedupMediaProgress.ok++;
        } catch (err) {
          dedupMediaProgress.failed++;
          dedupMediaProgress.lastError = (err as Error).message;
        }
        dedupMediaProgress.done++;
        await sleepMs(300);
      }
      dedupMediaProgress.active = false;
      dedupMediaProgress.finishedAt = Date.now();
    })();
    res.json({ ok: true, started: true, products: pids.length, note: "Deduping product media in background — poll GET /api/products/dedup-media-progress." });
  });

  // ---------- Zero out inventory for a specific SKU list ----------
  // POST /api/jomashop/zero-inventory-skus  { skus: [...], confirm, dryRun }
  // Sets quantity 0 + status out_of_stock on Jomashop for each SKU. Used to
  // pull image-less products off sale until real images are added. Throttled.
  app.post("/api/jomashop/zero-inventory-skus", async (req, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: "Set confirm:true to zero out inventory." });
    if (!jomashopConfigured()) return res.status(503).json({ ok: false, error: "Jomashop credentials not configured." });
    const dryRun = req.body?.dryRun === true;
    const skus = (Array.isArray(req.body?.skus) ? req.body.skus : []).map((x: any) => String(x).trim()).filter(Boolean);
    if (skus.length === 0) return res.status(400).json({ ok: false, error: "No skus provided." });
    if (dryRun) return res.json({ ok: true, dryRun: true, count: skus.length, sample: skus.slice(0, 20) });
    if (zeroSkusProgress.active) return res.status(409).json({ ok: false, error: "A zero-inventory job is already running.", progress: zeroSkusProgress });
    zeroSkusProgress = { active: true, total: skus.length, done: 0, ok: 0, failed: 0, startedAt: Date.now(), finishedAt: null, lastError: null };
    void (async () => {
      for (const sku of skus) {
        try {
          const r = await jomashopRequest({ method: "PUT", path: `/v1/inventory/${encodeURIComponent(sku)}`, body: { status: "out_of_stock", quantity: 0 } });
          if (r.ok) zeroSkusProgress.ok++; else { zeroSkusProgress.failed++; zeroSkusProgress.lastError = JSON.stringify(r.errorData ?? r.error ?? "").slice(0, 160); }
        } catch (err) { zeroSkusProgress.failed++; zeroSkusProgress.lastError = (err as Error).message; }
        zeroSkusProgress.done++;
        await sleepMs(JOMASHOP_THROTTLE_MS);
      }
      zeroSkusProgress.active = false;
      zeroSkusProgress.finishedAt = Date.now();
      storage.appendLog({ level: "info", message: `Zero-inventory-skus done: ${zeroSkusProgress.ok} ok / ${zeroSkusProgress.failed} failed of ${skus.length}`, detailsJson: "{}", createdAt: Date.now() });
    })();
    res.json({ ok: true, started: true, total: skus.length, note: "Zeroing out in background — poll GET /api/jomashop/zero-inventory-progress." });
  });

  app.get("/api/jomashop/zero-inventory-progress", (_req, res) => {
    res.json({ ok: true, progress: zeroSkusProgress });
  });

  // ---------- Bulk zero-out inventory on Jomashop ----------
  // POST /api/jomashop/bulk-zero-inventory
  //   { brand?, styleTag?, dryRun?, confirm? }
  //
  // Sets quantity 0 + status out_of_stock on Jomashop for every PUSHED
  // product matching the brand and/or style tag. Dry-run by default; a live
  // run requires confirm:true AND dryRun:false. Use to quickly pull a brand
  // or style from Jomashop without touching Shopify stock.
  app.post("/api/jomashop/bulk-zero-inventory", async (req, res) => {
    const brand = typeof req.body?.brand === "string" ? req.body.brand.trim().toLowerCase() : "";
    const styleTag = typeof req.body?.styleTag === "string" ? req.body.styleTag.trim().toUpperCase() : "";
    const dryRun = req.body?.dryRun !== false || req.body?.confirm !== true;
    if (!brand && !styleTag) {
      return res.status(400).json({ ok: false, error: "Provide a brand and/or styleTag to target." });
    }
    if (!jomashopConfigured()) {
      return res.status(503).json({ ok: false, error: "Jomashop credentials not configured." });
    }
    const conn = getActiveShopifyConnection();
    const cache = conn ? storage.getProductCache(conn.shopDomain) : undefined;
    let mapped: any[] = [];
    if (cache) { try { mapped = JSON.parse(cache.payloadJson)?.mapped ?? []; } catch { /* ignore */ } }
    const byId = new Map(mapped.map((m) => [String(m?.source?.shopify_product_id), m]));

    // Candidate pushed rows, filtered by brand (mapped.brand) and/or style
    // (raw_category tag code, matched case-insensitively).
    const pushed = storage.listPushStatuses().filter((p) => p.state === "pushed");
    const targets: Array<{ sku: string; jomashopSku: string | null; title: string; brand: string }> = [];
    for (const p of pushed) {
      const m = byId.get(String(p.shopifyProductId));
      const b = String(m?.brand ?? "").toLowerCase();
      const code = String(m?.raw_category ?? "").toUpperCase();
      if (brand && !b.includes(brand)) continue;
      if (styleTag && code !== styleTag && !code.includes(styleTag)) continue;
      targets.push({ sku: p.shopifySku, jomashopSku: p.jomashopSku, title: String(m?.name ?? ""), brand: String(m?.brand ?? "") });
    }

    if (dryRun) {
      return res.json({ ok: true, dryRun: true, matched: targets.length, sample: targets.slice(0, 30), note: "Dry run — nothing changed. POST with { confirm:true, dryRun:false } to zero these on Jomashop." });
    }

    const MAX = 1000;
    const slice = targets.slice(0, MAX);
    let applied = 0; let failed = 0; const errors: Array<{ sku: string; error: string }> = [];
    for (const t of slice) {
      const target = t.jomashopSku || t.sku;
      try {
        const r = await jomashopRequest({ method: "PUT", path: `/v1/inventory/${encodeURIComponent(target)}`, body: { status: "out_of_stock", quantity: 0 } });
        if (r.ok) applied += 1; else { failed += 1; errors.push({ sku: target, error: r.error ?? `HTTP ${r.status}` }); }
      } catch (err) { failed += 1; errors.push({ sku: target, error: (err as Error).message }); }
    }
    storage.appendLog({
      level: failed > 0 ? "warn" : "info",
      message: `Bulk zero-out (brand="${brand || "*"}", style="${styleTag || "*"}"): ${applied} zeroed / ${failed} failed of ${targets.length} matched`,
      detailsJson: JSON.stringify({ errors: errors.slice(0, 20) }),
      createdAt: Date.now(),
    });
    res.json({ ok: failed === 0, matched: targets.length, applied, failed, truncated: targets.length > MAX, errors: errors.slice(0, 20) });
  });

  // ---------- Description backfill ----------
  // POST /api/products/backfill-descriptions { confirm?, dryRun?, limit? }
  // Generates a short brand/item/color description (matching the catalog's
  // existing copy style) for cached products whose description is missing or
  // trivially short, and writes it to Shopify descriptionHtml. Dry-run by
  // default; live writes require confirm: true AND dryRun: false.
  app.post("/api/products/backfill-descriptions", async (req, res) => {
    const dryRun = req.body?.dryRun !== false || req.body?.confirm !== true;
    const limit = Math.min(Math.max(parseInt(String(req.body?.limit ?? "1000"), 10) || 1000, 1), 2000);
    const conn = getActiveShopifyConnection();
    if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store." });
    const cache = storage.getProductCache(conn.shopDomain);
    if (!cache) return res.status(409).json({ ok: false, error: "No product cache. Refresh from Shopify first." });
    let payload: any;
    try {
      payload = JSON.parse(cache.payloadJson);
    } catch {
      return res.status(500).json({ ok: false, error: "Corrupt product cache." });
    }
    const mapped: any[] = Array.isArray(payload?.mapped) ? payload.mapped : [];

    const OPENERS = [
      "Sleek and stylish",
      "Refined and versatile",
      "Timeless and modern",
      "Elegant and effortless",
      "Classic and contemporary",
    ];
    const CLOSERS = [
      "offers both sophistication and everyday practicality.",
      "brings polished style to any wardrobe.",
      "combines premium craftsmanship with effortless wearability.",
      "delivers understated luxury with versatile appeal.",
      "pairs refined design with day-to-day comfort.",
    ];
    const genderWord = (g: string): string =>
      /women/i.test(g) ? "women's" : /kid|child|infant|baby/i.test(g) ? "kids'" : /men/i.test(g) ? "men's" : "";

    const candidates: Array<{ id: string; title: string; text: string }> = [];
    for (const m of mapped) {
      if (candidates.length >= limit) break;
      const desc = String(m?.description ?? "").trim();
      if (desc.length >= 40) continue;
      const pid = m?.source?.shopify_product_id;
      const name = String(m?.name ?? "").trim();
      if (!pid || !name) continue;
      const brand = String(m?.brand ?? "").trim();
      // Item noun: title minus brand prefix; fall back to full title.
      let noun = name;
      if (brand && noun.toLowerCase().startsWith(brand.toLowerCase())) {
        noun = noun.slice(brand.length).trim();
      }
      noun = noun.replace(/\b(mens|men's|womens|women's|kids|unisex)\b/gi, "").replace(/\s+/g, " ").trim() || "piece";
      const gw = genderWord(name);
      const i = candidates.length;
      const opener = OPENERS[i % OPENERS.length];
      const closer = CLOSERS[i % CLOSERS.length];
      const text =
        `${opener}, this ${noun.toLowerCase()} from ${brand || "our collection"} ${closer}` +
        (gw ? ` A refined addition to any ${gw} wardrobe.` : "");
      candidates.push({ id: String(pid), title: name, text });
    }

    if (dryRun) {
      return res.json({
        ok: true,
        dryRun: true,
        wouldUpdate: candidates.length,
        sample: candidates.slice(0, 10),
        note: "Dry run — nothing written. POST with { confirm: true, dryRun: false } to apply.",
      });
    }

    let updated = 0;
    const errors: Array<{ id: string; error: string }> = [];
    for (const c of candidates) {
      const q = `
        mutation Upd($input: ProductInput!) {
          productUpdate(input: $input) { userErrors { message } }
        }
      `;
      try {
        const resp = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn.accessToken },
          body: JSON.stringify({
            query: q,
            variables: { input: { id: `gid://shopify/Product/${c.id}`, descriptionHtml: `<p>${c.text}</p>` } },
          }),
        });
        const body = (await resp.json()) as { data?: { productUpdate?: { userErrors?: Array<{ message: string }> } }; errors?: Array<{ message: string }> };
        const ue = body.data?.productUpdate?.userErrors ?? [];
        if (body.errors?.length || ue.length) {
          errors.push({ id: c.id, error: [...(body.errors ?? []), ...ue].map((e) => e.message).join("; ") });
        } else {
          updated += 1;
        }
      } catch (err) {
        errors.push({ id: c.id, error: (err as Error).message });
      }
    }
    storage.appendLog({
      level: errors.length > 0 ? "warn" : "info",
      message: `Description backfill: ${updated} updated / ${errors.length} failed (of ${candidates.length})`,
      detailsJson: JSON.stringify({ errors: errors.slice(0, 20) }),
      createdAt: Date.now(),
    });
    res.json({ ok: errors.length === 0, dryRun: false, updated, failed: errors.length, errors: errors.slice(0, 20) });
  });

  // ---------- Jomashop ----------
  app.get("/api/jomashop/session/test", async (_req, res) => {
    if (!jomashopConfigured()) {
      return res.json({
        configured: false,
        ok: false,
        message: "Set JOMASHOP_EMAIL and JOMASHOP_PASSWORD in .env to enable Jomashop login.",
      });
    }
    // Force a fresh login by clearing any cached token.
    clearToken();
    const cfg = getJomashopConfig()!;
    const startedAt = Date.now();
    const job = storage.createSyncJob({
      jobType: "session_test",
      status: "running",
      startedAt,
      finishedAt: null,
      totalItems: 1,
      successItems: 0,
      errorItems: 0,
      summary: null,
    });
    const result = await jomashopRequest({ path: "/v1/categories" });
    if (result.ok) {
      storage.updateSyncJob(job.id, {
        status: "success",
        finishedAt: Date.now(),
        successItems: 1,
        summary: "Login + /v1/categories OK",
      });
      storage.appendLog({
        level: "info",
        message: "Jomashop session test succeeded",
        detailsJson: JSON.stringify({ baseUrl: cfg.baseUrl }),
        createdAt: Date.now(),
      });
      return res.json({ configured: true, ok: true, message: "Login + categories fetch succeeded." });
    }
    storage.updateSyncJob(job.id, {
      status: "failed",
      finishedAt: Date.now(),
      errorItems: 1,
      summary: result.error || "Unknown error",
    });
    storage.appendLog({
      level: "error",
      message: "Jomashop session test failed",
      detailsJson: JSON.stringify({ error: result.error, status: result.status }),
      createdAt: Date.now(),
    });
    return res.json({
      configured: true,
      ok: false,
      status: result.status,
      message: result.error,
    });
  });

  // ---------- /i1 (live manufacturer + category records) ----------
  //
  // The portal calls these to populate the brand and category dropdowns. We
  // expose them so the Products UI can render exact ids alongside names
  // ("Jomashop category: Footwear (id: 12)") and so the brand mapping flow
  // can show "did you mean Tod's?" fuzzy matches against the real list.
  app.get("/api/jomashop/manufacturers", async (req, res) => {
    if (!jomashopConfigured()) {
      return res.status(503).json({ ok: false, configured: false, error: "Jomashop not configured" });
    }
    const refresh = req.query.refresh === "1" || req.query.refresh === "true";
    const result = await getManufacturers({ refresh });
    if (!result.ok) return res.status(502).json({ ok: false, error: result.error });
    res.json({
      ok: true,
      configured: true,
      count: result.items.length,
      fromCache: result.fromCache,
      items: result.items.map((m) => ({ id: m.id, name: m.name })),
    });
  });

  app.get("/api/jomashop/i1-categories", async (req, res) => {
    if (!jomashopConfigured()) {
      return res.status(503).json({ ok: false, configured: false, error: "Jomashop not configured" });
    }
    const refresh = req.query.refresh === "1" || req.query.refresh === "true";
    const result = await getCategoriesI1({ refresh });
    if (!result.ok) return res.status(502).json({ ok: false, error: result.error });
    res.json({
      ok: true,
      configured: true,
      count: result.items.length,
      fromCache: result.fromCache,
      items: result.items.map((c) => ({ id: c.id, name: c.name })),
    });
  });

  app.get("/api/jomashop/i1-categories/:id/properties", async (req, res) => {
    if (!jomashopConfigured()) {
      return res.status(503).json({ ok: false, error: "Jomashop not configured" });
    }
    const result = await getCategoryPropertiesI1(req.params.id);
    if (!result.ok) return res.status(502).json({ ok: false, error: result.error });
    res.json({ ok: true, data: result.data });
  });

  app.get("/api/jomashop/resolve-brand", async (req, res) => {
    const name = String(req.query.name || "").trim();
    if (!name) return res.status(400).json({ ok: false, error: "Missing ?name=" });
    const result = await resolveManufacturer(name);
    if (!("ok" in result) || !result.ok) {
      return res.status(502).json(result);
    }
    res.json(result);
  });

  app.get("/api/jomashop/resolve-category", async (req, res) => {
    const name = String(req.query.name || "").trim();
    if (!name) return res.status(400).json({ ok: false, error: "Missing ?name=" });
    const result = await resolveCategoryRecord(name);
    if (!("ok" in result) || !result.ok) {
      return res.status(502).json(result);
    }
    res.json(result);
  });

  // Guarded: explicit confirm required. Creates a manufacturer record on
  // Jomashop's side. The operator must type the exact spelling and click
  // confirm in the UI before this fires.
  app.post("/api/jomashop/manufacturers", async (req, res) => {
    if (!jomashopConfigured()) {
      return res.status(503).json({ ok: false, error: "Jomashop not configured" });
    }
    const { name, confirm } = (req.body ?? {}) as { name?: string; confirm?: boolean };
    if (!confirm) {
      return res.status(400).json({
        ok: false,
        error:
          "Missing confirmation. Set `confirm: true` to acknowledge this will create a brand on Jomashop's catalog.",
      });
    }
    const trimmed = (name || "").trim();
    if (!trimmed) {
      return res.status(400).json({ ok: false, error: "Missing brand name" });
    }
    const result = await createManufacturer(trimmed);
    storage.appendLog({
      level: result.ok ? "info" : "error",
      message: result.ok
        ? `Created Jomashop manufacturer "${trimmed}"`
        : `Failed to create Jomashop manufacturer "${trimmed}" (${result.status})`,
      detailsJson: JSON.stringify({ result }),
      createdAt: Date.now(),
    });
    if (!result.ok) {
      return res.status(502).json({ ok: false, status: result.status, error: result.error });
    }
    // Bust the cache so subsequent resolves see the new record.
    clearI1Cache();
    res.json({ ok: true, data: result.data });
  });

  app.get("/api/jomashop/categories", async (_req, res) => {
    if (!jomashopConfigured()) {
      return res.json({
        source: "fallback",
        configured: false,
        categories: SUPPORTED_CATEGORIES.map((c) => ({ name: c })),
        message: "Jomashop credentials not configured. Showing supported categories only.",
      });
    }
    const result = await getCategories();
    if (result.ok) return res.json({ source: "live", configured: true, data: result.data });
    return res.status(502).json({ source: "error", configured: true, error: result.error });
  });

  // Debug: invalidate the in-memory v1 schema cache so the next resolve
  // re-fetches /v1/categories/:name. Use this when Jomashop has published an
  // updated category schema (new accepted enum options) and the app is still
  // returning the stale list.
  app.post("/api/jomashop/clear-schema-cache", async (_req, res) => {
    clearV1SchemaCache();
    res.json({ ok: true });
  });

  app.get("/api/jomashop/categories/:name", async (req, res) => {
    const name = String(req.params.name);
    if (!SUPPORTED_CATEGORIES.includes(name as SupportedCategory)) {
      return res.status(400).json({ error: `Unsupported category. Use one of: ${SUPPORTED_CATEGORIES.join(", ")}` });
    }
    const canonical = canonicalJomashopCategory(name as SupportedCategory) as SupportedCategory;
    const { source, schema } = await resolveCategorySchema(canonical);
    res.json({ source, name, canonicalName: canonical, aliased: canonical !== name, schema });
  });

  // Debug: report which schema source the push path would use for a category.
  // Returns the canonical (aliased) name, the resolved source (live-v1 /
  // live-i1 / fallback), and a flag for whether the source matches the live
  // /api/jomashop/category-enum-options/:name path. Lets operators verify
  // mismatches without burning a push round-trip.
  app.get("/api/jomashop/push-schema-source/:name", async (req, res) => {
    const rawName = String(req.params.name);
    const supported = SUPPORTED_CATEGORIES.includes(rawName as SupportedCategory);
    if (!supported) {
      return res.status(400).json({
        ok: false,
        error: `Unsupported category. Use one of: ${SUPPORTED_CATEGORIES.join(", ")}`,
      });
    }
    const canonical = canonicalJomashopCategory(rawName as SupportedCategory) as SupportedCategory;
    const v1 = await getV1CategoryDescriptors(canonical).catch((e: unknown) => ({
      ok: false as const,
      status: 0,
      error: (e as Error).message,
      fromCache: false,
    }));
    const i1Record = await resolveCategoryRecord(canonical).catch(() => null);
    const i1Id =
      i1Record && "configured" in i1Record && i1Record.configured && i1Record.exact
        ? i1Record.exact.id
        : null;
    let i1Schema: SchemaPropertyDescriptor[] = [];
    if (i1Id !== null) {
      const propsResp = await getCategoryPropertiesI1(i1Id).catch(() => null);
      if (propsResp && "ok" in propsResp && propsResp.ok && propsResp.data) {
        i1Schema = normalizeI1CategorySchema(propsResp.data);
      }
    }
    let pushSchemaSource: "live-v1" | "live-i1" | "fallback" = "fallback";
    if (v1.ok && v1.descriptors.length > 0) pushSchemaSource = "live-v1";
    else if (i1Schema.length > 0) pushSchemaSource = "live-i1";
    res.json({
      ok: true,
      requested: rawName,
      canonicalName: canonical,
      aliased: canonical !== rawName,
      pushSchemaSource,
      v1: v1.ok
        ? { ok: true, descriptorsCount: v1.descriptors.length, fromCache: v1.fromCache }
        : { ok: false, status: v1.status, error: v1.error, fromCache: v1.fromCache },
      i1: { categoryId: i1Id, schemaPropsCount: i1Schema.length },
      note:
        pushSchemaSource === "fallback"
          ? "Push would use the bundled fallback schema for this category — required enum fields tagged options_unverified will block preflight until the live schema is loaded or an operator-verified mapping is added."
          : "Push uses the live schema — same source as /api/jomashop/category-enum-options/" +
            canonical,
    });
  });

  // Admin/debug: list accepted enum options for every enum field of a
  // category. Surfaces both the live-schema options (when available) and the
  // bundled fallback options, plus a per-field `verified` flag that is true
  // when the option list came from Jomashop (live) or is explicitly trusted
  // in the bundled schema. Fields tagged `options_unverified: true` (e.g.
  // Apparel "Article") return `verified: false` so the operator knows the
  // push will be blocked until the live list is loaded or a mapping is
  // supplied. Used by the Products page debug panel to render the accepted
  // options next to each field.
  app.get("/api/jomashop/category-enum-options/:name", async (req, res) => {
    const name = String(req.params.name);
    if (!SUPPORTED_CATEGORIES.includes(name as SupportedCategory)) {
      return res.status(400).json({
        ok: false,
        error: `Unsupported category. Use one of: ${SUPPORTED_CATEGORIES.join(", ")}`,
      });
    }

    // 1. Bundled fallback — always present, gives us the field list and
    //    whether each field's options are verified or guessed.
    const fallback = FALLBACK_CATEGORY_SCHEMAS[name as SupportedCategory] || [];
    type EnumFieldOut = {
      field: string;
      required: boolean;
      type: string;
      options: string[];
      source: "live" | "fallback" | "fallback-unverified";
      verified: boolean;
      preflightBlocking: boolean;
      note?: string;
    };
    const byField = new Map<string, EnumFieldOut>();
    for (const f of fallback) {
      if (f.type !== "enum" || !f.options || f.options.length === 0) continue;
      byField.set(f.field, {
        field: f.field,
        required: f.required,
        type: f.type,
        options: [...f.options],
        source: f.options_unverified ? "fallback-unverified" : "fallback",
        verified: !f.options_unverified,
        preflightBlocking: Boolean(f.options_unverified && f.required),
        note: f.options_unverified
          ? "Bundled list is a best-guess; Jomashop has not confirmed it. Load the live category schema to verify."
          : undefined,
      });
    }

    // 2. Live category record + schema — if reachable.
    //    Preferred: GET /v1/categories/:name, which returns properties with
    //    key/designation/kind and data.values (the exact accepted enum
    //    options Jomashop validates against). v1 options are the canonical
    //    verified source.
    //    Secondary: fall back to /i1/categories/:id when v1 is unreachable
    //    or doesn't carry the property list (legacy tenants).
    let liveCategoryId: number | string | null = null;
    let liveError: string | null = null;
    let v1Error: string | null = null;
    let v1Source = false;
    if (jomashopConfigured()) {
      const v1 = await getV1CategoryDescriptors(name).catch((e: unknown) => ({
        ok: false as const,
        status: 0,
        error: (e as Error).message,
        fromCache: false,
      }));
      if (v1.ok && v1.descriptors.length > 0) {
        for (const p of v1.descriptors) {
          if (!p.options || p.options.length === 0) continue;
          byField.set(p.field, {
            field: p.field,
            required: p.required,
            type: p.type || "enum",
            options: [...p.options],
            source: "live",
            verified: true,
            preflightBlocking: false,
            note: "Verified against /v1/categories/" + name + " data.values",
          });
        }
        v1Source = v1.descriptors.length > 0;
      } else if (!v1.ok) {
        v1Error = v1.error;
      }

      // /i1 secondary — only populate fields v1 didn't already verify.
      const catResolve = await resolveCategoryRecord(name).catch(() => null);
      if (catResolve && "ok" in catResolve && catResolve.ok && "configured" in catResolve && catResolve.configured && catResolve.exact) {
        liveCategoryId = catResolve.exact.id;
      }
      if (liveCategoryId !== null) {
        const propsResp = await getCategoryPropertiesI1(liveCategoryId).catch((e: unknown) => ({
          ok: false as const,
          status: 0,
          error: (e as Error).message,
        }));
        if (propsResp.ok && propsResp.data) {
          const liveSchema = normalizeI1CategorySchema(propsResp.data);
          for (const p of liveSchema) {
            if (!p.options || p.options.length === 0) continue;
            // Don't overwrite a v1-verified entry — v1 is canonical.
            const existing = byField.get(p.field);
            if (existing && existing.source === "live") continue;
            byField.set(p.field, {
              field: p.field,
              required: p.required,
              type: p.type || "enum",
              options: [...p.options],
              source: "live",
              verified: true,
              preflightBlocking: false,
            });
          }
        } else if (!propsResp.ok) {
          liveError = propsResp.error || `HTTP ${propsResp.status}`;
        }
      }
    }

    res.json({
      ok: true,
      category: name,
      liveCategoryId,
      v1Source,
      v1Error,
      liveError,
      fields: Array.from(byField.values()),
    });
  });

  app.get("/api/jomashop/products", async (req, res) => {
    if (!jomashopConfigured()) return res.json({ configured: false, items: [] });
    const result = await jomashopRequest({
      path: "/v1/products",
      query: { page: String(req.query.page ?? "1"), per_page: String(req.query.per_page ?? "20") },
    });
    if (!result.ok) return res.status(502).json({ error: result.error });
    res.json({ configured: true, data: result.data });
  });

  app.get("/api/jomashop/inventory", async (_req, res) => {
    if (!jomashopConfigured()) return res.json({ configured: false, items: [] });
    const result = await jomashopRequest({ path: "/v1/inventory", query: { per_page: "99999" } });
    if (!result.ok) return res.status(502).json({ error: result.error });
    res.json({ configured: true, data: result.data });
  });

  // --------------------------------------------------------------------
  // Rebuild local push state from a source of truth.
  //
  // `push_state` is derived ENTIRELY from the local push_statuses table, which
  // lives in the sqlite file at DATA_DB_PATH. If that file is not on a
  // persistent disk it is wiped on every redeploy, and the app then reports
  // "not pushed" for products that are demonstrably live on Jomashop — nothing
  // ever reconciled the two. This endpoint closes that loop: it takes what is
  // actually on Jomashop (the live /v1/inventory list, or an imported Vendor
  // Portal export), matches it against the cached Shopify catalog with the
  // same matcher the Portal Styles page uses, and re-creates the missing
  // push_statuses rows.
  //
  // body: { source?: "jomashop" | "portal", dryRun?: boolean }
  //   - source "jomashop" (default): read GET /v1/inventory.
  //   - source "portal": read the imported portal styles.
  //   - dryRun defaults to TRUE — nothing is written until dryRun:false.
  app.post("/api/jomashop/reconcile-push-state", async (req, res) => {
    const source = req.body?.source === "portal" ? "portal" : "jomashop";
    const dryRun = req.body?.dryRun !== false;

    const conn = getActiveShopifyConnection();
    if (!conn) {
      return res.status(503).json({ ok: false, error: "No connected Shopify store with an access token." });
    }
    const shopDomain = conn.shopDomain;

    const cache = storage.getProductCache(shopDomain);
    if (!cache) {
      return res.status(409).json({
        ok: false,
        error: "No product cache for this store. Refresh products first, then re-run.",
      });
    }
    let mapped: any[] = [];
    try {
      const payload = JSON.parse(cache.payloadJson);
      mapped = Array.isArray(payload?.mapped) ? payload.mapped : [];
    } catch {
      return res.status(500).json({ ok: false, error: "Corrupt product cache." });
    }
    const index: CatalogIndex = buildCatalogIndex(catalogEntriesFromProducts(mapped));
    const mappedByProductId = new Map<string, any>(
      mapped.map((m) => [String(m?.source?.shopify_product_id ?? ""), m]),
    );

    // ---- Collect the live rows from the chosen source ----
    type LiveRow = { vendorSku: string; jomashopSku: string | null; styleNumber: string | null };
    const live: LiveRow[] = [];
    if (source === "portal") {
      for (const p of storage.listPortalStyles()) {
        live.push({
          vendorSku: p.vendorSku,
          jomashopSku: p.jomashopSku ?? null,
          styleNumber: p.styleNumber ?? null,
        });
      }
      if (live.length === 0) {
        return res.status(409).json({
          ok: false,
          error: "No portal styles imported. Upload the Vendor Portal export on the Portal Styles page first.",
        });
      }
    } else {
      if (!jomashopConfigured()) {
        return res.status(503).json({ ok: false, error: "Jomashop credentials not configured." });
      }
      const result = await jomashopRequest<any>({ path: "/v1/inventory", query: { per_page: "99999" } });
      if (!result.ok) return res.status(502).json({ ok: false, error: result.error });
      const raw = result.data;
      const items: any[] = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.items)
          ? raw.items
          : Array.isArray(raw?.data)
            ? raw.data
            : Array.isArray(raw?.results)
              ? raw.results
              : [];
      for (const it of items) {
        if (!it || typeof it !== "object") continue;
        const vendorSku = String(it.vendor_sku ?? it.vendorSku ?? it.sku ?? "").trim();
        if (!vendorSku) continue;
        const jomashopSku = String(
          it.jomashop_sku ?? it.jomashopSku ?? it.joma_sku ?? it.jomaSku ?? "",
        ).trim();
        live.push({ vendorSku, jomashopSku: jomashopSku || null, styleNumber: null });
      }
      if (live.length === 0) {
        return res.json({
          ok: true,
          source,
          dryRun,
          live_rows: 0,
          adopted: 0,
          already_known: 0,
          unmatched: 0,
          unmatched_skus: [],
          unmatched_truncated: false,
          adoptions: [],
          note: "Jomashop returned no inventory rows — nothing to reconcile.",
        });
      }
    }

    // ---- Match each live row to the Shopify catalog, adopt the misses ----
    const now = Date.now();
    const adoptions: Array<{
      vendor_sku: string;
      shopify_sku: string;
      shopify_product_id: string;
      jomashop_sku: string | null;
      confidence: string;
    }> = [];
    let alreadyKnown = 0;
    // SKUs that ARE on Jomashop but match nothing in the Shopify cache. These
    // are the real blind spot: they exist on Jomashop, so they can never show
    // up on the Products page (which is driven by the Shopify catalog). Listing
    // them is the only way the operator can see what is live but unrepresented.
    const unmatchedSkus: Array<{ vendor_sku: string; jomashop_sku: string | null }> = [];
    const seen = new Set<string>();

    for (const row of live) {
      const key = normMatchKey(row.vendorSku);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const portalRow: PortalRowInput = {
        vendorSku: row.vendorSku,
        jomashopSku: row.jomashopSku,
        styleNumber: row.styleNumber,
        name: null,
        brand: null,
        category: null,
        status: null,
        jomaStatus: null,
        qty: null,
        priceCents: null,
        msrpCents: null,
        dateCreated: null,
        dateUpdated: null,
        productId: null,
        raw: {},
      };
      const match = matchPortalStyle(portalRow, index);
      const entry = match.entry;
      if (!entry || match.confidence === "Brand+Title") {
        unmatchedSkus.push({ vendor_sku: row.vendorSku, jomashop_sku: row.jomashopSku });
        continue;
      }
      const existing = storage.getPushStatusBySku(shopDomain, entry.sku);
      if (existing && existing.state === "pushed") {
        alreadyKnown += 1;
        continue;
      }
      adoptions.push({
        vendor_sku: row.vendorSku,
        shopify_sku: entry.sku,
        shopify_product_id: entry.shopifyProductId,
        jomashop_sku: row.jomashopSku ?? entry.jomashopSku ?? null,
        confidence: match.confidence,
      });
      if (dryRun) continue;
      const product = mappedByProductId.get(entry.shopifyProductId);
      // Keep any snapshot the row already has. It carries the prices last
      // sent to Jomashop, and replacing it with the Shopify-derived payload
      // would silently undo a price import for every row being repaired.
      const preservedPayload =
        existing?.lastPayloadJson ?? (product ? JSON.stringify(product) : null);
      storage.upsertPushStatus({
        shopDomain,
        shopifyProductId: entry.shopifyProductId,
        shopifyVariantId: entry.shopifyVariantId,
        shopifySku: entry.sku,
        jomashopSku: row.jomashopSku ?? entry.jomashopSku ?? null,
        state: "pushed",
        lastStatus: null,
        // Marked so the operator can tell an adopted row from a real push.
        lastError: null,
        lastPayloadJson: preservedPayload,
        lastInvalidParams: null,
        lastRejectedCategory: null,
        lastRejectedBrand: null,
        lastPushedAt: existing?.lastPushedAt ?? now,
        updatedAt: now,
      });
    }

    storage.appendLog({
      level: "info",
      message:
        `Push-state reconcile from ${source}: ${adoptions.length} adopted, ` +
        `${alreadyKnown} already known, ${unmatchedSkus.length} unmatched (dryRun=${dryRun})`,
      detailsJson: JSON.stringify({ source, dryRun, adoptions: adoptions.slice(0, 200) }),
      createdAt: now,
    });

    res.json({
      ok: true,
      source,
      dryRun,
      live_rows: live.length,
      adopted: adoptions.length,
      already_known: alreadyKnown,
      unmatched: unmatchedSkus.length,
      // Live on Jomashop, absent from the Shopify catalog — these cannot
      // appear on the Products page at all, so they are listed here.
      unmatched_skus: unmatchedSkus.slice(0, 500),
      unmatched_truncated: unmatchedSkus.length > 500,
      adoptions: adoptions.slice(0, 500),
      note: dryRun
        ? "Dry run — nothing written. Re-send with dryRun:false to adopt these into push_statuses."
        : `Adopted ${adoptions.length} SKU(s) into push_statuses for ${shopDomain}.`,
    });
  });

  // --------------------------------------------------------------------
  // Price / MSRP import from a Jomashop bulk-update workbook.
  //
  // Solves the round trip: you maintain prices in the Jomashop workbook,
  // upload it there, and the bridge then reverts it on the next stock
  // webhook. That happens because pushInventoryUpdate replays the price and
  // map_price it has STORED, and that snapshot is stale. So rather than
  // freezing pricing, this makes the bridge adopt the file: it reads the same
  // workbook, updates Shopify + the stored snapshot, and pushes the new
  // values to Jomashop over the same PUT /v1/inventory path that inventory
  // updates already use. After it runs, webhooks replay the NEW prices.
  //
  // multipart field "file" (.xlsm/.xlsx/.csv), or JSON { rows: [...] }.
  // body/query: dryRun (default true), writeShopify (default true).
  const priceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

  type PriceImportProgress = {
    active: boolean;
    total: number;
    done: number;
    applied: number;
    skipped: number;
    rejected: number;
    startedAt: number | null;
    finishedAt: number | null;
    errors: string[];
    stopped: boolean;
  };
  let priceImportProgress: PriceImportProgress = {
    active: false, total: 0, done: 0, applied: 0, skipped: 0, rejected: 0,
    startedAt: null, finishedAt: null, errors: [], stopped: false,
  };
  // Checked once per SKU so a run can be halted without restarting the service.
  let priceImportCancel = false;

  app.get("/api/jomashop/price-import-progress", (_req, res) => {
    res.json({ ok: true, progress: priceImportProgress });
  });

  // Halt a running import. Already-pushed SKUs keep their new prices; the rest
  // are simply not sent. Re-running the same file resumes the remainder,
  // because a SKU that was never applied still reads as "would change".
  app.post("/api/jomashop/price-import/stop", (_req, res) => {
    if (!priceImportProgress.active) {
      return res.json({ ok: true, stopped: false, note: "No price import is running." });
    }
    priceImportCancel = true;
    res.json({
      ok: true,
      stopped: true,
      note: `Stopping after the current SKU (${priceImportProgress.done}/${priceImportProgress.total} done).`,
    });
  });

  app.post("/api/jomashop/price-import", priceUpload.single("file"), async (req, res) => {
    // Same guard the other bulk imports use. Parsing a workbook and JSON-
    // parsing the whole product cache are both memory-heavy, and this box has
    // a history of OOMing when two such operations overlap (see memlog.ts).
    // Without the lock, two previews - or a preview during a refresh - could
    // hold two copies of the cache at once and take the instance down.
    if (!withLockOr409(res, "import.price")) return;
    try {
      logMemory("import.price.start", { bytes: req.file?.size ?? 0 });
      const dryRun = String(req.body?.dryRun ?? req.query?.dryRun ?? "true").toLowerCase() !== "false";
      const writeShopify = String(req.body?.writeShopify ?? "true").toLowerCase() !== "false";

      const conn = getActiveShopifyConnection();
      if (!conn) return res.status(503).json({ ok: false, error: "No connected Shopify store with an access token." });
      const shopDomain = conn.shopDomain;

      // ---- Parse the workbook (same reader the Portal Styles import uses) ----
      let records: Array<Record<string, string>> = [];
      let parseNote = "";
      if (req.file) {
        const parsed = await recordsFromBuffer(req.file.buffer, req.file.originalname || "upload.xlsm");
        records = parsed.records;
        parseNote = parsed.note;
      } else if (Array.isArray(req.body?.rows)) {
        records = req.body.rows.map((r: Record<string, unknown>) => {
          const rec: Record<string, string> = {};
          for (const [k, v] of Object.entries(r ?? {})) rec[k] = v === null || v === undefined ? "" : String(v);
          return rec;
        });
      } else {
        return res.status(400).json({ ok: false, error: "Provide a file upload (field \"file\") or JSON { rows: [...] }." });
      }
      const rows = records.map(coercePortalRecord).filter(Boolean) as NonNullable<ReturnType<typeof coercePortalRecord>>[];
      if (rows.length === 0) {
        return res.status(400).json({ ok: false, error: `No usable rows (every row was missing a SKU). Parsed ${records.length} row(s).` });
      }

      // ---- Match each row to the Shopify catalog ----
      const cache = storage.getProductCache(shopDomain);
      if (!cache) return res.status(409).json({ ok: false, error: "No product cache. Refresh products from Shopify first." });
      let mapped: any[] = [];
      try {
        const payload = JSON.parse(cache.payloadJson);
        mapped = Array.isArray(payload?.mapped) ? payload.mapped : [];
      } catch {
        return res.status(500).json({ ok: false, error: "Corrupt product cache." });
      }
      const index = buildCatalogIndex(catalogEntriesFromProducts(mapped));

      type Item = {
        vendor_sku: string;
        shopify_sku: string;
        shopify_product_id: string;
        price: number | null;
        msrp: number | null;
        current_price: number | null;
        current_msrp: number | null;
        changed: boolean;
        /** Values already match, but the snapshot is not marked operator-owned
         *  yet, so a products/update webhook could still recompute them away. */
        needs_stamp: boolean;
      };
      const items: Item[] = [];
      // Counts alone left the operator with "108 are not pushed yet" and no
      // way to find out which, so the rows themselves are collected.
      const unmatchedSkus: Array<{ vendor_sku: string; jomashop_sku: string | null }> = [];
      const notPushedSkus: Array<{
        vendor_sku: string;
        shopify_sku: string;
        state: string;
        last_status: number | null;
        last_error: string | null;
      }> = [];
      let noValues = 0;
      const seen = new Set<string>();

      for (const row of rows) {
        const price = centsToDollarsNum(row.priceCents);
        const msrp = centsToDollarsNum(row.msrpCents);
        if (price === null && msrp === null) { noValues += 1; continue; }
        const portalRow = { ...row, raw: {} };
        const match = matchPortalStyle(portalRow, index);
        if (!match.entry || match.confidence === "Brand+Title") {
          unmatchedSkus.push({ vendor_sku: row.vendorSku, jomashop_sku: row.jomashopSku });
          continue;
        }
        const shopifySku = match.entry.sku;
        if (seen.has(shopifySku)) continue;
        seen.add(shopifySku);
        const ps = storage.getPushStatusBySku(shopDomain, shopifySku);
        if (!ps || ps.state !== "pushed") {
          notPushedSkus.push({
            vendor_sku: row.vendorSku,
            shopify_sku: shopifySku,
            state: ps?.state ?? "never pushed",
            last_status: ps?.lastStatus ?? null,
            last_error: ps?.lastError ?? null,
          });
          continue;
        }
        // What the bridge would currently replay on the next stock webhook.
        let currentPrice: number | null = null;
        let currentMsrp: number | null = null;
        let operatorOwned = false;
        if (ps.lastPayloadJson) {
          try {
            const snap = JSON.parse(ps.lastPayloadJson);
            currentPrice = typeof snap?.price === "number" ? snap.price : null;
            currentMsrp = typeof snap?.msrp === "number" ? snap.msrp : null;
            operatorOwned = snap?.price_source === "operator";
          } catch { /* stale/corrupt snapshot — treat as unknown */ }
        }
        items.push({
          vendor_sku: row.vendorSku,
          shopify_sku: shopifySku,
          shopify_product_id: match.entry.shopifyProductId,
          price, msrp, current_price: currentPrice, current_msrp: currentMsrp,
          changed: (price !== null && price !== currentPrice) || (msrp !== null && msrp !== currentMsrp),
          // Imports run before price_source existed left correct values with no
          // ownership mark. Re-running would skip them as "already match" and
          // they would stay recomputable, so claim them without a Jomashop
          // call — the value there is already right.
          needs_stamp: !operatorOwned,
        });
      }

      const changed = items.filter((i) => i.changed);
      const toStamp = items.filter((i) => !i.changed && i.needs_stamp);
      const baseCounts = {
        parsed_rows: rows.length,
        matched: items.length,
        will_change: changed.length,
        will_stamp: toStamp.length,
        unchanged: items.length - changed.length - toStamp.length,
        unmatched: unmatchedSkus.length,
        not_pushed: notPushedSkus.length,
        no_price_or_msrp: noValues,
      };
      // Capped so a pathological file cannot blow up the response.
      const bucketLists = {
        not_pushed_skus: notPushedSkus.slice(0, 500),
        not_pushed_truncated: notPushedSkus.length > 500,
        unmatched_skus: unmatchedSkus.slice(0, 500),
        unmatched_truncated: unmatchedSkus.length > 500,
      };

      if (dryRun) {
        return res.json({
          ok: true, dryRun: true, parsed_from: parseNote || null, ...baseCounts, ...bucketLists,
          preview: changed.slice(0, 200),
          note: `Nothing written. ${changed.length} SKU(s) would change. Re-send with dryRun:false to apply.`,
        });
      }
      if (priceImportProgress.active) {
        return res.status(409).json({ ok: false, error: "A price import is already running. Poll GET /api/jomashop/price-import-progress." });
      }
      // Claim rows whose values are already correct but carry no ownership
      // mark. No Jomashop call is needed — the value there is right; only the
      // local snapshot needs to say the operator set it, so a later
      // products/update webhook does not recompute it away.
      let stamped = 0;
      for (const it of toStamp) {
        const ps = storage.getPushStatusBySku(shopDomain, it.shopify_sku);
        if (!ps) continue;
        try {
          const snap = ps.lastPayloadJson ? JSON.parse(ps.lastPayloadJson) : {};
          snap.price_source = "operator";
          if (it.price !== null) snap.price = it.price;
          if (it.msrp !== null) snap.msrp = it.msrp;
          storage.upsertPushStatus({
            ...ps,
            lastPayloadJson: JSON.stringify(snap),
            updatedAt: Date.now(),
          });
          stamped += 1;
        } catch {
          // A corrupt snapshot is not worth failing the run over.
        }
      }
      if (stamped > 0) {
        storage.appendLog({
          level: "info",
          message: `Price import: marked ${stamped} already-correct SKU(s) as operator-priced (no Jomashop calls)`,
          detailsJson: "{}",
          createdAt: Date.now(),
        });
      }

      if (changed.length === 0) {
        return res.json({
          ok: true, dryRun: false, ...baseCounts, stamped,
          note: stamped > 0
            ? `Nothing to push — the bridge already holds these prices. Marked ${stamped} SKU(s) as operator-priced so they can no longer be recomputed.`
            : "Nothing to change — the bridge already holds these prices.",
        });
      }

      // ---- 1) Write MSRP back to Shopify so the mapper agrees with the file ----
      let metafieldWrites = 0;
      const metaErrors: string[] = [];
      if (writeShopify) {
        const gql = async (query: string, variables: Record<string, unknown>) => {
          const r = await fetch(`https://${conn.shopDomain}/admin/api/2024-10/graphql.json`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn.accessToken },
            body: JSON.stringify({ query, variables }),
          });
          return (await r.json()) as any;
        };
        const metaBatch = changed
          .filter((i) => i.msrp !== null && i.shopify_product_id)
          .map((i) => ({
            ownerId: `gid://shopify/Product/${i.shopify_product_id}`,
            namespace: "jomashop", key: "msrp", type: "single_line_text_field",
            value: String(i.msrp),
          }));
        for (let i = 0; i < metaBatch.length; i += 25) {
          const chunk = metaBatch.slice(i, i + 25);
          try {
            const j = await gql(`mutation S($m:[MetafieldsSetInput!]!){metafieldsSet(metafields:$m){userErrors{message}}}`, { m: chunk });
            const ue = j?.data?.metafieldsSet?.userErrors ?? [];
            if (!(j?.errors?.length) && ue.length === 0) metafieldWrites += chunk.length;
            else metaErrors.push(...[...(j.errors ?? []), ...ue].map((e: any) => String(e.message)));
          } catch (err) {
            metaErrors.push((err as Error).message);
          }
        }
      }

      // ---- 2) Push to Jomashop in the background, throttled ----
      priceImportProgress = {
        active: true, total: changed.length, done: 0, applied: 0, skipped: 0, rejected: 0,
        startedAt: Date.now(), finishedAt: null, errors: [], stopped: false,
      };
      priceImportCancel = false;
      void (async () => {
        for (const it of changed) {
          if (priceImportCancel) {
            priceImportProgress.stopped = true;
            break;
          }
          try {
            // quantity null → pushInventoryUpdate reuses the stored quantity,
            // so a price import never disturbs stock.
            const r = await pushInventoryUpdate({
              shopifySku: it.shopify_sku,
              quantity: null,
              topic: "price-import",
              shopDomain,
              outboundPrice: it.price,
              outboundMsrp: it.msrp,
            });
            if (r.status === "applied") priceImportProgress.applied++;
            else if (r.status === "skipped") priceImportProgress.skipped++;
            else {
              priceImportProgress.rejected++;
              if (priceImportProgress.errors.length < 20) {
                priceImportProgress.errors.push(`${it.shopify_sku}: ${r.message}`);
              }
            }
          } catch (err) {
            priceImportProgress.rejected++;
            if (priceImportProgress.errors.length < 20) {
              priceImportProgress.errors.push(`${it.shopify_sku}: ${(err as Error).message}`);
            }
          }
          priceImportProgress.done++;
          await sleepMs(JOMASHOP_THROTTLE_MS);
        }
        priceImportProgress.active = false;
        priceImportProgress.finishedAt = Date.now();
        priceImportCancel = false;
        storage.appendLog({
          level: priceImportProgress.rejected > 0 ? "warn" : "info",
          message: `Price import${priceImportProgress.stopped ? " (stopped early)" : ""}: applied ${priceImportProgress.applied}, skipped ${priceImportProgress.skipped}, rejected ${priceImportProgress.rejected} of ${priceImportProgress.total}`,
          detailsJson: JSON.stringify({ errors: priceImportProgress.errors }),
          createdAt: Date.now(),
        });
      })();

      res.json({
        ok: true, dryRun: false, parsed_from: parseNote || null, ...baseCounts, stamped,
        metafieldWrites, metaErrors: metaErrors.slice(0, 10),
        note: `MSRP written to Shopify. Pushing ${changed.length} SKU(s) to Jomashop in the background — poll GET /api/jomashop/price-import-progress.`,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    } finally {
      // Released as soon as the request returns. The background push that may
      // still be running is guarded separately by priceImportProgress.active,
      // and holds no workbook or cache in memory.
      logMemory("import.price.done");
      releaseLock("import.price");
    }
  });

  app.get("/api/jomashop/orders", async (req, res) => {
    if (!jomashopConfigured()) return res.json({ configured: false, items: [] });
    const status = String(req.query.status || "new");
    const result = await jomashopRequest({
      path: "/v1/orders",
      query: {
        status,
        page: String(req.query.page ?? "1"),
        per_page: String(req.query.per_page ?? "50"),
      },
    });
    if (!result.ok) return res.status(502).json({ error: result.error });
    res.json({ configured: true, data: result.data });
  });

  app.post("/api/jomashop/orders/import-to-shopify", async (req, res) => {
    const confirm = req.body?.confirm === true;
    if (!confirm) {
      return res.status(400).json({
        ok: false,
        error: "Missing confirmation. Set confirm: true to create Shopify orders.",
      });
    }
    if (!jomashopConfigured()) {
      return res.status(503).json({ ok: false, error: "Jomashop credentials not configured." });
    }
    const conn = getActiveShopifyConnection();
    if (!conn) {
      return res.status(503).json({ ok: false, error: "No connected Shopify store with an access token." });
    }
    if (!withLockOr409(res, "orders.import-to-shopify")) return;
    const status = String(req.body?.status || "new");
    const limit = Math.min(Math.max(parseInt(String(req.body?.limit ?? "50"), 10) || 50, 1), 100);
    const startedAt = Date.now();
    const job = storage.createSyncJob({
      jobType: "orders_import_shopify",
      status: "running",
      startedAt,
      finishedAt: null,
      totalItems: 0,
      successItems: 0,
      errorItems: 0,
      summary: `Import Jomashop ${status} orders to Shopify`,
    });
    try {
      const result = await jomashopRequest({ path: "/v1/orders", query: { status, page: 1, per_page: limit } });
      if (!result.ok) {
        storage.updateSyncJob(job.id, {
          status: "failed",
          finishedAt: Date.now(),
          errorItems: 1,
          summary: `Jomashop orders fetch failed: ${result.error}`,
        });
        return res.status(502).json({ ok: false, error: result.error });
      }
      const orders = extractJomashopOrders(result.data).slice(0, limit);
      const imported = storage.listImportedOrders();
      const importedBySo = new Map(imported.map((o) => [o.salesOrderNumber, o]));
      const results: Array<{
        sales_order_number: string;
        status: "created" | "skipped" | "failed";
        shopify_order_id?: string | null;
        message: string;
      }> = [];
      let created = 0;
      let skipped = 0;
      let failed = 0;

      for (const order of orders) {
        const so = String(order.sales_order_number || "").trim();
        if (!so) {
          failed += 1;
          results.push({ sales_order_number: "", status: "failed", message: "Order missing sales_order_number" });
          continue;
        }
        const existing = importedBySo.get(so);
        if (existing?.shopifyOrderId) {
          skipped += 1;
          results.push({
            sales_order_number: so,
            status: "skipped",
            shopify_order_id: existing.shopifyOrderId,
            message: "Already imported to Shopify",
          });
          storage.upsertImportedOrder({
            salesOrderNumber: so,
            status: String(order.status || existing.status || status),
            payloadJson: JSON.stringify(order),
            shopifyOrderId: existing.shopifyOrderId,
            importedAt: existing.importedAt,
            updatedAt: Date.now(),
          });
          continue;
        }

        const create = await createShopifyOrderFromJomashop(conn, order);
        if (create.ok) {
          created += 1;
          storage.upsertImportedOrder({
            salesOrderNumber: so,
            status: String(order.status || status),
            payloadJson: JSON.stringify(order),
            shopifyOrderId: create.shopifyOrderId ?? null,
            importedAt: existing?.importedAt ?? Date.now(),
            updatedAt: Date.now(),
          });
          results.push({
            sales_order_number: so,
            status: "created",
            shopify_order_id: create.shopifyOrderId ?? null,
            message: "Created Shopify order",
          });
        } else {
          failed += 1;
          storage.upsertImportedOrder({
            salesOrderNumber: so,
            status: String(order.status || status),
            payloadJson: JSON.stringify({ ...order, shopify_import_error: create.error }),
            shopifyOrderId: existing?.shopifyOrderId ?? null,
            importedAt: existing?.importedAt ?? Date.now(),
            updatedAt: Date.now(),
          });
          results.push({
            sales_order_number: so,
            status: "failed",
            message: create.error || `Shopify order create failed (${create.status})`,
          });
        }
      }

      storage.updateSyncJob(job.id, {
        status: failed > 0 ? "failed" : "success",
        finishedAt: Date.now(),
        totalItems: orders.length,
        successItems: created + skipped,
        errorItems: failed,
        summary: `Orders import: ${created} created / ${skipped} skipped / ${failed} failed`,
      });
      storage.appendLog({
        jobId: job.id,
        level: failed > 0 ? "warn" : "info",
        message: `Jomashop orders import to Shopify: ${created} created / ${skipped} skipped / ${failed} failed`,
        detailsJson: JSON.stringify({ status, limit, results }),
        createdAt: Date.now(),
      });
      return res.json({ ok: failed === 0, jobId: job.id, fetched: orders.length, created, skipped, failed, results });
    } catch (err) {
      storage.updateSyncJob(job.id, {
        status: "failed",
        finishedAt: Date.now(),
        errorItems: 1,
        summary: (err as Error).message,
      });
      return res.status(500).json({ ok: false, error: (err as Error).message });
    } finally {
      releaseLock("orders.import-to-shopify");
    }
  });

  // ---------- Sync previews ----------
  //
  // POST /api/sync/preview-products
  //   body: { products?, limit?, pageSize?, useCache?, forceRefresh? }
  //
  // By default this returns the cached preview for the connected shop if
  // available — that lets the Products page render instantly without
  // paginating every Shopify product. Pass `forceRefresh: true` (or call the
  // dedicated POST /api/products/refresh route) to re-fetch from Shopify and
  // overwrite the cache.
  async function buildPreview(opts: {
    suppliedProducts?: ShopifyProduct[];
    forceRefresh: boolean;
    pageSize: number;
    maxProducts: number | undefined;
  }) {
    const { suppliedProducts, forceRefresh, pageSize, maxProducts } = opts;
    refreshProgress.active = true;
    refreshProgress.phase = "starting";
    refreshProgress.startedAt = Date.now();
    refreshProgress.finishedAt = null;
    refreshProgress.fetchedProducts = 0;
    refreshProgress.pages = 0;
    refreshProgress.mappedProducts = 0;
    refreshProgress.totalProducts = null;
    refreshProgress.lastError = null;
    const conn = getActiveShopifyConnection();
    const storesList = storage.listStores();
    const connectedStore = storesList.find(
      (s) => s.oauthStatus === "connected" && s.accessTokenEnc,
    );
    const shopifyConnected = conn !== null || Boolean(connectedStore);
    const shopDomain = conn?.shopDomain ?? connectedStore?.shopDomain ?? null;

    let products: ShopifyProduct[];
    let dataSource: "live" | "sample" = "sample";
    let fallbackReason: string | null = null;
    let fetchError: string | null = null;
    let fetchedCount = 0;
    let pageCount = 0;
    let hasMore = false;

    if (Array.isArray(suppliedProducts) && suppliedProducts.length > 0) {
      products = suppliedProducts;
      dataSource = "live";
      fetchedCount = suppliedProducts.length;
    } else if (conn) {
      // Stream page-by-page (rather than the buffered fetchShopifyProducts)
      // so the refresh-progress endpoint can report live page/product counts
      // while a multi-thousand-product catalog is being pulled.
      refreshProgress.phase = "fetching";
      const collected: ShopifyProduct[] = [];
      const stream = await streamShopifyProducts(
        (pageProducts, pageIndex) => {
          for (const p of pageProducts) collected.push(p);
          refreshProgress.fetchedProducts = collected.length;
          refreshProgress.pages = pageIndex + 1;
        },
        { pageSize, maxProducts },
      );
      const result = stream.ok
        ? {
            ok: true as const,
            products: collected,
            shopDomain: stream.shopDomain,
            count: collected.length,
            pageCount: stream.pageCount,
            hasMore: stream.hasMore,
            partialError: stream.partialError,
            partialStatus: stream.partialStatus,
          }
        : stream;
      if (result.ok && result.products.length > 0) {
        products = result.products;
        dataSource = "live";
        fetchedCount = result.count;
        pageCount = result.pageCount;
        hasMore = result.hasMore;
        if (result.partialError) {
          fetchError = result.partialError;
          storage.appendLog({
            level: "warn",
            message: `Partial Shopify product fetch from ${result.shopDomain}: ${result.partialError}`,
            detailsJson: JSON.stringify({
              fetchedCount: result.count,
              pageCount: result.pageCount,
              status: result.partialStatus,
            }),
            createdAt: Date.now(),
          });
        }
        storage.appendLog({
          level: "info",
          message: `Fetched ${result.count} live Shopify products from ${result.shopDomain} across ${result.pageCount} page(s)`,
          detailsJson: JSON.stringify({ hasMore: result.hasMore, forceRefresh }),
          createdAt: Date.now(),
        });
      } else if (result.ok) {
        products = SAMPLE_SHOPIFY_PRODUCTS;
        dataSource = "sample";
        fallbackReason =
          "Shopify Admin API returned 0 products. Make sure the connected store has at least one published product in scope.";
      } else {
        products = SAMPLE_SHOPIFY_PRODUCTS;
        dataSource = "sample";
        fetchError = result.error;
        fallbackReason = `Shopify Admin API call failed${result.status ? ` (${result.status})` : ""}: ${result.error}`;
        storage.appendLog({
          level: "error",
          message: "Live Shopify product fetch failed; serving sample fixtures",
          detailsJson: JSON.stringify({ error: result.error, status: result.status }),
          createdAt: Date.now(),
        });
      }
    } else {
      products = SAMPLE_SHOPIFY_PRODUCTS;
      dataSource = "sample";
      fallbackReason = shopifyConnected
        ? "Shopify store is connected but the access token could not be decrypted. Re-run the OAuth install."
        : "No Shopify store is connected yet. Complete /#/setup → Begin install to load live products.";
    }

    // Resolve live category schemas + the canonical category-name list so we
    // can label readiness ("Needs category verification" when the live list
    // isn't available, "Rejected" when previously failed).
    //
    // Perf: schema lookups are independent network calls - resolve them in
    // parallel instead of serially awaiting each supported category. On a
    // cold schema cache this cuts several sequential round-trips out of
    // every refresh.
    refreshProgress.phase = "resolving-schemas";
    const schemas: Partial<Record<SupportedCategory, any>> = {};
    const schemaResults = await Promise.all(
      SUPPORTED_CATEGORIES.map(async (cat) => {
        const { source, schema } = await resolveCategorySchema(cat);
        return { cat, source, schema };
      }),
    );
    for (const r of schemaResults) {
      schemas[r.cat] = { source: r.source, schema: r.schema };
    }
    const liveCategoriesResult = await getCategories();
    const liveCategoryNames: string[] | null = (() => {
      if (!liveCategoriesResult.ok) return null;
      const raw = liveCategoriesResult.data as unknown;
      const arr =
        (Array.isArray(raw) ? raw : (raw as { data?: unknown }).data) ||
        (raw as { categories?: unknown }).categories;
      if (!Array.isArray(arr)) return null;
      const names = arr
        .map((c) => (typeof c === "string" ? c : (c as { name?: string }).name))
        .filter((s): s is string => Boolean(s));
      return names.length > 0 ? names : null;
    })();

    // Live /i1 manufacturer + category records — used by readiness to flip a
    // row out of "ready" when the outbound brand/category isn't on the live
    // Jomashop list. When /i1 is unavailable we degrade gracefully: readiness
    // falls back to the legacy /v1/categories name comparison only.
    const i1Categories = await getCategoriesI1().catch(() => null);
    const i1Manufacturers = await getManufacturers().catch(() => null);
    const i1CategoryByKey = new Map<string, { id: number | string; name: string }>();
    if (i1Categories && i1Categories.ok) {
      for (const c of i1Categories.items) {
        i1CategoryByKey.set(
          String(c.name).toLowerCase().trim().replace(/[^a-z0-9]+/g, ""),
          { id: c.id, name: c.name },
        );
      }
    }
    const i1ManufacturerByKey = new Map<string, { id: number | string; name: string }>();
    if (i1Manufacturers && i1Manufacturers.ok) {
      for (const m of i1Manufacturers.items) {
        i1ManufacturerByKey.set(
          String(m.name).toLowerCase().trim().replace(/[^a-z0-9]+/g, ""),
          { id: m.id, name: m.name },
        );
      }
    }
    const i1ManufacturerNames: string[] = i1Manufacturers && i1Manufacturers.ok
      ? i1Manufacturers.items.map((m) => m.name)
      : [];
    const i1Available = i1CategoryByKey.size > 0 || i1ManufacturerByKey.size > 0;

    // Cache of live /i1/categories/:id property schemas keyed by category id.
    // Filled on demand from inside the per-product loop below so we only
    // fetch each schema once per preview build.
    const i1SchemaCache = new Map<string, SchemaPropertyDescriptor[] | null>();
    async function loadI1Schema(categoryId: number | string): Promise<SchemaPropertyDescriptor[] | null> {
      const key = String(categoryId);
      if (i1SchemaCache.has(key)) return i1SchemaCache.get(key) ?? null;
      try {
        const resp = await getCategoryPropertiesI1(categoryId);
        if (resp.ok && resp.data) {
          const norm = normalizeI1CategorySchema(resp.data);
          i1SchemaCache.set(key, norm.length > 0 ? norm : null);
          return norm.length > 0 ? norm : null;
        }
      } catch {
        // network issue — silently fall back
      }
      i1SchemaCache.set(key, null);
      return null;
    }

    // Portal truth lookup, built once for the whole preview: has the Vendor
    // Portal already got this style, and has Jomashop assigned it a SKU?
    const previewPortalLookup = buildPortalLiveLookup();

    // Push-status index by Shopify SKU so we can attach pushed/rejected/etc
    // metadata to each mapped product.
    const pushIndex = new Map<
      string,
      {
        state: string;
        jomashopSku: string | null;
        lastError: string | null;
        lastPushedAt: number;
        lastInvalidParams: string[] | null;
        lastRejectedCategory: string | null;
        lastRejectedBrand: string | null;
      }
    >();
    for (const ps of storage.listPushStatuses(shopDomain ?? undefined)) {
      let invalidParams: string[] | null = null;
      if (ps.lastInvalidParams) {
        try {
          const parsed = JSON.parse(ps.lastInvalidParams);
          if (Array.isArray(parsed)) invalidParams = parsed.map(String);
        } catch {
          // ignore — stored as best-effort JSON only
        }
      }
      pushIndex.set(ps.shopifySku, {
        state: ps.state,
        jomashopSku: ps.jomashopSku,
        lastError: ps.lastError,
        lastPushedAt: ps.lastPushedAt,
        lastInvalidParams: invalidParams,
        lastRejectedCategory: ps.lastRejectedCategory,
        lastRejectedBrand: ps.lastRejectedBrand,
      });
    }

    // Process products sequentially. The previous Promise.all spawned one
    // promise per product (3,000+ on a typical store), each holding a closure
    // over the full mapping context. Sequential mapping keeps the working
    // set bounded — each iteration releases its temporaries before the next.
    const mapped: any[] = [];
    let mappedIndex = 0;
    refreshProgress.phase = "mapping";
    refreshProgress.totalProducts = products.length;
    for (const p of products) {
      mappedIndex += 1;
      refreshProgress.mappedProducts = mappedIndex;
      if (mappedIndex % 500 === 0) {
        logMemory("buildPreview.mapped", { done: mappedIndex, total: products.length });
      }
      const mappedRow = await (async (p: ShopifyProduct) => {
      const tmp = mapShopifyToJomashop(p, []);
      // Apply operator-supplied category override (XLSX-driven). When set, the
      // override pins the SupportedCategory used for schema resolution AND the
      // suggested_category surfaced to the UI / readiness check. This is how a
      // single mapping for "DRSH" → "Dress Shirts" flips every dress shirt to
      // ready without a full Shopify re-pagination.
      const override = lookupCategoryOverride(tmp.raw_category);
      // Schema cat: lift legacy aliases (Clothing→Apparel) to the canonical
      // Jomashop name so the bundled fallback we trust AND the live v1 lookup
      // both target what Jomashop actually publishes.
      const cat = canonicalJomashopCategory(
        (override?.supportedCategory ?? tmp.category) as SupportedCategory,
      ) as SupportedCategory;
      // Determine the outbound category name early so we can resolve to a
      // live /i1 category id and fetch the EXACT schema. We try the
      // override → suggested → mapped category in that order.
      const outboundCategoryName =
        override?.jomashopCategory || tmp.suggested_category || tmp.category || "";
      const outboundCategoryKey = String(outboundCategoryName)
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "");
      const resolvedI1Cat = outboundCategoryKey
        ? i1CategoryByKey.get(outboundCategoryKey) ?? null
        : null;
      // Resolve a schema property list with an unambiguous source label so
      // the UI / debug surfaces can distinguish "live" from "fallback". A
      // supported category with an exact-label bundled fallback ALWAYS has
      // a usable schema even when the live /i1 + /v1 lookups fail.
      const bundledForCat = FALLBACK_CATEGORY_SCHEMAS[cat];
      const bundledPropsForCat: Array<any> = Array.isArray(bundledForCat)
        ? bundledForCat.map((f) => ({
            field: f.field,
            required: f.required,
            type: f.type,
            options: f.options,
            allow_omit: f.allow_omit,
            omit_when_unknown_enum: f.omit_when_unknown_enum,
            options_unverified: f.options_unverified,
          }))
        : [];
      const bundledIsExactForCat =
        bundledPropsForCat.length > 0 &&
        bundledPropsForCat.every(
          (p: any) => typeof p.field === "string" && (/[A-Z]/.test(p.field) || /\s/.test(p.field)),
        );
      let props: Array<any> = [];
      let schemaSource: "live-i1" | "live-v1" | "fallback" | "none" = "none";
      if (resolvedI1Cat) {
        const liveSchema = await loadI1Schema(resolvedI1Cat.id);
        if (liveSchema && liveSchema.length > 0) {
          const liveExact = liveSchema.some(
            (p: any) => p && typeof p.field === "string" && (/[A-Z]/.test(p.field) || /\s/.test(p.field)),
          );
          if (liveExact || !bundledIsExactForCat) {
            props = liveSchema;
            schemaSource = "live-i1";
          }
        }
      }
      if (props.length === 0) {
        const schemaWrap = schemas[cat];
        const wrapProps = (schemaWrap?.schema?.properties as Array<any>) || [];
        const wrapExact =
          Array.isArray(wrapProps) &&
          wrapProps.length > 0 &&
          wrapProps.some(
            (p: any) => p && typeof p.field === "string" && (/[A-Z]/.test(p.field) || /\s/.test(p.field)),
          );
        if (wrapProps.length > 0 && (wrapExact || !bundledIsExactForCat)) {
          props = wrapProps;
          schemaSource = schemaWrap?.source === "live" ? "live-v1" : "fallback";
        }
      }
      if (props.length === 0 && bundledPropsForCat.length > 0) {
        props = bundledPropsForCat;
        schemaSource = "fallback";
      }
      const m = mapShopifyToJomashop(p, props, override?.supportedCategory ?? undefined, {
        resolveEnumOverride: (cat, field, sourceValue, acceptedOptions) => {
          const hit = lookupEnumOverride(cat, field, sourceValue, acceptedOptions);
          return hit ? hit.jomashopOption : null;
        },
      });
      if (override) {
        m.suggested_category = override.jomashopCategory;
        // An operator-supplied override resolves the "ambiguous" flag — they
        // explicitly told us what this code maps to.
        m.ambiguous_category = false;
      }

      // Attach push status + readiness flag. Readiness is the stricter
      // signal the UI uses for the "Ready to push" filter:
      //   - no missing top-level fields
      //   - no missing required props
      //   - not a sample fixture
      //   - has a real SKU and category
      //   - category appears in the live Jomashop category list (or, when
      //     not available, surfaces a "Needs category verification" flag).
      //   - no "undefined" category property values present.
      //   - category code is not flagged ambiguous (e.g. "WALL").
      //   - category schema for this product was loaded from a live source
      //     OR the fallback schema has known fields (never an empty/unknown
      //     schema with undefined field names).
      const status = pushIndex.get(m.vendor_sku) || null;
      const hasUndefinedProp = Object.entries(m.properties).some(
        ([k, v]) =>
          !k ||
          k === "undefined" ||
          v === undefined ||
          (typeof v === "string" && v.trim().toLowerCase() === "undefined"),
      );
      const missingTopLevel = m.missing_top_level ?? [];
      const missingRequired = m.missing_required ?? [];
      const hasSku = Boolean(m.vendor_sku && m.vendor_sku.trim() !== "");
      const hasCategory = Boolean(m.category);
      // A category schema is considered "loaded" when we have at least one
      // schema property with a non-empty field name. Live schemas that come
      // back malformed (or fallback schemas that haven't been seeded) end
      // up as unknown and must not produce a "ready" verdict.
      const schemaLoaded = Array.isArray(props) && props.some(
        (p: any) => p && typeof p.field === "string" && p.field.trim() !== "" && p.field !== "undefined",
      );
      // Determine what brand/category WOULD be sent on the next push so a
      // rejection can be cleared automatically when the operator saves a
      // matching override. This mirrors the precedence inside the push
      // endpoint: explicit per-push override > saved brand_override > mapped
      // brand. We only consider saved overrides at preview time because the
      // per-push override is supplied only when the push modal is submitted.
      const outboundCategory =
        (m as any).suggested_category || m.category || "";
      const brandHit = lookupBrandOverride(m.brand);
      const outboundBrand = brandHit?.jomashopBrand || m.brand || "";
      const rejectedCategoryDiffers =
        status?.lastRejectedCategory != null &&
        normalizeCategoryCode(outboundCategory) !==
          normalizeCategoryCode(status.lastRejectedCategory);
      const rejectedBrandDiffers =
        status?.lastRejectedBrand != null &&
        normalizeBrandKey(outboundBrand) !==
          normalizeBrandKey(status.lastRejectedBrand);
      // A stale rejection is one where the next push will use a different
      // category or brand than the one that was rejected — the operator has
      // effectively addressed the issue via a saved override.
      const rejectionIsStale =
        status?.state === "rejected" &&
        (rejectedCategoryDiffers || rejectedBrandDiffers);

      // Resolve outbound brand + category against the live /i1 records so
      // readiness can require an exact manufacturer match (not just a
      // nonblank brand string). When /i1 isn't available we keep the legacy
      // behaviour — fall back to liveCategoryNames check only.
      const brandKeyForResolve = String(outboundBrand)
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "");
      const categoryKeyForResolve = String(outboundCategory)
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "");
      const resolvedManufacturer = brandKeyForResolve
        ? i1ManufacturerByKey.get(brandKeyForResolve) ?? null
        : null;
      const resolvedCategoryRecord = categoryKeyForResolve
        ? i1CategoryByKey.get(categoryKeyForResolve) ?? null
        : null;
      // Fuzzy "did you mean" — only computed when no exact match. Cheap
      // O(N) scan over the live name list. Capped to 1 suggestion to keep
      // the payload small.
      let manufacturerSuggestion: { id: number | string; name: string } | null = null;
      if (!resolvedManufacturer && brandKeyForResolve && i1Manufacturers && i1Manufacturers.ok) {
        let bestDist = Infinity;
        for (const m of i1Manufacturers.items) {
          const k = m.name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "");
          if (!k) continue;
          let d = 0;
          // Cheap Levenshtein inline (small strings).
          if (k !== brandKeyForResolve) {
            const a = k;
            const b = brandKeyForResolve;
            const dp: number[] = Array(b.length + 1).fill(0);
            for (let j = 0; j <= b.length; j++) dp[j] = j;
            for (let i = 1; i <= a.length; i++) {
              let prev = dp[0];
              dp[0] = i;
              for (let j = 1; j <= b.length; j++) {
                const tmp = dp[j];
                if (a[i - 1] === b[j - 1]) dp[j] = prev;
                else dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
                prev = tmp;
              }
            }
            d = dp[b.length];
          }
          if (d < bestDist) {
            bestDist = d;
            manufacturerSuggestion = { id: m.id, name: m.name };
          }
        }
        const maxAllowed = Math.max(2, Math.ceil(brandKeyForResolve.length * 0.25));
        if (manufacturerSuggestion && bestDist > maxAllowed) manufacturerSuggestion = null;
      }

      let readiness: "ready" | "missing" | "needs-category-verification" | "rejected" | "sample" = "missing";
      if (m.is_sample) readiness = "sample";
      else if (
        (status?.state === "rejected" || status?.state === "failed") &&
        !rejectionIsStale
      ) {
        readiness = "rejected";
      }
      else if (!schemaLoaded) {
        readiness = "needs-category-verification";
      } else if (m.ambiguous_category) {
        readiness = "needs-category-verification";
      } else if (
        missingTopLevel.length > 0 ||
        missingRequired.length > 0 ||
        !hasSku ||
        !hasCategory ||
        hasUndefinedProp
      ) {
        readiness = "missing";
      } else if (i1Available) {
        // /i1 records are available: require BOTH brand and category to
        // match a live record. Anything less goes to needs-category-
        // verification so the operator sees the row in the right bucket.
        const brandOk = i1ManufacturerByKey.size === 0 || Boolean(resolvedManufacturer);
        const categoryOk = i1CategoryByKey.size === 0 || Boolean(resolvedCategoryRecord);
        readiness = brandOk && categoryOk ? "ready" : "needs-category-verification";
      } else if (liveCategoryNames && liveCategoryNames.length > 0) {
        // Legacy /v1/categories fallback when /i1 isn't reachable.
        const proposed = (m.suggested_category || m.category || "").toLowerCase();
        const ok = liveCategoryNames.some((n) => n.toLowerCase() === proposed);
        readiness = ok ? "ready" : "needs-category-verification";
      } else {
        readiness = "needs-category-verification";
      }

      const portalHit = portalLiveStateFor(previewPortalLookup, portalCandidatesForProduct(m));
      return {
        ...m,
        push_state: status?.state ?? "not_pushed",
        portal_state: portalHit.state,
        portal_jomashop_sku: portalHit.jomashopSku,
        portal_vendor_sku: portalHit.vendorSku,
        portal_matched_on: portalHit.matchedOn,
        jomashop_sku: status?.jomashopSku ?? portalHit.jomashopSku ?? null,
        last_push_error: status?.lastError ?? null,
        last_pushed_at: status?.lastPushedAt ?? null,
        last_invalid_params: status?.lastInvalidParams ?? null,
        last_rejected_category: status?.lastRejectedCategory ?? null,
        last_rejected_brand: status?.lastRejectedBrand ?? null,
        // Live /i1 resolution context so the UI can render:
        //   "Jomashop category: Footwear (id: 12)"
        //   "Brand: Tods not found; did you mean Tod's?"
        jomashop_resolution: {
          outbound_brand: outboundBrand,
          outbound_category: outboundCategory,
          manufacturer: resolvedManufacturer,
          manufacturer_suggestion: resolvedManufacturer ? null : manufacturerSuggestion,
          category_record: resolvedCategoryRecord,
          i1_available: i1Available,
        },
        schema_source: schemaSource,
        schema_fields: props
          .filter(
            (p: any) =>
              p && typeof p.field === "string" && p.field.trim() !== "" && p.field !== "undefined",
          )
          .map((p: any) => ({ field: p.field as string, required: Boolean(p.required) })),
        readiness,
      };
      })(p);
      mapped.push(mappedRow);
    }

    refreshProgress.phase = "done";
    refreshProgress.finishedAt = Date.now();
    refreshProgress.active = false;

    const usingSamples = dataSource === "sample";
    return {
      mapperVersion: MAPPER_VERSION,
      schemas,
      mapped,
      count: mapped.length,
      usingSamples,
      shopifyConnected,
      dataSource,
      shopDomain,
      fetchedCount,
      pageCount,
      hasMore,
      fallbackReason,
      fetchError,
      liveCategoryNames,
      jomashopManufacturers: {
        available: i1Manufacturers !== null && i1Manufacturers.ok,
        count: i1ManufacturerByKey.size,
        sample: i1ManufacturerNames.slice(0, 50),
      },
      jomashopI1Categories: {
        available: i1Categories !== null && i1Categories.ok,
        count: i1CategoryByKey.size,
        sample: i1Categories && i1Categories.ok
          ? i1Categories.items.slice(0, 50).map((c) => ({ id: c.id, name: c.name }))
          : [],
      },
      note: usingSamples
        ? "Sample fixtures only — connect Shopify and load live products before pushing to Jomashop."
        : `Live Shopify products from ${shopDomain ?? "connected store"}. No data sent to Jomashop.`,
    };
  }

  app.post("/api/sync/preview-products", async (req, res) => {
    const supplied = req.body?.products as ShopifyProduct[] | undefined;
    const forceRefresh = req.body?.forceRefresh === true || req.body?.useCache === false;
    // Only the slow path (no supplied products + forceRefresh OR no cache
    // hit) needs serialization. The cache fast-path below short-circuits
    // before we'd reach the heavy code anyway, so we acquire the lock
    // lazily right before calling buildPreview.
    let heavyLockHeld = false;
    const rawLimit = req.body?.limit;
    const maxProducts =
      rawLimit === undefined || rawLimit === null || rawLimit === "" || rawLimit === "all"
        ? undefined
        : Math.max(parseInt(String(rawLimit), 10) || 0, 1);
    const pageSize = Math.min(
      Math.max(parseInt(String(req.body?.pageSize ?? "100"), 10) || 100, 1),
      250,
    );

    const limit = clampLimit(req.body?.limit ?? req.query.limit);
    const offset = clampOffset(req.body?.offset ?? req.query.offset);

    // Cache fast-path: when not forcing a refresh and no products were
    // supplied, return the latest cached preview if one exists AND it was
    // produced by the current mapper version. A bumped MAPPER_VERSION
    // automatically invalidates stale entries so old payloads (missing the
    // new color/metafield resolution) are never served.
    if (!forceRefresh && (!Array.isArray(supplied) || supplied.length === 0)) {
      const conn = getActiveShopifyConnection();
      const cacheDomain =
        conn?.shopDomain ?? storage.listStores().find((s) => s.oauthStatus === "connected")?.shopDomain ?? null;
      if (cacheDomain) {
        const cached = storage.getProductCache(cacheDomain);
        if (cached) {
          try {
            const payload = JSON.parse(cached.payloadJson);
            if (payload && payload.mapperVersion === MAPPER_VERSION) {
              const sliced = paginateCachePayload(payload, {
                limit,
                offset,
                cachedAt: cached.fetchedAt,
                shopDomain: cacheDomain,
              });
              return res.json(sliced);
            }
            // Stale cache (older mapper version) — drop it so we re-fetch.
            storage.clearProductCache(cacheDomain);
            storage.appendLog({
              level: "info",
              message: `Cleared product cache for ${cacheDomain} (mapperVersion ${payload?.mapperVersion ?? "<none>"} → ${MAPPER_VERSION})`,
              detailsJson: null,
              createdAt: Date.now(),
            });
          } catch {
            // fall through and refetch below
          }
        }
      }
    }

    // Heavy path: serialize concurrent refreshes so two simultaneous
    // requests don't both pull the full Shopify catalog into memory.
    if (!withLockOr409(res, "products.refresh")) return;
    heavyLockHeld = true;
    try {
    let preview;
    try {
      logMemory("preview-products.start", { forceRefresh, maxProducts, pageSize });
      preview = await buildPreview({
        suppliedProducts: supplied,
        forceRefresh,
        pageSize,
        maxProducts,
      });
      logMemory("preview-products.built", {
        mapped: preview.count,
        dataSource: preview.dataSource,
      });
    } catch (err) {
      releaseLock("products.refresh");
      heavyLockHeld = false;
      logMemory("preview-products.failed", { message: (err as Error)?.message });
      return res.status(500).json({ ok: false, error: (err as Error).message });
    }

    // Cache successful live previews so the next page load is instant.
    // Sample/empty previews are not cached so we don't pin demo data.
    // We persist the COMPACT projection only — debug_raw / full metafields
    // never round-trip through the cache, which keeps the SQLite row well
    // under a megabyte even for catalogs in the thousands.
    if (preview.dataSource === "live" && preview.shopDomain) {
      try {
        const cachePayload = {
          mapperVersion: preview.mapperVersion,
          schemas: preview.schemas,
          mapped: preview.mapped.map((m) => compactifyMapped(m)),
          usingSamples: preview.usingSamples,
          shopifyConnected: preview.shopifyConnected,
          dataSource: preview.dataSource,
          shopDomain: preview.shopDomain,
          fetchedCount: preview.fetchedCount,
          pageCount: preview.pageCount,
          hasMore: preview.hasMore,
          fallbackReason: preview.fallbackReason,
          fetchError: preview.fetchError,
          liveCategoryNames: preview.liveCategoryNames,
          jomashopManufacturers: preview.jomashopManufacturers,
          jomashopI1Categories: preview.jomashopI1Categories,
          note: preview.note,
        };
        storage.upsertProductCache({
          shopDomain: preview.shopDomain,
          fetchedCount: preview.fetchedCount,
          pageCount: preview.pageCount,
          hasMore: preview.hasMore,
          payloadJson: JSON.stringify(cachePayload),
          fetchedAt: Date.now(),
        });
      } catch (err) {
        storage.appendLog({
          level: "warn",
          message: `Failed to persist product cache: ${(err as Error).message}`,
          detailsJson: null,
          createdAt: Date.now(),
        });
      }
    }

    // Always slice the response so a freshly-built preview is just as
    // memory-friendly as a cached one.
    const totalCount = preview.mapped.length;
    const start = Math.min(offset, totalCount);
    const end = Math.min(start + limit, totalCount);
    const sliced = preview.mapped.slice(start, end).map(compactifyMapped);
    res.json({
      mapperVersion: preview.mapperVersion,
      schemas: preview.schemas,
      mapped: sliced,
      count: sliced.length,
      totalCount,
      page: { offset: start, limit, hasMore: end < totalCount },
      usingSamples: preview.usingSamples,
      shopifyConnected: preview.shopifyConnected,
      dataSource: preview.dataSource,
      shopDomain: preview.shopDomain,
      fetchedCount: preview.fetchedCount,
      pageCount: preview.pageCount,
      hasMore: preview.hasMore,
      fallbackReason: preview.fallbackReason,
      fetchError: preview.fetchError,
      liveCategoryNames: preview.liveCategoryNames,
      jomashopManufacturers: preview.jomashopManufacturers,
      jomashopI1Categories: preview.jomashopI1Categories,
      note: preview.note,
      fromCache: false,
      lastRefreshedAt: Date.now(),
    });
    logMemory("preview-products.responded", { sent: sliced.length, totalCount });
    } finally {
      if (heavyLockHeld) releaseLock("products.refresh");
    }
  });

  // Read-only fast path: return a paginated slice of the cached preview
  // without ever calling Shopify. The Products page calls this on mount so
  // initial load is immediate. Returns `cached: false` if no cache exists
  // yet. Defaults to DEFAULT_LIST_LIMIT rows; pass ?limit=&offset= to page.
  app.get("/api/products/cache", (req, res) => {
    const conn = getActiveShopifyConnection();
    const shopDomain =
      conn?.shopDomain ??
      storage.listStores().find((s) => s.oauthStatus === "connected")?.shopDomain ??
      null;
    if (!shopDomain) return res.json({ cached: false, reason: "no-shopify-connection" });
    const cached = storage.getProductCache(shopDomain);
    if (!cached) return res.json({ cached: false, shopDomain });
    const limit = clampLimit(req.query.limit);
    const offset = clampOffset(req.query.offset);
    try {
      const payload = JSON.parse(cached.payloadJson);
      if (!payload || payload.mapperVersion !== MAPPER_VERSION) {
        storage.clearProductCache(shopDomain);
        return res.json({
          cached: false,
          shopDomain,
          reason: "stale-mapper-version",
          cachedMapperVersion: payload?.mapperVersion ?? null,
          mapperVersion: MAPPER_VERSION,
        });
      }
      const sliced = paginateCachePayload(payload, {
        limit,
        offset,
        cachedAt: cached.fetchedAt,
        shopDomain,
      });
      return res.json({
        cached: true,
        shopDomain,
        lastRefreshedAt: cached.fetchedAt,
        fetchedCount: cached.fetchedCount,
        pageCount: cached.pageCount,
        hasMore: cached.hasMore,
        ...sliced,
      });
    } catch (err) {
      return res.json({ cached: false, shopDomain, error: (err as Error).message });
    }
  });

  // Single-product full detail. Returns the heavy fields (debug_raw, full
  // metafields echo, full image list) for ONE product, looked up by Shopify
  // product id. Backed by a live Shopify fetch — we do not persist heavy
  // per-product data in the cache. This is the dedicated endpoint for the
  // expandable debug panel in the UI; the list view never includes this
  // payload.
  app.get("/api/products/full/:id", async (req, res) => {
    const productId = String(req.params.id);
    if (!productId) return res.status(400).json({ ok: false, error: "Missing product id" });
    const conn = getActiveShopifyConnection();
    if (!conn) {
      return res.status(503).json({ ok: false, error: "No connected Shopify store with an access token." });
    }
    // We can't filter Admin GraphQL by id without the GID, so we stream
    // pages and stop as soon as we find the match. Worst case a few hundred
    // KB of working memory for the page, never the whole catalog.
    const { streamShopifyProducts } = await import("./shopify");
    let found: ShopifyProduct | null = null;
    const stream = await streamShopifyProducts((pageProducts) => {
      for (const p of pageProducts) {
        if (String(p.id) === productId) {
          found = p;
          return false; // stop pagination
        }
      }
    }, { pageSize: 100 });
    if (!stream.ok && !found) {
      return res.status(502).json({ ok: false, error: stream.error });
    }
    if (!found) {
      return res.status(404).json({ ok: false, error: "Product not found in connected Shopify store." });
    }
    // Resolve schema + map for the single product so the debug echo is in
    // the same shape as the list view's compact rows but with full detail.
    const tmp = mapShopifyToJomashop(found, []);
    const { schema, source } = await resolveCategorySchema(tmp.category);
    const props =
      ((schema as { properties?: Array<any> } | undefined)?.properties) ??
      FALLBACK_CATEGORY_SCHEMAS[tmp.category];
    const mapped = mapShopifyToJomashop(found, props, undefined, {
      resolveEnumOverride: (cat, field, sourceValue, acceptedOptions) => {
        const hit = lookupEnumOverride(cat, field, sourceValue, acceptedOptions);
        return hit ? hit.jomashopOption : null;
      },
    });
    res.json({
      ok: true,
      shopDomain: conn.shopDomain,
      schemaSource: source,
      product: found,
      mapped,
    });
  });

  // Force a full Shopify pagination + cache overwrite. The Products page
  // wires this to the "Refresh from Shopify" button.
  // Live progress for the Products page: poll while a refresh is running to
  // render "fetched X products across Y pages / mapped Z of N" instead of a
  // bare spinner.
  app.get("/api/products/refresh-progress", (_req, res) => {
    res.json({ ok: true, ...refreshProgress });
  });

  app.post("/api/products/refresh", async (req, res) => {
    const rawLimit = req.body?.limit;
    const maxProducts =
      rawLimit === undefined || rawLimit === null || rawLimit === "" || rawLimit === "all"
        ? undefined
        : Math.max(parseInt(String(rawLimit), 10) || 0, 1);
    const pageSize = Math.min(
      Math.max(parseInt(String(req.body?.pageSize ?? "100"), 10) || 100, 1),
      250,
    );
    const responseLimit = clampLimit(req.body?.responseLimit ?? req.query.limit);
    const responseOffset = clampOffset(req.body?.responseOffset ?? req.query.offset);

    // Serialize full refreshes; two concurrent Shopify catalog pulls can
    // double RSS and trigger the Render OOM (exit 134). Lock is always
    // released in finally so a crash mid-build can't permanently wedge the
    // endpoint at 409.
    if (!withLockOr409(res, "products.refresh")) return;
    try {
      let preview;
      try {
        logMemory("products-refresh.start", { maxProducts, pageSize });
        preview = await buildPreview({
          suppliedProducts: undefined,
          forceRefresh: true,
          pageSize,
          maxProducts,
        });
        logMemory("products-refresh.built", {
          mapped: preview.count,
          dataSource: preview.dataSource,
        });
      } catch (err) {
        logMemory("products-refresh.failed", { message: (err as Error)?.message });
        refreshProgress.phase = "failed";
        refreshProgress.active = false;
        refreshProgress.finishedAt = Date.now();
        refreshProgress.lastError = (err as Error)?.message ?? "Refresh failed";
        return res
          .status(500)
          .json({ ok: false, error: (err as Error).message || "Refresh failed" });
      }
      if (preview.dataSource === "live" && preview.shopDomain) {
        try {
          const cachePayload = {
            mapperVersion: preview.mapperVersion,
            schemas: preview.schemas,
            mapped: preview.mapped.map((m) => compactifyMapped(m)),
            usingSamples: preview.usingSamples,
            shopifyConnected: preview.shopifyConnected,
            dataSource: preview.dataSource,
            shopDomain: preview.shopDomain,
            fetchedCount: preview.fetchedCount,
            pageCount: preview.pageCount,
            hasMore: preview.hasMore,
            fallbackReason: preview.fallbackReason,
            fetchError: preview.fetchError,
            liveCategoryNames: preview.liveCategoryNames,
            jomashopManufacturers: preview.jomashopManufacturers,
            jomashopI1Categories: preview.jomashopI1Categories,
            note: preview.note,
          };
          storage.upsertProductCache({
            shopDomain: preview.shopDomain,
            fetchedCount: preview.fetchedCount,
            pageCount: preview.pageCount,
            hasMore: preview.hasMore,
            payloadJson: JSON.stringify(cachePayload),
            fetchedAt: Date.now(),
          });
        } catch (err) {
          storage.appendLog({
            level: "warn",
            message: `Failed to persist product cache: ${(err as Error).message}`,
            detailsJson: null,
            createdAt: Date.now(),
          });
        }
      }
      const totalCount = preview.mapped.length;
      const start = Math.min(responseOffset, totalCount);
      const end = Math.min(start + responseLimit, totalCount);
      const sliced = preview.mapped.slice(start, end).map(compactifyMapped);
      res.json({
        mapperVersion: preview.mapperVersion,
        schemas: preview.schemas,
        mapped: sliced,
        count: sliced.length,
        totalCount,
        page: { offset: start, limit: responseLimit, hasMore: end < totalCount },
        usingSamples: preview.usingSamples,
        shopifyConnected: preview.shopifyConnected,
        dataSource: preview.dataSource,
        shopDomain: preview.shopDomain,
        fetchedCount: preview.fetchedCount,
        pageCount: preview.pageCount,
        hasMore: preview.hasMore,
        fallbackReason: preview.fallbackReason,
        fetchError: preview.fetchError,
        liveCategoryNames: preview.liveCategoryNames,
        jomashopManufacturers: preview.jomashopManufacturers,
        jomashopI1Categories: preview.jomashopI1Categories,
        note: preview.note,
        fromCache: false,
        lastRefreshedAt: Date.now(),
      });
      logMemory("products-refresh.responded", { sent: sliced.length, totalCount });
    } finally {
      releaseLock("products.refresh");
    }
  });

  // Direct live Shopify product fetch (debug / admin use). Returns the
  // normalized ShopifyProduct[] without running through Jomashop mapping.
  // To prevent OOMs on stores with thousands of products + heavy metafields,
  // this endpoint defaults to a small capped response (DEFAULT_LIST_LIMIT).
  // Pass ?limit=all (clamped to MAX_LIST_LIMIT) to receive a larger slice;
  // there is no longer a way to ship the full uncapped catalog as one
  // response — use /api/products/cache or /api/products/full/:id instead.
  app.get("/api/shopify/products", async (req, res) => {
    const limit = clampLimit(req.query.limit);
    const pageSize = Math.min(
      Math.max(parseInt(String(req.query.pageSize ?? "100"), 10) || 100, 1),
      250,
    );
    const conn = getActiveShopifyConnection();
    if (!conn) {
      return res.status(503).json({
        ok: false,
        error: "No connected Shopify store with an access token. Complete OAuth install first.",
      });
    }
    const result = await fetchShopifyProducts({ pageSize, maxProducts: limit });
    if (!result.ok) {
      return res.status(502).json({
        ok: false,
        shopDomain: conn.shopDomain,
        status: result.status,
        error: result.error,
      });
    }
    res.json({
      ok: true,
      shopDomain: result.shopDomain,
      count: result.count,
      pageCount: result.pageCount,
      hasMore: result.hasMore,
      partialError: result.partialError ?? null,
      products: result.products,
      note: `Capped at ${limit} products. Use /api/products/cache for paginated mapped views or /api/products/full/:id for single-product detail.`,
    });
  });

  // Preview of the rows POST /api/jomashop/inventory-sync would send. This
  // reads the REAL pushed SKUs (push_statuses joined against the cached
  // Shopify catalog) — it used to render SAMPLE_SHOPIFY_PRODUCTS, which meant
  // the Inventory page showed the same demo fixtures no matter what had
  // actually been pushed to Jomashop.
  app.get("/api/sync/inventory-preview", (_req, res) => {
    const headers = ["Vendor SKU", "Price", "Status", "Quantity"];
    const conn = getActiveShopifyConnection();
    const shopDomain = conn?.shopDomain ?? null;
    const pushed = storage
      .listPushStatuses(shopDomain ?? undefined)
      .filter((p) => p.state === "pushed");
    if (pushed.length === 0) {
      return res.json({
        headers,
        rows: [],
        pushed_sku_count: 0,
        note:
          "No SKUs are recorded as pushed for this store. If products ARE live on Jomashop, run " +
          "POST /api/jomashop/reconcile-push-state to rebuild push state from Jomashop or from a portal import.",
      });
    }

    // Index the cached catalog by vendor SKU for price / quantity / status.
    const variantBySku = new Map<
      string,
      { price: number | null; jomashopPrice: number | null; quantity: number; status: string }
    >();
    if (shopDomain) {
      const cache = storage.getProductCache(shopDomain);
      if (cache) {
        try {
          const payload = JSON.parse(cache.payloadJson);
          for (const m of Array.isArray(payload?.mapped) ? payload.mapped : []) {
            for (const v of Array.isArray(m?.variants) ? m.variants : []) {
              const sku = String(v?.vendor_sku ?? "").trim();
              if (!sku || variantBySku.has(sku)) continue;
              const quantity = typeof v?.quantity === "number" ? v.quantity : 0;
              variantBySku.set(sku, {
                price: typeof v?.price === "number" ? v.price : null,
                jomashopPrice: typeof v?.jomashop_price === "number" ? v.jomashop_price : null,
                quantity,
                status: typeof v?.status === "string" ? v.status : quantity > 0 ? "active" : "out_of_stock",
              });
            }
          }
        } catch {
          // Corrupt cache — fall through and render SKUs without pricing.
        }
      }
    }

    let unresolved = 0;
    const rows = pushed.map((p) => {
      const hit = variantBySku.get(p.shopifySku);
      if (!hit) unresolved += 1;
      const quantity = hit?.quantity ?? 0;
      return {
        vendor_sku: p.shopifySku,
        price: hit?.jomashopPrice ?? hit?.price ?? 0,
        status: hit?.status ?? (quantity > 0 ? "active" : "out_of_stock"),
        quantity,
      };
    });

    res.json({
      headers,
      rows,
      pushed_sku_count: pushed.length,
      unresolved_in_cache: unresolved,
      note:
        `${pushed.length} pushed SKU(s) for ${shopDomain ?? "(no connected store)"}. ` +
        (unresolved > 0
          ? `${unresolved} have no cached Shopify variant — refresh products to fill in price/quantity. `
          : "") +
        "This is the payload POST /api/jomashop/inventory-sync sends (PUT /v1/inventory/update-statuses).",
    });
  });

  // Manual inventory sync. Pushes the current Shopify inventory state to
  // Jomashop for one SKU or every pushed SKU. Inventory webhooks remain the
  // primary path (set up via /api/shopify/register-webhooks), but this
  // endpoint lets the operator force a reconciliation when:
  //
  //   - webhooks haven't propagated yet on a freshly-installed app,
  //   - a SKU's stock state drifted between Shopify and Jomashop,
  //   - the operator wants to roll a manual price/MSRP update.
  //
  // body: { shopifySku?: string }
  //   - shopifySku set: sync that one SKU.
  //   - shopifySku absent: sync ALL pushed SKUs (state === "pushed").
  app.post("/api/jomashop/inventory-sync", async (req, res) => {
    if (!jomashopConfigured()) {
      return res.status(503).json({
        ok: false,
        error: "Jomashop credentials not configured. Set JOMASHOP_EMAIL and JOMASHOP_PASSWORD.",
      });
    }
    const conn = getActiveShopifyConnection();
    if (!conn) {
      return res.status(503).json({
        ok: false,
        error: "No connected Shopify store with an access token.",
      });
    }
    const shopDomain = conn.shopDomain;
    const targetSku = typeof req.body?.shopifySku === "string" ? req.body.shopifySku.trim() : "";

    // Resolve the candidate rows. Single-SKU path is a fast lookup; bulk
    // path filters to "pushed" rows so we never try to push inventory for a
    // SKU we never created.
    type Candidate = { shopifySku: string; productId: string | null };
    let candidates: Candidate[] = [];
    if (targetSku) {
      const lookup = storage.getPushStatusBySku(shopDomain, targetSku);
      if (!lookup) {
        return res.status(404).json({
          ok: false,
          error: `No push_status row found for SKU ${targetSku} in store ${shopDomain}. Push the product first.`,
        });
      }
      candidates.push({ shopifySku: lookup.shopifySku, productId: lookup.shopifyProductId });
    } else {
      const all = storage.listPushStatuses(shopDomain);
      candidates = all
        .filter((p) => p.state === "pushed")
        .map((p) => ({ shopifySku: p.shopifySku, productId: p.shopifyProductId }));
    }
    if (candidates.length === 0) {
      return res.json({
        ok: true,
        attempted: 0,
        applied: 0,
        skipped: 0,
        rejected: 0,
        results: [],
        note: "No pushed SKUs to sync.",
      });
    }
    // Hard cap so we never spend an hour serializing through a few thousand
    // SKUs from a single HTTP request. The operator can paginate via repeated
    // calls; webhooks are still the long-term real-time path.
    const MAX_BULK = 250;
    if (candidates.length > MAX_BULK) {
      candidates = candidates.slice(0, MAX_BULK);
    }

    // Resolve current Shopify inventory state in bulk by paginating products
    // and indexing variants by SKU. We stop streaming as soon as we've found
    // every requested SKU.
    const wantedSkus = new Set(candidates.map((c) => c.shopifySku));
    const skuQuantities = new Map<string, number | null>();
    try {
      const { streamShopifyProducts } = await import("./shopify");
      await streamShopifyProducts((pageProducts) => {
        for (const p of pageProducts) {
          for (const v of p.variants || []) {
            const sku = (v.sku ?? "").trim();
            if (!sku || !wantedSkus.has(sku) || skuQuantities.has(sku)) continue;
            skuQuantities.set(
              sku,
              typeof v.inventory_quantity === "number" ? v.inventory_quantity : null,
            );
          }
        }
        if (skuQuantities.size >= wantedSkus.size) return false;
      });
    } catch (err) {
      // Fall through with whatever we resolved — push handler tolerates a
      // null quantity by reusing the cached value on the push_status row.
      void err;
    }

    const results: Array<{ sku: string; status: string; message: string }> = [];
    for (const c of candidates) {
      const qty = skuQuantities.get(c.shopifySku) ?? null;
      const r = await pushInventoryUpdate({
        shopifySku: c.shopifySku,
        quantity: qty,
        topic: "manual-sync",
        shopDomain,
      });
      results.push({ sku: c.shopifySku, status: r.status, message: r.message });
    }
    const applied = results.filter((r) => r.status === "applied").length;
    const skipped = results.filter((r) => r.status === "skipped").length;
    const rejected = results.filter((r) => r.status === "rejected").length;
    storage.appendLog({
      level: rejected > 0 ? "warn" : "info",
      message: `Manual inventory sync: ${applied} applied / ${skipped} skipped / ${rejected} rejected (${results.length} attempted)`,
      detailsJson: JSON.stringify({ targetSku: targetSku || "(all pushed)", results }),
      createdAt: Date.now(),
    });
    return res.json({
      ok: true,
      attempted: results.length,
      applied,
      skipped,
      rejected,
      truncated: candidates.length === MAX_BULK && !targetSku,
      results,
    });
  });

  app.get("/api/sync/orders-preview", (_req, res) => {
    const now = new Date();
    const samples = [
      {
        sales_order_number: "JM-2026-000123",
        status: "new",
        customer: "Anonymous",
        line_items: [
          { sku: "GG-ACE-WHT-10", quantity: 1, price: 650 },
        ],
        shipping: { method: "FedEx 2-Day", address: { city: "Brooklyn", state: "NY" } },
        placed_at: now.toISOString(),
      },
      {
        sales_order_number: "JM-2026-000124",
        status: "new",
        customer: "Anonymous",
        line_items: [
          { sku: "YSL-LOULOU-NOIR", quantity: 1, price: 2350 },
        ],
        shipping: { method: "UPS Ground", address: { city: "Miami", state: "FL" } },
        placed_at: now.toISOString(),
      },
    ];
    const fulfillExample = {
      url: "/v1/orders/JM-2026-000123/fulfill",
      method: "PUT",
      body: {
        fulfilled: [{ sku: "GG-ACE-WHT-10", quantity: 1 }],
        invoice_number: "LX-INV-1001",
        tracking_number: "1Z999AA10123456784",
        used_supplied_shipping_label: false,
        shipped_at: now.toISOString(),
      },
    };
    res.json({ samples, fulfillExample, note: "Preview only. No live Jomashop calls were made." });
  });

  // ---------- Live Jomashop push (single product/variant) ----------
  //
  // POST /api/jomashop/push-product
  //   body: { product: ShopifyProduct, variantSku?: string, confirm: true,
  //           pushInventory?: boolean, forcedCategory?: SupportedCategory }
  //
  // Pushes ONE Shopify product (optionally a specific variant) to Jomashop
  // using the live category schema and the current commercial-discount
  // pricing logic. After a successful product POST, optionally updates
  // inventory for the variant SKU. Bulk push is intentionally NOT exposed.
  const handlePushProduct = async (req: { body?: any }, res: { status: (code: number) => any; json: (body: any) => any }) => {
    const body = (req.body || {}) as {
      product?: ShopifyProduct;
      variantSku?: string;
      confirm?: boolean;
      pushInventory?: boolean;
      forcedCategory?: SupportedCategory;
      overrides?: PushOverrides;
      /** When true, run the full preflight + payload build and return the
       *  would-be Jomashop payload WITHOUT calling the Jomashop API. Lets the
       *  operator safely validate a product before any live mutation. */
      dryRun?: boolean;
      /** Override the duplicate guard below and push even though the Vendor
       *  Portal already lists this style as live on Jomashop. */
      allowDuplicate?: boolean;
    };
    const dryRun = body.dryRun === true;

    if (!body.confirm) {
      return res.status(400).json({
        ok: false,
        error: "Missing confirmation. Set `confirm: true` to acknowledge this will create/update data in Jomashop.",
      });
    }
    if (!body.product) {
      return res.status(400).json({ ok: false, error: "Missing `product` in request body." });
    }
    if (isSampleProduct(body.product)) {
      storage.appendLog({
        level: "warn",
        message: "Push refused: sample/demo fixture cannot be pushed to Jomashop",
        detailsJson: JSON.stringify({
          productId: body.product.id,
          variantSku: body.variantSku,
        }),
        createdAt: Date.now(),
      });
      return res.status(400).json({
        ok: false,
        error:
          "This is sample/demo data. Connect Shopify and load a live product before pushing to Jomashop.",
        isSample: true,
      });
    }
    if (!jomashopConfigured()) {
      return res.status(503).json({
        ok: false,
        error: "Jomashop credentials not configured. Set JOMASHOP_EMAIL and JOMASHOP_PASSWORD.",
      });
    }

    // Helper bound to the live storage-backed enum override resolver so the
    // mapping module stays free of direct DB imports. Verifies the result
    // against the schema's accepted options when known.
    const enumResolver = (
      cat: string,
      field: string,
      sourceValue: string,
      acceptedOptions: string[] | undefined,
    ): string | null => {
      const hit = lookupEnumOverride(cat, field, sourceValue, acceptedOptions);
      return hit ? hit.jomashopOption : null;
    };

    // Hydrate the FULL image list before mapping. The compact list payload
    // only carries the first image (to keep cache + transport small), so on
    // push we fetch every available image directly from the Shopify Admin
    // API by product id. Deduped + stable order. Falls back to whatever the
    // client supplied on any failure.
    let imagesFetched: number | null = null;
    let imagesFetchError: string | null = null;
    const productIdForImages = (body.product as any)?.id;
    if (productIdForImages !== undefined && productIdForImages !== null && String(productIdForImages).trim() !== "") {
      try {
        const detail = await fetchShopifyProductImages(String(productIdForImages));
        if (detail && detail.images.length > 0) {
          // Preserve the client-supplied first image at the head when it
          // matches; otherwise just use the full list as Shopify ordered it.
          const existing = Array.isArray(body.product!.images) ? body.product!.images : [];
          const existingUrls = new Set(
            existing.map((i: any) => (typeof i?.src === "string" ? i.src.trim() : "")).filter(Boolean),
          );
          const merged: Array<{ src: string; alt?: string | null }> = [];
          const seen = new Set<string>();
          for (const img of detail.images) {
            if (seen.has(img.src)) continue;
            seen.add(img.src);
            merged.push({ src: img.src, alt: img.alt });
          }
          for (const img of existing) {
            const src = typeof img?.src === "string" ? img.src.trim() : "";
            if (!src || seen.has(src)) continue;
            seen.add(src);
            merged.push({ src, alt: (img as any)?.alt ?? null });
          }
          body.product = { ...body.product!, images: merged };
          imagesFetched = merged.length;
          // Suppress unused-variable lint while keeping the diagnostic info.
          void existingUrls;
        } else if (detail && detail.images.length === 0) {
          imagesFetched = 0;
        } else {
          imagesFetchError = "image detail lookup returned null";
        }
      } catch (err) {
        imagesFetchError = (err as Error).message;
      }
    }

    // Hydrate the REAL product tags + jomashop.* metafields before mapping.
    // The compact cache row / client payload strips tags, but tag-based
    // category & required-enum resolution (Article, Apparel Type, Shoe
    // Style, ...) depends on them. Also merge the app-written jomashop.*
    // metafields so previously applied color/size/discount values are seen.
    if (productIdForImages !== undefined && productIdForImages !== null && String(productIdForImages).trim() !== "") {
      try {
        const ctx = await fetchShopifyProductContext(String(productIdForImages));
        if (ctx) {
          const existingMf = Array.isArray(body.product!.metafields) ? body.product!.metafields : [];
          const seen = new Set(existingMf.map((m: any) => `${m?.namespace}.${m?.key}`));
          const mergedMf = [...existingMf];
          for (const m of ctx.metafields) {
            const k = `${m.namespace}.${m.key}`;
            if (!seen.has(k)) { seen.add(k); mergedMf.push({ namespace: m.namespace, key: m.key, value: m.value, label: m.label } as any); }
          }
          body.product = {
            ...body.product!,
            tags: ctx.tags.length > 0 ? ctx.tags : body.product!.tags,
            vendor: body.product!.vendor || ctx.vendor || "",
            product_type: body.product!.product_type || ctx.productType || "",
            metafields: mergedMf,
          };
        }
      } catch {
        // best-effort — fall through with the client-supplied payload
      }
    }

    // Resolve live (or fallback) schema for the inferred/forced category.
    // Always lift to the canonical Jomashop name (Clothing→Apparel,
    // Shoes→Footwear) for schema and enum lookups. The internal mapper still
    // labels the product as the legacy name for backward compatibility, but
    // the live /v1 endpoint and bundled fallback we trust must be canonical.
    const tmpMap = mapShopifyToJomashop(body.product, [], body.forcedCategory);
    const schemaCategory = canonicalJomashopCategory(tmpMap.category) as SupportedCategory;
    const { source, schema } = await resolveCategorySchema(schemaCategory);
    const schemaProps = (schema as { properties?: Array<any> } | undefined)?.properties;
    const props =
      schemaProps ||
      (FALLBACK_CATEGORY_SCHEMAS[schemaCategory] ?? FALLBACK_CATEGORY_SCHEMAS[tmpMap.category]).map(
        (f) => ({
          field: f.field,
          required: f.required,
          type: f.type,
          options: f.options,
          allow_omit: f.allow_omit,
          omit_when_unknown_enum: f.omit_when_unknown_enum,
          options_unverified: f.options_unverified,
        }),
      );

    let mapped = mapShopifyToJomashop(body.product, props, body.forcedCategory, {
      resolveEnumOverride: enumResolver,
    });
    const overrides: PushOverrides = { ...(body.overrides || {}) };
    // Brand override precedence at push time:
    //   1. Explicit operator-supplied overrides.brand on this push call.
    //   2. Saved brand_overrides row for the resolved Shopify brand
    //      (e.g. operator saved Tods → "Tod's" after a previous rejection).
    //   3. The mapped brand from Shopify (current behaviour).
    if (!overrides.brand || !overrides.brand.trim()) {
      const brandHit = lookupBrandOverride(mapped.brand);
      if (brandHit && brandHit.jomashopBrand.trim()) {
        overrides.brand = brandHit.jomashopBrand;
      }
    }

    // Resolve the outbound brand against the live /i1/manufacturers list so
    // we can populate `manufacturer_id` on the payload AND short-circuit a
    // "Brand must exist" rejection before hitting the network. Same for the
    // outbound category against /i1/categories.
    const outboundBrandForResolve =
      (overrides.brand && overrides.brand.trim()) || mapped.brand || "";
    const outboundCategoryForResolve =
      (overrides.category && overrides.category.trim()) ||
      (mapped as any).suggested_category ||
      mapped.category ||
      "";
    let manufacturerResolution: Awaited<ReturnType<typeof resolveManufacturer>> | null = null;
    let categoryResolution: Awaited<ReturnType<typeof resolveCategoryRecord>> | null = null;
    if (outboundBrandForResolve) {
      manufacturerResolution = await resolveManufacturer(outboundBrandForResolve);
      if (
        manufacturerResolution.ok &&
        "configured" in manufacturerResolution &&
        manufacturerResolution.configured &&
        manufacturerResolution.exact
      ) {
        if (overrides.manufacturer_id === undefined || overrides.manufacturer_id === null) {
          overrides.manufacturer_id = manufacturerResolution.exact.id;
        }
        // Use the canonical Jomashop spelling so the payload's brand string
        // is exactly what Jomashop has on record.
        overrides.brand = manufacturerResolution.exact.name;
      }
    }
    if (outboundCategoryForResolve) {
      categoryResolution = await resolveCategoryRecord(outboundCategoryForResolve);
      if (
        categoryResolution.ok &&
        "configured" in categoryResolution &&
        categoryResolution.configured &&
        categoryResolution.exact
      ) {
        if (overrides.category_id === undefined || overrides.category_id === null) {
          overrides.category_id = categoryResolution.exact.id;
        }
        overrides.category = categoryResolution.exact.name;
      }
    }

    // Schema-driven property mapping: prefer the published v1 schema
    // (`GET /v1/categories/:name`) because its `data.values` carry the
    // canonical verified enum option list (e.g. the real Apparel "Article"
    // accepted values). Falls back to /i1/categories/:id by category id when
    // v1 is unavailable, and finally to the bundled exact-label schema.
    let liveSchemaSource: "live-i1" | "live-v1" | "fallback" = source === "live" ? "live-v1" : "fallback";
    // Prefer the canonical-name fallback (Apparel) over the legacy (Clothing)
    // fallback — Article options on Apparel are verified, on Clothing they
    // were tagged options_unverified.
    const bundledFallback =
      FALLBACK_CATEGORY_SCHEMAS[schemaCategory] ?? FALLBACK_CATEGORY_SCHEMAS[tmpMap.category];
    const bundledIsExact =
      Array.isArray(bundledFallback) &&
      bundledFallback.length > 0 &&
      bundledFallback.every((p) => /[A-Z]/.test(p.field) || /\s/.test(p.field));
    let v1SchemaUsed = false;
    // The resolved Jomashop category name (from /i1/categories) may differ from
    // both the legacy mapper name AND the static alias — e.g. operator mapped
    // a Shopify product to category record "Apparel" via overrides. Try the
    // override name first when present, then fall back to the static alias.
    const v1CandidateNames = Array.from(
      new Set(
        [overrides.category, schemaCategory, tmpMap.category]
          .filter((c): c is string => Boolean(c && String(c).trim())),
      ),
    );
    try {
      let v1Resp: Awaited<ReturnType<typeof getV1CategoryDescriptors>> | null = null;
      for (const cand of v1CandidateNames) {
        const r = await getV1CategoryDescriptors(cand);
        if (r.ok && r.descriptors.length > 0) {
          v1Resp = r;
          break;
        }
        if (!v1Resp) v1Resp = r;
      }
      if (!v1Resp) v1Resp = await getV1CategoryDescriptors(schemaCategory);
      if (v1Resp.ok && v1Resp.descriptors.length > 0) {
        const v1Exact = v1Resp.descriptors.some(
          (p) => p && typeof p.field === "string" && (/[A-Z]/.test(p.field) || /\s/.test(p.field)),
        );
        if (v1Exact || !bundledIsExact) {
          mapped = mapShopifyToJomashop(body.product, v1Resp.descriptors, body.forcedCategory, {
            resolveEnumOverride: enumResolver,
          });
          liveSchemaSource = "live-v1";
          v1SchemaUsed = true;
        }
      }
    } catch {
      // network issue — fall through to /i1
    }
    if (!v1SchemaUsed && overrides.category_id !== undefined && overrides.category_id !== null) {
      try {
        const i1SchemaResp = await getCategoryPropertiesI1(overrides.category_id);
        if (i1SchemaResp.ok && i1SchemaResp.data) {
          const liveSchema = normalizeI1CategorySchema(i1SchemaResp.data);
          if (liveSchema.length > 0) {
            const liveSchemaExact = liveSchema.some(
              (p) => p && typeof p.field === "string" && (/[A-Z]/.test(p.field) || /\s/.test(p.field)),
            );
            if (liveSchemaExact || !bundledIsExact) {
              mapped = mapShopifyToJomashop(body.product, liveSchema, body.forcedCategory, {
                resolveEnumOverride: enumResolver,
              });
              liveSchemaSource = "live-i1";
            }
          }
        }
      } catch {
        // network issue — keep bundled schema mapping
      }
    }

    let { payload, variant, missingRequired, missingTopLevel, pushDebug } =
      buildJomashopProductPayload(mapped, body.variantSku, overrides);
    // Expose the schema source on pushDebug so the UI / debug routes can
    // distinguish "push used live Apparel schema" from "push fell back to
    // bundled Clothing options" — the exact mismatch this fix addresses.
    (pushDebug as any).schemaSource = liveSchemaSource;
    (pushDebug as any).schemaCategoryName = schemaCategory;
    (pushDebug as any).imagesFetched = imagesFetched;
    (pushDebug as any).imagesFetchError = imagesFetchError;
    (pushDebug as any).imagesCount = Array.isArray((payload as any)?.images)
      ? (payload as any).images.length
      : 0;

    // If the chosen schema produced an unsafe (lowercase-only) payload but we
    // have a Title Case bundled fallback for this category, re-map against
    // the bundled fallback so the push can proceed with exact labels.
    if (pushDebug.fallbackUnsafe && bundledIsExact) {
      const bundledProps = bundledFallback.map((f) => ({
        field: f.field,
        required: f.required,
        type: f.type,
        options: f.options,
        allow_omit: f.allow_omit,
        omit_when_unknown_enum: f.omit_when_unknown_enum,
        options_unverified: f.options_unverified,
      }));
      mapped = mapShopifyToJomashop(body.product, bundledProps, body.forcedCategory, {
        resolveEnumOverride: enumResolver,
      });
      ({ payload, variant, missingRequired, missingTopLevel, pushDebug } =
        buildJomashopProductPayload(mapped, body.variantSku, overrides));
      liveSchemaSource = "fallback";
    }

    // ---- Charm pricing (X9.99) with 50% margin guard ----
    // Beautify the outbound Jomashop price to an X9.99 ending. Because the
    // portal "price" is the payout, charming DOWN could break margin, so we
    // fetch the variant unit cost and bump the charmed price UP to the next
    // X9.99 that preserves >=50% gross margin. MSRP/list is charmed
    // cosmetically (no guard). Set CHARM_PRICING=off to disable.
    if (process.env.CHARM_PRICING !== "off") {
      try {
        const rawPrice = typeof payload.price === "number" ? payload.price : Number(payload.price);
        if (Number.isFinite(rawPrice) && rawPrice > 0) {
          // Fetch this variant's unit cost for the margin guard.
          let unitCost: number | null = null;
          const vid =
            (variant && body.product.variants?.find((v) => v.sku === variant.vendor_sku)?.id) ??
            mapped.source.shopify_variant_ids?.[0];
          if (vid !== undefined && vid !== null && String(vid).trim() !== "") {
            const conn2 = getActiveShopifyConnection();
            if (conn2) {
              const q = `query C($id: ID!) { node(id: $id) { ... on ProductVariant { inventoryItem { unitCost { amount } } } } }`;
              const resp = await fetch(`https://${conn2.shopDomain}/admin/api/2024-10/graphql.json`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": conn2.accessToken },
                body: JSON.stringify({ query: q, variables: { id: `gid://shopify/ProductVariant/${String(vid).match(/(\d+)$/)?.[1] ?? vid}` } }),
              });
              const jb = (await resp.json()) as { data?: { node?: { inventoryItem?: { unitCost?: { amount?: string } | null } | null } } };
              const amt = jb.data?.node?.inventoryItem?.unitCost?.amount;
              if (amt) unitCost = Number(amt);
            }
          }
          const charmed = charmRetailWithMarginFloor({
            retail: rawPrice,
            cost: unitCost,
            payoutRatio: 1, // payload.price IS the payout
            marginFloor: 0.5,
          });
          (payload as any).__originalPrice = rawPrice;
          (payload as any).__unitCost = unitCost;
          payload.price = charmed;
          // MSRP is the true list/retail price — never charm-round it. Only
          // the cost/price we quote Jomashop gets the X9.99 treatment.
          if (payload.msrp !== undefined && payload.msrp !== null && Number.isFinite(Number(payload.msrp))) {
            // The portal's MSRP column reads map_price — send it on create too.
            (payload as any).map_price = payload.msrp;
          }
          (pushDebug as any).charm = { from: rawPrice, to: charmed, unitCost, marginFloor: 0.5 };
        }
      } catch {
        // non-fatal — push with the un-charmed price rather than fail
      }
    }

    const startedAt = Date.now();
    const job = storage.createSyncJob({
      jobType: "products_push",
      status: "running",
      startedAt,
      finishedAt: null,
      totalItems: 1,
      successItems: 0,
      errorItems: 0,
      summary: `Push ${mapped.vendor_sku} (${mapped.category})`,
    });

    // Pre-flight validation: refuse to call the API when the brand/category
    // can't be matched to a live record. Surfacing this as a 422 (with the
    // resolution context) lets the UI render "Brand 'Tods' not found in
    // Jomashop manufacturers; did you mean 'Tod's'?" without burning a push.
    const brandUnresolved =
      manufacturerResolution !== null &&
      manufacturerResolution.ok &&
      "configured" in manufacturerResolution &&
      manufacturerResolution.configured &&
      !manufacturerResolution.exact;
    const categoryUnresolved =
      categoryResolution !== null &&
      categoryResolution.ok &&
      "configured" in categoryResolution &&
      categoryResolution.configured &&
      !categoryResolution.exact;
    if (brandUnresolved || categoryUnresolved) {
      const detail = [
        brandUnresolved ? `Brand not found in Jomashop manufacturers: ${outboundBrandForResolve}` : null,
        categoryUnresolved ? `Category not found in Jomashop categories: ${outboundCategoryForResolve}` : null,
      ]
        .filter(Boolean)
        .join("; ");
      storage.updateSyncJob(job.id, {
        status: "failed",
        finishedAt: Date.now(),
        errorItems: 1,
        summary: `Pre-flight: ${detail}`,
      });
      storage.appendLog({
        jobId: job.id,
        level: "error",
        message: `Push aborted before API call: ${detail}`,
        detailsJson: JSON.stringify({
          outboundBrand: outboundBrandForResolve,
          outboundCategory: outboundCategoryForResolve,
          brandSuggestion:
            manufacturerResolution &&
            "configured" in manufacturerResolution &&
            manufacturerResolution.configured
              ? manufacturerResolution.suggestion
              : null,
          categorySuggestion:
            categoryResolution &&
            "configured" in categoryResolution &&
            categoryResolution.configured
              ? categoryResolution.suggestion
              : null,
        }),
        createdAt: Date.now(),
      });
      // Persist rejection state so the Products UI flips to "Rejected — needs
      // fix" until the operator addresses the missing brand/category.
      if (mapped.source.shopify_product_id) {
        const shopDomainForPush =
          getActiveShopifyConnection()?.shopDomain ??
          storage.listStores().find((s) => s.oauthStatus === "connected")?.shopDomain ??
          "unknown";
        try {
          storage.upsertPushStatus({
            shopDomain: shopDomainForPush,
            shopifyProductId: String(mapped.source.shopify_product_id),
            shopifyVariantId: variant
              ? String(
                  body.product.variants?.find((v) => v.sku === variant.vendor_sku)?.id ??
                    mapped.source.shopify_variant_ids[0] ??
                    "",
                )
              : null,
            shopifySku: String(variant?.vendor_sku ?? mapped.vendor_sku),
            jomashopSku: String(payload.vendor_sku ?? mapped.vendor_sku),
            state: "rejected",
            lastStatus: 422,
            lastError: detail,
            lastPayloadJson: JSON.stringify({
              category: mapped.category,
              outbound_category: payload.category ?? null,
              outbound_brand: payload.brand ?? null,
              price: mapped.jomashop_price,
              msrp: mapped.msrp,
              variants: mapped.variants,
            }),
            lastInvalidParams: JSON.stringify(
              [brandUnresolved ? "brand" : null, categoryUnresolved ? "category" : null].filter(
                Boolean,
              ),
            ),
            lastRejectedCategory: payload.category ? String(payload.category) : null,
            lastRejectedBrand: payload.brand ? String(payload.brand) : null,
            lastPushedAt: Date.now(),
            updatedAt: Date.now(),
          });
        } catch {
          // non-fatal
        }
      }
      return res.status(422).json({
        ok: false,
        stage: "resolve",
        error: detail,
        brandResolution: manufacturerResolution,
        categoryResolution,
        payloadPreview: payload,
        mapped,
        schemaSource: liveSchemaSource,
      });
    }

    // Refuse the push when the schema lookup degraded to a lowercase-only
    // bundled fallback. The /i1/products/ endpoint validates property labels
    // against the live category schema and rejects lowercase keys with
    // "Invalid Record, schema fallback" — the exact error the operator
    // reported. Better to surface the missing schema clearly than to send
    // a payload Jomashop will reject.
    if (pushDebug.fallbackUnsafe) {
      storage.updateSyncJob(job.id, {
        status: "failed",
        finishedAt: Date.now(),
        errorItems: 1,
        summary: `Pre-flight: live schema unavailable for ${pushDebug.category}`,
      });
      storage.appendLog({
        jobId: job.id,
        level: "error",
        message: `Push aborted: live category schema for ${pushDebug.category} unavailable and bundled fallback would emit lowercase labels Jomashop rejects`,
        detailsJson: JSON.stringify({ pushDebug, schemaSource: liveSchemaSource }),
        createdAt: Date.now(),
      });
      return res.status(422).json({
        ok: false,
        stage: "preflight_schema",
        error: `Live category schema for "${pushDebug.category}" is unavailable and the bundled fallback for this category would emit lowercase property labels (${pushDebug.propertyKeys.join(", ")}) that Jomashop's /i1 endpoint rejects. Add the category to FALLBACK_CATEGORY_SCHEMAS with exact Title Case labels, or restore /i1/categories/${pushDebug.category} on the Jomashop side, before retrying.`,
        pushDebug,
        schemaSource: liveSchemaSource,
        payloadPreview: payload,
        envelopePreview: buildI1ProductEnvelope(payload, variant),
        mapped,
      });
    }

    // Preflight: refuse the push when a REQUIRED schema field's option list
    // is `options_unverified` — Jomashop's actual accepted set isn't known,
    // so any value we'd send is a guess that will likely trigger
    // "X is not included in the list". This is distinct from the
    // invalid-enum block below (which fires when we DO know the options and
    // none match). We block early with an actionable message so the operator
    // loads the live category schema (or supplies a mapping) before retrying.
    const unverifiedRequiredOptions = pushDebug.unverifiedRequiredOptions || [];
    if (unverifiedRequiredOptions.length > 0) {
      const detail = unverifiedRequiredOptions
        .map(
          (u) =>
            `${u.field}${u.value ? `: tried "${u.value}"` : ""} — Jomashop accepted options unknown`,
        )
        .join("; ");
      storage.updateSyncJob(job.id, {
        status: "failed",
        finishedAt: Date.now(),
        errorItems: 1,
        summary: `Preflight unverified enum: ${detail.slice(0, 120)}`,
      });
      storage.appendLog({
        jobId: job.id,
        level: "error",
        message: `Push aborted before API call: required field(s) have unverified Jomashop option list for ${payload.sku ?? mapped.vendor_sku}`,
        detailsJson: JSON.stringify({
          unverifiedRequiredOptions,
          schemaSource: liveSchemaSource,
        }),
        createdAt: Date.now(),
      });
      const fieldNames = unverifiedRequiredOptions.map((u) => u.field).join(", ");
      return res.status(422).json({
        ok: false,
        stage: "preflight_unverified_enum",
        error: `Jomashop accepted option list for required ${pushDebug.category} field(s) ${fieldNames} has not been loaded. Refusing to send a guess that would be rejected. ${detail}. Load the live category schema via /api/jomashop/i1-categories/${overrides.category_id ?? ":id"}/properties (or /api/jomashop/category-enum-options/${pushDebug.category}) and map the value, then retry.`,
        unverifiedRequiredOptions,
        invalidEnums: pushDebug.invalidEnums,
        omittedOptionalFields: pushDebug.omittedOptionalFields,
        missingRequired,
        missingTopLevel,
        warnings: mapped.warnings,
        payloadPreview: payload,
        pushDebug,
        mapped,
        schemaSource: liveSchemaSource,
      });
    }

    // Preflight: refuse the push when a REQUIRED schema field has an enum
    // value that doesn't match Jomashop's accepted list. We surface the
    // exact property, the source value we tried to send, and the accepted
    // options so the operator can fix the metafield or add a mapping
    // without burning a Jomashop rejection round-trip.
    const blockingInvalidEnums = (pushDebug.invalidEnums || []).filter((inv) =>
      missingRequired.includes(inv.field),
    );
    if (blockingInvalidEnums.length > 0) {
      const detail = blockingInvalidEnums
        .map(
          (inv) =>
            `${inv.field}: "${inv.value}" is not accepted (allowed: ${inv.options.slice(0, 12).join(", ")}${inv.options.length > 12 ? ", …" : ""})`,
        )
        .join("; ");
      storage.updateSyncJob(job.id, {
        status: "failed",
        finishedAt: Date.now(),
        errorItems: 1,
        summary: `Preflight enum: ${detail.slice(0, 120)}`,
      });
      storage.appendLog({
        jobId: job.id,
        level: "error",
        message: `Push aborted before API call: invalid enum value(s) for ${payload.sku ?? mapped.vendor_sku}`,
        detailsJson: JSON.stringify({
          blockingInvalidEnums,
          allInvalidEnums: pushDebug.invalidEnums,
          omittedOptionalFields: pushDebug.omittedOptionalFields,
          schemaSource: liveSchemaSource,
        }),
        createdAt: Date.now(),
      });
      return res.status(422).json({
        ok: false,
        stage: "preflight_enum",
        error: `Invalid value(s) for required Jomashop ${pushDebug.category} field(s). ${detail}`,
        invalidEnums: pushDebug.invalidEnums,
        omittedOptionalFields: pushDebug.omittedOptionalFields,
        missingRequired,
        missingTopLevel,
        warnings: mapped.warnings,
        payloadPreview: payload,
        pushDebug,
        mapped,
        schemaSource: liveSchemaSource,
      });
    }

    if (missingRequired.length > 0 || missingTopLevel.length > 0) {
      storage.updateSyncJob(job.id, {
        status: "failed",
        finishedAt: Date.now(),
        errorItems: 1,
        summary: `Validation failed: ${missingRequired.length + missingTopLevel.length} field(s) missing`,
      });
      storage.appendLog({
        jobId: job.id,
        level: "error",
        message: `Push aborted before API call: missing fields for ${payload.sku ?? mapped.vendor_sku}`,
        detailsJson: JSON.stringify({
          missingRequired,
          missingTopLevel,
          invalidEnums: pushDebug.invalidEnums,
          omittedOptionalFields: pushDebug.omittedOptionalFields,
          schemaSource: liveSchemaSource,
        }),
        createdAt: Date.now(),
      });
      return res.status(422).json({
        ok: false,
        error: "Required fields are missing. Fix the mapping or supply overrides and retry.",
        missingRequired,
        missingTopLevel,
        invalidEnums: pushDebug.invalidEnums,
        omittedOptionalFields: pushDebug.omittedOptionalFields,
        warnings: mapped.warnings,
        payloadPreview: payload,
        pushDebug,
        mapped,
        schemaSource: liveSchemaSource,
      });
    }

    // ---- Duplicate guard: already on Jomashop (applies to EVERY push path) ----
    // The Vendor Portal is the record of what Jomashop already has. If the
    // imported export shows this style already carries a Jomashop SKU, pushing
    // it again creates a second listing for the same product. Local push_state
    // cannot catch this on its own — it is empty for anything pushed before
    // this app's database was last reset, which is exactly when duplicates
    // happen. Set `allowDuplicate: true` to override deliberately.
    if (body.allowDuplicate !== true) {
      const portalLookup = buildPortalLiveLookup();
      const hit = portalLiveStateFor(portalLookup, portalCandidatesForProduct(mapped));
      // Presence in the portal blocks, not just liveness. A row the portal
      // knows but has not assigned a Jomashop SKU to still occupies that
      // vendor SKU on Jomashop's side, so re-pushing it collides. The two
      // states differ only in the message.
      if (hit.state === "live" || hit.state === "in_portal") {
        const liveLabel =
          hit.state === "live"
            ? `already lists this style as live on Jomashop (Jomashop SKU ${hit.jomashopSku ?? "unknown"})`
            : "already has this style (no Jomashop SKU assigned yet)";
        storage.updateSyncJob(job.id, {
          status: "failed",
          finishedAt: Date.now(),
          summary: `${hit.state === "live" ? "already_live" : "already_in_portal"}: refused duplicate push`,
        });
        storage.appendLog({
          jobId: job.id,
          level: "warn",
          message: `Refused push for ${mapped.vendor_sku}: Vendor Portal ${liveLabel}`,
          detailsJson: JSON.stringify({
            vendorSku: mapped.vendor_sku,
            portalVendorSku: hit.vendorSku,
            jomashopSku: hit.jomashopSku,
            matchedOn: hit.matchedOn,
          }),
          createdAt: Date.now(),
        });
        return res.status(409).json({
          ok: false,
          blocked: hit.state === "live" ? "already_live" : "already_in_portal",
          error:
            `Refusing to push ${mapped.vendor_sku}: the Vendor Portal ${liveLabel}, matched on ` +
            `${hit.matchedOn ?? "SKU"}. Pushing again would duplicate it. Use the Inventory page to ` +
            `update it instead, or re-send with allowDuplicate:true if this really is a new product.`,
          vendorSku: mapped.vendor_sku,
          portal: hit,
        });
      }
    }

    // ---- Hard image guard (applies to EVERY push path) ----
    // Never create/push an image-less product on Jomashop — it is unsellable
    // and drives high returns. If, after hydrating images from Shopify, the
    // outbound payload still has no image, refuse the push (and report it in
    // dry-run). Callers must add an image first.
    const outboundImages = Array.isArray((payload as any)?.images)
      ? (payload as any).images.filter((x: any) => typeof x === "string" && x.trim() !== "")
      : [];
    if (outboundImages.length === 0) {
      storage.updateSyncJob(job.id, {
        status: "failed",
        finishedAt: Date.now(),
        summary: "no_image: refused to push image-less product",
      });
      storage.appendLog({
        jobId: job.id,
        level: "warn",
        message: `Refused push for ${mapped.vendor_sku}: no image (image-less products are never pushed to Jomashop)`,
        detailsJson: JSON.stringify({ vendorSku: mapped.vendor_sku, imagesFetched, imagesFetchError }),
        createdAt: Date.now(),
      });
      return res.status(422).json({
        ok: false,
        blocked: "no_image",
        error: `Refusing to push ${mapped.vendor_sku}: no image. Image-less products are not pushed to Jomashop until an image is added.`,
        vendorSku: mapped.vendor_sku,
        imagesFetched,
        imagesFetchError,
      });
    }

    // Dry-run / validate-only: all preflight checks have passed and the
    // payload is fully built. Return the would-be payload + envelope without
    // calling the Jomashop API so the operator can preview a clean push.
    if (dryRun) {
      storage.updateSyncJob(job.id, {
        status: "success",
        finishedAt: Date.now(),
        successItems: 1,
        summary: `Dry-run validate-only OK for ${mapped.vendor_sku} (${mapped.category})`,
      });
      storage.appendLog({
        jobId: job.id,
        level: "info",
        message: `Dry-run validate-only passed for ${mapped.vendor_sku} (${mapped.category}) — no data sent to Jomashop`,
        detailsJson: JSON.stringify({ schemaSource: liveSchemaSource, vendorSku: payload.vendor_sku }),
        createdAt: Date.now(),
      });
      return res.json({
        ok: true,
        dryRun: true,
        validation: {
          passed: true,
          missingRequired,
          missingTopLevel,
          invalidEnums: pushDebug.invalidEnums,
          unverifiedRequiredOptions: pushDebug.unverifiedRequiredOptions || [],
          omittedOptionalFields: pushDebug.omittedOptionalFields,
        },
        payloadPreview: payload,
        envelopePreview: buildI1ProductEnvelope(payload, variant),
        brandResolution: manufacturerResolution,
        categoryResolution,
        warnings: mapped.warnings,
        mapped,
        pushDebug,
        schemaSource: liveSchemaSource,
      });
    }

    storage.appendLog({
      jobId: job.id,
      level: "info",
      message: `POST /i1/products/ for ${mapped.vendor_sku} (${mapped.category})`,
      detailsJson: JSON.stringify({
        schemaSource: liveSchemaSource,
        vendorSku: payload.vendor_sku,
        manufacturerId: payload.manufacturer_id,
        categoryId: payload.category_id,
      }),
      createdAt: Date.now(),
    });

    // Try the new /i1/products/ envelope first (portal-style payload with
    // product.manufacturer_id + product.category_id + stock block). Fall
    // back to the legacy /v1/products flat payload only when /i1 returns
    // 404 (endpoint not deployed) so behaviour on existing tenants is
    // unchanged.
    const envelope = buildI1ProductEnvelope(payload, variant);
    let productResp = await jomashopRequest({
      method: "POST",
      path: "/i1/products/",
      body: envelope,
    });
    let pushPath = "/i1/products/";
    if (!productResp.ok && productResp.status === 404) {
      storage.appendLog({
        jobId: job.id,
        level: "warn",
        message: `/i1/products/ returned 404 — falling back to /v1/products`,
        detailsJson: null,
        createdAt: Date.now(),
      });
      productResp = await jomashopRequest({
        method: "POST",
        path: "/v1/products",
        body: payload,
      });
      pushPath = "/v1/products";
    }

    if (!productResp.ok) {
      const errBody = productResp.errorData as
        | { error?: string; errors?: string[]; invalid_params?: string[] }
        | undefined;

      // "Sku has already been taken" (and equivalents) means the product is
      // ALREADY live on Jomashop from a previous push — not a failure. Treat
      // it as a successful/already-pushed state so re-runs don't mark live
      // products as "rejected" and the counts stay honest.
      const alreadyErr = [
        errBody?.error,
        ...(errBody?.errors ?? []),
        ...(errBody?.invalid_params ?? []),
      ]
        .filter(Boolean)
        .map((s) => String(s).toLowerCase())
        .join(" ");
      const skuAlreadyExists =
        /already been taken|has already been taken|already exists|duplicate/.test(alreadyErr) &&
        /sku/.test(alreadyErr);
      if (skuAlreadyExists && mapped.source.shopify_product_id) {
        const shopDomainForExisting =
          getActiveShopifyConnection()?.shopDomain ??
          storage.listStores().find((s) => s.oauthStatus === "connected")?.shopDomain ??
          "unknown";
        const variantIdExisting =
          (variant && body.product.variants?.find((v) => v.sku === variant.vendor_sku)?.id) ??
          mapped.source.shopify_variant_ids[0];
        try {
          storage.upsertPushStatus({
            shopDomain: shopDomainForExisting,
            shopifyProductId: String(mapped.source.shopify_product_id),
            shopifyVariantId: String(variantIdExisting ?? mapped.source.shopify_variant_ids[0] ?? ""),
            shopifySku: String(variant?.vendor_sku ?? mapped.vendor_sku),
            jomashopSku: String(payload.vendor_sku ?? mapped.vendor_sku),
            state: "pushed",
            lastStatus: productResp.status,
            lastError: null,
            lastPayloadJson: JSON.stringify({
              category: mapped.category,
              outbound_category: payload.category ?? null,
              outbound_brand: payload.brand ?? null,
              price: mapped.jomashop_price,
              msrp: mapped.msrp,
              variants: mapped.variants,
            }),
            lastInvalidParams: null,
            lastRejectedCategory: null,
            lastRejectedBrand: null,
            lastPushedAt: Date.now(),
            updatedAt: Date.now(),
          });
          markSkuCarried(String(variant?.vendor_sku ?? mapped.vendor_sku), "already-exists");
        } catch {
          // non-fatal
        }
        storage.updateSyncJob(job.id, {
          status: "success",
          finishedAt: Date.now(),
          successItems: 1,
          summary: `Already on Jomashop (SKU exists) via ${pushPath}`,
        });
        // Optionally still push inventory for the existing SKU.
        let inventoryResultExisting: unknown = null;
        if (body.pushInventory) {
          try {
            const outPrice = typeof payload.price === "number" ? payload.price : Number(payload.price);
            const outMsrp = typeof payload.msrp === "number" ? payload.msrp : Number(payload.msrp);
            inventoryResultExisting = await pushInventoryUpdate({
              shopifySku: String(variant?.vendor_sku ?? mapped.vendor_sku),
              quantity: variant?.quantity ?? null,
              topic: "push-existing",
              shopDomain: shopDomainForExisting,
              outboundPrice: Number.isFinite(outPrice) && outPrice > 0 ? outPrice : null,
              outboundMsrp: Number.isFinite(outMsrp) && outMsrp > 0 ? outMsrp : null,
            });
          } catch {
            /* non-fatal */
          }
        }
        return res.json({
          ok: true,
          alreadyExists: true,
          note: "Product already exists on Jomashop (SKU taken) — marked as pushed.",
          stage: "product_post",
          status: productResp.status,
          inventory: inventoryResultExisting,
          sku: String(variant?.vendor_sku ?? mapped.vendor_sku),
        });
      }

      storage.updateSyncJob(job.id, {
        status: "failed",
        finishedAt: Date.now(),
        errorItems: 1,
        summary: `POST ${pushPath} failed (${productResp.status})`,
      });
      storage.appendLog({
        jobId: job.id,
        level: "error",
        message: `Jomashop product push failed (${productResp.status}) via ${pushPath}`,
        detailsJson: JSON.stringify({ error: productResp.error, errorData: errBody, payload, pushPath }),
        createdAt: Date.now(),
      });
      // Record rejected state so the Products UI can show "Rejected — needs
      // fix" and the user only sees this row on the "Rejected/Needs fix"
      // filter until the next retry succeeds.
      if (mapped.source.shopify_product_id) {
        const errStr = [
          errBody?.error,
          ...(errBody?.errors ?? []),
          ...(errBody?.invalid_params ?? []).map((p) => `invalid_param: ${p}`),
        ]
          .filter(Boolean)
          .join("; ");
        const shopDomainForPush =
          getActiveShopifyConnection()?.shopDomain ??
          storage.listStores().find((s) => s.oauthStatus === "connected")?.shopDomain ??
          "unknown";
        try {
          storage.upsertPushStatus({
            shopDomain: shopDomainForPush,
            shopifyProductId: String(mapped.source.shopify_product_id),
            shopifyVariantId: variant
              ? String(body.product.variants?.find((v) => v.sku === variant.vendor_sku)?.id ?? mapped.source.shopify_variant_ids[0] ?? "")
              : null,
            shopifySku: String(variant?.vendor_sku ?? mapped.vendor_sku),
            jomashopSku: String(payload.vendor_sku ?? mapped.vendor_sku),
            state: "rejected",
            lastStatus: productResp.status,
            lastError: errStr || productResp.error || `HTTP ${productResp.status}`,
            lastPayloadJson: JSON.stringify({
              category: mapped.category,
              outbound_category: payload.category ?? null,
              outbound_brand: payload.brand ?? null,
              price: mapped.jomashop_price,
              msrp: mapped.msrp,
              variants: mapped.variants,
            }),
            // Persist rejection context so the UI can render
            // "Jomashop rejected category=Footwear, brand=Tods" and the
            // readiness check can detect when the next attempt actually
            // changes the offending field.
            lastInvalidParams: errBody?.invalid_params && errBody.invalid_params.length > 0
              ? JSON.stringify(errBody.invalid_params)
              : null,
            lastRejectedCategory: payload.category ? String(payload.category) : null,
            lastRejectedBrand: payload.brand ? String(payload.brand) : null,
            lastPushedAt: Date.now(),
            updatedAt: Date.now(),
          });
        } catch {
          // non-fatal
        }
      }
      return res.status(502).json({
        ok: false,
        stage: "product_post",
        error: errBody?.error || productResp.error,
        errors: errBody?.errors,
        invalidParams: errBody?.invalid_params,
        status: productResp.status,
        payloadSent: payload,
        payloadPreview: payload,
        envelopePreview: envelope,
        pushPath,
        brandResolution: manufacturerResolution,
        categoryResolution,
        mapped,
        pushDebug,
        schemaSource: liveSchemaSource,
      });
    }

    // Persist the SKU mapping so subsequent operations can find it.
    if (mapped.source.shopify_product_id) {
      const variantId =
        (variant && body.product.variants?.find((v) => v.sku === variant.vendor_sku)?.id) ??
        mapped.source.shopify_variant_ids[0];
      storage.upsertSkuMapping({
        shopifyVariantId: String(variantId ?? variant?.vendor_sku ?? mapped.vendor_sku),
        shopifyProductId: String(mapped.source.shopify_product_id),
        shopifySku: String(variant?.vendor_sku ?? mapped.vendor_sku),
        jomashopSku: String(payload.vendor_sku),
        jomashopProductId: null,
        categoryKey: mapped.category.toLowerCase(),
        status: "active",
        lastError: null,
        updatedAt: Date.now(),
      });
      // Track pushed state so the Products UI can hide this row from the
      // "Not pushed" filter, label its button "Update on Jomashop", and so
      // the inventory webhook can target this SKU on future updates.
      const shopDomainForPush =
        getActiveShopifyConnection()?.shopDomain ??
        storage.listStores().find((s) => s.oauthStatus === "connected")?.shopDomain ??
        "unknown";
      try {
        storage.upsertPushStatus({
          shopDomain: shopDomainForPush,
          shopifyProductId: String(mapped.source.shopify_product_id),
          shopifyVariantId: String(variantId ?? mapped.source.shopify_variant_ids[0] ?? ""),
          shopifySku: String(variant?.vendor_sku ?? mapped.vendor_sku),
          jomashopSku: String(payload.vendor_sku),
          state: "pushed",
          lastStatus: productResp.status,
          lastError: null,
          lastPayloadJson: JSON.stringify({
            category: mapped.category,
            outbound_category: payload.category ?? null,
            outbound_brand: payload.brand ?? null,
            price: mapped.jomashop_price,
            msrp: mapped.msrp,
            variants: mapped.variants,
          }),
          // Clear stale rejection markers on successful push so the row
          // does not flicker back into "Rejected / Needs fix".
          lastInvalidParams: null,
          lastRejectedCategory: null,
          lastRejectedBrand: null,
          lastPushedAt: Date.now(),
          updatedAt: Date.now(),
        });
        markSkuCarried(String(variant?.vendor_sku ?? mapped.vendor_sku), "product-create");
        if (payload.vendor_sku) markSkuCarried(String(payload.vendor_sku), "product-create");
      } catch {
        // non-fatal
      }
    }

    // Optionally push inventory for this SKU.
    let inventoryResp: { ok: boolean; status: number; data?: unknown; error?: string } | null = null;
    if (body.pushInventory !== false && variant) {
      const invBody = {
        price: variant.jomashop_price ?? mapped.jomashop_price,
        status: variant.status,
        quantity: variant.quantity,
      };
      inventoryResp = await jomashopRequest({
        method: "PUT",
        path: `/v1/inventory/${encodeURIComponent(variant.vendor_sku)}`,
        body: invBody,
      });
      storage.appendLog({
        jobId: job.id,
        level: inventoryResp.ok ? "info" : "warn",
        message: inventoryResp.ok
          ? `PUT /v1/inventory/${variant.vendor_sku} ok`
          : `PUT /v1/inventory/${variant.vendor_sku} failed (${inventoryResp.status})`,
        detailsJson: JSON.stringify({ body: invBody, error: inventoryResp.error }),
        createdAt: Date.now(),
      });
    }

    storage.updateSyncJob(job.id, {
      status: "success",
      finishedAt: Date.now(),
      successItems: 1,
      summary: inventoryResp
        ? `Product POST ok; inventory PUT ${inventoryResp.ok ? "ok" : "failed"}`
        : "Product POST ok",
    });

    return res.json({
      ok: true,
      jobId: job.id,
      schemaSource: liveSchemaSource,
      mapped,
      payloadPreview: payload,
      envelopePreview: envelope,
      pushPath,
      brandResolution: manufacturerResolution,
      categoryResolution,
      pushDebug,
      product: { status: productResp.status, data: productResp.data },
      inventory: inventoryResp
        ? { status: inventoryResp.status, ok: inventoryResp.ok, data: inventoryResp.data, error: inventoryResp.error }
        : null,
      warnings: mapped.warnings,
    });
  };

  app.post("/api/jomashop/push-product", (req, res) => handlePushProduct(req, res));
  setPushProductInvoker(async (body) => {
    let status = 200;
    let json: any = null;
    const fakeRes = {
      status(code: number) {
        status = code;
        return fakeRes;
      },
      json(payload: any) {
        json = payload;
        return fakeRes;
      },
    };
    await handlePushProduct({ body }, fakeRes);
    return { status, json };
  });

  // ---------- Bulk repair workflow (XLSX export/import/apply/push) ----------
  registerBulkRepairRoutes(app);

  // ---------- Category mapping workflow (Shopify code → Jomashop category) ----------
  registerCategoryMappingRoutes(app);

  // ---------- Brand mapping workflow (Shopify brand → exact Jomashop brand) ----------
  registerBrandMappingRoutes(app);

  // ---------- Enum mapping workflow (source value → exact Jomashop option) ----------
  registerEnumMappingRoutes(app);

  // ---------- Mapping memory + auto-fill suggestions + write-back preview ----------
  registerMappingMemoryRoutes(app);

  // ---------- Vendor Portal reconciliation (import/export based) ----------
  registerPortalRoutes(app);

  // Debug + dashboard: walks the cached product preview and aggregates every
  // required enum field that is currently unresolved (no live option list AND
  // no verified operator-supplied mapping). For each unresolved (category,
  // field) pair it ALSO attempts to load the live Jomashop accepted option
  // list via /i1/categories/:id/properties so the operator/UI can pick an
  // exact accepted value when creating the verified override. Used by the
  // Products page "Fix mapping" panel and by the audit dashboard.
  app.get("/api/jomashop/required-enum-audit", async (_req, res) => {
    const stores = storage.listStores();
    const connected = stores.find((s) => s.oauthStatus === "connected");
    const shopDomain = connected?.shopDomain ?? null;
    const cache = shopDomain ? storage.getProductCache(shopDomain) : null;
    if (!cache) {
      return res.json({
        ok: true,
        shopDomain,
        totalProducts: 0,
        unresolvedFields: [],
        resolvedFields: [],
        note:
          "No cached product preview. Open the Products page (or POST /api/products/refresh) to populate the cache.",
      });
    }
    let payload: any = null;
    try {
      payload = JSON.parse(cache.payloadJson);
    } catch {
      return res.json({
        ok: false,
        error: "Cached payload is not valid JSON. Refresh from Shopify to rebuild.",
      });
    }
    const allMapped: any[] = Array.isArray(payload?.mapped) ? payload.mapped : [];
    type Entry = {
      jomashop_category: string;
      jomashop_field: string;
      source_value: string;
      normalized_source_value: string;
      product_count: number;
      sample_skus: string[];
      sample_titles: string[];
      current_override: string | null;
      current_override_source: "operator" | "built-in" | null;
      current_override_verified: boolean;
      accepted_options: string[] | null;
      accepted_options_source: "live" | "fallback" | "unknown";
      resolved: boolean;
      remediation: string;
    };
    const byKey = new Map<string, Entry>();
    for (const m of allMapped) {
      const cat = String(m.category || "").trim();
      const unverified = Array.isArray(m.unverified_required_options)
        ? m.unverified_required_options
        : [];
      for (const u of unverified) {
        const field = String((u as any)?.field || "").trim();
        const sourceValue =
          (u as any)?.value !== undefined && (u as any)?.value !== null
            ? String((u as any).value)
            : String(m.raw_category || "");
        if (!cat || !field) continue;
        const normValue = normalizeEnumSourceValue(sourceValue);
        const key = `${cat.toLowerCase()}|${field.toLowerCase()}|${normValue}`;
        const existing = byKey.get(key);
        if (existing) {
          existing.product_count += 1;
          if (existing.sample_skus.length < 5 && m.vendor_sku) {
            existing.sample_skus.push(String(m.vendor_sku));
          }
          if (existing.sample_titles.length < 5 && m.name) {
            existing.sample_titles.push(String(m.name));
          }
        } else {
          const override = lookupEnumOverride(cat, field, sourceValue);
          byKey.set(key, {
            jomashop_category: cat,
            jomashop_field: field,
            source_value: sourceValue || "(empty)",
            normalized_source_value: normValue,
            product_count: 1,
            sample_skus: m.vendor_sku ? [String(m.vendor_sku)] : [],
            sample_titles: m.name ? [String(m.name)] : [],
            current_override: override?.jomashopOption ?? null,
            current_override_source: override?.source ?? null,
            current_override_verified: override?.verified ?? false,
            accepted_options: null,
            accepted_options_source: "unknown",
            resolved: Boolean(override),
            remediation: "",
          });
        }
      }
    }

    // Decorate every unique (category, field) with the live accepted options
    // list when available — folded into each entry. We cache the result per
    // category so we don't refetch /i1 for every grouped source value.
    type FieldAccepted = {
      options: string[];
      source: "live" | "fallback" | "unknown";
      v1Error?: string;
    };
    const acceptedByCatField = new Map<string, FieldAccepted>();
    async function loadAccepted(category: string): Promise<Map<string, FieldAccepted>> {
      const out = new Map<string, FieldAccepted>();
      const fallback = (FALLBACK_CATEGORY_SCHEMAS as any)[category] || [];
      for (const f of fallback) {
        if (f?.type === "enum" && Array.isArray(f.options) && f.options.length > 0) {
          const verified = f.options_unverified !== true;
          out.set(normalizeEnumFieldKey(f.field), {
            options: [...f.options],
            source: verified ? "fallback" : "unknown",
          });
        }
      }
      if (jomashopConfigured()) {
        // Primary verified source: GET /v1/categories/:name (data.values).
        const v1 = await getV1CategoryDescriptors(category).catch(() => null);
        if (v1 && v1.ok && v1.descriptors.length > 0) {
          for (const p of v1.descriptors) {
            if (Array.isArray(p.options) && p.options.length > 0) {
              out.set(normalizeEnumFieldKey(p.field), {
                options: [...p.options],
                source: "live",
              });
            }
          }
        } else if (v1 && !v1.ok) {
          // Surface the v1 error on every enum field for this category so the
          // operator can see why the verified list isn't available.
          for (const [k, existing] of Array.from(out.entries())) {
            out.set(k, { ...existing, v1Error: v1.error });
          }
        }
        // Secondary: /i1 by category id — only fills fields v1 didn't cover.
        const catResolve = await resolveCategoryRecord(category).catch(() => null);
        const liveId =
          catResolve && (catResolve as any).ok && (catResolve as any).configured && (catResolve as any).exact
            ? (catResolve as any).exact.id
            : null;
        if (liveId !== null) {
          const propsResp = await getCategoryPropertiesI1(liveId).catch(() => null);
          if (propsResp && (propsResp as any).ok && (propsResp as any).data) {
            const liveSchema = normalizeI1CategorySchema((propsResp as any).data);
            for (const p of liveSchema) {
              if (Array.isArray(p.options) && p.options.length > 0) {
                const key = normalizeEnumFieldKey(p.field);
                const existing = out.get(key);
                if (existing && existing.source === "live") continue;
                out.set(key, {
                  options: [...p.options],
                  source: "live",
                });
              }
            }
          }
        }
      }
      return out;
    }

    const seenCats = new Set<string>();
    for (const e of Array.from(byKey.values())) seenCats.add(e.jomashop_category);
    for (const c of Array.from(seenCats)) {
      try {
        const m = await loadAccepted(c);
        for (const [field, accepted] of Array.from(m.entries())) {
          acceptedByCatField.set(`${c.toLowerCase()}|${field}`, accepted);
        }
      } catch {
        // ignore — entries fall back to unknown
      }
    }

    for (const e of Array.from(byKey.values())) {
      const k = `${e.jomashop_category.toLowerCase()}|${normalizeEnumFieldKey(e.jomashop_field)}`;
      const accepted = acceptedByCatField.get(k);
      if (accepted) {
        e.accepted_options = accepted.options;
        e.accepted_options_source = accepted.source;
      }
      if (e.resolved) {
        e.remediation = `Resolved by ${e.current_override_source ?? "override"} → "${e.current_override}".`;
      } else if (e.accepted_options_source === "live") {
        e.remediation = `Add a verified mapping: POST /api/enum-mapping/overrides {jomashop_category: "${e.jomashop_category}", jomashop_field: "${e.jomashop_field}", source_value: "${e.source_value}", jomashop_option: "<pick one>", accepted_options: ${JSON.stringify(e.accepted_options)}}.`;
      } else {
        e.remediation = `Live accepted option list unavailable for ${e.jomashop_category}/${e.jomashop_field}. Add a verified mapping with operator_verified: true once you confirm the Jomashop-accepted target: POST /api/enum-mapping/overrides {jomashop_category: "${e.jomashop_category}", jomashop_field: "${e.jomashop_field}", source_value: "${e.source_value}", jomashop_option: "<exact Jomashop label>", operator_verified: true}.`;
      }
    }

    const entries = Array.from(byKey.values()).sort(
      (a, b) => b.product_count - a.product_count,
    );
    res.json({
      ok: true,
      shopDomain,
      totalProducts: allMapped.length,
      unresolvedFields: entries.filter((e) => !e.resolved),
      resolvedFields: entries.filter((e) => e.resolved),
      builtInSeedCount: Object.keys(BUILT_IN_ENUM_OVERRIDES).length,
      builtInSeeds: listBuiltInSeeds(),
    });
  });

  // ---------- Brand & category resolution audit (XLSX export / import / apply) ----------
  registerResolutionAuditRoutes(app);

  // ---------- Bulk Jomashop mapping XLSX workflow ----------
  // Aggregates every unresolved Jomashop required/recommended enum mapping
  // across the cached product preview into a single XLSX. Operator fills the
  // accepted Jomashop value (validated against the live v1 accepted-options
  // list on upload), then the apply step creates verified enum_overrides,
  // invalidates the product cache so the next preview rebuild picks up the
  // new mappings for ALL existing cached products in bulk, and optionally
  // writes the accepted value back to the Shopify product metafield.
  registerJomashopMappingExcelRoutes(app);

  // ---------- Per-product Jomashop field XLSX workflow ----------
  // Complementary to the grouped enum-override workflow above. Exports a
  // workbook with one row per product (or variant) and one sheet per
  // Jomashop category; operator fills the live-schema fields and uploads.
  // Valid values are written to Shopify metafields (jomashop.<key>) and the
  // cached preview is invalidated.
  registerJomashopProductFieldExcelRoutes(app);
  registerInlineFieldRepairRoutes(app);

  // ---------- Shopify webhooks (public, HMAC-verified) ----------
  registerWebhookRoutes(app);

  // ---------- Webhook registration (operator-triggered) ----------
  //
  // POST /api/shopify/register-webhooks
  //   body: { confirm: true }
  //
  // Registers the inventory_levels/update and products/update webhooks
  // against the connected store using the live APP_URL. Existing
  // identical (topic, address) webhooks are detected and reported instead
  // of duplicated.
  app.post("/api/shopify/register-webhooks", async (req, res) => {
    if (!req.body?.confirm) {
      return res.status(400).json({
        ok: false,
        error:
          "Missing confirmation. Set `confirm: true` to acknowledge this will register Shopify webhooks against the connected store.",
      });
    }
    const result = await registerShopifyWebhooks({ appUrl: appBaseUrl(req) });
    storage.appendLog({
      level: result.ok ? "info" : "warn",
      message: `Shopify webhook registration: ${result.created.length} created, ${result.existing.length} existing, ${result.errors.length} error(s)`,
      detailsJson: JSON.stringify(result),
      createdAt: Date.now(),
    });
    res.json(result);
  });

  // Surfaced for the Setup page so the operator can copy URLs / Powershell
  // them into Shopify Partners if they prefer manual setup.
  app.get("/api/shopify/webhook-urls", (req, res) => {
    const base = appBaseUrl(req).replace(/\/$/, "");
    res.json({
      hmacEnvVar: "SHOPIFY_CLIENT_SECRET",
      hmacHeader: "X-Shopify-Hmac-Sha256",
      topics: [
        { topic: "inventory_levels/update", url: `${base}/webhooks/shopify/inventory-levels-update` },
        { topic: "products/update", url: `${base}/webhooks/shopify/products-update` },
        { topic: "products/create", url: `${base}/webhooks/shopify/products-create` },
      ],
    });
  });

  // ---------- DB-backed read endpoints used by the UI ----------
  app.get("/api/sku-mappings", (_req, res) => res.json(storage.listSkuMappings()));
  app.get("/api/category-mappings", (_req, res) => res.json(storage.listCategoryMappings()));
  app.get("/api/sync-jobs", (_req, res) => res.json(storage.listSyncJobs()));
  app.get("/api/logs", (_req, res) => res.json(storage.listLogs()));
  app.get("/api/imported-orders", (_req, res) => res.json(storage.listImportedOrders()));
  app.get("/api/stores", (_req, res) => res.json(storage.listStores()));
  app.get("/api/push-statuses", (_req, res) => res.json(storage.listPushStatuses()));
  app.get("/api/webhook-events", (_req, res) => res.json(storage.listWebhookEvents()));

  // ---------- Automation / auto-sync (default disabled + dry-run) ----------
  registerAutoSyncRoutes(app);
  startAutoSyncScheduler();

  app.get("/api/jomashop/sync-metrics", (_req, res) => {
    res.json({
      ok: true,
      metrics: getSyncMetrics(),
      carried: carriedSetState(),
    });
  });
  app.post("/api/jomashop/carried-skus/refresh", async (_req, res) => {
    const result = await refreshCarriedSkus({ force: true });
    res.status(result.ok ? 200 : 502).json({ ...result, carried: carriedSetState() });
  });
  registerAutoCreateRoutes(app);
  startCarriedSkuRefresh();
  startAutoCreateScheduler();

  // Best-effort: keep Shopify webhook subscriptions current (including
  // products/create) without requiring a dashboard click after deploy.
  const bootAppUrl = (process.env.APP_URL || process.env.SHOPIFY_APP_URL || "").replace(/\/$/, "");
  if (bootAppUrl.startsWith("https://")) {
    void registerShopifyWebhooks({ appUrl: bootAppUrl })
      .then((result) => {
        storage.appendLog({
          level: result.ok ? "info" : "warn",
          message: `Boot webhook registration: ${result.created.length} created, ${result.existing.length} existing, ${result.errors.length} error(s)`,
          detailsJson: JSON.stringify(result),
          createdAt: Date.now(),
        });
      })
      .catch((err) => {
        storage.appendLog({
          level: "warn",
          message: `Boot webhook registration failed: ${(err as Error).message}`,
          detailsJson: null,
          createdAt: Date.now(),
        });
      });
  }

  return httpServer;
}
