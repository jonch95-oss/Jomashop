// Process-wide counters for Jomashop inventory pushes vs skips vs errors,
// plus auto-create outcomes. Exposed on GET /api/jomashop/sync-metrics so
// the error-rate drop after the carried-SKU gate can be verified.

export type SyncMetricsSnapshot = {
  startedAt: number;
  inventory: {
    pushes: number;
    skips: number;
    errors: number;
    notFound: number;
    skipReasons: Record<string, number>;
  };
  autoCreate: {
    created: number;
    skipped: number;
    errors: number;
    skipReasons: Record<string, number>;
  };
};

const startedAt = Date.now();

const inventory = {
  pushes: 0,
  skips: 0,
  errors: 0,
  notFound: 0,
  skipReasons: {} as Record<string, number>,
};

const autoCreate = {
  created: 0,
  skipped: 0,
  errors: 0,
  skipReasons: {} as Record<string, number>,
};

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

export function recordInventoryPush(): void {
  inventory.pushes += 1;
}

export function recordInventorySkip(reason: string): void {
  inventory.skips += 1;
  bump(inventory.skipReasons, reason);
}

export function recordInventoryError(opts: { notFound?: boolean } = {}): void {
  inventory.errors += 1;
  if (opts.notFound) inventory.notFound += 1;
}

export function recordAutoCreateCreated(): void {
  autoCreate.created += 1;
}

export function recordAutoCreateSkip(reason: string): void {
  autoCreate.skipped += 1;
  bump(autoCreate.skipReasons, reason);
}

export function recordAutoCreateError(): void {
  autoCreate.errors += 1;
}

export function getSyncMetrics(): SyncMetricsSnapshot {
  return {
    startedAt,
    inventory: {
      ...inventory,
      skipReasons: { ...inventory.skipReasons },
    },
    autoCreate: {
      ...autoCreate,
      skipReasons: { ...autoCreate.skipReasons },
    },
  };
}

export function __resetSyncMetricsForTest(): void {
  inventory.pushes = 0;
  inventory.skips = 0;
  inventory.errors = 0;
  inventory.notFound = 0;
  inventory.skipReasons = {};
  autoCreate.created = 0;
  autoCreate.skipped = 0;
  autoCreate.errors = 0;
  autoCreate.skipReasons = {};
}
