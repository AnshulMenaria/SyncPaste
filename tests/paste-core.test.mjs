import { test } from "node:test";
import assert from "node:assert/strict";
import { createPasteHandler } from "../lib/paste-core.js";

// Fakes: shared Maps simulate durable backends across "instances"
// (a fresh handler = a fresh serverless instance).
function fakeBlobs({ fail = false } = {}) {
  const data = new Map();
  const calls = [];
  const getStore = (options) => {
    calls.push(options);
    if (fail) {
      const boom = async () => { throw new Error("Blobs unavailable (fake)"); };
      return { getJSON: boom, setJSON: boom, delete: boom };
    }
    return {
      getJSON: async (k) => (data.has(k) ? JSON.parse(data.get(k)) : null),
      setJSON: async (k, v) => data.set(k, JSON.stringify(v)),
      delete: async (k) => data.delete(k),
    };
  };
  return { data, calls, getStore };
}

function fakeRedis({ mode = "ok" } = {}) {
  const data = new Map();
  const fetchImpl = async (url, init) => {
    if (mode === "unreachable") throw new Error("fetch failed");
    if (mode === "unauthorized") {
      return { ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) };
    }
    const [cmd, key, val] = JSON.parse(init.body);
    let result = null;
    if (cmd === "GET") result = data.has(key) ? data.get(key) : null;
    if (cmd === "SET") { data.set(key, val); result = "OK"; }
    if (cmd === "DEL") { data.delete(key); result = 1; }
    if (cmd === "PING") result = "PONG";
    return { ok: true, status: 200, json: async () => ({ result }) };
  };
  return { data, fetchImpl };
}

const quiet = { warn() {}, error() {} };
const redisEnv = { UPSTASH_REDIS_REST_URL: "https://redis.example", UPSTASH_REDIS_REST_TOKEN: "dummy" };

function makeHandler({ env = {}, blobs, redis }) {
  return createPasteHandler({ env, fetchImpl: redis?.fetchImpl, getStore: blobs.getStore, logger: quiet });
}
const post = (handler, room, content, extra = {}) =>
  handler(new Request("http://local/api/paste", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room, content, type: "text", language: "plaintext", ...extra }),
  }));
const get = (handler, room) => handler(new Request(`http://local/api/paste?room=${room}`));

test("(a) no Redis + Blobs failing: honest 500, never fake 201", async () => {
  const blobs = fakeBlobs({ fail: true });
  const h = makeHandler({ blobs });
  const res = await post(h, "room-a", "hello");
  assert.equal(res.status, 500);
  const getRes = await get(makeHandler({ blobs }), "room-a");
  assert.equal(getRes.status, 500); // not a silent []
});

test("(b) Redis unreachable + Blobs failing: honest 500", async () => {
  const blobs = fakeBlobs({ fail: true });
  const redis = fakeRedis({ mode: "unreachable" });
  const res = await post(makeHandler({ env: redisEnv, blobs, redis }), "room-b", "hello");
  assert.equal(res.status, 500);
});

test("(c) working Redis: POST then GET from a fresh instance", async () => {
  const blobs = fakeBlobs({ fail: true }); // must not be needed
  const redis = fakeRedis();
  const res = await post(makeHandler({ env: redisEnv, blobs, redis }), "room-c", "hello-c");
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("x-syncpaste-storage"), "redis");
  const getRes = await get(makeHandler({ env: redisEnv, blobs, redis }), "room-c");
  const pastes = await getRes.json();
  assert.equal(pastes.length, 1);
  assert.equal(pastes[0].content, "hello-c");
});

test("(d) Redis 401 + Blobs OK: falls through, paste retrievable, degraded flagged", async () => {
  const blobs = fakeBlobs();
  const redis = fakeRedis({ mode: "unauthorized" });
  const res = await post(makeHandler({ env: redisEnv, blobs, redis }), "room-d", "hello-d");
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("x-syncpaste-storage"), "blobs");
  assert.equal(res.headers.get("x-syncpaste-degraded"), "redis");
  const getRes = await get(makeHandler({ env: redisEnv, blobs, redis }), "room-d");
  const pastes = await getRes.json();
  assert.equal(pastes.length, 1);
  assert.equal(pastes[0].content, "hello-d");
  // Blobs must be opened with strong consistency for read-after-write.
  assert.ok(blobs.calls.every((c) => c.consistency === "strong"));
});

test("Redis empty but Blobs has data (earlier fallback): GET finds it", async () => {
  const blobs = fakeBlobs();
  const redis = fakeRedis();
  blobs.data.set("room_room-e", JSON.stringify([
    { id: "x1", content: "from-blobs", timestamp: new Date().toISOString(), expiresAt: null },
  ]));
  const res = await get(makeHandler({ env: redisEnv, blobs, redis }), "room-e");
  const pastes = await res.json();
  assert.equal(pastes.length, 1);
  assert.equal(pastes[0].content, "from-blobs");
});

test("legit empty room: 200 []", async () => {
  const res = await get(makeHandler({ blobs: fakeBlobs() }), "empty-room");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);
});

test("half-configured Redis env: ignored, Blobs used", async () => {
  const blobs = fakeBlobs();
  const h = makeHandler({ env: { UPSTASH_REDIS_REST_URL: "https://redis.example" }, blobs });
  const res = await post(h, "room-f", "hello-f");
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("x-syncpaste-storage"), "blobs");
});

test("clientId dedupe: retry returns existing paste, no duplicate", async () => {
  const blobs = fakeBlobs();
  const first = await post(makeHandler({ blobs }), "room-g", "once", { clientId: "client-1234" });
  assert.equal(first.status, 201);
  const retry = await post(makeHandler({ blobs }), "room-g", "once", { clientId: "client-1234" });
  assert.equal(retry.status, 200);
  const pastes = await (await get(makeHandler({ blobs }), "room-g")).json();
  assert.equal(pastes.length, 1);
});

test("validation: bad room/content/expiry are 400, oversize is 413", async () => {
  const h = makeHandler({ blobs: fakeBlobs() });
  assert.equal((await post(h, "", "x")).status, 400);
  assert.equal((await post(h, "r", "")).status, 400);
  assert.equal((await post(h, "r", "x", { expiresAt: "not-a-date" })).status, 400);
  assert.equal((await post(h, "r", "x".repeat(6_000_001))).status, 413);
});

test("health: reports backend state without secrets", async () => {
  const blobs = fakeBlobs();
  const redis = fakeRedis({ mode: "unauthorized" });
  const h = makeHandler({ env: redisEnv, blobs, redis });
  const res = await h(new Request("http://local/api/paste?health=1"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.backends.redis.ok, false);
  assert.equal(body.backends.redis.status, 401);
  assert.equal(body.backends.blobs.ok, true);
  assert.ok(!JSON.stringify(body).includes("dummy"));
});

test("DELETE room clears fallback copy too (no resurrection)", async () => {
  const blobs = fakeBlobs();
  const redis = fakeRedis({ mode: "unauthorized" });
  await post(makeHandler({ env: redisEnv, blobs, redis }), "room-h", "bye");
  const del = await makeHandler({ env: redisEnv, blobs, redis })(
    new Request("http://local/api/paste?room=room-h", { method: "DELETE" })
  );
  assert.equal(del.status, 200);
  const pastes = await (await get(makeHandler({ blobs }), "room-h")).json();
  assert.deepEqual(pastes, []);
});
