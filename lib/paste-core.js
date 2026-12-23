// SyncPaste core handler with injected dependencies (storage, fetch, env,
// logger) so every storage-failure scenario is unit-testable.
//
// Storage invariant (the bug this fixes): read, write and delete use the
// SAME backend fallthrough — Redis (when configured) then Netlify Blobs.
// A backend confirming "empty" is different from a backend erroring:
// errors fall through, and if every backend errors the request fails
// loudly (500) instead of returning [] or a fake 201. There is no
// in-memory fallback: per-instance memory is not persistence.

const MAX_ROOM_LENGTH = 128;
const MAX_CONTENT_LENGTH = 6_000_000; // ~4MB file as base64 + overhead
const MAX_FILENAME_LENGTH = 255;
const MAX_PASTES_PER_ROOM = 50;
const MAX_EXPIRY_MS = 366 * 24 * 60 * 60 * 1000;

export class StorageError extends Error {
  constructor(message, failures = []) {
    super(message);
    this.name = "StorageError";
    this.failures = failures;
  }
}

class BackendError extends Error {
  constructor(backend, op, message, status) {
    super(message);
    this.backend = backend;
    this.op = op;
    this.status = status;
  }
}

const withTimeout = (promise, ms) => {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error("storage timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
};

export function createPasteHandler({ env = {}, fetchImpl, getStore, logger = console } = {}) {
  const log = (level, event, fields = {}) => {
    // Structured, secret-free: never log env values, tokens, or content.
    logger[level]?.(JSON.stringify({ level, event, ...fields }));
  };

  // --- Env validation (names only, never values) ---
  const redisUrl = env.UPSTASH_REDIS_REST_URL?.trim();
  const redisToken = env.UPSTASH_REDIS_REST_TOKEN?.trim();
  let redisConfigured = false;
  if (redisUrl && redisToken) {
    try {
      const parsed = new URL(redisUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("bad protocol");
      redisConfigured = true;
    } catch {
      log("warn", "env_invalid", { variable: "UPSTASH_REDIS_REST_URL", effect: "redis disabled, using Blobs" });
    }
  } else if (redisUrl || redisToken) {
    log("warn", "env_incomplete", {
      missing: redisUrl ? "UPSTASH_REDIS_REST_TOKEN" : "UPSTASH_REDIS_REST_URL",
      effect: "redis disabled, using Blobs",
    });
  }

  // --- Backends: each returns { found, pastes } or throws BackendError ---
  const redisBackend = {
    name: "redis",
    async command(op, args) {
      let response;
      try {
        response = await withTimeout(
          fetchImpl(redisUrl, {
            method: "POST",
            headers: { Authorization: `Bearer ${redisToken}`, "Content-Type": "application/json" },
            body: JSON.stringify(args),
          }),
          2000
        );
      } catch (e) {
        throw new BackendError("redis", op, e.message);
      }
      if (!response.ok) {
        throw new BackendError("redis", op, `redis responded ${response.status}`, response.status);
      }
      const data = await response.json().catch(() => null);
      if (!data || "error" in data) {
        throw new BackendError("redis", op, "redis returned an error payload");
      }
      return data.result;
    },
    async get(room) {
      const result = await this.command("read", ["GET", `room_${room}`]);
      if (result == null) return { found: false, pastes: [] };
      const pastes = JSON.parse(result);
      if (!Array.isArray(pastes)) throw new BackendError("redis", "read", "stored value is not an array");
      return { found: true, pastes };
    },
    async set(room, pastes) {
      await this.command("write", ["SET", `room_${room}`, JSON.stringify(pastes)]);
    },
    async delete(room) {
      await this.command("delete", ["DEL", `room_${room}`]);
    },
    async ping() {
      await this.command("ping", ["PING"]);
    },
  };

  const blobsBackend = {
    name: "blobs",
    store() {
      // Strong consistency: read-after-write must work on the fallback path.
      return getStore({ name: "syncpaste-store", consistency: "strong" });
    },
    async get(room) {
      let pastes;
      try {
        pastes = await withTimeout(this.store().getJSON(`room_${room}`), 1500);
      } catch (e) {
        throw new BackendError("blobs", "read", e.message);
      }
      if (pastes == null) return { found: false, pastes: [] };
      if (!Array.isArray(pastes)) throw new BackendError("blobs", "read", "stored value is not an array");
      return { found: true, pastes };
    },
    async set(room, pastes) {
      try {
        await withTimeout(this.store().setJSON(`room_${room}`, pastes), 1500);
      } catch (e) {
        throw new BackendError("blobs", "write", e.message);
      }
    },
    async delete(room) {
      try {
        await withTimeout(this.store().delete(`room_${room}`), 1500);
      } catch (e) {
        throw new BackendError("blobs", "delete", e.message);
      }
    },
    async ping() {
      await this.get("__health__");
    },
  };

  const backends = redisConfigured ? [redisBackend, blobsBackend] : [blobsBackend];
  const describe = (failures) =>
    failures.map((f) => ({ backend: f.backend, op: f.op, status: f.status, message: f.message }));

  // Read: first backend with data wins; confirmed-empty checks the next
  // backend too (data may live in Blobs from an earlier fallback write).
  // Only if EVERY backend errors is this a failure — never a silent [].
  async function readRoom(room) {
    const failures = [];
    let confirmedEmpty = false;
    for (const backend of backends) {
      try {
        const { found, pastes } = await backend.get(room);
        if (found) return { pastes, backend: backend.name, degraded: failures };
        confirmedEmpty = true;
      } catch (e) {
        failures.push(e);
        log("warn", "storage_read_failed", { backend: e.backend, status: e.status, message: e.message });
      }
    }
    if (confirmedEmpty) {
      return { pastes: [], backend: backends[backends.length - 1].name, degraded: failures };
    }
    throw new StorageError("all storage backends failed to read", describe(failures));
  }

  // Write: 201 is only honest after a durable backend confirms, and (for a
  // new paste) a read-back from that same backend contains the paste id.
  async function writeRoom(room, pastes, verifyPasteId) {
    const failures = [];
    for (const backend of backends) {
      try {
        await backend.set(room, pastes);
        if (verifyPasteId) {
          const { found, pastes: stored } = await backend.get(room);
          if (!found || !stored.some((p) => p.id === verifyPasteId)) {
            throw new BackendError(backend.name, "verify", "write not visible on read-back");
          }
        }
        if (failures.length) {
          log("warn", "storage_write_degraded", { backend: backend.name, failed: describe(failures) });
        }
        return { backend: backend.name, degraded: failures };
      } catch (e) {
        failures.push(e);
        log("warn", "storage_write_failed", { backend: e.backend, op: e.op, status: e.status, message: e.message });
      }
    }
    throw new StorageError("all storage backends failed to write", describe(failures));
  }

  // Delete from every backend so a fallback copy cannot resurrect the room.
  async function deleteRoom(room) {
    const failures = [];
    let succeeded = 0;
    for (const backend of backends) {
      try {
        await backend.delete(room);
        succeeded++;
      } catch (e) {
        failures.push(e);
        log("warn", "storage_delete_failed", { backend: e.backend, status: e.status, message: e.message });
      }
    }
    if (!succeeded) throw new StorageError("all storage backends failed to delete", describe(failures));
    return { backend: backends[0].name, degraded: failures };
  }

  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  const json = (body, status, storage) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        ...(storage
          ? {
              "X-SyncPaste-Storage": storage.backend,
              ...(storage.degraded?.length
                ? { "X-SyncPaste-Degraded": storage.degraded.map((f) => f.backend).join(",") }
                : {}),
            }
          : {}),
      },
    });
  const badRequest = (error) => json({ error }, 400);
  const validRoom = (room) =>
    typeof room === "string" && room.length >= 1 && room.length <= MAX_ROOM_LENGTH && !/[\u0000-\u001f]/.test(room);
  const unexpired = (pastes) => {
    const now = Date.now();
    return pastes.filter((p) => !p.expiresAt || new Date(p.expiresAt).getTime() > now);
  };

  return async function handler(req) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
    const url = new URL(req.url);

    try {
      if (req.method === "GET" && url.searchParams.get("health") === "1") {
        const checks = {};
        for (const backend of backends) {
          try {
            await backend.ping();
            checks[backend.name] = { configured: true, ok: true };
          } catch (e) {
            checks[backend.name] = { configured: true, ok: false, status: e.status };
          }
        }
        if (!redisConfigured) checks.redis = { configured: false, ok: false };
        const ok = Object.values(checks).some((c) => c.ok);
        return json({ ok, backends: checks }, ok ? 200 : 503);
      }

      if (req.method === "GET") {
        const room = url.searchParams.get("room");
        if (!validRoom(room)) return badRequest("Missing or invalid room parameter");
        const { pastes, ...storage } = await readRoom(room);
        const filtered = unexpired(pastes);
        if (filtered.length !== pastes.length) {
          // Lazy expiry cleanup; a cleanup failure must not fail the read.
          await writeRoom(room, filtered).catch((e) =>
            log("warn", "expiry_cleanup_failed", { message: e.message })
          );
        }
        return json(filtered, 200, storage);
      }

      if (req.method === "POST") {
        let body;
        try {
          body = await req.json();
        } catch {
          return badRequest("Invalid JSON body");
        }
        const { room, content, type, language, deviceInfo, fileName, expiresAt, clientId } = body ?? {};
        if (!validRoom(room)) return badRequest("Missing or invalid room");
        if (typeof content !== "string" || content.length === 0) return badRequest("Missing content");
        if (content.length > MAX_CONTENT_LENGTH) return json({ error: "Content too large" }, 413);
        if (fileName !== undefined && (typeof fileName !== "string" || fileName.length > MAX_FILENAME_LENGTH)) {
          return badRequest("Invalid fileName");
        }
        if (clientId !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(clientId)) {
          return badRequest("Invalid clientId");
        }
        let validatedExpiry;
        if (expiresAt === undefined) {
          validatedExpiry = new Date(Date.now() + 10 * 60000).toISOString();
        } else if (expiresAt === null) {
          validatedExpiry = null;
        } else {
          const t = new Date(expiresAt).getTime();
          if (Number.isNaN(t) || t <= Date.now() || t > Date.now() + MAX_EXPIRY_MS) {
            return badRequest("Invalid expiresAt");
          }
          validatedExpiry = new Date(t).toISOString();
        }

        const { pastes } = await readRoom(room);
        const existing = unexpired(pastes);

        // Idempotent retry: same clientId returns the already-saved paste.
        if (clientId) {
          const dupe = existing.find((p) => p.id === clientId);
          if (dupe) return json(dupe, 200);
        }

        const allowedTypes = ["text", "code", "prompt", "link", "file"];
        const allowedLanguages = [
          "plaintext", "javascript", "python", "bash", "html", "css", "json", "sql", "yaml", "dockerfile",
        ];
        const newPaste = {
          id: clientId || globalThis.crypto.randomUUID().replace(/-/g, "").substring(0, 12),
          content,
          fileName: fileName || undefined,
          type: allowedTypes.includes(type) ? type : "text",
          language: allowedLanguages.includes(language) ? language : "plaintext",
          deviceInfo: deviceInfo ? String(deviceInfo).substring(0, 100) : "Unknown Device",
          timestamp: new Date().toISOString(),
          expiresAt: validatedExpiry,
        };
        const trimmed = [newPaste, ...existing].slice(0, MAX_PASTES_PER_ROOM);
        const storage = await writeRoom(room, trimmed, newPaste.id);
        return json(newPaste, 201, storage);
      }

      if (req.method === "DELETE") {
        const room = url.searchParams.get("room");
        const id = url.searchParams.get("id");
        if (!validRoom(room)) return badRequest("Missing or invalid room parameter");
        let storage;
        if (id) {
          const { pastes } = await readRoom(room);
          storage = await writeRoom(room, unexpired(pastes).filter((p) => p.id !== id));
        } else {
          storage = await deleteRoom(room);
        }
        return json({ success: true }, 200, storage);
      }

      return json({ error: "Method Not Allowed" }, 405);
    } catch (error) {
      if (error instanceof StorageError) {
        log("error", "storage_unavailable", { message: error.message, failures: error.failures });
        return json(
          { error: "Storage unavailable", message: "Nothing was saved. Please retry." },
          500
        );
      }
      log("error", "handler_error", { message: error.message });
      return json({ error: "Internal Server Error" }, 500);
    }
  };
}
