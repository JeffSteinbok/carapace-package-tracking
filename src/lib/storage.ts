/**
 * Package storage — persists tracked packages to ~/.openclaw/package_tracking.json.
 *
 * Active records retain their existing format. Delivered mail records are
 * kept as timestamps keyed by tracking number in the same atomic file.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { getTrackingUrl, normalizeCarrier } from "./carriers.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TrackedPackage {
  tracking_number: string;
  carrier: string;
  /** Carrier tracking page, or "" when no URL is known for the carrier. */
  url: string;
  label: string;
  added_at: string;
  [key: string]: unknown;
}

interface DeliveryTombstone {
  delivered_email_at: string;
}

type PackageStore = Record<string, TrackedPackage | DeliveryTombstone>;
const DELIVERY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

function isTombstone(record: TrackedPackage | DeliveryTombstone): record is DeliveryTombstone {
  return !("tracking_number" in record) && "delivered_email_at" in record;
}

function emailTime(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : NaN;
}

function isOlderEmail(receivedAt: number, previousAt: number): boolean {
  return Number.isFinite(previousAt) &&
    (!Number.isFinite(receivedAt) || receivedAt < previousAt);
}

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

function getStoragePath(): string {
  const openclawDir = join(homedir(), ".openclaw");
  mkdirSync(openclawDir, { recursive: true });
  return join(openclawDir, "package_tracking.json");
}

/**
 * Load the package map. A missing file is an empty list; an unreadable or
 * unparseable file throws, so callers never save an empty map over real data.
 */
function loadPackages(path = getStoragePath()): PackageStore {
  if (!existsSync(path)) return Object.create(null) as PackageStore;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    throw new Error(`Package storage at ${path} is unreadable or corrupt; refusing to continue: ${e}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Package storage at ${path} is not a JSON object; refusing to continue`);
  }
  const packages = Object.assign(Object.create(null) as PackageStore, parsed);
  const cutoff = Date.now() - DELIVERY_RETENTION_MS;
  for (const [number, record] of Object.entries(packages)) {
    if (isTombstone(record) && emailTime(record.delivered_email_at) < cutoff) {
      delete packages[number];
    }
  }
  return packages;
}

/**
 * Write atomically: write a sibling temp file, then rename over the target, so
 * a concurrent reader (another process) sees either the old or the new file,
 * never a partial one.
 */
function savePackages(path: string, packages: PackageStore): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(packages, null, 2), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw new Error(`Failed to save packages: ${e}`);
  }
}

/**
 * Use a SQLite write transaction as a cross-process lock for the JSON store.
 * Closing the connection or losing the process releases the lock. Keep the
 * lock database in place so all writers always lock the same file.
 */
function withPackageStore<T>(update: (packages: PackageStore, save: () => void) => T): T {
  const path = getStoragePath();
  const lock = new DatabaseSync(`${path}.lock`);
  try {
    lock.exec("PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE");
    const packages = loadPackages(path);
    return update(packages, () => savePackages(path, packages));
  } finally {
    lock.close();
  }
}

function getTimestamp(): string {
  return new Date().toISOString().replace("+00:00", "Z");
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Add a package, or update one that is already tracked.
 *
 * Carrier names are normalised (e.g. "Shipped with Amazon" -> "Amazon"). A
 * named carrier without a known tracking URL is stored with `url: ""` rather
 * than rejected. Re-adding an existing number keeps its `added_at` and
 * (non-empty) `label`, merges `extra`, and returns the record with
 * `already_tracked: true` (not persisted) so callers can skip "new package"
 * notifications.
 */
export function addPackage(
  trackingNumber: string,
  carrier?: string | null,
  label?: string | null,
  extra?: Record<string, unknown> | null,
  shippingEmail?: { receivedAt: number; status?: string },
): Record<string, unknown> {
  const upper = trackingNumber.trim().toUpperCase();
  if (!upper) return { error: "tracking_number is required" };

  const resolvedCarrier = normalizeCarrier(carrier, upper);
  if (!resolvedCarrier) {
    return { error: `Could not detect carrier for tracking number: ${upper}` };
  }

  const url = getTrackingUrl(upper, resolvedCarrier) ?? "";

  return withPackageStore((packages, save) => {
    const record = packages[upper];
    const existing = record && !isTombstone(record) ? record : undefined;
    if (shippingEmail) {
      const { receivedAt, status } = shippingEmail;
      const deliveredAt = record && isTombstone(record) ? emailTime(record.delivered_email_at) : NaN;
      if (isOlderEmail(receivedAt, deliveredAt) || receivedAt === deliveredAt) {
        return { ignored: true };
      }

      const previousStatusAt = emailTime(existing?.status_at);
      if (isOlderEmail(receivedAt, emailTime(existing?.shipping_email_at)) ||
          isOlderEmail(receivedAt, previousStatusAt)) {
        return { ignored: true };
      }

      const timestamp = Number.isFinite(receivedAt) ? new Date(receivedAt).toISOString() : null;
      const sameFreshness = receivedAt === previousStatusAt ||
        (!Number.isFinite(receivedAt) && !Number.isFinite(previousStatusAt));
      const losesTie = sameFreshness && existing?.status === "Out for delivery" && status === "In transit";
      extra = { ...extra, shipping_email_at: timestamp };
      if (status && !losesTie) Object.assign(extra, { status, status_at: timestamp });
    }
    if (existing) {
      packages[upper] = {
        ...existing,
        ...(extra ?? {}),
        tracking_number: upper,
        carrier: resolvedCarrier,
        url: url || existing.url || "",
        label: existing.label || (label ?? ""),
        added_at: existing.added_at || getTimestamp(),
      };
      save();
      return { ...packages[upper], already_tracked: true };
    }

    packages[upper] = {
      tracking_number: upper,
      carrier: resolvedCarrier,
      url,
      label: label ?? "",
      added_at: getTimestamp(),
      ...(extra ?? {}),
    };
    save();
    return packages[upper];
  });
}

/**
 * Apply delivery mail and write the tombstone in the same save. Delivery
 * wins timestamp ties with shipping mail.
 */
export function recordDeliveryEmail(trackingNumber: string, receivedAt: number): "removed" | "untracked" | "stale" {
  const upper = trackingNumber.trim().toUpperCase();
  return withPackageStore((packages, save) => {
    const record = packages[upper];
    const tombstone = record && isTombstone(record) ? record : undefined;
    const existing = record && !isTombstone(record) ? record : undefined;

    const deliveredAt = emailTime(tombstone?.delivered_email_at);
    if (isOlderEmail(receivedAt, deliveredAt) || receivedAt === deliveredAt ||
        isOlderEmail(receivedAt, emailTime(existing?.shipping_email_at)) ||
        isOlderEmail(receivedAt, emailTime(existing?.status_at))) {
      return "stale";
    }

    packages[upper] = {
      delivered_email_at: new Date(Number.isFinite(receivedAt) ? receivedAt : Date.now()).toISOString(),
    };
    save();
    return existing ? "removed" : "untracked";
  });
}

export function removePackage(
  trackingNumber: string,
): Record<string, unknown> {
  const upper = trackingNumber.trim().toUpperCase();
  if (!upper) return { error: "tracking_number is required" };

  return withPackageStore((packages, save) => {
    if (!packages[upper] || isTombstone(packages[upper])) {
      return { error: `Package not found: ${upper}` };
    }

    delete packages[upper];
    save();
    return { success: true, tracking_number: upper };
  });
}

export function listPackages(): {
  packages: TrackedPackage[];
  count: number;
} {
  const packages = loadPackages();
  const values = Object.values(packages).filter((record): record is TrackedPackage => !isTombstone(record));
  return { packages: values, count: values.length };
}

export function getPackage(
  trackingNumber: string,
): Record<string, unknown> {
  const upper = trackingNumber.trim().toUpperCase();
  if (!upper) return { error: "tracking_number is required" };

  const packages = loadPackages();
  const record = packages[upper];
  if (!record || isTombstone(record)) {
    return { error: `Package not found: ${upper}` };
  }

  return record;
}
