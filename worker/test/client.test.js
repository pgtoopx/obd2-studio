import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS = path.join(__dirname, "..", "..", "docs");

test("sw.js excludes auth, oauth, api, mcp, and private/no-store/Set-Cookie responses", () => {
  const listeners = {};
  const ctx = {
    URL,
    Response,
    Headers,
    caches: { open: async () => ({}), keys: async () => [], match: async () => null, delete: async () => {} },
    fetch: async () => new Response("ok", { status: 200 }),
    self: {
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      skipWaiting() {},
      clients: { claim: async () => {} },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(DOCS, "sw.js"), "utf8"), ctx);

  for (const p of ["/api/vehicles", "/auth/me", "/oauth/cb", "/mobile-callback", "/mcp", "/.well-known/assetlinks.json"]) {
    let responded = false;
    listeners.fetch({
      request: { url: `https://obd2.cognifycl.online${p}`, method: "GET" },
      respondWith() {
        responded = true;
      },
    });
    assert.equal(responded, false, `Expected SW to bypass ${p}`);
  }

  // Non-cacheable responses rejected by isCacheableResponse.
  const noStore = new Response("secret", { status: 200, headers: { "Cache-Control": "private, no-store" } });
  const setCookie = new Response("ok", { status: 200, headers: { "Set-Cookie": "__Host-obd2_sid=abc" } });
  const publicStatic = new Response("asset", { status: 200, headers: { "Cache-Control": "public, max-age=300" } });
  assert.equal(ctx.isCacheableResponse(noStore), false);
  assert.equal(ctx.isCacheableResponse(setCookie), false);
  assert.equal(ctx.isCacheableResponse(publicStatic), true);
});

test("storage.js isolates recordings and localStorage fallback per account scope", async () => {
  const lsData = new Map();
  const win = {
    indexedDB: null, // exercise localStorage fallback deterministically
    localStorage: {
      get length() {
        return lsData.size;
      },
      key(i) {
        return [...lsData.keys()][i] ?? null;
      },
      getItem(k) {
        return lsData.has(k) ? lsData.get(k) : null;
      },
      setItem(k, v) {
        lsData.set(k, String(v));
      },
      removeItem(k) {
        lsData.delete(k);
      },
    },
  };
  win.window = win;
  vm.createContext(win);
  vm.runInContext(fs.readFileSync(path.join(DOCS, "js", "storage.js"), "utf8"), win);

  win.OBDStorage.setScope("u_alice");
  assert.equal(win.OBDStorage.currentDbName(), "obd2_studio_u_alice");
  await win.OBDStorage.saveRecording({ id: "rec-1", startedAt: "2026-12-29T10:00:00Z", note: "Alice" });
  await win.OBDStorage.appendRawChunk("rec-1", [{ cmd: "010C" }]);

  win.OBDStorage.setScope("u_bob");
  assert.equal(win.OBDStorage.currentDbName(), "obd2_studio_u_bob");
  assert.equal((await win.OBDStorage.listRecordings()).length, 0);
  assert.equal((await win.OBDStorage.getRawChunks("rec-1")).length, 0);

  win.OBDStorage.setScope("guest");
  assert.equal(win.OBDStorage.currentDbName(), "obd2_studio_db");
  assert.equal((await win.OBDStorage.listRecordings()).length, 0);

  win.OBDStorage.setScope("u_alice");
  assert.equal((await win.OBDStorage.listRecordings()).length, 1);
  assert.equal((await win.OBDStorage.getRawChunks("rec-1")).length, 1);
});

test("state.js pins AUTH_API_ORIGIN so credentials never leak to custom cloudUrl or bridgeUrl", async () => {
  const src = fs.readFileSync(path.join(DOCS, "js", "state.js"), "utf8");
  assert.ok(src.includes("const AUTH_API_ORIGIN ="));
  assert.ok(src.includes("function isPinnedAuthOrigin("));
  assert.ok(src.includes("if (isAuthTarget)"));
  assert.ok(src.includes('fetchOpts.credentials = "include"'));
  assert.ok(
    src.indexOf("if (isNative) return \"https://obd2.cognifycl.online\"") <
      src.indexOf('host === "127.0.0.1" || host === "localhost"'),
    "Capacitor native check must run before localhost check"
  );
});
