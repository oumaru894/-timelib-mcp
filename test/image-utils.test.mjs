// Hermetic unit tests for image ingestion helpers. No network required.
// Env is set BEFORE the modules load (via dynamic import) so medusa-client
// has valid config and a small size limit for the oversize test.
import test from "node:test";
import assert from "node:assert/strict";

process.env.MEDUSA_BACKEND_URL = "https://timelib-production.up.railway.app";
process.env.MEDUSA_ADMIN_API_KEY = "test_dummy_key";
process.env.MEDUSA_ASSETS_BASE_URL = "https://bucket-production-4a2c.up.railway.app";
process.env.MAX_IMAGE_BYTES = "2000";

const { decodeBase64Image, rehostEntries, describeEntry, dedupeUrls } = await import(
  "../src/image-utils.mjs"
);
const { isAlreadyHosted } = await import("../src/medusa-client.mjs");

// 1x1 transparent PNG.
const PNG_1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

test("decodeBase64Image: plain base64 PNG -> correct type, extension", () => {
  const d = decodeBase64Image(PNG_1x1, "front");
  assert.equal(d.contentType, "image/png");
  assert.equal(d.filename, "front.png");
  assert.ok(d.data.length > 0 && d.data.length < 2000);
});

test("decodeBase64Image: accepts a data: URI prefix", () => {
  const d = decodeBase64Image(`data:image/png;base64,${PNG_1x1}`);
  assert.equal(d.contentType, "image/png");
});

test("decodeBase64Image: sniffs type when declared type is unusable", () => {
  // No/unsupported declared type -> fall back to magic-byte sniff (PNG).
  const d = decodeBase64Image(`data:application/octet-stream;base64,${PNG_1x1}`);
  assert.equal(d.contentType, "image/png");
});

test("decodeBase64Image: trusts a declared allowed type (no sniff override)", () => {
  // Declared jpeg is allowed, so it is trusted as-is; extension follows it.
  const d = decodeBase64Image(`data:image/jpeg;base64,${PNG_1x1}`, "x");
  assert.equal(d.contentType, "image/jpeg");
  assert.equal(d.filename, "x.jpg");
});

test("decodeBase64Image: rejects non-image data", () => {
  const notImage = Buffer.from("this is definitely not an image").toString("base64");
  assert.throws(() => decodeBase64Image(notImage), /unsupported image type/);
});

test("decodeBase64Image: rejects oversized data", () => {
  const big = Buffer.alloc(3000).toString("base64"); // 3000 > 2000 limit
  assert.throws(() => decodeBase64Image(big), /too large/);
});

test("decodeBase64Image: rejects empty input", () => {
  assert.throws(() => decodeBase64Image(""), /empty base64/);
});

test("isAlreadyHosted: true for bucket + backend hosts, false for suppliers", () => {
  assert.equal(
    isAlreadyHosted("https://bucket-production-4a2c.up.railway.app/timelib-assets/x.jpg"),
    true
  );
  assert.equal(isAlreadyHosted("https://timelib-production.up.railway.app/static/y.png"), true);
  assert.equal(isAlreadyHosted("https://img.alicdn.com/abc.jpg"), false);
  assert.equal(isAlreadyHosted("not a url"), false);
});

test("rehostEntries: passes through already-hosted URLs without upload", async () => {
  const hosted = "https://bucket-production-4a2c.up.railway.app/timelib-assets/x.jpg";
  const { urls, failed } = await rehostEntries([hosted]);
  assert.deepEqual(urls, [hosted]);
  assert.equal(failed.length, 0);
});

test("rehostEntries: collects failures instead of throwing", async () => {
  const bad = { base64: Buffer.from("nope").toString("base64") };
  const { urls, failed } = await rehostEntries([bad]);
  assert.equal(urls.length, 0);
  assert.equal(failed.length, 1);
  assert.match(failed[0].error, /unsupported image type/);
});

test("describeEntry: never echoes the full base64 blob", () => {
  const label = describeEntry({ base64: "A".repeat(5000), filename: "pic.png" });
  assert.ok(label.length < 100);
  assert.match(label, /base64\(pic\.png\)/);
});

test("dedupeUrls: removes duplicates, preserves order, drops falsy", () => {
  assert.deepEqual(dedupeUrls(["a", "b", "a", "", null, "c"]), ["a", "b", "c"]);
});
