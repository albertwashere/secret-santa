import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { connection, redis } from "./_store.js";

/* One endpoint, POST /api/group with {action}:
     organizer:   pin, then admin, create, reshuffle, unlock, pairs, close   (the PIN is the ADMIN_PIN variable in Vercel)
     participant: status, claim            (recognised by a token kept on the phone and in a cookie)
   ss:admin   id of the current group
   ss:s:<t>   organizer session opened with the PIN
   ss:f:<ip>  PIN attempts in the last 15 minutes; ss:f counts everyone's
   ss:g:<id>  JSON {names, to, round}; to[i] = index of the person i gives to; round grows with every reshuffle
   ss:c:<id>  hash  "round:person index" -> token of the phone that claimed it (round 0 has no prefix) */
const TTL = 60 * 60 * 24 * 180;
const ID = /^[0-9a-f]{24}$/, TOKEN = /^[0-9a-f]{32}$/;
const SESSION = 60 * 60 * 24, TRIES = 5, LOCK = 60 * 15, TRIES_ALL = 60;
const ADMIN = "ss:admin", S = t => "ss:s:" + t;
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
const cookie = (req, name, value, age = TTL) => {
  const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(req.headers.get("host") || "");
  return `${name}=${value}; Path=/api/group; HttpOnly; SameSite=Lax; Max-Age=${value ? age : 0}${local ? "" : "; Secure"}`;
};

async function load(id) {
  if (!ID.test(id || "")) return null;
  const [raw, flat] = await redis(["GET", G(id)], ["HGETALL", C(id)]);
  if (!raw) return null;
  const g = { round: 0, ...JSON.parse(raw), id, claims: {} };
  for (let i = 0; i < (flat || []).length; i += 2) {
    const [n, round] = flat[i].split(":").reverse();
    if (+(round || 0) === g.round) g.claims[n] = flat[i + 1];
  }
  return g;
}
const field = (g, i) => g.round ? `${g.round}:${i}` : String(i);
const stored = ({ id, claims, ...g }) => JSON.stringify(g);

async function isOrganizer(req) {
  const t = cookiesOf(req).ss_pin;
  return TOKEN.test(t || "") && (await redis(["GET", S(t)]))[0] !== null;
}
async function loadAdmin(req) {
  const [current] = await redis(["GET", ADMIN]);
  if (current) return load(current);
  /* Groups made before the PIN existed are known only to the browser that created them. */
  const [id, key] = (cookiesOf(req).ss_admin || "").split(".");
  const g = await load(id);
  if (!g || !g.key || key !== g.key) return null;
  await redis(["SET", ADMIN, g.id, "EX", TTL, "NX"]);
  return g;
}
const takenOf = g => g.names.filter((_, i) => i in g.claims);

/* One shuffled circle: everyone gives to the next person, so nobody gets themselves and nobody swaps. */
function circle(n) {
  const order = Array.from({ length: n }, (_, i) => i), to = [];
  for (let i = n - 1; i > 0; i--) { const j = randomInt(i + 1); [order[i], order[j]] = [order[j], order[i]] }
  order.forEach((p, i) => { to[p] = order[(i + 1) % n] });
  return to;
}
/* New pairs: nobody keeps the old one. Under 5 people that leaves almost no choice, so there the circle only has to differ. */
function recircle(old) {
  const n = old.length, most = n < 5 ? n - 1 : 0;
  let to;
  do to = circle(n); while (to.filter((x, i) => x === old[i]).length > most);
  return to;
}
const sha = v => createHash("sha256").update(String(v)).digest();
const pairsOf = g => g.names.map((n, i) => [n, g.names[g.to[i]]]);

const actions = {
  async pin(req, b) {
    const mine = "ss:f:" + (req.headers.get("x-real-ip") || "local"), all = "ss:f";
    const [, tries, wait, , total] = await redis(
      ["SET", mine, 0, "EX", LOCK, "NX"], ["INCR", mine], ["TTL", mine],
      ["SET", all, 0, "EX", LOCK, "NX"], ["INCR", all]);
    const locked = () => json({ error: "locked", minutes: Math.max(1, Math.ceil(wait / 60)) }, 429);
    if (tries > TRIES || total > TRIES_ALL) return locked();
    if (!timingSafeEqual(sha(b.pin), sha(process.env.ADMIN_PIN))) return tries === TRIES ? locked() : json({ error: "wrong_pin", left: TRIES - tries }, 403);
    const t = randomBytes(16).toString("hex");
    await redis(["SET", S(t), 1, "EX", SESSION], ["DEL", mine]);
    return json({ ok: true }, 200, [cookie(req, "ss_pin", t, SESSION)]);
  },

  async create(req, b) {
    const names = Array.isArray(b.names) ? b.names.map(n => typeof n === "string" ? n.trim().slice(0, 40) : "") : [];
    const unique = new Set(names.map(n => n.toLowerCase()));
    if (names.length < 3 || names.length > 30 || names.some(n => !n) || unique.size !== names.length) return fail("bad_names", 400);
    const old = await loadAdmin(req);
    const id = randomBytes(12).toString("hex");
    const commands = [["SET", G(id), JSON.stringify({ names, to: circle(names.length), round: 0 }), "EX", TTL], ["SET", ADMIN, id, "EX", TTL]];
    if (old) commands.push(["DEL", G(old.id), C(old.id)]);
    await redis(...commands);
    return json({ id, names, taken: [] });
  },

  async admin(req) {
    const g = await loadAdmin(req);
    return json(g ? { id: g.id, names: g.names, taken: takenOf(g) } : { id: null });
  },

  async close(req) {
    const g = await loadAdmin(req);
    await redis(["DEL", ADMIN, ...(g ? [G(g.id), C(g.id)] : [])]);
    return json({ id: null }, 200, [cookie(req, "ss_admin", "")]);
  },

  /* Same link, new pairs. Earlier draws no longer count, so everyone draws again. */
  async reshuffle(req, b) {
    const g = await loadAdmin(req);
    if (!g) return fail("not_found", 404);
    const next = { ...g, to: recircle(g.to), round: g.round + 1 };
    await redis(["SET", G(g.id), stored(next), "EX", TTL, "XX"], ["DEL", C(g.id)]);
    return json({ taken: [], pairs: b.show ? pairsOf(next) : null });
  },

  async unlock(req, b) {
    const g = await loadAdmin(req);
    if (!g) return fail("not_found", 404);
    const i = g.names.indexOf(b.name);
    if (i < 0) return fail("bad_name", 400);
    await redis(["HDEL", C(g.id), field(g, i)]);
    return json({ taken: takenOf(g).filter(n => n !== b.name) });
  },

  async pairs(req) {
    const g = await loadAdmin(req);
    return g ? json({ pairs: pairsOf(g) }) : fail("not_found", 404);
  },

  async status(req, b) {
    const g = await load(b.id);
    if (!g) return fail("not_found", 404);
    const saved = cookiesOf(req)["ss_" + g.id];
    const mine = Object.keys(g.claims).find(i => g.claims[i] === saved || g.claims[i] === b.token);
    return json({
      names: g.names, taken: takenOf(g),
      me: mine === undefined ? null : { name: g.names[mine], to: g.names[g.to[mine]] }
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
    const [, owner, , now] = await redis(["HSETNX", C(g.id), field(g, i), b.token], ["HGET", C(g.id), field(g, i)], ["EXPIRE", C(g.id), TTL], ["GET", G(g.id)]);
    /* The organizer reshuffled or closed the group in the meantime: these pairs are no longer the real ones. */
    if (!now || (JSON.parse(now).round || 0) !== g.round) return fail("reshuffled", 409);
    if (owner !== b.token) return fail("taken", 409);
    return json({ name: g.names[i], to: g.names[g.to[i]] }, 200, [cookie(req, "ss_" + g.id, b.token)]);
  }
};

export async function POST(req) {
  let body;
  try { body = await req.json() } catch { return fail("bad_request", 400) }
  if (!body || !Object.hasOwn(actions, body.action)) return fail("bad_request", 400);
  try {
    connection();
    if (body.action !== "status" && body.action !== "claim") {
      if (!process.env.ADMIN_PIN) return fail("no_pin", 503);
      if (body.action !== "pin" && !await isOrganizer(req)) return fail("pin", 401);
    }
    return await actions[body.action](req, body);
  } catch (e) {
    console.error(e);
    return fail(e.code === "no_store" ? "no_store" : "store_error", 503);
  }
}
