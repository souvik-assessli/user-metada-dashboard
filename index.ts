import { Hono } from "hono";
import { serveStatic } from "hono/bun";

const app = new Hono();

// In-memory store of captured requests (last 500)
const capturedRequests: CapturedRequest[] = [];
const MAX_REQUESTS = 500;

// Track connected WebSocket clients
const wsClients = new Set<any>();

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
}

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Serve dashboard
app.use("/dashboard/*", serveStatic({ root: "./public" }));
app.get("/", (c) => c.redirect("/dashboard/"));

// API: get all captured requests
app.get("/api/requests", (c) => {
  return c.json(capturedRequests);
});

// API: clear all requests
app.delete("/api/requests", (c) => {
  capturedRequests.length = 0;
  broadcast({ type: "clear" });
  return c.json({ ok: true });
});

// Webhook catch-all: capture ANY method to /webhook or /webhook/*
app.all("/webhook", handleWebhook);
app.all("/webhook/*", handleWebhook);

async function handleWebhook(c: any) {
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
  };

  capturedRequests.unshift(captured);
  if (capturedRequests.length > MAX_REQUESTS) {
    capturedRequests.pop();
  }

  // Broadcast to all connected dashboard clients
  broadcast({ type: "new_request", data: captured });

  return c.json({ status: "received", id: captured.id }, 200);
}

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

// Start Bun server with WebSocket support
const port = Number(process.env.PORT) || 3456;

const server = Bun.serve({
  port,
  fetch(req, server) {
    const url = new URL(req.url);

    // Upgrade WebSocket connections
    if (url.pathname === "/ws") {
      if (server.upgrade(req)) return undefined;
      return new Response("WebSocket upgrade failed", { status: 500 });
    }

    // Let Hono handle everything else
    return app.fetch(req, { ip: server.requestIP(req) });
  },
  websocket: {
    open(ws) {
      wsClients.add(ws);
      // Send existing requests on connect
      ws.send(JSON.stringify({ type: "init", data: capturedRequests }));
    },
    message(_ws, _message) {
      // No client->server messages needed
    },
    close(ws) {
      wsClients.delete(ws);
    },
  },
});

console.log(`
========================================
  Webhook Inspector running on port ${port}
========================================

  Dashboard:  http://localhost:${port}/
  Webhook:    http://localhost:${port}/webhook

  Send any HTTP request to the webhook URL
  and watch it appear on the dashboard.

  Examples:
    curl -X POST http://localhost:${port}/webhook \\
      -H "Content-Type: application/json" \\
      -d '{"hello": "world"}'

    curl http://localhost:${port}/webhook?foo=bar
========================================
`);
