/**
 * Tests for the Package Tracking plugin.
 *
 * Covers: tool registration, carrier detection, text scanning,
 * URL extraction, package storage, and handler logic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { mkdirSync, existsSync, unlinkSync, writeFileSync, readFileSync, readdirSync, mkdtempSync, rmSync, statSync } from "node:fs";

// ---------------------------------------------------------------------------
// Mock node:os so we can redirect homedir for storage tests
// ---------------------------------------------------------------------------

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return { ...original, homedir: vi.fn(() => original.homedir()) };
});

// ---------------------------------------------------------------------------
// Tool registration harness
// ---------------------------------------------------------------------------

interface ToolDef {
  name: string;
  description: string;
  parameters: unknown;
  execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
}

function makeApi(config: Record<string, unknown> = {}) {
  const tools: Record<string, ToolDef> = {};
  return {
    pluginConfig: config,
    registerTool(tool: unknown) {
      const t = tool as ToolDef;
      tools[t.name] = t;
    },
    tools,
  };
}

async function loadPlugin() {
  const { createEntry } = await import("../src/plugin.js");
  const entry = createEntry();
  const api = makeApi({});
  entry.register(api);
  return { entry, api };
}

function parseResult(result: unknown): unknown {
  const text = (result as { content: Array<{ text: string }> }).content[0].text;
  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// Plugin registration
// ---------------------------------------------------------------------------

describe("plugin entry", () => {
  it("has correct id and name", async () => {
    const { entry } = await loadPlugin();
    expect(entry.id).toBe("package-tracking");
    expect(entry.name).toBe("Package Tracking");
  });

  it("registers all 6 tools", async () => {
    const { api } = await loadPlugin();
    const names = Object.keys(api.tools).sort();
    expect(names).toEqual([
      "get_package_status",
      "package_add",
      "package_list",
      "package_remove",
      "package_scan",
      "package_track",
    ]);
  });

  it("all tools have name, description, and parameters", async () => {
    const { api } = await loadPlugin();
    for (const tool of Object.values(api.tools)) {
      expect(typeof tool.name).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.parameters).toBeDefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Carrier detection (unit tests)
// ---------------------------------------------------------------------------

describe("carrier detection", () => {
  let detectCarrier: typeof import("../src/carriers.js").detectCarrier;
  let getTrackingUrl: typeof import("../src/carriers.js").getTrackingUrl;

  beforeEach(async () => {
    const mod = await import("../src/lib/carriers.js");
    detectCarrier = mod.detectCarrier;
    getTrackingUrl = mod.getTrackingUrl;
  });

  it("detects UPS", () => expect(detectCarrier("1Z999AA10123456784")).toBe("UPS"));
  it("detects UPS lowercase", () => expect(detectCarrier("1z999aa10123456784")).toBe("UPS"));
  it("detects Amazon", () => expect(detectCarrier("TBA123456789012US")).toBe("Amazon"));
  it("detects FedEx 12-digit", () => expect(detectCarrier("123456789012")).toBe("FedEx"));
  it("detects FedEx 15-digit", () => expect(detectCarrier("123456789012345")).toBe("FedEx"));
  it("detects USPS 94-prefix", () => expect(detectCarrier("9400111899223100001234")).toBe("USPS"));
  it("returns null for unknown", () => expect(detectCarrier("NOTAVALIDNUMBER")).toBeNull());
  it("returns null for empty", () => expect(detectCarrier("")).toBeNull());

  it("generates UPS url", () => {
    const url = getTrackingUrl("1Z999AA10123456784");
    expect(url).toContain("ups.com");
    expect(url).toContain("1Z999AA10123456784");
  });

  it("generates FedEx url", () => {
    const url = getTrackingUrl("123456789012", "FedEx");
    expect(url).toContain("fedex.com");
  });

  it("returns null for unknown carrier", () => {
    expect(getTrackingUrl("NOTAVALIDNUMBER")).toBeNull();
  });

  it("maps retailer carrier names to a URL", () => {
    expect(getTrackingUrl("TBA123456789012US", "Shipped with Amazon")).toContain("amazon.com");
    expect(getTrackingUrl("D10012345678901", "OnTrac")).toContain("ontrac.com");
    expect(getTrackingUrl("1LS123456789", "LaserShip")).toContain("1LS123456789");
    expect(getTrackingUrl("1234567890", "DHL Express")).toContain("dhl.com");
  });
});

describe("normalizeCarrier", () => {
  it("normalises retailer carrier names", async () => {
    const { normalizeCarrier } = await import("../src/lib/carriers.js");
    expect(normalizeCarrier("Shipped with Amazon", "X")).toBe("Amazon");
    expect(normalizeCarrier("Amazon Logistics", "X")).toBe("Amazon");
    expect(normalizeCarrier("Federal Express", "X")).toBe("FedEx");
    expect(normalizeCarrier("UPS Ground", "X")).toBe("UPS");
    expect(normalizeCarrier("ONTRAC", "X")).toBe("OnTrac");
    expect(normalizeCarrier("DHL eCommerce", "X")).toBe("DHL");
    expect(normalizeCarrier("Some Local Courier", "X")).toBe("Some Local Courier");
  });

  it("maps TBA numbers to Amazon regardless of reported carrier", async () => {
    const { normalizeCarrier } = await import("../src/lib/carriers.js");
    expect(normalizeCarrier("Unknown", "TBA123456789012US")).toBe("Amazon");
    expect(normalizeCarrier(null, "tba123456789012us")).toBe("Amazon");
  });

  it("falls back to detection for Unknown/empty", async () => {
    const { normalizeCarrier } = await import("../src/lib/carriers.js");
    expect(normalizeCarrier("Unknown", "1Z999AA10123456784")).toBe("UPS");
    expect(normalizeCarrier("", "NOTAVALIDNUMBER")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Text scanning
// ---------------------------------------------------------------------------

describe("text scanning", () => {
  let scanTextForTrackingNumbers: typeof import("../src/scanning.js").scanTextForTrackingNumbers;
  let extractTrackingFromUrls: typeof import("../src/scanning.js").extractTrackingFromUrls;

  beforeEach(async () => {
    const mod = await import("../src/lib/scanning.js");
    scanTextForTrackingNumbers = mod.scanTextForTrackingNumbers;
    extractTrackingFromUrls = mod.extractTrackingFromUrls;
  });

  it("returns empty for empty text", () => {
    expect(scanTextForTrackingNumbers("")).toEqual([]);
  });

  it("finds single UPS tracking number", () => {
    const results = scanTextForTrackingNumbers(
      "Your tracking number is 1Z999AA10123456784.",
    );
    expect(results).toHaveLength(1);
    expect(results[0].carrier).toBe("UPS");
    expect(results[0].tracking_number).toBe("1Z999AA10123456784");
  });

  it("finds multiple carriers", () => {
    const text = "UPS: 1Z999AA10123456784, Amazon: TBA123456789012US";
    const results = scanTextForTrackingNumbers(text);
    const carriers = new Set(results.map((r) => r.carrier));
    expect(carriers).toContain("UPS");
    expect(carriers).toContain("Amazon");
  });

  it("returns no duplicates", () => {
    const text = "Track 1Z999AA10123456784 and again 1Z999AA10123456784";
    const results = scanTextForTrackingNumbers(text);
    expect(results.length).toBe(1);
  });

  it("strict mode ignores generic long numbers without tracking context", () => {
    const text = "Invoice 123456789012 and order 123456789012345 are attached.";
    const results = scanTextForTrackingNumbers(text, { strict: true });
    expect(results).toEqual([]);
  });

  it("strict mode ignores Costco-style member IDs even in shipping emails", () => {
    const text = "Track your package online. Costco member id: 123456789012";
    const results = scanTextForTrackingNumbers(text, { strict: true });
    expect(results).toEqual([]);
  });

  it("strict mode keeps numeric tracking numbers with nearby context", () => {
    const text = "Your FedEx tracking number is 123456789012 and is in transit.";
    const results = scanTextForTrackingNumbers(text, { strict: true });
    expect(results).toHaveLength(1);
    expect(results[0].carrier).toBe("FedEx");
    expect(results[0].tracking_number).toBe("123456789012");
  });

  it("extracts from UPS url", () => {
    const text = "https://www.ups.com/track?tracknum=1Z999AA10123456784";
    const results = extractTrackingFromUrls(text);
    expect(results).toHaveLength(1);
    expect(results[0].carrier).toBe("UPS");
  });

  it("extracts from FedEx url", () => {
    const text = "https://www.fedex.com/fedextrack/?trknbr=123456789012";
    const results = extractTrackingFromUrls(text);
    expect(results).toHaveLength(1);
    expect(results[0].carrier).toBe("FedEx");
  });

  it("detects carrier from Narvar path", () => {
    const text =
      "https://tracking.narvar.com/tracking/ups?tracking_numbers=1Z999AA10123456784";
    const results = extractTrackingFromUrls(text);
    expect(results).toHaveLength(1);
    expect(results[0].carrier).toBe("UPS");
  });
});

// ---------------------------------------------------------------------------
// Package storage
// ---------------------------------------------------------------------------

describe("package storage", () => {
  const testDir = join(import.meta.dirname ?? __dirname, "__test_storage__");
  const openclawDir = join(testDir, ".openclaw");
  const jsonPath = join(openclawDir, "package_tracking.json");

  beforeEach(async () => {
    const os = await import("node:os");
    vi.mocked(os.homedir).mockReturnValue(testDir);
    mkdirSync(openclawDir, { recursive: true });
    if (existsSync(jsonPath)) unlinkSync(jsonPath);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("adds and lists a package", async () => {
    const { addPackage, listPackages } = await import("../src/lib/storage.js");
    const result = addPackage("1Z999AA10123456784", undefined, "Test");
    expect(result).not.toHaveProperty("error");
    expect(result).toHaveProperty("carrier", "UPS");
    expect(result).toHaveProperty("label", "Test");
    expect(listPackages().count).toBe(1);
  });

  it("removes a package", async () => {
    const { addPackage, removePackage, listPackages } = await import("../src/lib/storage.js");
    addPackage("1Z999AA10123456784");
    const result = removePackage("1Z999AA10123456784");
    expect(result).toHaveProperty("success", true);
    expect(listPackages().count).toBe(0);
  });

  it("returns error for missing package", async () => {
    const { getPackage } = await import("../src/lib/storage.js");
    expect(getPackage("1Z999AA10123456784")).toHaveProperty("error");
  });

  it("rejects unknown carrier", async () => {
    const { addPackage } = await import("../src/lib/storage.js");
    expect(addPackage("INVALIDTRACKING")).toHaveProperty("error");
  });

  it("stores Amazon TBA numbers reported as 'Shipped with Amazon'", async () => {
    const { addPackage, getPackage } = await import("../src/lib/storage.js");
    const result = addPackage("TBA123456789012US", "Shipped with Amazon", "Computers");
    expect(result).not.toHaveProperty("error");
    expect(result).toHaveProperty("carrier", "Amazon");
    expect(getPackage("TBA123456789012US")).toHaveProperty("label", "Computers");
  });

  it("stores a named carrier without a known URL instead of failing", async () => {
    const { addPackage } = await import("../src/lib/storage.js");
    const result = addPackage("ABC123XYZ", "Some Local Courier", "Thing");
    expect(result).not.toHaveProperty("error");
    expect(result).toHaveProperty("carrier", "Some Local Courier");
    expect(result).toHaveProperty("url", "");
  });

  it("re-adding keeps added_at/label and flags already_tracked", async () => {
    const { addPackage, getPackage } = await import("../src/lib/storage.js");
    const first = addPackage("1Z999AA10123456784", undefined, "Original");
    expect(first).not.toHaveProperty("already_tracked");
    const second = addPackage("1Z999AA10123456784", undefined, "Clobber", { status: "In transit" });
    expect(second).toHaveProperty("already_tracked", true);
    const stored = getPackage("1Z999AA10123456784");
    expect(stored).toHaveProperty("label", "Original");
    expect(stored).toHaveProperty("added_at", first["added_at"]);
    expect(stored).toHaveProperty("status", "In transit");
    expect(stored).not.toHaveProperty("already_tracked");
  });

  it("refuses to overwrite a corrupt storage file", async () => {
    const { addPackage, listPackages } = await import("../src/lib/storage.js");
    writeFileSync(jsonPath, '{"1Z999AA10123456784": {"tracking_n');
    expect(() => listPackages()).toThrow(/corrupt/);
    expect(() => addPackage("1Z999AA10123457777")).toThrow(/corrupt/);
    expect(readFileSync(jsonPath, "utf-8")).toBe('{"1Z999AA10123456784": {"tracking_n');
  });

  it("writes atomically without leaving temp files", async () => {
    const { addPackage } = await import("../src/lib/storage.js");
    addPackage("1Z999AA10123456784");
    expect(readdirSync(openclawDir).sort()).toEqual(["package_tracking.json", "package_tracking.json.lock"]);
    expect(statSync(jsonPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(jsonPath, "utf-8"))).toHaveProperty("1Z999AA10123456784");
  });
  it("preserves both writers when a second process adds a package during a save", async () => {
    const entry = new URL("../dist/index.js", import.meta.url).href;
    const env = { ...process.env, HOME: testDir };
    const first = spawn(process.execPath, ["--input-type=module", "--eval", `
      import { existsSync, writeSync } from "node:fs";
      import { addPackage } from ${JSON.stringify(entry)};
      const delay = new Int32Array(new SharedArrayBuffer(4));
      addPackage("1Z999AA10123456784", undefined, undefined, {
        delay: { toJSON() {
          writeSync(1, "saving");
          const deadline = Date.now() + 1500;
          while (!existsSync(process.env.HOME + "/second-ready") && Date.now() < deadline) {
            Atomics.wait(delay, 0, 0, 10);
          }
          Atomics.wait(delay, 0, 0, 200);
          return null;
        } },
      });
    `], { env });
    first.stderr.resume();
    const firstExit = once(first, "close");
    try {
      await Promise.race([
        once(first.stdout, "data"),
        firstExit.then(([code]) => { throw new Error(`Writer exited before saving (code ${code})`); }),
      ]);
      await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
        import { writeFileSync } from "node:fs";
        import { addPackage } from ${JSON.stringify(entry)};
        writeFileSync(process.env.HOME + "/second-ready", "");
        addPackage("1Z999AA10123457777");
      `], { env, timeout: 4000 });
      expect(await firstExit).toEqual([0, null]);
      expect(Object.keys(JSON.parse(readFileSync(jsonPath, "utf8"))).sort()).toEqual([
        "1Z999AA10123456784",
        "1Z999AA10123457777",
      ]);
    } finally {
      if (first.exitCode === null) first.kill();
      await firstExit;
    }
  });
});

// ---------------------------------------------------------------------------
// package_track tool
// ---------------------------------------------------------------------------

describe("package_track", () => {
  it("returns error when tracking_number is missing", async () => {
    const { api } = await loadPlugin();
    const result = await api.tools["package_track"].execute("id", {});
    const parsed = parseResult(result);
    expect(parsed).toMatchObject({ error: expect.stringContaining("tracking_number") });
  });

  it("returns error when tracking_number is empty", async () => {
    const { api } = await loadPlugin();
    const result = await api.tools["package_track"].execute("id", { tracking_number: "  " });
    const parsed = parseResult(result);
    expect(parsed).toMatchObject({ error: expect.stringContaining("tracking_number") });
  });
});

// ---------------------------------------------------------------------------
// package_add tool
// ---------------------------------------------------------------------------

describe("package_add", () => {
  it("returns error when tracking_number is missing", async () => {
    const { api } = await loadPlugin();
    const result = await api.tools["package_add"].execute("id", {});
    const parsed = parseResult(result);
    expect(parsed).toMatchObject({ error: expect.stringContaining("tracking_number") });
  });
});

// ---------------------------------------------------------------------------
// package_scan tool
// ---------------------------------------------------------------------------

describe("package_scan", () => {
  it("returns error when text is missing", async () => {
    const { api } = await loadPlugin();
    const result = await api.tools["package_scan"].execute("id", {});
    const parsed = parseResult(result);
    expect(parsed).toMatchObject({ error: expect.stringContaining("text") });
  });
});

// ---------------------------------------------------------------------------
// get_package_status tool
// ---------------------------------------------------------------------------

describe("get_package_status", () => {
  it("returns error when tracking_number is missing", async () => {
    const { api } = await loadPlugin();
    const result = await api.tools["get_package_status"].execute("id", {});
    const parsed = parseResult(result);
    expect(parsed).toMatchObject({ error: expect.stringContaining("tracking_number") });
  });

  describe("carrier lookups", () => {
    let testDir: string;

    beforeEach(async () => {
      const os = await import("node:os");
      testDir = mkdtempSync(join(os.tmpdir(), "package-status-"));
      vi.mocked(os.homedir).mockReturnValue(testDir);
    });

    afterEach(() => {
      rmSync(testDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it.each([
      ["1Z999AA10123456784", "UPS", "www.ups.com"],
      ["9400000000000000000000", "USPS", "tools.usps.com"],
    ])("returns saved status for %s", async (number, carrier, host) => {
      const { addPackage } = await import("../src/lib/storage.js");
      addPackage(number, carrier, "", { status: "In transit" });
      const { api } = await loadPlugin();

      const result = await api.tools.get_package_status.execute("id", { tracking_number: number });
      expect(parseResult(result)).toMatchObject({
        tracking_number: number,
        carrier,
        status: "In transit",
        status_source: "saved",
        url: expect.stringContaining(host),
        hint: expect.stringContaining("Ardia browser"),
      });
    });

    it("explains missing UPS status", async () => {
      const { api } = await loadPlugin();
      const result = await api.tools.get_package_status.execute("id", {
        tracking_number: "1Z999AA10123456784",
      });
      expect(parseResult(result)).toMatchObject({
        status: null,
        status_source: "unavailable",
        hint: expect.stringContaining("Ardia browser"),
      });
    });

    it("falls back when the FedEx API throws", async () => {
      const { fedexApiProvider } = await import("../src/plugin/providers/fedex-api.js");
      const lookup = vi.spyOn(fedexApiProvider, "getStatus").mockRejectedValue(new Error("API down"));
      const { addPackage } = await import("../src/lib/storage.js");
      addPackage("123456789012", "FedEx", "", { status: "Out for delivery" });
      const { api } = await loadPlugin();

      const result = await api.tools.get_package_status.execute("id", { tracking_number: "123456789012" });
      expect(lookup).toHaveBeenCalledWith("123456789012", "FedEx");
      expect(parseResult(result)).toMatchObject({
        carrier: "FedEx",
        status: "Out for delivery",
        status_source: "saved",
        url: "https://www.fedex.com/fedextrack/?trknbr=123456789012",
        hint: expect.stringContaining("Ardia browser"),
      });
    });
  });
});

// ---------------------------------------------------------------------------
// StatusProviderRegistry
// ---------------------------------------------------------------------------

describe("StatusProviderRegistry", () => {
  it("has no providers initially", async () => {
    const { StatusProviderRegistry } = await import("../src/status.js");
    const registry = new StatusProviderRegistry();
    expect(registry.hasProviders).toBe(false);
  });

  it("registers and queries a provider", async () => {
    const { StatusProviderRegistry } = await import("../src/status.js");
    const registry = new StatusProviderRegistry();
    registry.register({
      name: "TestProvider",
      carriers: ["UPS"],
      async getStatus(tn) {
        return {
          tracking_number: tn,
          carrier: "UPS",
          status: "In Transit",
          delivered: false,
          last_update: null,
          description: "On the way",
        };
      },
    });
    expect(registry.hasProviders).toBe(true);
    const result = await registry.getStatus("1Z999AA10123456784", "UPS");
    expect(result).not.toBeNull();
    expect(result!.status).toBe("In Transit");
    expect(result!.carrier).toBe("UPS");
  });

  it("returns null for unhandled carrier", async () => {
    const { StatusProviderRegistry } = await import("../src/status.js");
    const registry = new StatusProviderRegistry();
    registry.register({
      name: "UPSOnly",
      carriers: ["UPS"],
      async getStatus() { return null; },
    });
    const result = await registry.getStatus("123456789012", "FedEx");
    expect(result).toBeNull();
  });

  it("later registrations take priority", async () => {
    const { StatusProviderRegistry } = await import("../src/status.js");
    const registry = new StatusProviderRegistry();
    registry.register({
      name: "First",
      carriers: ["UPS"],
      async getStatus(tn) {
        return { tracking_number: tn, carrier: "UPS", status: "First", delivered: false, last_update: null, description: null };
      },
    });
    registry.register({
      name: "Second",
      carriers: ["UPS"],
      async getStatus(tn) {
        return { tracking_number: tn, carrier: "UPS", status: "Second", delivered: false, last_update: null, description: null };
      },
    });
    const result = await registry.getStatus("1Z999AA10123456784", "UPS");
    expect(result!.status).toBe("Second");
  });

  it("wildcard carrier matches all", async () => {
    const { StatusProviderRegistry } = await import("../src/status.js");
    const registry = new StatusProviderRegistry();
    registry.register({
      name: "CatchAll",
      carriers: ["*"],
      async getStatus(tn, carrier) {
        return { tracking_number: tn, carrier: carrier!, status: "Found", delivered: false, last_update: null, description: null };
      },
    });
    const result = await registry.getStatus("ANYTHING", "SomeCarrier");
    expect(result!.status).toBe("Found");
  });
});

// ---------------------------------------------------------------------------
// Mail action scanning priority
// ---------------------------------------------------------------------------

describe("mail action scanning priority", () => {
  const testDir = join(import.meta.dirname ?? __dirname, "__test_mail_action_storage__");
  const openclawDir = join(testDir, ".openclaw");
  const jsonPath = join(openclawDir, "package_tracking.json");

  beforeEach(async () => {
    const os = await import("node:os");
    vi.mocked(os.homedir).mockReturnValue(testDir);
    mkdirSync(openclawDir, { recursive: true });
    if (existsSync(jsonPath)) unlinkSync(jsonPath);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("uses URL tracking results before free-text scanning", async () => {
    const { scanAndAddPackages } = await import("../src/plugin/mail-action.js");
    const added = await scanAndAddPackages(
      {
        sender_email: "alerts@fedex.com",
        sender_name: "FedEx",
        subject: "Your package is on the way",
        body_text:
          "FedEx tracking number 123456789012. Track here: https://www.ups.com/track?tracknum=1Z999AA10123456784",
        body_html: null,
        account_id: "acct",
      } as unknown as import("carapace-mail-runtime").MailEnvelope,
      {
        accountLabel: "test-account",
        logger: () => {},
      },
    );

    expect(added.map((a) => a.trackingNumber)).toEqual(["1Z999AA10123456784"]);
  });

  const upsEnvelope = {
    sender_email: "alerts@ups.com",
    sender_name: "UPS",
    subject: "Your UPS package is on the way",
    body_text: "Track here: https://www.ups.com/track?tracknum=1Z999AA10123456784",
    body_html: null,
    account_id: "acct",
  } as unknown as import("carapace-mail-runtime").MailEnvelope;

  it("does not re-announce an already tracked package", async () => {
    const { buildDetectTrackingAction } = await import("../src/plugin/mail-action.js");
    const action = buildDetectTrackingAction({ accountLabelResolver: () => "acct" });
    const ctx = { envelope: upsEnvelope, logger: () => {} } as unknown as import("carapace-mail-runtime").ActionContext;
    expect(await action(ctx, {})).toHaveLength(1);
    expect(await action(ctx, {})).toHaveLength(0);
  });

  it("updates saved status from a shipping email", async () => {
    const { scanAndAddPackages } = await import("../src/plugin/mail-action.js");
    const { getPackage } = await import("../src/lib/storage.js");
    const options = { accountLabel: "test-account", logger: () => {} };
    await scanAndAddPackages(upsEnvelope, options);
    expect(getPackage("1Z999AA10123456784")).toMatchObject({ status: "In transit" });
    await scanAndAddPackages({ ...upsEnvelope, subject: "Your package is out for delivery" }, options);
    expect(getPackage("1Z999AA10123456784")).toMatchObject({ status: "Out for delivery" });
  });

  it("preserves the latest saved status when older shipping mail is replayed", async () => {
    const { scanAndAddPackages } = await import("../src/plugin/mail-action.js");
    const { getPackage } = await import("../src/lib/storage.js");
    const options = { accountLabel: "test-account", logger: () => {} };
    const receivedAt = "2026-12-06T20:00:00.000Z";
    await scanAndAddPackages({
      ...upsEnvelope,
      subject: "Your package is out for delivery",
      received_at: receivedAt,
    }, options);
    await scanAndAddPackages({
      ...upsEnvelope,
      received_at: "2026-12-05T20:00:00.000Z",
    }, options);
    expect(getPackage("1Z999AA10123456784")).toMatchObject({
      status: "Out for delivery",
      status_at: receivedAt,
    });
  });

  it.each([false, true])("prefers newer in-transit mail regardless of arrival order (reverse: %s)", async (reverse) => {
    const { scanAndAddPackages } = await import("../src/plugin/mail-action.js");
    const { getPackage } = await import("../src/lib/storage.js");
    const options = { accountLabel: "test-account", logger: () => {} };
    const receivedAt = "2026-12-06T20:00:00.000Z";
    const emails = [
      {
        ...upsEnvelope,
        subject: "Your package is out for delivery",
        received_at: "2026-12-05T20:00:00.000Z",
      },
      { ...upsEnvelope, received_at: receivedAt },
    ];
    if (reverse) emails.reverse();
    for (const email of emails) await scanAndAddPackages(email, options);
    expect(getPackage("1Z999AA10123456784")).toMatchObject({
      status: "In transit",
      status_at: receivedAt,
    });
  });

  it("keeps a delivered package off the list when shipping and delivery mail are replayed", async () => {
    const { buildDetectTrackingAction } = await import("../src/plugin/mail-action.js");
    const { getPackage, listPackages } = await import("../src/lib/storage.js");
    const action = buildDetectTrackingAction({ accountLabelResolver: () => "acct" });
    const run = (envelope: typeof upsEnvelope) => action({
      envelope,
      logger: () => {},
    } as import("carapace-mail-runtime").ActionContext, {});
    const shipping = { ...upsEnvelope, received_at: new Date(Date.now() - 60_000).toISOString() };
    const delivery = { ...upsEnvelope, subject: "Your package was delivered", received_at: new Date().toISOString() };

    expect(await run(shipping)).toHaveLength(1);
    expect(await run(delivery)).toHaveLength(1);
    expect(await run(shipping)).toEqual([]);
    expect(await run(delivery)).toEqual([]);
    expect(listPackages()).toEqual({ packages: [], count: 0 });
    expect(getPackage("1Z999AA10123456784")).toHaveProperty("error");
  });

  it("ignores stale delivery mail for a newer out-for-delivery package", async () => {
    const { buildDetectTrackingAction } = await import("../src/plugin/mail-action.js");
    const { getPackage } = await import("../src/lib/storage.js");
    const action = buildDetectTrackingAction({ accountLabelResolver: () => "acct" });
    const run = (envelope: typeof upsEnvelope) => action({
      envelope,
      logger: () => {},
    } as import("carapace-mail-runtime").ActionContext, {});
    const receivedAt = new Date().toISOString();
    await run({ ...upsEnvelope, subject: "Your package is out for delivery", received_at: receivedAt });
    expect(await run({
      ...upsEnvelope,
      subject: "Your package was delivered",
      received_at: new Date(Date.now() - 60_000).toISOString(),
    })).toEqual([]);
    expect(getPackage("1Z999AA10123456784")).toMatchObject({
      status: "Out for delivery",
      status_at: receivedAt,
    });
  });

  it("rejects a delivery email when package storage is corrupt", async () => {
    const { scanAndRemoveDelivered } = await import("../src/plugin/mail-action.js");
    writeFileSync(jsonPath, "invalid JSON");
    await expect(scanAndRemoveDelivered(upsEnvelope, { logger: () => {} }))
      .rejects.toThrow("unreadable or corrupt");
  });

  it("logs untracked deliveries as ignored, not as a failure", async () => {
    const { scanAndRemoveDelivered } = await import("../src/plugin/mail-action.js");
    const logs: string[] = [];
    const removed = await scanAndRemoveDelivered(
      { ...upsEnvelope, subject: "Your package was delivered" } as typeof upsEnvelope,
      { logger: (m) => logs.push(m) },
    );
    expect(removed).toEqual([]);
    expect(logs.some((l) => l.includes("untracked package"))).toBe(true);
    expect(logs.some((l) => l.startsWith("warn:"))).toBe(false);
  });
});

describe("isDeliveryNotification", () => {
  it.each([
    "Delivered: Your Amazon package",
    "Your package has been delivered",
    "Your package was delivered",
    "Your order was successfully delivered",
    "Package delivered today",
    "Your shipment was delivered today",
    "Delivery complete for order 123",
  ])("treats %j as delivered", async (subject) => {
    const { isDeliveryNotification } = await import("../src/plugin/mail-action.js");
    expect(isDeliveryNotification(subject)).toBe(true);
  });

  it.each([
    "Your package will be delivered tomorrow",
    "Not delivered — exception",
    "Your package was not delivered",
    "We couldn't deliver your package — it could not be delivered",
    "Delivery attempted: package not delivered",
    "Out for delivery: your package will be delivered today",
    "Your package is expected to be delivered Friday",
    "Delivered by Friday: your order has shipped, arriving soon",
    "Delivery exception",
    "Shipped: your order",
    "",
  ])("does not treat %j as delivered", async (subject) => {
    const { isDeliveryNotification } = await import("../src/plugin/mail-action.js");
    expect(isDeliveryNotification(subject)).toBe(false);
  });
});
