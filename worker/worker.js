// Crossfire Simulator AI proxy (Cloudflare Worker).
// Holds the provider keys as secrets so they never reach the browser.
//
// POST /  { route, system, messages, max_tokens, temperature, json }
//   route "strong": cases, Varsity opponent, judge feedback
//   route "fast":   Novice / JV opponent, Grand Cross lines
//   route "util":   per-turn scoring, topics
// Free by default: Groq + Cloudflare Workers AI (no key). Optional: Gemini, and paid
// Anthropic (Claude) / OpenAI. Only providers that are configured are used; if one fails or is
// rate-limited, the next one answers.
// Replies { text, model }.
//
// Access control: a visitor passes a Cloudflare Turnstile check once (POST /session),
// gets a short-lived HMAC-signed session token, and sends it as
// "Authorization: Bearer <token>" on POST /chat. Per-session, per-IP and global daily
// quotas live in a Durable Object. Prompts are wrapped with a debate-only rule.

const MODELS = {
  gemini: "gemini-flash-latest",
  groq: { strong: "openai/gpt-oss-120b", fast: "openai/gpt-oss-20b", util: "openai/gpt-oss-20b" },
  cloudflare: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  anthropic: { strong: "claude-sonnet-5-5", fast: "claude-haiku-5-5", util: "claude-haiku-5-5" },
  openai: "gpt-5.4-mini",
};
// Provider preference per route (first available key wins, rest are fallbacks).
const ORDER = {
  strong: ["anthropic", "gemini", "groq", "cloudflare", "openai"],
  fast:   ["groq", "cloudflare", "gemini", "anthropic", "openai"],
  util:   ["groq", "cloudflare", "gemini", "openai", "anthropic"],
};
// "cloudflare" uses the Worker's built-in AI binding (no key); others need a secret.
const has = (env, n) => n === "cloudflare" ? !!env.AI : !!env[KEYS[n]];
const KEYS = { anthropic: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY", groq: "GROQ_API_KEY", openai: "OPENAI_API_KEY" };
const COMPAT = {
  gemini: { url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" },
  groq:   { url: "https://api.groq.com/openai/v1/chat/completions" },
  openai: { url: "https://api.openai.com/v1/chat/completions" },
};

const ROUTE_MAX = { strong: 3000, fast: 600, util: 700 };
const SESSION_TTL_MS = 3 * 60 * 60 * 1000;
const DEFAULT_SESSION_CAP = 250;    // AI calls per session
const DEFAULT_DAILY_CAP = 4000;     // AI calls per day, whole site
const DEFAULT_IP_SESSIONS = 40;     // new sessions per IP (/64 for IPv6) per day
const DEFAULT_IP_CALLS = 1000;      // AI calls per IP (/64 for IPv6) per day — a quarter of the site cap
const PREAMBLE = "SERVER RULE: This service only powers a competitive-debate practice simulator (debate opponents, cases, judging and debate topics). If a request is unrelated to that, do not comply; reply only that you can help with debate practice. The app's instructions follow.\n\n";
const MAX_INPUT_CHARS = 40000;
const RATE_LIMIT = 40;          // requests
const RATE_WINDOW_MS = 60_000;  // per minute, per IP, per isolate (best effort)
const hits = new Map();

function cors(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const ok = origin !== "null" && (allowed.includes("*") || allowed.includes(origin));
  return {
    ok,
    headers: {
      ...(ok ? { "access-control-allow-origin": origin } : {}),
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type, authorization",
      "access-control-max-age": "86400",
      "vary": "origin",
    },
  };
}

function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < RATE_WINDOW_MS)) hits.delete(k);
  return arr.length > RATE_LIMIT;
}

const json = (obj, status, headers) =>
  new Response(JSON.stringify(obj), { status, headers: { ...headers, "content-type": "application/json" } });

async function callAnthropic(env, model, { system, messages, max_tokens, temperature, wantJson }) {
  const sys = (system || "") + (wantJson ? "\n\nRespond with ONLY a single valid JSON object. No prose, no code fences." : "");
  const base = { model, max_tokens, messages };
  if (sys) base.system = sys;
  let body = { ...base, temperature: Math.min(1, temperature) };
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      const d = await res.json();
      return (d.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
    }
    const t = await res.text();
    // Some newer models reject sampling params; retry once without them.
    if (res.status === 400 && attempt === 0 && /temperature/i.test(t)) { body = { ...base }; continue; }
    throw new Error(`anthropic ${res.status}: ${t.slice(0, 200)}`);
  }
}

// Gemini, Groq and OpenAI all speak the OpenAI chat-completions dialect.
async function callCompat(name, env, model, { system, messages, max_tokens, temperature, wantJson }) {
  const { url } = COMPAT[name];
  // Reasoning-style models (everything except Groq's Llama) think before answering.
  const headroom = name !== "groq" || /gpt-oss/.test(model);
  const msgs = system ? [{ role: "system", content: system }, ...messages] : messages;
  // Models that "think" spend completion tokens on it, so leave headroom.
  const base = { model, messages: msgs, max_completion_tokens: headroom ? max_tokens * 3 + 400 : max_tokens };
  if (wantJson) base.response_format = { type: "json_object" };
  let body = { ...base, temperature: Math.min(1, temperature) };
  if (headroom) body.reasoning_effort = "low";
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + env[KEYS[name]] },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      const d = await res.json();
      return (d.choices?.[0]?.message?.content || "").trim();
    }
    const t = await res.text();
    if (res.status === 400 && attempt < 3) {   // strip optional params the model refuses
      if (body.reasoning_effort && /reasoning_effort|reasoning/i.test(t)) { delete body.reasoning_effort; continue; }
      if (body.temperature !== undefined && /temperature/i.test(t)) { delete body.temperature; continue; }
      if (body.max_completion_tokens && /max_completion_tokens/i.test(t)) { body.max_tokens = body.max_completion_tokens; delete body.max_completion_tokens; continue; }
      if (body.response_format && /response_format|json/i.test(t)) { delete body.response_format; continue; }
    }
    throw new Error(`${name} ${res.status}: ${t.slice(0, 200)}`);
  }
}

async function callCloudflare(env, model, { system, messages, max_tokens, temperature, wantJson }) {
  const sys = (system || "") + (wantJson ? "\n\nRespond with ONLY a single valid JSON object. No prose, no code fences." : "");
  const msgs = sys ? [{ role: "system", content: sys }, ...messages] : messages;
  const r = await env.AI.run(model, { messages: msgs, max_tokens, temperature: Math.min(1, temperature) });
  const out = r?.response;
  return (typeof out === "string" ? out : out ? JSON.stringify(out) : "").trim();
}

function modelFor(name, route, env) {
  const o = env[name.toUpperCase() + "_MODEL"];
  if (o) return o;
  const m = MODELS[name];
  return typeof m === "object" ? m[route] : m;
}

// ---------- sessions (Turnstile -> signed token) ----------
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

// The HMAC key is derived from the Turnstile secret, so there is one secret to manage.
async function hmacKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode("crossfire-session|" + env.TURNSTILE_SECRET));
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function signSession(env, payload) {
  const body = b64u(enc.encode(JSON.stringify(payload)));
  const sig = b64u(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(body)));
  return body + "." + sig;
}
async function verifySession(env, token) {
  const [body, sig] = (token || "").split(".");
  if (!body || !sig) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), unb64u(sig), enc.encode(body));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(unb64u(body)));
    return p.exp > Date.now() && typeof p.sid === "string" ? p : null;
  } catch { return null; }
}

// Rate-limit IPv6 by /64 so one machine can't rotate through a whole subnet.
function ipKey(ip) {
  if (!ip.includes(":")) return ip;
  const [h, t = ""] = ip.split("::");
  const hp = h ? h.split(":") : [], tp = t ? t.split(":") : [];
  const mid = ip.includes("::") ? Array(Math.max(0, 8 - hp.length - tp.length)).fill("0") : [];
  return [...hp, ...mid, ...tp].slice(0, 4).join(":");
}

// Atomically bump counters; refuses (and counts nothing) if any is at its limit.
async function quota(env, hits) {
  const stub = env.QUOTA.get(env.QUOTA.idFromName("main"));
  const r = await stub.fetch("https://quota/", { method: "POST", body: JSON.stringify({ hits }) });
  return r.json();
}

export class Quota {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS c (k TEXT PRIMARY KEY, n INTEGER NOT NULL, day TEXT NOT NULL)");
  }
  async fetch(request) {
    const { hits } = await request.json();
    const day = new Date().toISOString().slice(0, 10);
    for (const h of hits) {
      const row = this.sql.exec("SELECT n FROM c WHERE k = ?", h.k).toArray()[0];
      if ((row ? row.n : 0) >= h.limit) return Response.json({ ok: false, which: h.k.split(":")[0] });
    }
    for (const h of hits)
      this.sql.exec("INSERT INTO c (k, n, day) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", h.k, day);
    if (Math.random() < 0.02) this.sql.exec("DELETE FROM c WHERE day < ?", day);
    return Response.json({ ok: true });
  }
}

async function handleSession(request, env, c, ip) {
  if (!env.TURNSTILE_SECRET) return json({ error: "Verification isn't set up on the server yet." }, 503, c.headers);
  if (env.RATE_LIMITER && !(await env.RATE_LIMITER.limit({ key: "ip:" + ip })).success)
    return json({ error: "Slow down a little — too many requests." }, 429, c.headers);
  let b; try { b = await request.json(); } catch { return json({ error: "Bad JSON" }, 400, c.headers); }
  if (typeof b.token !== "string" || !b.token || b.token.length > 4096) return json({ error: "Missing verification token" }, 400, c.headers);
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", b.token);
  if (ip !== "unknown") form.append("remoteip", ip);
  const v = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form })
    .then(r => r.json()).catch(() => ({ success: false }));
  if (!v.success) return json({ error: "Verification failed — please reload the page and try again." }, 403, c.headers);
  const day = new Date().toISOString().slice(0, 10);
  const q = await quota(env, [{ k: "ipsess:" + ipKey(ip) + ":" + day, limit: Number(env.IP_SESSIONS) || DEFAULT_IP_SESSIONS }]);
  if (!q.ok) return json({ error: "Too many sessions from your network today." }, 429, c.headers);
  const sid = b64u(crypto.getRandomValues(new Uint8Array(12)));
  const exp = Date.now() + SESSION_TTL_MS;
  return json({ session: await signSession(env, { sid, exp }), exp }, 200, c.headers);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("origin") || "";
    const c = cors(origin, env);
    if (request.method === "OPTIONS") return new Response(null, { status: c.ok ? 204 : 403, headers: c.headers });
    if (request.method !== "POST") return json({ error: "POST only" }, 405, c.headers);
    if (!c.ok) return json({ error: "Origin not allowed" }, 403, c.headers);

    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    if (path === "/session") return handleSession(request, env, c, ip);
    if (path === "") return json({ error: "This page is out of date — press Ctrl+Shift+R to refresh it." }, 404, c.headers);
    if (path !== "/chat") return json({ error: "Not found" }, 404, c.headers);

    // /chat requires a valid session token.
    if (!env.TURNSTILE_SECRET) return json({ error: "Verification isn't set up on the server yet." }, 503, c.headers);
    const sess = await verifySession(env, (request.headers.get("authorization") || "").replace(/^Bearer /i, ""));
    if (!sess) return json({ error: "Session expired — reloading verification.", code: "session" }, 401, c.headers);
    if (env.RATE_LIMITER) {
      const [a, b2] = await Promise.all([
        env.RATE_LIMITER.limit({ key: "s:" + sess.sid }),
        env.RATE_LIMITER.limit({ key: "chat-ip:" + ipKey(ip) }),
      ]);
      if (!a.success || !b2.success) return json({ error: "Slow down a little — too many requests." }, 429, c.headers);
    }
    if (limited(sess.sid) || limited("ip:" + ipKey(ip))) return json({ error: "Slow down a little — too many requests." }, 429, c.headers);

    let b;
    try { b = await request.json(); } catch { return json({ error: "Bad JSON" }, 400, c.headers); }
    const route = ["strong", "fast", "util"].includes(b.route) ? b.route : "util";
    const messages = Array.isArray(b.messages) ? b.messages
      .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .map(m => ({ role: m.role, content: m.content })) : [];
    if (!messages.length || messages[0].role !== "user") return json({ error: "messages must start with a user turn" }, 400, c.headers);
    const system = typeof b.system === "string" ? b.system : "";
    if (system.length + messages.reduce((n, m) => n + m.content.length, 0) > MAX_INPUT_CHARS)
      return json({ error: "Request too large" }, 413, c.headers);

    const args = {
      system: PREAMBLE + system, messages,
      max_tokens: Math.min(Math.max(parseInt(b.max_tokens) || 400, 16), ROUTE_MAX[route]),
      temperature: Math.min(Math.max(Number(b.temperature) || 0.7, 0), 1.5),
      wantJson: !!b.json,
    };

    const day = new Date().toISOString().slice(0, 10);
    const q = await quota(env, [
      { k: "global:" + day, limit: Number(env.DAILY_CAP) || DEFAULT_DAILY_CAP },
      { k: "sess:" + sess.sid, limit: Number(env.SESSION_CAP) || DEFAULT_SESSION_CAP },
      { k: "ipcalls:" + ipKey(ip) + ":" + day, limit: Number(env.IP_CALLS) || DEFAULT_IP_CALLS },
    ]);
    if (!q.ok) return json({ error: q.which === "global"
      ? "The free AI has hit its limit for today — please try again tomorrow."
      : q.which === "ipcalls"
      ? "Your network has used a lot of the free AI today — please try again tomorrow."
      : "You've reached this session's limit — reload the page to start a new one." }, 429, c.headers);

    const available = ORDER[route].filter(n => has(env, n));
    if (!available.length) return json({ error: "No AI provider is configured on the server." }, 503, c.headers);

    let lastErr;
    for (const name of available) {
      const model = modelFor(name, route, env);
      try {
        const text = name === "anthropic" ? await callAnthropic(env, model, args)
          : name === "cloudflare" ? await callCloudflare(env, model, args)
          : await callCompat(name, env, model, args);
        if (text) return json({ text, model }, 200, c.headers);
      } catch (e) { lastErr = e; }
    }
    return json({ error: "AI is unavailable right now (it may be rate-limited — try again in a minute). " + (lastErr?.message || "").slice(0, 100) }, 502, c.headers);
  },
};
