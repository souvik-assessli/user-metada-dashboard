import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";

const app = new Hono();
app.use("/*", cors());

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

interface CapturedRequest {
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
  serviceId: string | null;
  serviceName: string | null;
  verified: boolean;
}

// ---- State ----

const capturedRequests: CapturedRequest[] = [];
const MAX_REQUESTS = 500;
const services = new Map<string, RegisteredService>(); // keyed by apiKey
const servicesById = new Map<string, RegisteredService>(); // keyed by id
const wsClients = new Set<any>();

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function generateApiKey(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let key = "whk_";
  for (let i = 0; i < 32; i++) key += chars[Math.floor(Math.random() * chars.length)];
  return key;
}

function generateChallenge(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let token = "";
  for (let i = 0; i < 48; i++) token += chars[Math.floor(Math.random() * chars.length)];
  return token;
}

// ---- Static & Dashboard ----

app.use("/dashboard/*", serveStatic({ root: "./public" }));
app.get("/", (c) => c.redirect("/dashboard/"));

// ---- Service Registration ----

// Register a new service — kicks off the challenge flow
app.post("/api/services/register", async (c) => {
  const body = await c.req.json();
  const { name, callbackUrl } = body;

  if (!name || !callbackUrl) {
    return c.json({ error: "name and callbackUrl are required" }, 400);
  }

  // Check for duplicate name
  for (const svc of servicesById.values()) {
    if (svc.name === name) {
      return c.json({ error: `Service "${name}" is already registered` }, 409);
    }
  }

  const id = generateId();
  const apiKey = generateApiKey();
  const challengeToken = generateChallenge();

  const service: RegisteredService = {
    id,
    name,
    callbackUrl,
    apiKey,
    verified: false,
    verifiedAt: null,
    registeredAt: new Date().toISOString(),
    challengeToken,
    lastSeenAt: null,
    requestCount: 0,
  };

  services.set(apiKey, service);
  servicesById.set(id, service);

  broadcastServices();

  // Send the challenge to the callback URL
  let challengeResult: { success: boolean; error?: string } = { success: false };
  try {
    const challengeUrl = new URL(callbackUrl);
    challengeUrl.searchParams.set("challenge", challengeToken);

    const resp = await fetch(challengeUrl.toString(), {
      method: "GET",
      headers: { "User-Agent": "WebhookInspector/1.0" },
      signal: AbortSignal.timeout(10000),
    });

    const responseText = (await resp.text()).trim();

    if (resp.ok && responseText === challengeToken) {
      service.verified = true;
      service.verifiedAt = new Date().toISOString();
      service.challengeToken = null;
      challengeResult = { success: true };
      broadcastServices();
    } else {
      challengeResult = {
        success: false,
        error: `Challenge failed. Expected "${challengeToken}", got "${responseText.slice(0, 100)}" (status ${resp.status})`,
      };
    }
  } catch (err: any) {
    challengeResult = {
      success: false,
      error: `Could not reach ${callbackUrl}: ${err.message}`,
    };
  }

  return c.json({
    service: {
      id: service.id,
      name: service.name,
      apiKey: service.apiKey,
      verified: service.verified,
    },
    challenge: challengeResult,
    instructions: service.verified
      ? {
          message: "Challenge passed! Your service is verified.",
          webhookUrl: `${getBaseUrl(c)}/webhook`,
          headerToInclude: { "x-api-key": service.apiKey },
        }
      : {
          message: "Challenge failed. You can retry or verify manually.",
          retryUrl: `${getBaseUrl(c)}/api/services/${service.id}/verify`,
        },
  });
});

// Retry challenge verification
app.post("/api/services/:id/verify", async (c) => {
  const id = c.req.param("id");
  const service = servicesById.get(id);

  if (!service) return c.json({ error: "Service not found" }, 404);
  if (service.verified) return c.json({ message: "Already verified", service: sanitizeService(service) });

  // Generate a fresh challenge
  const challengeToken = generateChallenge();
  service.challengeToken = challengeToken;

  try {
    const challengeUrl = new URL(service.callbackUrl);
    challengeUrl.searchParams.set("challenge", challengeToken);

    const resp = await fetch(challengeUrl.toString(), {
      method: "GET",
      headers: { "User-Agent": "WebhookInspector/1.0" },
      signal: AbortSignal.timeout(10000),
    });

    const responseText = (await resp.text()).trim();

    if (resp.ok && responseText === challengeToken) {
      service.verified = true;
      service.verifiedAt = new Date().toISOString();
      service.challengeToken = null;
      broadcastServices();
      return c.json({ success: true, message: "Challenge passed!", service: sanitizeService(service) });
    }

    return c.json({
      success: false,
      error: `Expected "${challengeToken}", got "${responseText.slice(0, 100)}" (status ${resp.status})`,
    });
  } catch (err: any) {
    return c.json({ success: false, error: `Could not reach callback: ${err.message}` });
  }
});

// List all registered services
app.get("/api/services", (c) => {
  const list = Array.from(servicesById.values()).map(sanitizeService);
  return c.json(list);
});

// Delete a service
app.delete("/api/services/:id", (c) => {
  const id = c.req.param("id");
  const service = servicesById.get(id);
  if (!service) return c.json({ error: "Service not found" }, 404);

  services.delete(service.apiKey);
  servicesById.delete(id);
  broadcastServices();
  return c.json({ ok: true });
});

function sanitizeService(s: RegisteredService) {
  return {
    id: s.id,
    name: s.name,
    callbackUrl: s.callbackUrl,
    apiKey: s.apiKey,
    verified: s.verified,
    verifiedAt: s.verifiedAt,
    registeredAt: s.registeredAt,
    lastSeenAt: s.lastSeenAt,
    requestCount: s.requestCount,
  };
}

function getBaseUrl(c: any): string {
  const host = c.req.header("host") || `localhost:${port}`;
  const proto = c.req.header("x-forwarded-proto") || "http";
  return `${proto}://${host}`;
}

// ---- Request endpoints ----

app.get("/api/requests", (c) => c.json(capturedRequests));

app.delete("/api/requests", (c) => {
  capturedRequests.length = 0;
  broadcast({ type: "clear" });
  return c.json({ ok: true });
});

// ---- Config for the modal ----

app.get("/api/config", (c) => {
  const baseUrl = getBaseUrl(c);
  return c.json({
    webhookUrl: `${baseUrl}/webhook`,
    registerUrl: `${baseUrl}/api/services/register`,
    challenge: {
      description: "All services must pass a challenge before sending webhooks.",
      flow: [
        "1. Service registers via POST /api/services/register with { name, callbackUrl }",
        "2. This server sends GET <callbackUrl>?challenge=<token> to verify ownership",
        "3. The service must respond with the challenge token as plain text (200 OK)",
        "4. On success, the service receives an API key",
        "5. Include the API key as x-api-key header in all webhook requests",
      ],
      callbackExample: {
        description: "Your service must handle this incoming GET request:",
        request: "GET <your-callback-url>?challenge=abc123xyz...",
        expectedResponse: { status: 200, body: "abc123xyz...", contentType: "text/plain" },
      },
    },
  });
});

// ---- Webhook catch-all ----

app.all("/webhook", handleWebhook);
app.all("/webhook/*", handleWebhook);

async function handleWebhook(c: any) {
  const apiKey = c.req.header("x-api-key") || "";
  const service = services.get(apiKey);

  const isVerified = service?.verified === true;

  // Capture regardless — but mark verified status
  const captured = await captureRequest(c, service || null);

  if (service) {
    service.lastSeenAt = new Date().toISOString();
    service.requestCount++;
    broadcastServices();
  }

  if (!apiKey) {
    return c.json(
      {
        status: "rejected",
        error: "Missing x-api-key header. Register your service first via POST /api/services/register",
      },
      401
    );
  }

  if (!service) {
    return c.json({ status: "rejected", error: "Invalid API key" }, 403);
  }

  if (!isVerified) {
    return c.json(
      {
        status: "rejected",
        error: "Service not verified. Complete the challenge first.",
        retryUrl: `${getBaseUrl(c)}/api/services/${service.id}/verify`,
      },
      403
    );
  }

  return c.json({ status: "received", id: captured.id }, 200);
}

async function captureRequest(c: any, service: RegisteredService | null): Promise<CapturedRequest> {
  const url = new URL(c.req.url);
  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => (query[k] = v));

  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((v: string, k: string) => {
    headers[k] = v;
  });

  let rawBody = "";
  let body: any = null;
  const contentType = headers["content-type"] || "";

  try {
    rawBody = await c.req.text();
    if (contentType.includes("application/json")) {
      body = JSON.parse(rawBody);
    } else if (contentType.includes("application/x-www-form-urlencoded")) {
      body = Object.fromEntries(new URLSearchParams(rawBody));
    } else {
      body = rawBody;
    }
  } catch {
    body = rawBody;
  }

  const captured: CapturedRequest = {
    id: generateId(),
    timestamp: new Date().toISOString(),
    method: c.req.method,
    path: url.pathname,
    query,
    headers,
    body,
    rawBody,
    contentType,
    ip: c.req.header("x-forwarded-for") || "unknown",
    size: new TextEncoder().encode(rawBody).length,
    serviceId: service?.id || null,
    serviceName: service?.name || null,
    verified: service?.verified === true,
  };

  capturedRequests.unshift(captured);
  if (capturedRequests.length > MAX_REQUESTS) capturedRequests.pop();

  broadcast({ type: "new_request", data: captured });
  return captured;
}

// ---- Broadcasting ----

function broadcast(message: any) {
  const data = JSON.stringify(message);
  for (const ws of wsClients) {
    try {
      ws.send(data);
    } catch {
      wsClients.delete(ws);
    }
  }
}

function broadcastServices() {
  const list = Array.from(servicesById.values()).map(sanitizeService);
  broadcast({ type: "services", data: list });
}

// ---- Server ----

const port = Number(process.env.PORT) || 3456;

Bun.serve({
  port,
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
      ws.send(
        JSON.stringify({
          type: "init",
          data: capturedRequests,
          services: Array.from(servicesById.values()).map(sanitizeService),
        })
      );
    },
    message(_ws, _msg) {},
    close(ws) {
      wsClients.delete(ws);
    },
  },
});

console.log(`
========================================
  Webhook Inspector running on port ${port}
========================================

  Dashboard:   http://localhost:${port}/
  Webhook:     http://localhost:${port}/webhook
  Register:    POST http://localhost:${port}/api/services/register

  Services must pass a challenge before
  sending webhooks. Register with:

    curl -X POST http://localhost:${port}/api/services/register \\
      -H "Content-Type: application/json" \\
      -d '{"name": "my-service", "callbackUrl": "https://my-server.com/challenge"}'

========================================
`);
