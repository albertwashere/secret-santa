/* Minimal Upstash Redis client over its REST API, so the project needs no npm packages.
   Vercel's Upstash integration sets one of these two pairs of variables. */
export class StoreError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

export function connection() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new StoreError("no_store", "Redis is not connected to this project");
  return { url, token };
}

export async function redis(...commands) {
  const { url, token } = connection();
  const res = await fetch(url.replace(/\/$/, "") + "/pipeline", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) throw new StoreError("store_error", `Redis answered ${res.status}`);
  return (await res.json()).map(r => {
    if (r.error) throw new StoreError("store_error", r.error);
    return r.result;
  });
}
