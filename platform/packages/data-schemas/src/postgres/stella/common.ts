import { randomBytes } from 'node:crypto';
import { resolveTenantScope, stampTenantOnDocument, tenantFilter } from '~/tenant/policy';

const OBJECT_ID = /^[0-9a-f]{24}$/;

/**
 * ObjectId-shaped ids (4-byte seconds + 8 random bytes) keep URLs, cache keys and
 * imported Mongo rows interchangeable, and stay roughly ordered by creation time.
 */
export function newObjectId(now: number = Date.now()): string {
  const seconds = Math.floor(now / 1000)
    .toString(16)
    .padStart(8, '0');
  return seconds + randomBytes(8).toString('hex');
}

export function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && OBJECT_ID.test(value);
}

/** Accepts the `string | ObjectId` ids the Mongo methods take, normalized to lowercase hex. */
export function toIdString(value: string | { toString(): string }): string {
  return value.toString().toLowerCase();
}

/**
 * The tenant a read or mutation is confined to; `null` means unscoped or system, which
 * the Mongo tenant plugin also leaves unfiltered. Use as `($n::text IS NULL OR tenant_id = $n)`.
 */
export function scopedTenant(operation: string): string | null {
  return tenantFilter(resolveTenantScope(operation))?.tenantId ?? null;
}

/** The tenant stamped on a new row, following the same policy as Mongo inserts. */
export function insertTenant(operation: string): string | null {
  const document: { tenantId?: unknown } = {};
  stampTenantOnDocument(resolveTenantScope(operation), document);
  return typeof document.tenantId === 'string' ? document.tenantId : null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}
