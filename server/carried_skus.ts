// Carried-SKU set: the inventory PUT gate.
//
// A SKU is "carried" only when Jomashop currently lists it. Sources:
//   - GET /v1/inventory refresh
//   - a successful product create / "SKU already taken"
//   - a successful PUT /v1/inventory/:sku
// A 404 on inventory update marks the SKU not-carried until it is recreated
// or the carried set is refreshed. Rejected/failed local push rows never
// enter the set on their own.

import { storage } from "./storage";
import { jomashopConfigured, jomashopRequest } from "./jomashop";

export type CarriedRefreshResult = {
  ok: boolean;
  refreshedAt: number | null;
  carriedCount: number;
  error?: string;
};

let lastRefreshAt: number | null = null;
let lastRefreshError: string | null = null;
let refreshInFlight: Promise<CarriedRefreshResult> | null = null;
let seededFromPushStatuses = false;

function normSku(sku: string | null | undefined): string {
  return String(sku ?? "").trim();
}

export function extractInventorySkus(raw: unknown): string[] {
  const items: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? Array.isArray((raw as any).items)
        ? (raw as any).items
        : Array.isArray((raw as any).data)
          ? (raw as any).data
          : Array.isArray((raw as any).results)
            ? (raw as any).results
            : Array.isArray((raw as any).inventory)
              ? (raw as any).inventory
              : []
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const rec = it as Record<string, unknown>;
    for (const key of ["vendor_sku", "vendorSku", "sku", "jomashop_sku", "jomashopSku", "joma_sku", "jomaSku"]) {
      const sku = normSku(rec[key] as string | undefined);
      if (!sku || seen.has(sku)) continue;
      seen.add(sku);
      out.push(sku);
    }
  }
  return out;
}

export function markSkuCarried(sku: string, source: string): void {
  const key = normSku(sku);
  if (!key) return;
  storage.upsertCarriedSku({
    sku: key,
    carried: true,
    source,
    last404At: storage.getCarriedSku(key)?.last404At ?? null,
    updatedAt: Date.now(),
  });
}

export function markSkuNotCarried(sku: string, source: string, from404 = false): void {
  const key = normSku(sku);
  if (!key) return;
  const prev = storage.getCarriedSku(key);
  storage.upsertCarriedSku({
    sku: key,
    carried: false,
    source,
    last404At: from404 ? Date.now() : prev?.last404At ?? null,
    updatedAt: Date.now(),
  });
}

export function isSkuCarried(sku: string | null | undefined): boolean {
  const key = normSku(sku);
  if (!key) return false;
  const row = storage.getCarriedSku(key);
  return Boolean(row?.carried);
}

export function carriedSetState(): {
  lastRefreshAt: number | null;
  lastRefreshError: string | null;
  carriedCount: number;
  knownCount: number;
} {
  const rows = storage.listCarriedSkus();
  return {
    lastRefreshAt,
    lastRefreshError,
    carriedCount: rows.filter((r) => r.carried).length,
    knownCount: rows.length,
  };
}

/** Seed from local "pushed" rows only until the first successful live refresh.
 *  After a 404 the row is not-carried and this seed will not revive it. */
export function seedCarriedFromPushStatuses(): void {
  if (seededFromPushStatuses || lastRefreshAt) return;
  seededFromPushStatuses = true;
  for (const row of storage.listPushStatuses()) {
    if (row.state !== "pushed") continue;
    const sku = normSku(row.jomashopSku || row.shopifySku);
    if (!sku) continue;
    const existing = storage.getCarriedSku(sku);
    if (existing) continue;
    markSkuCarried(sku, "push-status-seed");
    if (row.shopifySku && row.shopifySku !== sku && !storage.getCarriedSku(row.shopifySku)) {
      markSkuCarried(row.shopifySku, "push-status-seed");
    }
  }
}

export async function refreshCarriedSkus(opts: { force?: boolean } = {}): Promise<CarriedRefreshResult> {
  if (refreshInFlight && !opts.force) return refreshInFlight;
  refreshInFlight = (async () => {
    if (!jomashopConfigured()) {
      lastRefreshError = "Jomashop credentials not configured";
      return { ok: false, refreshedAt: lastRefreshAt, carriedCount: carriedSetState().carriedCount, error: lastRefreshError };
    }
    const result = await jomashopRequest<unknown>({ path: "/v1/inventory", query: { per_page: "99999" } });
    if (!result.ok) {
      lastRefreshError = result.error || `HTTP ${result.status}`;
      return { ok: false, refreshedAt: lastRefreshAt, carriedCount: carriedSetState().carriedCount, error: lastRefreshError };
    }
    const skus = extractInventorySkus(result.data);
    // An empty listing while we already know carried SKUs is treated as a
    // failed refresh, not as "Jomashop now carries nothing" — otherwise a
    // parse miss would freeze every inventory webhook.
    if (skus.length === 0 && carriedSetState().carriedCount > 0) {
      lastRefreshError = "inventory listing returned 0 SKUs; keeping previous carried set";
      return {
        ok: false,
        refreshedAt: lastRefreshAt,
        carriedCount: carriedSetState().carriedCount,
        error: lastRefreshError,
      };
    }
    const now = Date.now();
    storage.markAllCarriedSkusNotCarried(skus);
    for (const sku of skus) {
      storage.upsertCarriedSku({
        sku,
        carried: true,
        source: "jomashop-inventory",
        last404At: storage.getCarriedSku(sku)?.last404At ?? null,
        updatedAt: now,
      });
    }
    lastRefreshAt = now;
    lastRefreshError = null;
    seededFromPushStatuses = true;
    return { ok: true, refreshedAt: now, carriedCount: skus.length };
  })().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

const REFRESH_INTERVAL_MS = Number(process.env.JOMASHOP_CARRIED_REFRESH_MS) || 6 * 60 * 60 * 1000;
let refreshTimer: NodeJS.Timeout | null = null;

export function startCarriedSkuRefresh(): void {
  seedCarriedFromPushStatuses();
  void refreshCarriedSkus().catch((err) => {
    lastRefreshError = (err as Error).message;
  });
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    void refreshCarriedSkus({ force: true }).catch((err) => {
      lastRefreshError = (err as Error).message;
    });
  }, Math.max(REFRESH_INTERVAL_MS, 15 * 60 * 1000));
  refreshTimer.unref();
}

export function __resetCarriedSkuStateForTest(): void {
  lastRefreshAt = null;
  lastRefreshError = null;
  seededFromPushStatuses = false;
}
