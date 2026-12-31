import { DurableObject } from "cloudflare:workers";

interface Env {
  PARTIES: DurableObjectNamespace<PartyRoom>;
  ALLOWED_ORIGINS?: string;
}

function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function allowedOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  const allowed = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}

function withCors(response: Response, origin: string | null): Response {
  if (!origin) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  headers.set("access-control-allow-headers", "Content-Type, Authorization");
  headers.set("vary", "Origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = allowedOrigin(request, env);
    if (request.method === "OPTIONS") {
      if (request.headers.get("Origin") && !origin) {
        return json({ error: "origin_not_allowed" }, 403);
      }
      return withCors(new Response(null, { status: 204 }), origin);
    }

    const url = new URL(request.url);
    let response: Response;

    if (url.pathname === "/healthz" && request.method === "GET") {
      response = json({ ok: true, service: "astrotune-api", serverMs: Date.now() });
    } else if (url.pathname === "/api/time" && request.method === "GET") {
      response = json({ serverMs: Date.now() });
    } else {
      // Party endpoints are intentionally not exposed until the full protocol,
      // authentication, persistence, and WebSocket behavior have been ported.
      response = json({
        error: "not_implemented",
        message: "The AstroTune party backend migration is still in progress.",
      }, 501);
    }

    return withCors(response, origin);
  },
};

export class PartyRoom extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_internal/health") {
      return json({ ok: true, durableObject: "PartyRoom" });
    }
    return json({
      error: "not_implemented",
      message: "PartyRoom protocol handlers have not been ported yet.",
    }, 501);
  }
}
