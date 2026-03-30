import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";

// ---- Config from env ----

const PORT = Number(process.env.PORT) || 3456;
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";
const MAX_ENTRIES_PER_USER = Number(process.env.MAX_ENTRIES_PER_USER) || 200;
const MAX_USERS = Number(process.env.MAX_USERS) || 1000;
const API_KEY_PREFIX = process.env.API_KEY_PREFIX || "whk_";
const API_KEY_LENGTH = Number(process.env.API_KEY_LENGTH) || 32;
const CHALLENGE_TOKEN_LENGTH = Number(process.env.CHALLENGE_TOKEN_LENGTH) || 48;
const CHALLENGE_TIMEOUT_MS = Number(process.env.CHALLENGE_TIMEOUT_MS) || 10000;
const DASHBOARD_TITLE = process.env.DASHBOARD_TITLE || "User Metadata Dashboard";
// Optional: pre-register a service on boot (skip challenge for internal use)
const PREAUTH_SERVICE_NAME = process.env.PREAUTH_SERVICE_NAME || "";
const PREAUTH_API_KEY = process.env.PREAUTH_API_KEY || "";
// Optional: protect dashboard with a simple password
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || "";

const app = new Hono();
app.use("/*", cors({ origin: CORS_ORIGIN === "*" ? "*" : CORS_ORIGIN.split(",") }));

// ---- Types ----

interface RegisteredService {
  id: string;
  name: string;
  callbackUrl: string;
  apiKey: string;
  verified: boolean;
  verifiedAt: string | null;
  registeredAt: string;
  challengeToken: string | null;
  lastSeenAt: string | null;
  requestCount: number;
}

interface UserEntry {
  id: string;
  timestamp: string;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: any;
  rawBody: string;
  contentType: string;
  ip: string;
  size: number;
  serviceName: string | null;
  verified: boolean;
}

interface UserRecord {
  userId: string;
  firstSeen: string;
  lastSeen: string;
  entryCount: number;
  entries: UserEntry[];
}

// ---- State ----

const userRecords = new Map<string, UserRecord>();
const services = new Map<string, RegisteredService>(); // apiKey -> service
const servicesById = new Map<string, RegisteredService>(); // id -> service
const wsClients = new Set<any>();

// ---- Helpers ----

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function randomString(length: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let result = "";
  for (let i = 0; i < length; i++) result += chars[Math.floor(Math.random() * chars.length)];
  return result;
}

function generateApiKey(): string {
  return API_KEY_PREFIX + randomString(API_KEY_LENGTH);
}

function generateChallenge(): string {
  return randomString(CHALLENGE_TOKEN_LENGTH);
}

function extractUserId(
  body: any,
  query: Record<string, string>,
  headers: Record<string, string>,
  path: string
): string | null {
  if (body && typeof body === "object") {
    const id =
      body.userId ?? body.user_id ?? body.uid ??
      body.metadata?.userId ?? body.metadata?.user_id ??
      body.data?.userId ?? body.data?.user_id;
    if (id) return String(id);
  }
  if (query.userId || query.user_id || query.uid) return query.userId || query.user_id || query.uid;
  if (headers["x-user-id"]) return headers["x-user-id"];
  const pathParts = path.replace("/webhook", "").split("/").filter(Boolean);
  if (pathParts.length === 1) return pathParts[0];
  if (pathParts[0] === "users" && pathParts[1]) return pathParts[1];
  return null;
}

function getBaseUrl(c: any): string {
  const host = c.req.header("host") || `localhost:${PORT}`;
  const proto = c.req.header("x-forwarded-proto") || "http";
  return `${proto}://${host}`;
}

function sanitizeService(s: RegisteredService) {
  return {
    id: s.id, name: s.name, callbackUrl: s.callbackUrl, apiKey: s.apiKey,
    verified: s.verified, verifiedAt: s.verifiedAt, registeredAt: s.registeredAt,
    lastSeenAt: s.lastSeenAt, requestCount: s.requestCount,
  };
}

// ---- Pre-auth service (skip challenge for internal Flutter app) ----

if (PREAUTH_SERVICE_NAME && PREAUTH_API_KEY) {
  const svc: RegisteredService = {
    id: generateId(),
    name: PREAUTH_SERVICE_NAME,
    callbackUrl: "pre-authorized",
    apiKey: PREAUTH_API_KEY,
    verified: true,
    verifiedAt: new Date().toISOString(),
    registeredAt: new Date().toISOString(),
    challengeToken: null,
    lastSeenAt: null,
    requestCount: 0,
  };
  services.set(PREAUTH_API_KEY, svc);
  servicesById.set(svc.id, svc);
  console.log(`Pre-authorized service: "${PREAUTH_SERVICE_NAME}" with key "${PREAUTH_API_KEY}"`);
}

// ---- Dashboard auth middleware ----

if (DASHBOARD_PASSWORD) {
  app.use("/dashboard/*", async (c, next) => {
    const auth = c.req.header("authorization");
    const cookieHeader = c.req.header("cookie") || "";
    const hasAuthCookie = cookieHeader.includes(`dash_auth=${DASHBOARD_PASSWORD}`);

    // Check query param login
    const url = new URL(c.req.url);
    if (url.searchParams.get("password") === DASHBOARD_PASSWORD) {
      // Set cookie and redirect to clean URL
      url.searchParams.delete("password");
      return new Response(null, {
        status: 302,
        headers: {
          Location: url.pathname,
          "Set-Cookie": `dash_auth=${DASHBOARD_PASSWORD}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`,
        },
      });
    }

    if (hasAuthCookie || auth === `Bearer ${DASHBOARD_PASSWORD}`) {
      return next();
    }

    return new Response("Unauthorized. Append ?password=YOUR_PASSWORD to the URL.", { status: 401 });
  });
}

// ---- Static & Dashboard ----

app.use("/dashboard/*", serveStatic({ root: "./public" }));
app.get("/", (c) => c.redirect("/dashboard/"));

// ---- Dashboard config endpoint (exposes safe config to frontend) ----

app.get("/api/dashboard-config", (c) => {
  return c.json({
    title: DASHBOARD_TITLE,
    webhookUrl: `${getBaseUrl(c)}/webhook`,
    registerUrl: `${getBaseUrl(c)}/api/services/register`,
    maxEntriesPerUser: MAX_ENTRIES_PER_USER,
    maxUsers: MAX_USERS,
    hasPreauth: !!PREAUTH_SERVICE_NAME,
    preauthName: PREAUTH_SERVICE_NAME || null,
  });
});

// ---- Service Registration (Challenge Flow) ----

app.post("/api/services/register", async (c) => {
  const body = await c.req.json();
  const { name, callbackUrl } = body;

  if (!name || !callbackUrl) return c.json({ error: "name and callbackUrl are required" }, 400);

  for (const svc of servicesById.values()) {
    if (svc.name === name) return c.json({ error: `Service "${name}" is already registered` }, 409);
  }

  const id = generateId();
  const apiKey = generateApiKey();
  const challengeToken = generateChallenge();

  const service: RegisteredService = {
    id, name, callbackUrl, apiKey,
    verified: false, verifiedAt: null,
    registeredAt: new Date().toISOString(),
    challengeToken, lastSeenAt: null, requestCount: 0,
  };

  services.set(apiKey, service);
  servicesById.set(id, service);
  broadcastServices();

  let challengeResult: { success: boolean; error?: string } = { success: false };
  try {
    const challengeUrl = new URL(callbackUrl);
    challengeUrl.searchParams.set("challenge", challengeToken);
    const resp = await fetch(challengeUrl.toString(), {
      method: "GET",
      headers: { "User-Agent": "WebhookInspector/1.0" },
      signal: AbortSignal.timeout(CHALLENGE_TIMEOUT_MS),
    });
    const responseText = (await resp.text()).trim();
    if (resp.ok && responseText === challengeToken) {
      service.verified = true;
      service.verifiedAt = new Date().toISOString();
      service.challengeToken = null;
      challengeResult = { success: true };
      broadcastServices();
    } else {
      challengeResult = { success: false, error: `Expected challenge token, got "${responseText.slice(0, 100)}" (status ${resp.status})` };
    }
  } catch (err: any) {
    challengeResult = { success: false, error: `Could not reach ${callbackUrl}: ${err.message}` };
  }

  return c.json({
    service: { id: service.id, name: service.name, apiKey: service.apiKey, verified: service.verified },
    challenge: challengeResult,
    instructions: service.verified
      ? {
          message: "Challenge passed! Service verified.",
          webhookUrl: `${getBaseUrl(c)}/webhook`,
          headerToInclude: { "x-api-key": service.apiKey },
          payloadFormat: { note: "Include userId in the JSON body.", example: { userId: "user_123", metadata: { key: "value" } } },
        }
      : { message: "Challenge failed. Retry or verify manually.", retryUrl: `${getBaseUrl(c)}/api/services/${service.id}/verify` },
  });
});

app.post("/api/services/:id/verify", async (c) => {
  const id = c.req.param("id");
  const service = servicesById.get(id);
  if (!service) return c.json({ error: "Service not found" }, 404);
  if (service.verified) return c.json({ message: "Already verified", service: sanitizeService(service) });

  const challengeToken = generateChallenge();
  service.challengeToken = challengeToken;
  try {
    const challengeUrl = new URL(service.callbackUrl);
    challengeUrl.searchParams.set("challenge", challengeToken);
    const resp = await fetch(challengeUrl.toString(), {
      method: "GET",
      headers: { "User-Agent": "WebhookInspector/1.0" },
      signal: AbortSignal.timeout(CHALLENGE_TIMEOUT_MS),
    });
    const responseText = (await resp.text()).trim();
    if (resp.ok && responseText === challengeToken) {
      service.verified = true;
      service.verifiedAt = new Date().toISOString();
      service.challengeToken = null;
      broadcastServices();
      return c.json({ success: true, message: "Challenge passed!", service: sanitizeService(service) });
    }
    return c.json({ success: false, error: `Expected token, got "${responseText.slice(0, 100)}" (status ${resp.status})` });
  } catch (err: any) {
    return c.json({ success: false, error: `Could not reach callback: ${err.message}` });
  }
});

app.get("/api/services", (c) => c.json(Array.from(servicesById.values()).map(sanitizeService)));

app.delete("/api/services/:id", (c) => {
  const id = c.req.param("id");
  const service = servicesById.get(id);
  if (!service) return c.json({ error: "Service not found" }, 404);
  services.delete(service.apiKey);
  servicesById.delete(id);
  broadcastServices();
  return c.json({ ok: true });
});

// ---- User data APIs ----

app.get("/api/users", (c) => {
  const users = Array.from(userRecords.values()).map((u) => ({
    userId: u.userId, firstSeen: u.firstSeen, lastSeen: u.lastSeen, entryCount: u.entryCount,
  }));
  users.sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime());
  return c.json(users);
});

app.get("/api/users/:userId", (c) => {
  const userId = c.req.param("userId");
  const record = userRecords.get(userId);
  if (!record) return c.json({ error: "User not found" }, 404);
  return c.json(record);
});

app.delete("/api/users", (c) => {
  userRecords.clear();
  broadcast({ type: "clear" });
  return c.json({ ok: true });
});

app.delete("/api/users/:userId", (c) => {
  const userId = c.req.param("userId");
  if (!userRecords.has(userId)) return c.json({ error: "User not found" }, 404);
  userRecords.delete(userId);
  broadcastUsers();
  return c.json({ ok: true });
});

// ---- Webhook endpoint ----

app.all("/webhook", handleWebhook);
app.all("/webhook/*", handleWebhook);

async function handleWebhook(c: any) {
  const apiKey = c.req.header("x-api-key") || "";
  const service = services.get(apiKey);

  if (!apiKey) return c.json({ status: "rejected", error: "Missing x-api-key header. Register via POST /api/services/register" }, 401);
  if (!service) return c.json({ status: "rejected", error: "Invalid API key" }, 403);
  if (!service.verified) {
    return c.json({ status: "rejected", error: "Service not verified. Complete the challenge first.", retryUrl: `${getBaseUrl(c)}/api/services/${service.id}/verify` }, 403);
  }

  const url = new URL(c.req.url);
  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => (query[k] = v));
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((v: string, k: string) => { headers[k] = v; });

  let rawBody = "";
  let body: any = null;
  const contentType = headers["content-type"] || "";
  try {
    rawBody = await c.req.text();
    if (contentType.includes("application/json")) body = JSON.parse(rawBody);
    else if (contentType.includes("application/x-www-form-urlencoded")) body = Object.fromEntries(new URLSearchParams(rawBody));
    else body = rawBody;
  } catch { body = rawBody; }

  const userId = extractUserId(body, query, headers, url.pathname);
  if (!userId) {
    return c.json({ status: "rejected", error: "No userId found. Include userId in JSON body, query param, header (x-user-id), or URL path." }, 400);
  }

  const entry: UserEntry = {
    id: generateId(), timestamp: new Date().toISOString(),
    method: c.req.method, path: url.pathname, query, headers, body, rawBody, contentType,
    ip: c.req.header("x-forwarded-for") || "unknown",
    size: new TextEncoder().encode(rawBody).length,
    serviceName: service.name, verified: true,
  };

  let record = userRecords.get(userId);
  if (!record) {
    if (userRecords.size >= MAX_USERS) {
      return c.json({ status: "rejected", error: `Max users limit (${MAX_USERS}) reached. Clear old data first.` }, 429);
    }
    record = { userId, firstSeen: entry.timestamp, lastSeen: entry.timestamp, entryCount: 0, entries: [] };
    userRecords.set(userId, record);
  }

  record.entries.unshift(entry);
  record.lastSeen = entry.timestamp;
  record.entryCount++;
  if (record.entries.length > MAX_ENTRIES_PER_USER) record.entries.pop();

  service.lastSeenAt = new Date().toISOString();
  service.requestCount++;
  broadcastServices();

  broadcast({
    type: "new_entry", userId, entry,
    userSummary: { userId: record.userId, firstSeen: record.firstSeen, lastSeen: record.lastSeen, entryCount: record.entryCount },
  });

  return c.json({ status: "received", id: entry.id, userId }, 200);
}

// ---- Broadcasting ----

function broadcast(message: any) {
  const data = JSON.stringify(message);
  for (const ws of wsClients) {
    try { ws.send(data); } catch { wsClients.delete(ws); }
  }
}

function broadcastServices() {
  broadcast({ type: "services", data: Array.from(servicesById.values()).map(sanitizeService) });
}

function broadcastUsers() {
  const users = Array.from(userRecords.values()).map((u) => ({
    userId: u.userId, firstSeen: u.firstSeen, lastSeen: u.lastSeen, entryCount: u.entryCount,
  }));
  users.sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime());
  broadcast({ type: "users", data: users });
}

// ---- Server ----

Bun.serve({
  port: PORT,
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (server.upgrade(req)) return undefined;
      return new Response("WebSocket upgrade failed", { status: 500 });
    }
    return app.fetch(req, { ip: server.requestIP(req) });
  },
  websocket: {
    open(ws) {
      wsClients.add(ws);
      const users = Array.from(userRecords.values()).map((u) => ({
        userId: u.userId, firstSeen: u.firstSeen, lastSeen: u.lastSeen, entryCount: u.entryCount,
      }));
      users.sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime());
      ws.send(JSON.stringify({
        type: "init", users,
        services: Array.from(servicesById.values()).map(sanitizeService),
      }));
    },
    message(_ws, _msg) {},
    close(ws) { wsClients.delete(ws); },
  },
});

console.log(`
========================================
  ${DASHBOARD_TITLE}  —  port ${PORT}
========================================
  Dashboard:  http://localhost:${PORT}/
  Webhook:    http://localhost:${PORT}/webhook
  Register:   POST http://localhost:${PORT}/api/services/register
${PREAUTH_SERVICE_NAME ? `  Pre-auth:   "${PREAUTH_SERVICE_NAME}" ready (no challenge needed)` : ""}
${DASHBOARD_PASSWORD ? `  Dashboard:  Protected (use ?password=... to login)` : ""}
========================================
`);
