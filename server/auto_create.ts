// Automatic Jomashop listing creation.
//
// When a LuxeSupply Shopify product is active, in stock, and has images,
// create it on Jomashop using the existing push-product mapping and guards.
// Mapping failures are recorded (never guessed). Rate limiting lives in
// jomashopRequest, so creates share the same budget as inventory writes.

import type { Express } from "express";
import { storage } from "./storage";
import { jomashopConfigured } from "./jomashop";
import {
  fetchShopifyProductById,
  getActiveShopifyConnection,
  streamShopifyProducts,
} from "./shopify";
import type { ShopifyProduct } from "./mapping";
import { markSkuCarried } from "./carried_skus";
import {
  recordAutoCreateCreated,
  recordAutoCreateError,
  recordAutoCreateSkip,
} from "./sync_metrics";
import { buildPortalLiveLookup, portalCandidatesForProduct, portalLiveStateFor } from "./portal_reconcile";

export type AutoCreateConfig = {
  enabled: boolean;
  sweepHours: number;
  denyTags: string[];
  allowTags: string[];
  denyVendors: string[];
  allowVendors: string[];
};

export type AutoCreateSkip = {
  productId: string;
  sku: string | null;
  title: string | null;
  brand: string | null;
  reason: string;
};

export type AutoCreateRunResult = {
  ok: boolean;
  dryRun: boolean;
  startedAt: number;
  finishedAt: number;
  counts: {
    scanned: number;
    eligible: number;
    created: number;
    skipped: number;
    errors: number;
    alreadyListed: number;
  };
  skipReasons: Record<string, number>;
  samples: {
    wouldCreate: AutoCreateSkip[];
    skipped: AutoCreateSkip[];
  };
  errors: string[];
  note: string;
};

export type PushProductInvoker = (body: {
  product: ShopifyProduct;
  variantSku?: string;
  confirm: true;
  pushInventory?: boolean;
  dryRun?: boolean;
  overrides?: Record<string, unknown>;
}) => Promise<{ status: number; json: any }>;

let pushInvoker: PushProductInvoker | null = null;

export function setPushProductInvoker(fn: PushProductInvoker): void {
  pushInvoker = fn;
}

function envBool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === null || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(v).trim().toLowerCase());
}

function csvList(v: string | undefined, fallback: string[] = []): string[] {
  if (v === undefined || v === null || String(v).trim() === "") return fallback;
  return String(v)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normToken(s: string): string {
  return s.trim().toLowerCase();
}

/** Compare vendor/brand strings ignoring case, spacing, and punctuation so
 *  "Tod's" matches a deny-list entry of "Tods". */
function vendorKey(s: string): string {
  return normToken(s).replace(/[^a-z0-9]+/g, "");
}

export function vendorIsDenied(vendor: string | null | undefined, denyVendors: string[]): boolean {
  const raw = normToken(String(vendor ?? ""));
  const key = vendorKey(String(vendor ?? ""));
  if (!raw && !key) return false;
  return denyVendors.some((entry) => {
    const denied = normToken(entry);
    if (!denied) return false;
    return denied === raw || vendorKey(denied) === key;
  });
}

export function getAutoCreateConfig(): AutoCreateConfig {
  return {
    // Default ON after deploy. Set AUTO_CREATE_ENABLED=false to disable.
    enabled: envBool(process.env.AUTO_CREATE_ENABLED, true),
    sweepHours: Math.min(Math.max(Number(process.env.AUTO_CREATE_SWEEP_HOURS) || 3, 1), 24),
    denyTags: csvList(process.env.AUTO_CREATE_DENY_TAGS, ["no-jomashop"]).map(normToken),
    allowTags: csvList(process.env.AUTO_CREATE_ALLOW_TAGS).map(normToken),
    denyVendors: csvList(process.env.AUTO_CREATE_DENY_VENDORS).map(normToken),
    allowVendors: csvList(process.env.AUTO_CREATE_ALLOW_VENDORS).map(normToken),
  };
}

function productTags(product: ShopifyProduct | Record<string, unknown> | null | undefined): string[] {
  const raw = (product as any)?.tags;
  if (Array.isArray(raw)) return raw.map((t) => String(t));
  if (typeof raw === "string") return raw.split(",").map((t) => t.trim()).filter(Boolean);
  return [];
}

function productImages(product: ShopifyProduct | Record<string, unknown> | null | undefined): string[] {
  const images = (product as any)?.images;
  if (!Array.isArray(images)) return [];
  return images
    .map((img: any) => (typeof img === "string" ? img : typeof img?.src === "string" ? img.src : ""))
    .filter((s: string) => s.trim() !== "");
}

function variantQty(v: any): number {
  if (typeof v?.inventory_quantity === "number") return v.inventory_quantity;
  if (typeof v?.quantity === "number") return v.quantity;
  return 0;
}

function productStatus(product: ShopifyProduct | Record<string, unknown> | null | undefined): string {
  return String((product as any)?.status ?? "").trim().toUpperCase();
}

function productIdOf(product: ShopifyProduct | Record<string, unknown> | null | undefined): string {
  const raw = (product as any)?.id;
  const m = String(raw ?? "").match(/(\d+)$/);
  return m ? m[1] : String(raw ?? "");
}

export function evaluateAutoCreateEligibility(
  product: ShopifyProduct | Record<string, unknown>,
  cfg: AutoCreateConfig = getAutoCreateConfig(),
): { ok: true } | { ok: false; reason: string } {
  if (!cfg.enabled) return { ok: false, reason: "auto-create disabled" };
  const status = productStatus(product);
  if (status && status !== "ACTIVE") return { ok: false, reason: `shopify status is ${status.toLowerCase()}` };
  if (!status) {
    // REST webhooks always include status. If a compact/partial payload omits
    // it, refuse rather than creating a draft listing.
    return { ok: false, reason: "shopify status unknown" };
  }
  const images = productImages(product);
  if (images.length === 0) return { ok: false, reason: "no images" };
  const variants = Array.isArray((product as any)?.variants) ? (product as any).variants : [];
  const inStock = variants.some((v: any) => variantQty(v) > 0);
  if (!inStock) return { ok: false, reason: "no stock" };
  const tags = productTags(product).map(normToken);
  if (cfg.denyTags.some((t) => tags.includes(t))) {
    return { ok: false, reason: `denied by tag (${cfg.denyTags.filter((t) => tags.includes(t)).join(", ")})` };
  }
  if (cfg.allowTags.length > 0 && !cfg.allowTags.some((t) => tags.includes(t))) {
    return { ok: false, reason: "missing required allow-list tag" };
  }
  const vendor = String((product as any)?.vendor ?? (product as any)?.brand ?? "");
  if (vendorIsDenied(vendor, cfg.denyVendors)) {
    return { ok: false, reason: `denied by vendor/brand (${normToken(vendor)})` };
  }
  if (cfg.allowVendors.length > 0 && !vendorIsDenied(vendor, cfg.allowVendors)) {
    return { ok: false, reason: "vendor/brand not on allow list" };
  }
  return { ok: true };
}

function recordAttempt(opts: {
  shopDomain: string | null;
  product: ShopifyProduct | Record<string, unknown>;
  sku: string | null;
  status: string;
  reason: string | null;
  details?: unknown;
}): void {
  storage.upsertAutoCreateAttempt({
    shopDomain: opts.shopDomain,
    shopifyProductId: productIdOf(opts.product) || "unknown",
    shopifySku: opts.sku ?? "",
    title: String((opts.product as any)?.title ?? (opts.product as any)?.name ?? "") || null,
    brand: String((opts.product as any)?.vendor ?? (opts.product as any)?.brand ?? "") || null,
    status: opts.status,
    reason: opts.reason,
    detailsJson: opts.details ? JSON.stringify(opts.details) : null,
    updatedAt: Date.now(),
  });
}

function alreadyListed(product: ShopifyProduct, sku: string): string | null {
  const conn = getActiveShopifyConnection();
  const shopDomain = conn?.shopDomain;
  const push =
    (shopDomain && storage.getPushStatusBySku(shopDomain, sku)) ||
    storage.listPushStatuses().find((r) => r.shopifySku === sku);
  if (push?.state === "pushed") return "already pushed";
  try {
    const lookup = buildPortalLiveLookup();
    const hit = portalLiveStateFor(lookup, portalCandidatesForProduct({
      vendor_sku: sku,
      sku,
      manufacturer_number: null,
      jomashop_sku: null,
      variants: product.variants?.map((v) => ({ vendor_sku: v.sku })) ?? [],
    } as any));
    if (hit.state === "live" || hit.state === "in_portal") return `already ${hit.state} in vendor portal`;
  } catch {
    // Portal lookup is best-effort; push-product still applies the same guard.
  }
  return null;
}

async function createVariant(opts: {
  product: ShopifyProduct;
  sku: string;
  shopDomain: string | null;
  dryRun: boolean;
}): Promise<{ status: "created" | "skipped" | "error" | "already"; reason: string }> {
  const listed = alreadyListed(opts.product, opts.sku);
  if (listed) {
    recordAutoCreateSkip(listed);
    recordAttempt({
      shopDomain: opts.shopDomain,
      product: opts.product,
      sku: opts.sku,
      status: "skipped",
      reason: listed,
    });
    return { status: "already", reason: listed };
  }
  if (!pushInvoker) {
    recordAutoCreateError();
    return { status: "error", reason: "push invoker not registered" };
  }
  const result = await pushInvoker({
    product: opts.product,
    variantSku: opts.sku,
    confirm: true,
    pushInventory: true,
    dryRun: opts.dryRun,
  });
  const json = result.json ?? {};
  if (json?.ok && (json.alreadyExists || result.status === 200)) {
    if (!opts.dryRun) {
      markSkuCarried(opts.sku, json.alreadyExists ? "already-exists" : "auto-create");
      recordAutoCreateCreated();
    }
    recordAttempt({
      shopDomain: opts.shopDomain,
      product: opts.product,
      sku: opts.sku,
      status: opts.dryRun ? "would_create" : json.alreadyExists ? "already" : "created",
      reason: opts.dryRun ? "dry-run: mapping resolved" : json.alreadyExists ? "already exists" : "created",
    });
    return {
      status: json.alreadyExists ? "already" : "created",
      reason: opts.dryRun ? "dry-run: mapping resolved" : "created",
    };
  }
  const reason =
    json?.error ||
    json?.blocked ||
    (Array.isArray(json?.missingRequired) && json.missingRequired.length
      ? `mapping unresolved: ${json.missingRequired.join(", ")}`
      : null) ||
    `push failed (${result.status})`;
  const mappingMiss =
    result.status === 422 ||
    json?.stage === "resolve" ||
    json?.blocked === "no_image" ||
    json?.blocked === "already_live" ||
    json?.blocked === "already_in_portal";
  if (mappingMiss) {
    recordAutoCreateSkip(String(json?.blocked || json?.stage || "mapping"));
    recordAttempt({
      shopDomain: opts.shopDomain,
      product: opts.product,
      sku: opts.sku,
      status: "skipped",
      reason: String(reason),
      details: { status: result.status, stage: json?.stage, blocked: json?.blocked },
    });
    storage.appendLog({
      level: "warn",
      message: `Auto-create skipped ${opts.sku}: ${reason}`,
      detailsJson: JSON.stringify({ productId: opts.product.id, reason, stage: json?.stage }),
      createdAt: Date.now(),
    });
    return { status: "skipped", reason: String(reason) };
  }
  recordAutoCreateError();
  recordAttempt({
    shopDomain: opts.shopDomain,
    product: opts.product,
    sku: opts.sku,
    status: "error",
    reason: String(reason),
    details: { status: result.status },
  });
  storage.appendLog({
    level: "error",
    message: `Auto-create failed ${opts.sku}: ${reason}`,
    detailsJson: JSON.stringify({ productId: opts.product.id, status: result.status }),
    createdAt: Date.now(),
  });
  return { status: "error", reason: String(reason) };
}

export async function autoCreateProduct(
  product: ShopifyProduct,
  opts: { shopDomain: string | null; dryRun: boolean },
): Promise<{ created: number; skipped: number; errors: number; already: number; reasons: string[] }> {
  const cfg = getAutoCreateConfig();
  const eligibility = evaluateAutoCreateEligibility(product, cfg);
  const reasons: string[] = [];
  if (!eligibility.ok) {
    recordAutoCreateSkip(eligibility.reason);
    recordAttempt({
      shopDomain: opts.shopDomain,
      product,
      sku: product.variants?.[0]?.sku ?? null,
      status: "skipped",
      reason: eligibility.reason,
    });
    return { created: 0, skipped: 1, errors: 0, already: 0, reasons: [eligibility.reason] };
  }
  if (!jomashopConfigured() && !opts.dryRun) {
    recordAutoCreateSkip("jomashop-unconfigured");
    return { created: 0, skipped: 1, errors: 0, already: 0, reasons: ["jomashop-unconfigured"] };
  }
  let created = 0;
  let skipped = 0;
  let errors = 0;
  let already = 0;
  const variants = product.variants ?? [];
  for (const v of variants) {
    const sku = String(v.sku ?? "").trim();
    if (!sku) {
      skipped += 1;
      reasons.push("variant missing SKU");
      continue;
    }
    if (variantQty(v) <= 0) {
      skipped += 1;
      recordAutoCreateSkip("variant out of stock");
      reasons.push(`${sku}: variant out of stock`);
      continue;
    }
    const r = await createVariant({ product, sku, shopDomain: opts.shopDomain, dryRun: opts.dryRun });
    reasons.push(`${sku}: ${r.reason}`);
    if (r.status === "created") created += 1;
    else if (r.status === "already") already += 1;
    else if (r.status === "error") errors += 1;
    else skipped += 1;
  }
  return { created, skipped, errors, already, reasons };
}

const pendingCreates = new Map<string, NodeJS.Timeout>();
const CREATE_DEBOUNCE_MS = Math.max(500, Number(process.env.AUTO_CREATE_DEBOUNCE_MS) || 4000);

export function scheduleAutoCreateFromWebhook(opts: {
  productId: string;
  shopDomain: string | null;
  topic: string;
  webhookProduct?: unknown;
}): void {
  const cfg = getAutoCreateConfig();
  if (!cfg.enabled) return;
  const key = `${opts.shopDomain ?? ""}::${opts.productId}`;
  const prev = pendingCreates.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    pendingCreates.delete(key);
    void (async () => {
      const live = await fetchShopifyProductById(opts.productId);
      const product = live ?? (opts.webhookProduct as ShopifyProduct | undefined);
      if (!product) {
        recordAutoCreateSkip("product lookup failed");
        return;
      }
      await autoCreateProduct(product, { shopDomain: opts.shopDomain, dryRun: false });
    })().catch((err) => {
      recordAutoCreateError();
      storage.appendLog({
        level: "error",
        message: `Auto-create webhook handler crashed: ${(err as Error).message}`,
        detailsJson: JSON.stringify({ productId: opts.productId, topic: opts.topic }),
        createdAt: Date.now(),
      });
    });
  }, CREATE_DEBOUNCE_MS);
  timer.unref();
  pendingCreates.set(key, timer);
}

let sweepRunning = false;
let lastSweep: AutoCreateRunResult | null = null;
let sweepTimer: NodeJS.Timeout | null = null;

export function getLastAutoCreateSweep(): AutoCreateRunResult | null {
  return lastSweep;
}

export async function runAutoCreateSweep(opts: { dryRun: boolean; source: "manual" | "scheduler" | "webhook" }): Promise<AutoCreateRunResult> {
  const startedAt = Date.now();
  const empty: AutoCreateRunResult = {
    ok: false,
    dryRun: opts.dryRun,
    startedAt,
    finishedAt: Date.now(),
    counts: { scanned: 0, eligible: 0, created: 0, skipped: 0, errors: 0, alreadyListed: 0 },
    skipReasons: {},
    samples: { wouldCreate: [], skipped: [] },
    errors: [],
    note: "",
  };
  if (sweepRunning) {
    return { ...empty, errors: ["An auto-create sweep is already running."], note: "Skipped — previous run still in progress." };
  }
  // Re-read env on every sweep so AUTO_CREATE_DENY_VENDORS is applied to
  // both live runs and dry runs, even if the process started earlier.
  const cfg = getAutoCreateConfig();
  if (!cfg.enabled && !opts.dryRun) {
    return { ...empty, ok: true, note: "Auto-create is disabled (AUTO_CREATE_ENABLED=false)." };
  }
  const conn = getActiveShopifyConnection();
  if (!conn) {
    return { ...empty, errors: ["No connected Shopify store."], note: "Cannot sweep without Shopify." };
  }
  sweepRunning = true;
  const skipReasons: Record<string, number> = {};
  const bump = (reason: string) => {
    skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
  };
  const wouldCreate: AutoCreateSkip[] = [];
  const skippedSamples: AutoCreateSkip[] = [];
  const errors: string[] = [];
  let scanned = 0;
  let eligible = 0;
  let created = 0;
  let skipped = 0;
  let errorCount = 0;
  let alreadyListedCount = 0;
  const job = storage.createSyncJob({
    jobType: "auto_create_sweep",
    status: "running",
    startedAt,
    finishedAt: null,
    totalItems: 0,
    successItems: 0,
    errorItems: 0,
    summary: `${opts.dryRun ? "DRY-RUN" : "LIVE"} auto-create sweep (${opts.source})`,
  });
  try {
    await streamShopifyProducts(async (page) => {
      for (const product of page) {
        scanned += 1;
        // Dry-run and live sweeps share the same eligibility gate, including
        // AUTO_CREATE_DENY_VENDORS. `enabled: true` lets a dry run still
        // classify products when the live scheduler is off.
        const eligibility = evaluateAutoCreateEligibility(product, {
          ...getAutoCreateConfig(),
          enabled: true,
        });
        const title = product.title ?? null;
        const brand = product.vendor ?? null;
        const pid = productIdOf(product);
        if (!eligibility.ok) {
          skipped += 1;
          bump(eligibility.reason);
          if (skippedSamples.length < 40) {
            skippedSamples.push({ productId: pid, sku: product.variants?.[0]?.sku ?? null, title, brand, reason: eligibility.reason });
          }
          if (!opts.dryRun) {
            recordAttempt({
              shopDomain: conn.shopDomain,
              product,
              sku: product.variants?.[0]?.sku ?? null,
              status: "skipped",
              reason: eligibility.reason,
            });
          }
          continue;
        }
        const variants = (product.variants ?? []).filter((v) => String(v.sku ?? "").trim() && variantQty(v) > 0);
        let productWouldCreate = false;
        for (const v of variants) {
          const sku = String(v.sku).trim();
          const listed = alreadyListed(product, sku);
          if (listed) {
            alreadyListedCount += 1;
            skipped += 1;
            bump(listed);
            continue;
          }
          eligible += 1;
          productWouldCreate = true;
          if (opts.dryRun) {
            // Dry-run still asks push-product to validate mapping without writing.
            if (pushInvoker && jomashopConfigured()) {
              const result = await pushInvoker({
                product,
                variantSku: sku,
                confirm: true,
                pushInventory: false,
                dryRun: true,
              });
              if (result.json?.ok) {
                if (wouldCreate.length < 40) {
                  wouldCreate.push({ productId: pid, sku, title, brand, reason: "mapping resolved" });
                }
              } else {
                eligible -= 1;
                skipped += 1;
                const reason = String(result.json?.error || result.json?.blocked || "mapping unresolved");
                bump(reason.slice(0, 80));
                if (skippedSamples.length < 40) {
                  skippedSamples.push({ productId: pid, sku, title, brand, reason });
                }
              }
            } else if (wouldCreate.length < 40) {
              wouldCreate.push({ productId: pid, sku, title, brand, reason: "eligible (mapping not live-checked)" });
            }
            continue;
          }
          const r = await createVariant({ product, sku, shopDomain: conn.shopDomain, dryRun: false });
          if (r.status === "created") created += 1;
          else if (r.status === "already") alreadyListedCount += 1;
          else if (r.status === "error") {
            errorCount += 1;
            errors.push(`${sku}: ${r.reason}`);
          } else skipped += 1;
        }
        if (!productWouldCreate && variants.length === 0) {
          skipped += 1;
          bump("no in-stock SKU");
        }
      }
    }, { pageSize: 50 });
  } catch (err) {
    errors.push((err as Error).message);
  } finally {
    sweepRunning = false;
  }
  const finishedAt = Date.now();
  const counts = { scanned, eligible, created, skipped, errors: errorCount, alreadyListed: alreadyListedCount };
  const note = opts.dryRun
    ? `Dry run — ${eligible} in-stock variant(s) would be auto-created, ${skipped} skipped, ${alreadyListedCount} already listed (of ${scanned} products scanned).`
    : `Live sweep — created ${created}, skipped ${skipped}, errors ${errorCount}, already listed ${alreadyListedCount} (of ${scanned} products).`;
  storage.updateSyncJob(job.id, {
    status: errorCount > 0 || errors.length > 0 ? "failed" : "success",
    finishedAt,
    totalItems: scanned,
    successItems: opts.dryRun ? eligible : created,
    errorItems: errorCount + errors.length,
    summary: note,
  });
  storage.appendLog({
    jobId: job.id,
    level: errorCount > 0 ? "warn" : "info",
    message: note,
    detailsJson: JSON.stringify({ counts, skipReasons, source: opts.source, dryRun: opts.dryRun }),
    createdAt: finishedAt,
  });
  lastSweep = {
    ok: errors.length === 0,
    dryRun: opts.dryRun,
    startedAt,
    finishedAt,
    counts,
    skipReasons,
    samples: { wouldCreate, skipped: skippedSamples },
    errors: errors.slice(0, 20),
    note,
  };
  return lastSweep;
}

export function startAutoCreateScheduler(): void {
  const cfg = getAutoCreateConfig();
  if (!cfg.enabled) {
    console.log("[auto-create] disabled (AUTO_CREATE_ENABLED=false) — scheduler not started");
    return;
  }
  const ms = cfg.sweepHours * 60 * 60 * 1000;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = setInterval(() => {
    runAutoCreateSweep({ dryRun: false, source: "scheduler" }).catch((err) => {
      storage.appendLog({
        level: "error",
        message: `Scheduled auto-create sweep crashed: ${(err as Error).message}`,
        detailsJson: null,
        createdAt: Date.now(),
      });
    });
  }, ms);
  sweepTimer.unref();
  console.log(`[auto-create] scheduler started (sweep every ${cfg.sweepHours}h)`);
}

export function registerAutoCreateRoutes(app: Express): void {
  app.get("/api/automation/auto-create/status", (_req, res) => {
    res.json({
      ok: true,
      config: getAutoCreateConfig(),
      lastSweep,
      recentAttempts: storage.listAutoCreateAttempts(100),
    });
  });
  app.post("/api/automation/auto-create/sweep", async (req, res) => {
    const dryRun = req.body?.dryRun !== false;
    const result = await runAutoCreateSweep({ dryRun, source: "manual" });
    res.status(result.ok ? 200 : 409).json(result);
  });
}
