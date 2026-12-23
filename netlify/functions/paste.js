import { getStore } from "@netlify/blobs";
import { createPasteHandler } from "../../lib/paste-core.js";

// Thin adapter: all logic lives in lib/paste-core.js (unit-tested).
// Storage: Upstash Redis when UPSTASH_REDIS_REST_URL/TOKEN are set and
// valid, otherwise Netlify Blobs; failures fall through symmetrically
// and surface as 500 instead of silently losing pastes.
export default async (req) => {
  const handler = createPasteHandler({
    env: process.env,
    fetchImpl: fetch,
    getStore,
    logger: console,
  });
  return handler(req);
};
