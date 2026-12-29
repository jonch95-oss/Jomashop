// Admin API bearer-token checks.
//
// ADMIN_TOKEN remains the primary dashboard secret and is never rewritten
// here. OPS_ADMIN_TOKEN is an optional second secret: when it is set and
// non-empty, a matching Bearer token is also accepted. An unset or empty
// OPS_ADMIN_TOKEN never authorizes a request.

import crypto from "node:crypto";

/** SHA-256 then timing-safe compare so token length is not leaked by the
 *  equality check itself. Empty inputs never match. */
export function constantTimeTokenEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function configuredToken(raw: string | undefined): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * True when `bearer` matches ADMIN_TOKEN, or matches OPS_ADMIN_TOKEN when
 * that optional variable is set and non-empty.
 */
export function bearerMatchesAdminToken(
  bearer: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!bearer) return false;
  const admin = configuredToken(env.ADMIN_TOKEN);
  if (admin && constantTimeTokenEqual(bearer, admin)) return true;
  const ops = configuredToken(env.OPS_ADMIN_TOKEN);
  // Unset or empty OPS_ADMIN_TOKEN must never authorize anything.
  if (!ops) return false;
  return constantTimeTokenEqual(bearer, ops);
}

export function adminApiConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(configuredToken(env.ADMIN_TOKEN) || configuredToken(env.OPS_ADMIN_TOKEN));
}
