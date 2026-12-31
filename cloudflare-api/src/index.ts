import { DurableObject } from "cloudflare:workers";

interface PartySummary {
  code: string;
  host: string;
  users: number;
  messages: number;
  hostOnly: boolean;
  nowPlaying: string;
  artwork: string;
  updatedAtMs: number;
}

interface Env {
  PARTIES: DurableObjectNamespace<PartyRoom>;
  DIRECTORY: DurableObjectNamespace<PartyDirectory>;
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
    } else if (url.pathname === "/api/parties" && request.method === "GET") {
      // The web UI expects a plain array with these exact summary fields.
      // It will remain empty until party creation and room updates are ported.
      const id = env.DIRECTORY.idFromName("active-parties");
      const directory = env.DIRECTORY.get(id);
      response = await directory.fetch("https://directory.internal/list");
    } else {
      // Party creation, membership, authentication, playback and WebSockets
      // remain disabled until their complete protocol implementation is ready.
      response = json({
        error: "not_implemented",
        message: "The AstroTune party backend migration is still in progress.",
      }, 501);
    }

    return withCors(response, origin);
  },
};

export class PartyDirectory extends DurableObject<Env> {
  private readonly key = "active-party-summaries";

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/list" && request.method === "GET") {
      const summaries = await this.ctx.storage.get<PartySummary[]>(this.key);
      return json(Array.isArray(summaries) ? summaries : []);
    }

    // These internal operations are used by PartyRoom after its lifecycle
    // handlers are implemented. They are not exposed as public Worker routes.
    if (url.pathname === "/upsert" && request.method === "POST") {
      let summary: PartySummary;
      try {
        summary = await request.json<PartySummary>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      if (!summary || typeof summary.code !== "string" || !summary.code.trim()) {
        return json({ error: "invalid_summary" }, 422);
      }
      const summaries = (await this.ctx.storage.get<PartySummary[]>(this.key)) || [];
      const next = summaries.filter((item) => item.code !== summary.code);
      next.push(summary);
      await this.ctx.storage.put(this.key, next);
      return json({ ok: true });
    }

    if (url.pathname === "/remove" && request.method === "POST") {
      let body: { code?: string };
      try {
        body = await request.json<{ code?: string }>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      if (!body.code) return json({ error: "invalid_code" }, 422);
      const summaries = (await this.ctx.storage.get<PartySummary[]>(this.key)) || [];
      await this.ctx.storage.put(this.key, summaries.filter((item) => item.code !== body.code));
      return json({ ok: true });
    }

    return json({ error: "not_found" }, 404);
  }
}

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
