/**
 * Tests for optional OPS_ADMIN_TOKEN auth and AUTO_CREATE_DENY_VENDORS.
 * Invoke with: npx tsx script/test-ops-admin-auth.ts
 */

import os from "node:os";
import path from "node:path";

process.env.DATA_DB_PATH = path.join(os.tmpdir(), `jomashop-ops-auth-test-${Date.now()}.db`);
process.env.NODE_ENV = "test";

const {
  adminApiConfigured,
  bearerMatchesAdminToken,
  constantTimeTokenEqual,
} = await import("../server/admin_auth");
const {
  evaluateAutoCreateEligibility,
  getAutoCreateConfig,
  vendorIsDenied,
} = await import("../server/auto_create");

let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures += 1;
    console.error(`  FAIL  ${msg}`);
  }
}

console.log("\n[OPS_ADMIN_TOKEN auth]");
assert(constantTimeTokenEqual("abc", "abc"), "identical tokens match");
assert(!constantTimeTokenEqual("abc", "abd"), "different tokens do not match");
assert(!constantTimeTokenEqual("", "abc"), "empty provided token never matches");
assert(!constantTimeTokenEqual("abc", ""), "empty expected token never matches");

const adminOnly = { ADMIN_TOKEN: "primary-secret" };
assert(bearerMatchesAdminToken("primary-secret", adminOnly), "ADMIN_TOKEN still authorizes");
assert(!bearerMatchesAdminToken("wrong", adminOnly), "wrong bearer is rejected when only ADMIN_TOKEN is set");
assert(bearerMatchesAdminToken("primary-secret", { ADMIN_TOKEN: "primary-secret", OPS_ADMIN_TOKEN: "" }), "empty OPS_ADMIN_TOKEN does not change ADMIN_TOKEN matching");
assert(!bearerMatchesAdminToken("", { ADMIN_TOKEN: "primary-secret", OPS_ADMIN_TOKEN: "" }), "empty bearer is never authorized by empty OPS_ADMIN_TOKEN");
assert(!bearerMatchesAdminToken("anything", { OPS_ADMIN_TOKEN: "" }), "empty OPS_ADMIN_TOKEN never authorizes");
assert(!bearerMatchesAdminToken("anything", { OPS_ADMIN_TOKEN: "   " }), "whitespace-only OPS_ADMIN_TOKEN never authorizes");
assert(!bearerMatchesAdminToken("ops-secret", { ADMIN_TOKEN: "primary-secret" }), "OPS token is rejected when OPS_ADMIN_TOKEN is unset");

const both = { ADMIN_TOKEN: "primary-secret", OPS_ADMIN_TOKEN: "ops-secret" };
assert(bearerMatchesAdminToken("primary-secret", both), "ADMIN_TOKEN still works when OPS_ADMIN_TOKEN is set");
assert(bearerMatchesAdminToken("ops-secret", both), "OPS_ADMIN_TOKEN authorizes when set and matching");
assert(!bearerMatchesAdminToken("other", both), "unrelated bearer is rejected when both tokens are set");
assert(bearerMatchesAdminToken("ops-secret", { OPS_ADMIN_TOKEN: "ops-secret" }), "OPS_ADMIN_TOKEN can authorize even if ADMIN_TOKEN is unset");
assert(adminApiConfigured(both), "admin API is configured when either token is set");
assert(!adminApiConfigured({ OPS_ADMIN_TOKEN: "" }), "empty OPS_ADMIN_TOKEN does not count as configured");

console.log("\n[AUTO_CREATE_DENY_VENDORS]");
const prevDeny = process.env.AUTO_CREATE_DENY_VENDORS;
const prevEnabled = process.env.AUTO_CREATE_ENABLED;
process.env.AUTO_CREATE_DENY_VENDORS = "Chanel, Tod's";
process.env.AUTO_CREATE_ENABLED = "true";
try {
  const cfg = getAutoCreateConfig();
  assert(cfg.denyVendors.includes("chanel") && cfg.denyVendors.includes("tod's"), "deny vendor env is read and normalized");
  assert(vendorIsDenied("CHANEL", cfg.denyVendors), "deny list matches vendor case-insensitively");
  assert(vendorIsDenied("Tods", cfg.denyVendors), "deny list matches vendor ignoring punctuation");

  const base = {
    id: 1,
    title: "Denied bag",
    vendor: "Chanel",
    status: "active",
    tags: [],
    images: [{ src: "https://cdn.example/img.jpg" }],
    variants: [{ sku: "CH-1", inventory_quantity: 2 }],
  };
  const denied = evaluateAutoCreateEligibility(base as any, cfg);
  assert(!denied.ok && /denied by vendor/.test((denied as any).reason), "eligibility denies a listed vendor");

  const allowed = evaluateAutoCreateEligibility({ ...base, vendor: "Tods-not" } as any, {
    ...cfg,
    denyVendors: ["chanel"],
  });
  assert(allowed.ok, "unlisted vendor remains eligible");

  // Dry-run sweeps call the same eligibility helper with enabled forced on,
  // so a denied vendor is skipped even when classifying without writing.
  const dryRunCfg = { ...getAutoCreateConfig(), enabled: true };
  const dryDenied = evaluateAutoCreateEligibility(base as any, dryRunCfg);
  assert(!dryDenied.ok, "dry-run eligibility still applies AUTO_CREATE_DENY_VENDORS");
} finally {
  if (prevDeny === undefined) delete process.env.AUTO_CREATE_DENY_VENDORS;
  else process.env.AUTO_CREATE_DENY_VENDORS = prevDeny;
  if (prevEnabled === undefined) delete process.env.AUTO_CREATE_ENABLED;
  else process.env.AUTO_CREATE_ENABLED = prevEnabled;
}

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed.`);
  process.exit(1);
}
console.log("\nAll ops-admin / deny-vendor tests passed.");
