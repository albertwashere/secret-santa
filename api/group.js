import { randomBytes, randomInt } from "node:crypto";
import { connection, redis } from "./_store.js";

/* One endpoint, POST /api/group with {action}:
     organizer:   create, admin, close, unlock, pairs   (recognised by the ss_admin cookie)
     participant: status, claim                         (recognised by a token kept on the phone and in a cookie)
   ss:g:<id>  JSON {names, to, budget, when, key}; to[i] = index of the person i gives to
   ss:c:<id>  hash  person index -> token of the phone that claimed it */
const TTL = 60 * 60 * 24 * 180;
const ID = /^[0-9a-f]{24}$/, TOKEN = /^[0-9a-f]{32}$/;
const G = id => "ss:g:" + id, C = id => "ss:c:" + id;

const json = (body, status = 200, cookies = []) => {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  cookies.forEach(c => headers.append("Set-Cookie", c));
  return new Response(JSON.stringify(body), { status, headers });
};
const fail = (error, status) => json({ error }, status);

const cookiesOf = req => Object.fromEntries((req.headers.get("cookie") || "").split(/;\s*/).filter(Boolean)
  .map(c => { const i = c.indexOf("="); return [c.slice(0, i), c.slice(i + 1)] }));
/* Set by the server on purpose: Safari deletes localStorage after a week without a visit. */
const cookie = (req, name, value) => {
  const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(req.headers.get("host") || "");
  return `${name}=${value}; Path=/api/group; HttpOnly; SameSite=Lax; Max-Age=${value ? TTL : 0}${local ? "" : "; Secure"}`;
};

async function load(id) {
  if (!ID.test(id || "")) return null;
  const [raw, flat] = await redis(["GET", G(id)], ["HGETALL", C(id)]);
  if (!raw) return null;
  const claims = {};
  for (let i = 0; i < (flat || []).length; i += 2) claims[flat[i]] = flat[i + 1];
  return { ...JSON.parse(raw), id, claims };
}
async function loadAdmin(req) {
  const [id, key] = (cookiesOf(req).ss_admin || "").split(".");
  const g = await load(id);
  return g && key === g.key ? g : null;
}
const takenOf = g => g.names.filter((_, i) => i in g.claims);

/* One shuffled circle: everyone gives to the next person, so nobody gets themselves and nobody swaps. */
function circle(n) {
  const order = Array.from({ length: n }, (_, i) => i), to = [];
  for (let i = n - 1; i > 0; i--) { const j = randomInt(i + 1); [order[i], order[j]] = [order[j], order[i]] }
  order.forEach((p, i) => { to[p] = order[(i + 1) % n] });
  return to;
}

const actions = {
  async create(req, b) {
    const text = (v, max) => typeof v === "string" ? v.trim().slice(0, max) : "";
    const names = Array.isArray(b.names) ? b.names.map(n => text(n, 40)) : [];
    const unique = new Set(names.map(n => n.toLowerCase()));
    if (names.length < 3 || names.length > 30 || names.some(n => !n) || unique.size !== names.length) return fail("bad_names", 400);
    const old = await loadAdmin(req);
    const id = randomBytes(12).toString("hex"), key = randomBytes(16).toString("hex");
    const group = { names, to: circle(names.length), budget: text(b.budget, 60), when: text(b.when, 60), key };
    const commands = [["SET", G(id), JSON.stringify(group), "EX", TTL]];
    if (old) commands.push(["DEL", G(old.id), C(old.id)]);
    await redis(...commands);
    return json({ id, names, budget: group.budget, when: group.when, taken: [] }, 200, [cookie(req, "ss_admin", `${id}.${key}`)]);
  },

  async admin(req) {
    const g = await loadAdmin(req);
    return json(g ? { id: g.id, names: g.names, budget: g.budget, when: g.when, taken: takenOf(g) } : { id: null });
  },

  async close(req) {
    const g = await loadAdmin(req);
    if (g) await redis(["DEL", G(g.id), C(g.id)]);
    return json({ id: null }, 200, [cookie(req, "ss_admin", "")]);
  },

  async unlock(req, b) {
    const g = await loadAdmin(req);
    if (!g) return fail("not_found", 404);
    const i = g.names.indexOf(b.name);
    if (i < 0) return fail("bad_name", 400);
    await redis(["HDEL", C(g.id), String(i)]);
    return json({ taken: takenOf(g).filter(n => n !== b.name) });
  },

  async pairs(req) {
    const g = await loadAdmin(req);
    return g ? json({ pairs: g.names.map((n, i) => [n, g.names[g.to[i]]]) }) : fail("not_found", 404);
  },

  async status(req, b) {
    const g = await load(b.id);
    if (!g) return fail("not_found", 404);
    const saved = cookiesOf(req)["ss_" + g.id];
    const mine = Object.keys(g.claims).find(i => g.claims[i] === saved || g.claims[i] === b.token);
    return json({
      names: g.names, taken: takenOf(g), budget: g.budget, when: g.when,
      me: mine === undefined ? null : { name: g.names[mine], to: g.names[g.to[mine]] },
      released: !!saved && mine === undefined
    });
  },

  async claim(req, b) {
    if (!TOKEN.test(b.token || "")) return fail("bad_token", 400);
    const g = await load(b.id);
    if (!g) return fail("not_found", 404);
    const i = g.names.indexOf(b.name);
    if (i < 0) return fail("bad_name", 400);
    const other = Object.keys(g.claims).find(k => g.claims[k] === b.token && +k !== i);
    if (other !== undefined) return fail("already_drew", 409);
    /* HSETNX is atomic: when two phones pick the same name at once, only one gets it. */
    const [, owner] = await redis(["HSETNX", C(g.id), String(i), b.token], ["HGET", C(g.id), String(i)], ["EXPIRE", C(g.id), TTL]);
    if (owner !== b.token) return fail("taken", 409);
    return json({ name: g.names[i], to: g.names[g.to[i]] }, 200, [cookie(req, "ss_" + g.id, b.token)]);
  }
};

export async function POST(req) {
  let body;
  try { body = await req.json() } catch { return fail("bad_request", 400) }
  if (!body || !Object.hasOwn(actions, body.action)) return fail("bad_request", 400);
  try { connection(); return await actions[body.action](req, body) }
  catch (e) {
    console.error(e);
    return fail(e.code === "no_store" ? "no_store" : "store_error", 503);
  }
}
