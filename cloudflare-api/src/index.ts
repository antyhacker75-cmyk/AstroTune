import { DurableObject } from "cloudflare:workers";

type Member = {
  memberId: string; userId: string; deviceId: string; displayName: string;
  avatarUrl?: string; token: string; fcmTokens?: string[]; isHost: boolean; connected: boolean;
  joinedAtMs: number; lastSeenMs: number;
};
type Track = {
  videoId: string; title: string; artist: string; thumbnailUrl?: string;
  durationMs?: number; fromAutoplay: boolean;
};
type PartyState = {
  code: string; createdAtMs: number; touchedAtMs: number; maxMembers: number;
  hostOnlyControl: boolean; musicControllerIds?: string[]; messageCount: number; members: Member[];
  kickedMembers?: { deviceId: string; displayName: string; kickedAtMs: number }[];
  recentActivities?: { id: string; action: string; by: string; detail: string; atMs: number }[];
  playback: {
    seq: number; track: Track | null; queue: Track[]; queueIndex: number;
    queueSeq: number; isPlaying: boolean; positionMs: number; anchorMs: number;
    updatedBy: string | null; startedBy: string | null; startedByName: string | null;
    autoplayEnabled: boolean; updatedAtMs: number;
  };
};
type PartySummary = {
  code: string; host: string; users: number; maxMembers: number; messages: number; hostOnly: boolean;
  nowPlaying: string; artist: string; artwork: string; videoId: string; progress: number; duration: number;
  isPlaying: boolean; updatedAtMs: number;
};
interface Env {
  PARTIES: DurableObjectNamespace<PartyRoom>;
  DIRECTORY: DurableObjectNamespace<PartyDirectory>;
  ALLOWED_ORIGINS?: string;
  FB_DATABASE_URL?: string;
  FB_SERVICE_ACCOUNT_JSON?: string;
  /** AudD token is a Worker secret; never put it in the Android APK. */
  AUDD_API_TOKEN?: string;
}

// Firebase Admin REST authentication. The service-account JSON is stored only as a Worker secret.
let firebaseTokenCache: { token: string; expiresAt: number } | null = null;
function base64url(value: string | Uint8Array): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function pemBytes(pem: string): ArrayBuffer {
  const body = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
async function firebaseAccessToken(env: Env): Promise<string> {
  if (firebaseTokenCache && firebaseTokenCache.expiresAt > Date.now() + 60_000) return firebaseTokenCache.token;
  if (!env.FB_SERVICE_ACCOUNT_JSON) throw new Error("Firebase service-account secret is not configured.");
  let account: { client_email?: string; private_key?: string };
  try { account = JSON.parse(env.FB_SERVICE_ACCOUNT_JSON); }
  catch { throw new Error("Firebase service-account secret is not valid JSON."); }
  if (!account.client_email || !account.private_key) throw new Error("Firebase service-account JSON is missing client_email or private_key.");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." +
    base64url(JSON.stringify({ iss: account.client_email, scope: "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/userinfo.email", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const key = await crypto.subtle.importKey("pkcs8", pemBytes(account.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const assertion = unsigned + "." + base64url(new Uint8Array(signature));
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!response.ok) throw new Error("Firebase OAuth token exchange failed (" + response.status + ").");
  const result = await response.json<{ access_token: string; expires_in?: number }>();
  if (!result.access_token) throw new Error("Firebase OAuth response did not include an access token.");
  firebaseTokenCache = { token: result.access_token, expiresAt: Date.now() + (result.expires_in || 3600) * 1000 };
  return result.access_token;
}
function firebasePartyUrl(env: Env, code: string, token: string): string {
  const base = (env.FB_DATABASE_URL || "https://astro-tune-255f8-default-rtdb.asia-southeast1.firebasedatabase.app").replace(/\/$/, "");
  return base + "/astrotune/parties/" + encodeURIComponent(code) + ".json?access_token=" + encodeURIComponent(token);
}
async function firebaseReadParty(env: Env, code: string): Promise<PartyState | null> {
  const token = await firebaseAccessToken(env);
  const response = await fetch(firebasePartyUrl(env, code, token));
  if (!response.ok) throw new Error("Firebase party read failed (" + response.status + ").");
  return await response.json<PartyState | null>();
}
async function firebaseWriteParty(env: Env, party: PartyState): Promise<void> {
  const token = await firebaseAccessToken(env);
  const response = await fetch(firebasePartyUrl(env, party.code, token), {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(party),
  });
  if (!response.ok) throw new Error("Firebase party write failed (" + response.status + ").");
}
async function firebaseDeleteParty(env: Env, code: string): Promise<void> {
  const token = await firebaseAccessToken(env);
  const response = await fetch(firebasePartyUrl(env, code, token), { method: "DELETE" });
  if (!response.ok) throw new Error("Firebase party delete failed (" + response.status + ").");
}

async function sendFcm(env: Env, registrationToken: string, data: Record<string, string>): Promise<boolean> {
  if (!env.FB_SERVICE_ACCOUNT_JSON) return false;
  let account: { project_id?: string };
  try { account = JSON.parse(env.FB_SERVICE_ACCOUNT_JSON); } catch { return false; }
  if (!account.project_id) return false;
  const accessToken = await firebaseAccessToken(env);
  const response = await fetch("https://fcm.googleapis.com/v1/projects/" + encodeURIComponent(account.project_id) + "/messages:send", {
    method: "POST",
    headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" },
    body: JSON.stringify({ message: {
      token: registrationToken,
      // Data-only: Android builds the notification locally with an inline Reply action.
      data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)])),
      android: { priority: "HIGH" },
    } }),
  });
  if (response.ok) return true;
  // FCM reports permanently invalid/unregistered tokens with these codes.
  if (response.status === 404 || response.status === 400) {
    const detail = await response.text().catch(() => "");
    if (/UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT/i.test(detail)) return false;
  }
  throw new Error("FCM send failed (" + response.status + ").");
}

const alphabet = "0123456789ABCDEFGHJKMNPQRSTUVWXYZ";
function randomHex(bytes: number): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
}
function newCode(): string {
  const data = new Uint32Array(6);
  crypto.getRandomValues(data);
  return Array.from(data, (n) => alphabet[n % alphabet.length]).join("");
}
function normalizeCode(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/[ILO]/g, (c) => c === "O" ? "0" : "1");
}
function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}
function error(status: number, code: string, message: string): Response {
  return json({ error: code, message }, status);
}
function allowedOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((v) => v.trim()).filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}
function withCors(response: Response, origin: string | null): Response {
  if (!origin) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  headers.set("access-control-allow-headers", "Content-Type, Authorization");
  headers.set("vary", "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get("content-length") || "0");
  if (length > 16 * 1024) return null;
  try {
    const text = await request.text();
    if (text.length > 16 * 1024) return null;
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}
function validateJoin(body: Record<string, unknown>): string | null {
  for (const key of ["userId", "deviceId", "displayName"]) {
    if (typeof body[key] !== "string") return key + " is required";
    const value = (body[key] as string).trim();
    const max = key === "displayName" ? 80 : 128;
    if (!value || value.length > max) return key + " has an invalid length";
    body[key] = value;
  }
  if (body.avatarUrl !== undefined && body.avatarUrl !== null) {
    if (typeof body.avatarUrl !== "string" || body.avatarUrl.length > 1000 ||
      !/^https?:\/\//i.test(body.avatarUrl)) return "avatarUrl must be an http(s) URL";
  }
  if (body.maxMembers !== undefined &&
    (!Number.isInteger(body.maxMembers) || Number(body.maxMembers) < 2 || Number(body.maxMembers) > 10)) {
    return "maxMembers must be between 2 and 10";
  }
  return null;
}
function bearer(request: Request): string {
  const value = request.headers.get("Authorization") || "";
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}
function playbackWire(p: PartyState["playback"], now: number) {
  const effective = p.isPlaying ? p.positionMs + Math.max(0, now - p.anchorMs) : p.positionMs;
  const duration = p.track?.durationMs;
  return {
    seq: p.seq, track: p.track, queueSeq: p.queueSeq, queueIndex: p.queueIndex,
    queueLength: p.queue.length, isPlaying: p.isPlaying, positionMs: p.positionMs,
    anchorMs: p.anchorMs, effectivePositionMs: duration ? Math.min(effective, duration) : effective,
    updatedBy: p.updatedBy, startedBy: p.startedBy, startedByName: p.startedByName,
    autoplayEnabled: p.autoplayEnabled, updatedAtMs: p.updatedAtMs,
  };
}
function partyWire(p: PartyState) {
  const now = Date.now();
  const members = [...p.members].sort((a, b) => a.joinedAtMs - b.joinedAtMs);
  return {
    code: p.code, createdAtMs: p.createdAtMs, maxMembers: p.maxMembers,
    hostOnlyControl: p.hostOnlyControl,
    members: members.map((m) => { const { token: _token, deviceId: _deviceId, fcmTokens: _fcmTokens, ...safe } = m; return { ...safe, canControlMusic: !p.hostOnlyControl || m.isHost || (p.musicControllerIds || []).includes(m.memberId), hasMusicControlAccess: (p.musicControllerIds || []).includes(m.memberId) }; }),
    playback: playbackWire(p.playback, now),
    queue: { seq: p.playback.queueSeq, index: p.playback.queueIndex, items: p.playback.queue },
    serverMs: now,
  };
}
function summary(p: PartyState): PartySummary {
  const host = p.members.find((m) => m.isHost);
  const now = Date.now();
  const duration = p.playback.track?.durationMs || 0;
  const rawProgress = p.playback.isPlaying
    ? p.playback.positionMs + Math.max(0, now - p.playback.anchorMs)
    : p.playback.positionMs;
  return {
    code: p.code, host: host?.displayName || "Unknown host", users: p.members.length,
    maxMembers: p.maxMembers, messages: p.messageCount, hostOnly: p.hostOnlyControl,
    nowPlaying: p.playback.track?.title || "", artist: p.playback.track?.artist || "",
    artwork: p.playback.track?.thumbnailUrl || "", videoId: p.playback.track?.videoId || "",
    progress: duration > 0 ? Math.min(rawProgress, duration) : rawProgress,
    duration, isPlaying: p.playback.isPlaying, updatedAtMs: now,
  };
}
async function updateDirectory(env: Env, operation: "upsert" | "remove", value: PartySummary | string) {
  const id = env.DIRECTORY.idFromName("active-parties");
  const stub = env.DIRECTORY.get(id);
  await stub.fetch("https://directory.internal/" + operation, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(operation === "upsert" ? value : { code: value }),
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = allowedOrigin(request, env);
    if (request.method === "OPTIONS") {
      if (request.headers.get("Origin") && !origin) return json({ error: "origin_not_allowed" }, 403);
      return withCors(new Response(null, { status: 204 }), origin);
    }
    const url = new URL(request.url);
    let response: Response;
    if (url.pathname === "/api/music/recognize" && request.method === "POST") {
      if (!env.AUDD_API_TOKEN) {
        response = error(503, "recognition_not_configured", "Music recognition is not configured on this server yet.");
      } else {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const limiterId = env.DIRECTORY.idFromName("active-parties");
        const limitResponse = await env.DIRECTORY.get(limiterId).fetch(
          "https://directory.internal/allow-recognition?ip=" + encodeURIComponent(ip)
        );
        const limit = await limitResponse.json<{ allowed: boolean }>();
        if (!limit.allowed) {
          response = error(429, "recognition_rate_limited", "Recognition limit reached for this network. Please try again tomorrow.");
        } else {
          try {
            const incoming = await request.formData();
            const audio = incoming.get("audio");
            if (!(audio instanceof File) || audio.size < 1 || audio.size > 2 * 1024 * 1024) {
              response = error(422, "invalid_audio", "Send an audio clip between 1 byte and 2 MB in the audio field.");
            } else {
              const upstreamForm = new FormData();
              upstreamForm.set("api_token", env.AUDD_API_TOKEN);
              upstreamForm.set("file", audio, "astrotune-recognition.m4a");
              upstreamForm.set("return", "apple_music,spotify");
              const upstream = await fetch("https://api.audd.io/", {
                method: "POST",
                body: upstreamForm,
              });
              if (!upstream.ok) {
                response = error(502, "recognition_provider_error", "The music recognition provider could not process this request.");
              } else {
                const payload = await upstream.json<{
                  status?: string;
                  error?: { error_message?: string };
                  result?: {
                    title?: string; artist?: string; album?: string; release_date?: string;
                    timecode?: string; song_link?: string;
                    apple_music?: { url?: string; artwork?: { url?: string } };
                    spotify?: { external_urls?: { spotify?: string } };
                  } | null;
                }>();
                if (payload.status !== "success") {
                  response = error(502, "recognition_provider_error", "The music recognition provider returned an error.");
                } else if (!payload.result?.title || !payload.result?.artist) {
                  response = json({ status: "not_found", result: null });
                } else {
                  response = json({
                    status: "success",
                    result: {
                      title: payload.result.title,
                      artist: payload.result.artist,
                      album: payload.result.album || null,
                      releaseDate: payload.result.release_date || null,
                      timecode: payload.result.timecode || null,
                      artworkUrl: payload.result.apple_music?.artwork?.url || null,
                      songLink: payload.result.song_link || null,
                      appleMusicUrl: payload.result.apple_music?.url || null,
                      spotifyUrl: payload.result.spotify?.external_urls?.spotify || null,
                    },
                  });
                }
              }
            }
          } catch {
            response = error(400, "invalid_audio_request", "The audio upload could not be read.");
          }
        }
      }
    } else if (url.pathname === "/healthz" && request.method === "GET") {
      response = json({ ok: true, service: "astrotune-api", firebaseConfigured: Boolean(env.FB_SERVICE_ACCOUNT_JSON), serverMs: Date.now() });
    } else if (url.pathname === "/api/time" && request.method === "GET") {
      response = json({ serverMs: Date.now() });
    } else if (url.pathname === "/api/parties" && request.method === "GET") {
      const id = env.DIRECTORY.idFromName("active-parties");
      response = await env.DIRECTORY.get(id).fetch("https://directory.internal/list");
    } else if (url.pathname === "/api/parties" && request.method === "POST") {
      const body = await readJson(request);
      if (!body) response = error(400, "invalid_json", "A valid JSON object is required.");
      else if (validateJoin(body)) response = error(422, "validation_error", validateJoin(body)!);
      else {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const limiterId = env.DIRECTORY.idFromName("active-parties");
        const limitResponse = await env.DIRECTORY.get(limiterId).fetch(
          "https://directory.internal/allow-create?ip=" + encodeURIComponent(ip)
        );
        const limit = await limitResponse.json<{ allowed: boolean }>();
        if (!limit.allowed) {
          response = error(429, "create_rate_limited", "You can create up to two parties per minute. Please try again shortly.");
        } else {
        let code = "";
        for (let i = 0; i < 8; i++) {
          const candidate = newCode();
          const listId = env.DIRECTORY.idFromName("active-parties");
          const listResponse = await env.DIRECTORY.get(listId).fetch("https://directory.internal/exists?code=" + candidate);
          const exists = await listResponse.json<{ exists: boolean }>();
          if (!exists.exists) { code = candidate; break; }
        }
        if (!code) response = error(503, "code_exhausted", "Could not allocate a party code.");
        else {
          const id = env.PARTIES.idFromName(code);
          response = await env.PARTIES.get(id).fetch("https://party.internal/create", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...body, code }),
          });
        }
        }
      }
    } else if (url.pathname.startsWith("/ws/parties/") && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      if (request.headers.get("Origin") && !origin) return error(403, "origin_not_allowed", "This website is not allowed to connect.");
      const wsMatch = url.pathname.match(/^\/ws\/parties\/([^/]+)$/);
      if (!wsMatch) response = error(404, "not_found", "WebSocket route not found.");
      else {
        let code = "";
        try { code = normalizeCode(decodeURIComponent(wsMatch[1])); } catch { code = ""; }
        if (code.length !== 6) response = error(404, "no_such_party", "No party with that code.");
        else {
          const id = env.PARTIES.idFromName(code);
          const headers = new Headers(request.headers);
          response = await env.PARTIES.get(id).fetch("https://party.internal/websocket", {
            method: "GET", headers,
          });
          // A 101 response must be returned directly; rebuilding it breaks the WebSocket.
          return response;
        }
      }
    } else {
      const match = url.pathname.match(/^\/api\/parties\/([^/]+)(?:\/(join|preview|leave|push-token|chat\/reply))?$/);
      if (match) {
        const code = normalizeCode(decodeURIComponent(match[1]));
        if (code.length !== 6) response = error(404, "no_such_party", "No party with that code.");
        else if (match[2] === "preview" && request.method === "GET") {
          response = await env.PARTIES.get(env.PARTIES.idFromName(code)).fetch("https://party.internal/preview");
        } else if (match[2] === "join" && request.method === "POST") {
          const body = await readJson(request);
          const invalid = body ? validateJoin(body) : "A valid JSON object is required.";
          if (invalid) {
            response = error(body ? 422 : 400, body ? "validation_error" : "invalid_json", invalid);
          } else {
            const ip = request.headers.get("CF-Connecting-IP") || "unknown";
            const limiterId = env.DIRECTORY.idFromName("active-parties");
            const limitResponse = await env.DIRECTORY.get(limiterId).fetch(
              "https://directory.internal/allow-join?ip=" + encodeURIComponent(ip)
            );
            const limit = await limitResponse.json<{ allowed: boolean; retryAfterMs?: number }>();
            if (!limit.allowed) {
              response = error(429, "join_rate_limited", "Too many join attempts. Please wait a minute before trying again.");
            } else {
              response = await env.PARTIES.get(env.PARTIES.idFromName(code)).fetch("https://party.internal/join", {
                method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
              });
            }
          }
        } else if (match[2] === "push-token" && (request.method === "POST" || request.method === "DELETE")) {
          response = await env.PARTIES.get(env.PARTIES.idFromName(code)).fetch("https://party.internal/push-token", {
            method: request.method, headers: { authorization: "Bearer " + bearer(request), "content-type": "application/json" },
            body: request.method === "POST" || request.method === "DELETE" ? await request.text() : undefined,
          });
        } else if (match[2] === "chat/reply" && request.method === "POST") {
          response = await env.PARTIES.get(env.PARTIES.idFromName(code)).fetch("https://party.internal/chat/reply", {
            method: "POST", headers: { authorization: "Bearer " + bearer(request), "content-type": "application/json" },
            body: await request.text(),
          });
        } else if (!match[2] && request.method === "GET") {
          response = await env.PARTIES.get(env.PARTIES.idFromName(code)).fetch("https://party.internal/snapshot", {
            headers: { authorization: "Bearer " + bearer(request) },
          });
        } else if (match[2] === "leave" && request.method === "POST") {
          response = await env.PARTIES.get(env.PARTIES.idFromName(code)).fetch("https://party.internal/leave", {
            method: "POST", headers: { authorization: "Bearer " + bearer(request) },
          });
        } else response = error(405, "method_not_allowed", "Method not allowed.");
      } else response = error(404, "not_found", "Route not found.");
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
    if (url.pathname === "/exists" && request.method === "GET") {
      const summaries = (await this.ctx.storage.get<PartySummary[]>(this.key)) || [];
      return json({ exists: summaries.some((item) => item.code === url.searchParams.get("code")) });
    }
    if (url.pathname === "/allow-create" && request.method === "GET") {
      const ip = url.searchParams.get("ip") || "unknown";
      const key = "create-rate:" + ip;
      const now = Date.now();
      const previous = await this.ctx.storage.get<{ startedAt: number; count: number }>(key);
      if (!previous || now - previous.startedAt >= 60_000) {
        await this.ctx.storage.put(key, { startedAt: now, count: 1 });
        return json({ allowed: true });
      }
      if (previous.count >= 2) return json({ allowed: false });
      await this.ctx.storage.put(key, { startedAt: previous.startedAt, count: previous.count + 1 });
      return json({ allowed: true });
    }
    if (url.pathname === "/allow-recognition" && request.method === "GET") {
      const ip = url.searchParams.get("ip") || "unknown";
      const key = "recognition-rate:" + ip;
      const now = Date.now();
      const previous = await this.ctx.storage.get<{ startedAt: number; count: number }>(key);
      // Keep the public endpoint bounded so a leaked client URL cannot drain the provider quota.
      if (!previous || now - previous.startedAt >= 86_400_000) {
        await this.ctx.storage.put(key, { startedAt: now, count: 1 });
        return json({ allowed: true });
      }
      if (previous.count >= 10) return json({ allowed: false });
      await this.ctx.storage.put(key, { startedAt: previous.startedAt, count: previous.count + 1 });
      return json({ allowed: true });
    }
    if (url.pathname === "/allow-join" && request.method === "GET") {
      const ip = url.searchParams.get("ip") || "unknown";
      const key = "join-rate:" + ip;
      const now = Date.now();
      const previous = await this.ctx.storage.get<{ startedAt: number; count: number }>(key);
      if (!previous || now - previous.startedAt >= 60_000) {
        await this.ctx.storage.put(key, { startedAt: now, count: 1 });
        return json({ allowed: true });
      }
      if (previous.count >= 12) {
        return json({ allowed: false, retryAfterMs: Math.max(0, 60_000 - (now - previous.startedAt)) });
      }
      await this.ctx.storage.put(key, { startedAt: previous.startedAt, count: previous.count + 1 });
      return json({ allowed: true });
    }
    if (url.pathname === "/upsert" && request.method === "POST") {
      let item: PartySummary;
      try { item = await request.json<PartySummary>(); } catch { return error(400, "invalid_json", "Invalid JSON."); }
      if (!item || typeof item.code !== "string" || !item.code) return error(422, "invalid_summary", "Invalid party summary.");
      const items = (await this.ctx.storage.get<PartySummary[]>(this.key)) || [];
      await this.ctx.storage.put(this.key, [...items.filter((p) => p.code !== item.code), item]);
      return json({ ok: true });
    }
    if (url.pathname === "/remove" && request.method === "POST") {
      let body: { code?: string };
      try { body = await request.json<{ code?: string }>(); } catch { return error(400, "invalid_json", "Invalid JSON."); }
      const items = (await this.ctx.storage.get<PartySummary[]>(this.key)) || [];
      await this.ctx.storage.put(this.key, items.filter((p) => p.code !== body.code));
      return json({ ok: true });
    }
    return error(404, "not_found", "Not found.");
  }
}

export class PartyRoom extends DurableObject<Env> {
  private readonly key = "party-state";
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }
  private async load(): Promise<PartyState | null> {
    const local = await this.ctx.storage.get<PartyState>(this.key);
    if (local) return local;
    const code = await this.ctx.storage.get<string>("party-code");
    if (!code) return null;
    const restored = await firebaseReadParty(this.env, code);
    if (!restored) return null;
    await this.ctx.storage.put(this.key, restored);
    await updateDirectory(this.env, "upsert", summary(restored));
    return restored;
  }
  private async save(p: PartyState): Promise<void> {
    p.touchedAtMs = Date.now();
    await this.ctx.storage.put("party-code", p.code);
    await this.ctx.storage.put(this.key, p);
    await firebaseWriteParty(this.env, p);
    await updateDirectory(this.env, "upsert", summary(p));
  }
  private memberWire(m: Member, p?: PartyState) {
    const { token: _token, deviceId: _deviceId, fcmTokens: _fcmTokens, ...safe } = m;
    const allowed = !p?.hostOnlyControl || m.isHost || (p.musicControllerIds || []).includes(m.memberId);
    return { ...safe, canControlMusic: allowed, hasMusicControlAccess: (p?.musicControllerIds || []).includes(m.memberId) };
  }
  private async join(p: PartyState, body: Record<string, unknown>): Promise<{ member: Member; token: string }> {
    const now = Date.now();
    const deviceId = String(body.deviceId);
    let member = p.members.find((m) => m.deviceId === deviceId);
    if (member) {
      member.userId = String(body.userId);
      member.displayName = String(body.displayName);
      member.avatarUrl = typeof body.avatarUrl === "string" ? body.avatarUrl : undefined;
      member.lastSeenMs = now;
      member.token = randomHex(24);
    } else {
      if (p.members.length >= p.maxMembers) throw new Error("party_full");
      member = {
        memberId: randomHex(8), userId: String(body.userId), deviceId,
        displayName: String(body.displayName),
        avatarUrl: typeof body.avatarUrl === "string" ? body.avatarUrl : undefined,
        token: randomHex(24), isHost: p.members.length === 0, connected: false,
        joinedAtMs: now, lastSeenMs: now,
      };
      p.members.push(member);
    }
    return { member, token: member.token };
  }
  private broadcast(p: PartyState, frame: unknown, skipMemberId = "") {
    const payload = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as { memberId?: string } | null;
      if (attachment?.memberId && attachment.memberId !== skipMemberId) {
        try { ws.send(payload); } catch { /* closed socket */ }
      }
    }
  }
  private async activity(p: PartyState, actor: string, action: string, detail: string) {
    const event = { id: randomHex(12), action, by: actor, detail, atMs: Date.now() };
    p.recentActivities = [...(p.recentActivities || []), event].slice(-100);
    this.broadcast(p, { type: "activity", ...event });
    const payload = { title: "AstroTune · " + p.code, body: actor + " " + detail, type: "party_activity", partyCode: p.code, actor, eventType: action, detail };
    const sends = p.members.filter((m) => m.displayName !== actor).flatMap((m) => (m.fcmTokens || []).map(async (registrationToken) => {
      try { const valid = await sendFcm(this.env, registrationToken, payload); if (!valid) m.fcmTokens = (m.fcmTokens || []).filter((v) => v !== registrationToken); }
      catch (cause) { console.error("[AstroTune FCM] Activity notification failed.", { partyCode: p.code, eventType: action, error: cause instanceof Error ? cause.message : String(cause) }); }
    }));
    await Promise.allSettled(sends);
  }
  private stateFrame(p: PartyState) {
    return { type: "state", playback: playbackWire(p.playback, Date.now()), serverMs: Date.now() };
  }
  private queueFrame(p: PartyState) {
    return { type: "queue", queue: { seq: p.playback.queueSeq, index: p.playback.queueIndex, items: p.playback.queue } };
  }
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string" || message.length > 16 * 1024) {
      try { ws.send(JSON.stringify({ type: "error", error: "invalid_frame", message: "Frame must be a small JSON object." })); } catch {}
      return;
    }
    let frame: Record<string, unknown>;
    try {
      const value = JSON.parse(message);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("bad frame");
      frame = value as Record<string, unknown>;
    } catch {
      try { ws.send(JSON.stringify({ type: "error", error: "invalid_json", message: "Invalid JSON frame." })); } catch {}
      return;
    }
    const attachment = ws.deserializeAttachment() as { memberId?: string } | null;
    if (!attachment?.memberId) return;
    const p = await this.load();
    if (!p) { try { ws.send(JSON.stringify({ type: "bye", reason: "party_closed" })); } catch {} return; }
    const member = p.members.find(m => m.memberId === attachment.memberId);
    if (!member) { try { ws.send(JSON.stringify({ type: "bye", reason: "not_a_member" })); } catch {} ws.close(1008, "not a member"); return; }
    member.lastSeenMs = Date.now();
    const kind = typeof frame.type === "string" ? frame.type : "";
    if (kind === "ping") {
      ws.send(JSON.stringify({ type: "pong", clientMs: frame.clientMs ?? null, serverMs: Date.now() }));
      await this.save(p);
      return;
    }
    if (kind === "sync") { ws.send(JSON.stringify(this.stateFrame(p))); return; }
    if (kind === "syncQueue") { ws.send(JSON.stringify(this.queueFrame(p))); return; }
    if (kind === "report") { await this.save(p); return; }
    if (kind === "chat") {
      const textValue = typeof frame.text === "string" ? frame.text.trim().slice(0, 1000) : "";
      if (textValue) {
        const timestamp = Date.now();
        p.messageCount++;
        this.broadcast(p, { type: "chat", senderId: member.memberId, sender: member.displayName, text: textValue, timestamp });
        await this.save(p);
        const payload = {
          title: "AstroTune · " + p.code,
          body: member.displayName + ": " + textValue,
          type: "party_chat", partyCode: p.code, senderId: member.memberId,
          sender: member.displayName, avatarUrl: member.avatarUrl || "",
          text: textValue, timestamp: String(timestamp),
        };
        const pushTargets = p.members.filter((recipient) => recipient.memberId !== member.memberId)
          .flatMap((recipient) => (recipient.fcmTokens || []).map(async (registrationToken) => {
            try {
              const valid = await sendFcm(this.env, registrationToken, payload);
              if (!valid) {
                recipient.fcmTokens = (recipient.fcmTokens || []).filter((value) => value !== registrationToken);
                console.warn("[AstroTune FCM] Removed an invalid registration token.", { partyCode: p.code });
              } else {
                console.log("[AstroTune FCM] Chat notification accepted by FCM.", { partyCode: p.code });
              }
            } catch (cause) {
              console.error("[AstroTune FCM] Chat notification send failed.", {
                partyCode: p.code,
                error: cause instanceof Error ? cause.message : String(cause),
              });
            }
          }));
        console.log("[AstroTune FCM] Chat notification fanout.", { partyCode: p.code, targetCount: pushTargets.length });
        await Promise.allSettled(pushTargets);
        await this.save(p);
      }
      return;
    }
    if (kind !== "control") return;
    const action = typeof frame.action === "string" ? frame.action : "";
    const hostRestricted = new Set(["play","pause","seek","setTrack","setQueue","queueAdd","queueRemove","queueClear","queueMove","next","previous","setAutoplay"]);
    const canControlMusic = !p.hostOnlyControl || member.isHost || (p.musicControllerIds || []).includes(member.memberId);
    if (!canControlMusic && hostRestricted.has(action)) {
      ws.send(JSON.stringify({ type: "error", error: "host_only", message: "Only the host can control the music in this party." }));
      return;
    }
    const beforeQueueSeq = p.playback.queueSeq;
    const now = Date.now();
    const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;
    const track = (v: unknown): Track | null => {
      if (!v || typeof v !== "object" || Array.isArray(v)) return null;
      const t = v as Record<string, unknown>;
      if (typeof t.videoId !== "string" || !t.videoId.trim()) return null;
      const out: Track = { videoId: t.videoId.slice(0,128), title: typeof t.title === "string" ? t.title.slice(0,300) : "", artist: typeof t.artist === "string" ? t.artist.slice(0,300) : "", fromAutoplay: t.fromAutoplay === true };
      if (typeof t.thumbnailUrl === "string" && /^https?:\/\//i.test(t.thumbnailUrl)) out.thumbnailUrl = t.thumbnailUrl.slice(0,1000);
      const duration = num(t.durationMs); if (duration !== null && duration > 0) out.durationMs = duration;
      return out;
    };
    const pos = num(frame.positionMs);
    const touch = (by: string | null = member.memberId) => { p.playback.seq++; p.playback.updatedBy = by; p.playback.updatedAtMs = Date.now(); };
    const touchQueue = () => { p.playback.queueSeq++; p.playback.updatedBy = member.memberId; p.playback.updatedAtMs = Date.now(); };
    let failure: { error: string; message: string } | null = null;
    let removedMemberName = "";
    let removedMemberTokens: string[] = [];
    let permissionMemberName = "";
    let permissionGranted = false;
    let transferredHostName = "";
    let automaticAdvance = false;
    let duplicateTrackEcho = false;
    switch (action) {
      case "play": {
        const at = pos ?? (p.playback.isPlaying ? p.playback.positionMs + Math.max(0, now-p.playback.anchorMs) : p.playback.positionMs);
        p.playback.positionMs = Math.max(0, at); p.playback.isPlaying = true; p.playback.anchorMs = now + 350; touch(); break;
      }
      case "pause": {
        const at = pos ?? (p.playback.isPlaying ? p.playback.positionMs + Math.max(0, now-p.playback.anchorMs) : p.playback.positionMs);
        p.playback.positionMs = Math.max(0, at); p.playback.isPlaying = false; p.playback.anchorMs = now; touch(); break;
      }
      case "seek":
        if (pos === null) failure = { error: "missing_position", message: "seek requires positionMs" };
        else { p.playback.positionMs = Math.max(0,pos); p.playback.anchorMs = now + (p.playback.isPlaying ? 350 : 0); touch(); }
        break;
      case "setTrack": {
        const t = track(frame.track);
        if (!t) { failure = { error: "invalid_track", message: "Track must include videoId" }; break; }
        const qi = num(frame.queueIndex);
        const isPlaying = frame.isPlaying !== false;
        const current = p.playback.track;
        const currentPosition = p.playback.isPlaying
          ? p.playback.positionMs + Math.max(0, now - p.playback.anchorMs)
          : p.playback.positionMs;
        const boundedCurrentPosition = current?.durationMs
          ? Math.min(currentPosition, current.durationMs)
          : currentPosition;
        const queueMatches = qi === null || qi === p.playback.queueIndex;

        // Applying the current party track can echo back through a listener's
        // local player. It is not a new selection and must not create activity.
        if (current?.videoId === t.videoId && p.playback.isPlaying === isPlaying &&
          queueMatches && Math.abs(boundedCurrentPosition - Math.max(0, pos ?? 0)) <= 3000) {
          duplicateTrackEcho = true;
          break;
        }

        // A listener can finish its local copy just before the host's state
        // reaches it. The server is then still on the previous track at its
        // duration, while the listener reports position zero on the next queue
        // item. Treat only this near-end, exact-next-item transition as
        // automatic playback rather than attributing it to that listener.
        const nextIndex = p.playback.queueIndex + 1;
        if (current && p.playback.isPlaying && isPlaying &&
          typeof current.durationMs === "number" && current.durationMs > 0 &&
          nextIndex >= 0 && nextIndex < p.playback.queue.length &&
          p.playback.queue[nextIndex]?.videoId === t.videoId) {
          const remaining = current.durationMs - boundedCurrentPosition;
          if (remaining >= -1000 && remaining <= 6000) {
            automaticAdvance = true;
          }
        }

        p.playback.track = t;
        p.playback.positionMs = Math.max(0,pos ?? 0);
        p.playback.isPlaying = isPlaying;
        p.playback.anchorMs = now + (p.playback.isPlaying ? 350 : 0);
        p.playback.startedBy = automaticAdvance ? null : member.memberId;
        p.playback.startedByName = automaticAdvance ? null : member.displayName;
        p.playback.queueIndex = qi !== null && qi >= 0 && qi < p.playback.queue.length && p.playback.queue[qi].videoId === t.videoId
          ? qi
          : Math.max(-1,p.playback.queue.findIndex(x => x.videoId === t.videoId));
        touch(automaticAdvance ? null : member.memberId);
        break;
      }
      case "setQueue": {
        const raw = Array.isArray(frame.queue) ? frame.queue : [];
        const tracks = raw.map(track).filter((x): x is Track => x !== null).slice(0,26);
        let qi = num(frame.queueIndex) ?? -1;
        if (p.playback.track && (qi < 0 || qi >= tracks.length || tracks[qi].videoId !== p.playback.track.videoId)) qi = tracks.findIndex(x => x.videoId === p.playback.track!.videoId);
        p.playback.queue = tracks; p.playback.queueIndex = qi >= 0 && qi < tracks.length ? qi : -1; touchQueue(); break;
      }
      case "queueAdd": {
        const candidates = frame.track ? [track(frame.track)] : (Array.isArray(frame.tracks) ? frame.tracks.map(track) : []);
        const additions = candidates.filter((x): x is Track => x !== null);
        const upcoming = p.playback.queueIndex >= 0 ? p.playback.queue.length-p.playback.queueIndex-1 : p.playback.queue.length;
        if (!additions.length) failure = { error: "no_tracks", message: "No valid tracks supplied." };
        else if (upcoming >= 25) failure = { error: "queue_full", message: "Queue is full (maximum 25 upcoming songs)." };
        else {
          const add = additions.slice(0,25-upcoming);
          if (frame.playNext === true && p.playback.queueIndex >= 0) p.playback.queue.splice(p.playback.queueIndex+1,0,...add);
          else p.playback.queue.push(...add);
          touchQueue();
        }
        break;
      }
      case "queueRemove": {
        const idx = typeof frame.videoId === "string" ? p.playback.queue.findIndex(x => x.videoId === frame.videoId) : num(frame.index);
        if (idx === null || idx < 0 || idx >= p.playback.queue.length || idx === p.playback.queueIndex) failure = { error: "not_found", message: "Track is not in the upcoming queue." };
        else { p.playback.queue.splice(idx,1); if (p.playback.queueIndex > idx) p.playback.queueIndex--; touchQueue(); }
        break;
      }
      case "queueClear":
        if (p.playback.queueIndex >= 0) p.playback.queue.splice(p.playback.queueIndex+1);
        else p.playback.queue = [];
        touchQueue(); break;
      case "queueMove": {
        const from = num(frame.fromIndex), to = num(frame.toIndex);
        if (from === null || to === null || from <= p.playback.queueIndex || to <= p.playback.queueIndex || from < 0 || from >= p.playback.queue.length || to >= p.playback.queue.length) failure = { error: "invalid_move", message: "Invalid queue move indices." };
        else { const [item] = p.playback.queue.splice(from,1); p.playback.queue.splice(to,0,item); touchQueue(); }
        break;
      }
      case "next":
      case "previous": {
        const target = p.playback.queueIndex + (action === "next" ? 1 : -1);
        if (target < 0 || target >= p.playback.queue.length) failure = { error: action === "next" ? "end_of_queue" : "start_of_queue", message: "No track at that queue position." };
        else { p.playback.track = p.playback.queue[target]; p.playback.queueIndex = target; p.playback.positionMs = 0; p.playback.isPlaying = true; p.playback.anchorMs = now+350; p.playback.startedBy = member.memberId; p.playback.startedByName = member.displayName; touch(); }
        break;
      }
      case "setAutoplay":
        if (typeof frame.enabled !== "boolean") failure = { error: "invalid_autoplay", message: "AutoPlay must be enabled or disabled." };
        else if (p.playback.autoplayEnabled !== frame.enabled) { p.playback.autoplayEnabled = frame.enabled; p.playback.updatedBy = member.memberId; p.playback.updatedAtMs = now; }
        break;
      case "setMaxMembers": {
        const max = num(frame.maxMembers);
        if (!member.isHost) failure = { error: "host_only", message: "Only the host can change the party size." };
        else if (max === null || max < p.members.length || max < 2 || max > 10) failure = { error: "invalid_capacity", message: "Party size must be between 2 and 10 and not below the current member count." };
        else p.maxMembers = max;
        break;
      }
      case "setHostOnlyControl":
        if (!member.isHost) failure = { error: "host_only", message: "Only the host can change who controls the music." };
        else if (typeof frame.enabled !== "boolean") failure = { error: "invalid_control_policy", message: "Host-only control must be enabled or disabled." };
        else p.hostOnlyControl = frame.enabled;
        break;
      case "setMusicControllerAccess": {
        if (!member.isHost) failure = { error: "host_only", message: "Only the host can grant or revoke music control." };
        else if (typeof frame.memberId !== "string" || typeof frame.enabled !== "boolean") failure = { error: "invalid_member", message: "Choose a member and whether to grant access." };
        else {
          const target = p.members.find((m) => m.memberId === frame.memberId && !m.isHost);
          if (!target) failure = { error: "not_found", message: "That listener is no longer in this party." };
          else {
            const ids = new Set(p.musicControllerIds || []);
            if (frame.enabled) ids.add(target.memberId); else ids.delete(target.memberId);
            p.musicControllerIds = [...ids];
            permissionMemberName = target.displayName;
            permissionGranted = frame.enabled;
          }
        }
        break;
      }
      case "transferHost": {
        if (!member.isHost) failure = { error: "host_only", message: "Only the current host can transfer ownership." };
        else if (typeof frame.memberId !== "string" || frame.memberId === member.memberId) failure = { error: "invalid_member", message: "Choose another listener as the new host." };
        else {
          const target = p.members.find((m) => m.memberId === frame.memberId);
          if (!target) failure = { error: "not_found", message: "That listener is no longer in this party." };
          else {
            member.isHost = false;
            target.isHost = true;
            p.musicControllerIds = (p.musicControllerIds || []).filter((id) => id !== target.memberId);
            transferredHostName = target.displayName;
          }
        }
        break;
      }
      case "kick": {
        if (!member.isHost) failure = { error: "host_only", message: "Only the host can remove listeners." };
        else if (typeof frame.memberId !== "string" || frame.memberId === member.memberId) failure = { error: "invalid_member", message: "Choose another listener to remove." };
        else {
          const index = p.members.findIndex(m => m.memberId === frame.memberId);
          if (index < 0) failure = { error: "not_found", message: "That listener is no longer in this party." };
          else {
            const removed = p.members[index];
            removedMemberName = removed.displayName;
            removedMemberTokens = [...(removed.fcmTokens || [])];
            p.kickedMembers = [...(p.kickedMembers || []).filter(x => x.deviceId !== removed.deviceId), {
              deviceId: removed.deviceId, displayName: removed.displayName, kickedAtMs: now,
            }].slice(-50);
            p.musicControllerIds = (p.musicControllerIds || []).filter((id) => id !== removed.memberId);
            p.members.splice(index,1);
            for (const peer of this.ctx.getWebSockets()) {
              const att = peer.deserializeAttachment() as { memberId?: string } | null;
              if (att?.memberId === frame.memberId) { try { peer.send(JSON.stringify({ type: "bye", reason: "kicked", message: "The host removed you from this party." })); peer.close(1008,"kicked"); } catch {} }
            }
          }
        }
        break;
      }
      default: failure = { error: "unknown_action", message: "Unknown control action." };
    }
    if (failure) { ws.send(JSON.stringify({ type: "error", ...failure })); return; }
    await this.save(p);
    if (p.playback.queueSeq !== beforeQueueSeq) this.broadcast(p, this.queueFrame(p));
    this.broadcast(p, this.stateFrame(p));
    if (["kick","setMaxMembers","setHostOnlyControl","setMusicControllerAccess","transferHost"].includes(action)) this.broadcast(p, { type: "members", members: p.members.map(m => this.memberWire(m, p)), maxMembers: p.maxMembers, hostOnlyControl: p.hostOnlyControl });
    let detail = "";
    const song = p.playback.track?.title?.trim() || "the song";
    if (action === "kick") detail = "removed " + removedMemberName + " from the party.";
    else if (action === "setTrack") detail = "changed the song to " + song + ".";
    else if (action === "play") detail = "played " + song + ".";
    else if (action === "pause") detail = "paused " + song + ".";
    else if (action === "queueAdd") {
      const names = (Array.isArray(frame.tracks) ? frame.tracks : frame.track ? [frame.track] : [])
        .map((item) => item && typeof item === "object" && typeof (item as Record<string, unknown>).title === "string" ? String((item as Record<string, unknown>).title).trim() : "")
        .filter(Boolean);
      detail = "added " + (names.length ? names.join(", ") : "a song") + " to the queue.";
    } else if (action === "setQueue") detail = "updated the playlist.";
    else if (action === "setHostOnlyControl") detail = (p.hostOnlyControl ? "turned on" : "turned off") + " host-only control.";
    else if (action === "setMusicControllerAccess") detail = (permissionGranted ? "granted music control access to " : "revoked music control access from ") + permissionMemberName + ".";
    else if (action === "transferHost") detail = "transferred host ownership to " + transferredHostName + ".";
    if (detail && !automaticAdvance && !duplicateTrackEcho) {
      await this.activity(p, member.displayName, action, detail);
      if (action === "kick" && removedMemberTokens.length) {
        const payload = { title: "AstroTune · " + p.code, body: "You were removed from this party by " + member.displayName + ".", type: "party_activity", partyCode: p.code, actor: member.displayName, eventType: "kick", detail: "removed you from the party." };
        await Promise.allSettled(removedMemberTokens.map((registrationToken) => sendFcm(this.env, registrationToken, payload)));
      }
      await this.save(p);
    }
  }
  async webSocketClose(ws: WebSocket) {
    const attachment = ws.deserializeAttachment() as { memberId?: string } | null;
    if (!attachment?.memberId) return;
    const p = await this.load();
    if (!p) return;
    const member = p.members.find(m => m.memberId === attachment.memberId);
    if (!member) return;
    member.connected = false;
    member.lastSeenMs = Date.now();
    await this.save(p);
    this.broadcast(p, { type: "members", members: p.members.map(m => this.memberWire(m, p)), maxMembers: p.maxMembers, hostOnlyControl: p.hostOnlyControl });
    if (this.ctx.getWebSockets().length === 0) await this.ctx.storage.deleteAlarm();
  }
  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }
  async alarm() {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const p = await this.load();
    if (p) this.broadcast(p, this.stateFrame(p));
    await this.ctx.storage.setAlarm(Date.now() + 5000);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_internal/health") return json({ ok: true, durableObject: "PartyRoom" });
    if (url.pathname === "/create" && request.method === "POST") {
      if (await this.load()) return error(409, "code_in_use", "Party code is already in use.");
      const body = await readJson(request);
      if (!body) return error(400, "invalid_json", "Invalid JSON.");
      const now = Date.now();
      const p: PartyState = {
        code: String(body.code || ""), createdAtMs: now, touchedAtMs: now,
        maxMembers: Number.isInteger(body.maxMembers) ? Number(body.maxMembers) : 5,
        hostOnlyControl: false, musicControllerIds: [], messageCount: 0, members: [], kickedMembers: [],
        playback: {
          seq: 0, track: null, queue: [], queueIndex: -1, queueSeq: 0,
          isPlaying: false, positionMs: 0, anchorMs: now, updatedBy: null,
          startedBy: null, startedByName: null,
          autoplayEnabled: typeof body.autoplayEnabled === "boolean" ? body.autoplayEnabled : false,
          updatedAtMs: now,
        },
      };
      const joined = await this.join(p, body);
      await this.save(p);
      return json({ code: p.code, token: joined.token, you: this.memberWire(joined.member, p), party: partyWire(p) }, 201);
    }
    if (url.pathname === "/join" && request.method === "POST") {
      const p = await this.load();
      if (!p) return error(404, "no_such_party", "No party with that code.");
      const body = await readJson(request);
      if (!body) return error(400, "invalid_json", "Invalid JSON.");
      const attemptedDeviceId = String(body.deviceId);
      const existing = p.members.find((m) => m.deviceId === attemptedDeviceId);
      const kicked = (p.kickedMembers || []).find((m) => m.deviceId === attemptedDeviceId);
      if (kicked) {
        const attemptedName = String(body.displayName || kicked.displayName).trim().slice(0, 80) || kicked.displayName;
        await this.activity(p, attemptedName, "join_rejected", "tried to rejoin after being removed from the party.");
        await this.save(p);
        return error(403, "kicked_from_party", "The host removed this device from the party. You cannot rejoin this party.");
      }
      if (!existing && p.members.length >= p.maxMembers) {
        const attemptedName = String(body.displayName || "").trim().slice(0, 80);
        if (attemptedName) {
          await this.activity(p, attemptedName, "join_rejected", "tried to join, but the party is full.");
          await this.save(p);
        }
        return error(409, "party_full", "This party is full (" + p.maxMembers + " devices).");
      }
      const joined = await this.join(p, body);
      await this.save(p);
      if (!existing) {
        this.broadcast(p, { type: "members", members: p.members.map(m => this.memberWire(m, p)), maxMembers: p.maxMembers, hostOnlyControl: p.hostOnlyControl });
        await this.activity(p, joined.member.displayName, "join", "joined the party.");
      }
      return json({ code: p.code, token: joined.token, you: this.memberWire(joined.member, p), party: partyWire(p) });
    }
    if (url.pathname === "/chat/reply" && request.method === "POST") {
      const p = await this.load();
      if (!p) return error(404, "no_such_party", "No party with that code.");
      const authToken = bearer(request);
      const member = p.members.find((m) => m.token === authToken);
      if (!authToken || !member) return error(401, "bad_token", "This device is not a member of that party.");
      const body = await readJson(request);
      const textValue = typeof body?.text === "string" ? body.text.trim().slice(0, 1000) : "";
      if (!textValue) return error(400, "empty_message", "Reply text is required.");
      const timestamp = Date.now();
      p.messageCount++;
      this.broadcast(p, { type: "chat", senderId: member.memberId, sender: member.displayName, text: textValue, timestamp });
      await this.save(p);
      const payload = {
        title: "AstroTune · " + p.code, body: member.displayName + ": " + textValue,
        type: "party_chat", partyCode: p.code, senderId: member.memberId,
        sender: member.displayName, avatarUrl: member.avatarUrl || "",
        text: textValue, timestamp: String(timestamp),
      };
      const pushTargets = p.members.filter((recipient) => recipient.memberId !== member.memberId)
        .flatMap((recipient) => (recipient.fcmTokens || []).map(async (registrationToken) => {
          try {
            const valid = await sendFcm(this.env, registrationToken, payload);
            if (!valid) {
              recipient.fcmTokens = (recipient.fcmTokens || []).filter((value) => value !== registrationToken);
              console.warn("[AstroTune FCM] Removed an invalid registration token.", { partyCode: p.code });
            } else {
              console.log("[AstroTune FCM] Chat reply notification accepted by FCM.", { partyCode: p.code });
            }
          } catch (cause) {
            console.error("[AstroTune FCM] Chat reply notification send failed.", {
              partyCode: p.code,
              error: cause instanceof Error ? cause.message : String(cause),
            });
          }
        }));
      console.log("[AstroTune FCM] Chat reply notification fanout.", { partyCode: p.code, targetCount: pushTargets.length });
      await Promise.allSettled(pushTargets);
      await this.save(p);
      return json({ ok: true, timestamp });
    }
    if (url.pathname === "/push-token" && (request.method === "POST" || request.method === "DELETE")) {
      const p = await this.load();
      if (!p) return error(404, "no_such_party", "No party with that code.");
      const authToken = bearer(request);
      const member = p.members.find((m) => m.token === authToken);
      if (!authToken || !member) return error(401, "bad_token", "This device is not a member of that party.");
      const body = await readJson(request);
      const registrationToken = typeof body?.token === "string" ? body.token.trim() : "";
      if (!registrationToken || registrationToken.length > 4096) return error(400, "invalid_fcm_token", "A valid FCM registration token is required.");
      const tokens = member.fcmTokens || [];
      if (request.method === "POST") member.fcmTokens = [...new Set([...tokens, registrationToken])].slice(-5);
      else member.fcmTokens = tokens.filter((value) => value !== registrationToken);
      await this.save(p);
      console.log("[AstroTune FCM] Registration updated.", {
        partyCode: p.code,
        registeredTokenCount: member.fcmTokens?.length || 0,
      });
      return json({ ok: true });
    }
    if (url.pathname === "/snapshot" && request.method === "GET") {
      const p = await this.load();
      if (!p) return error(404, "no_such_party", "No party with that code.");
      const token = bearer(request);
      if (!token || !p.members.some((m) => m.token === token)) return error(401, "bad_token", "This device is not a member of that party.");
      return json(partyWire(p));
    }
    if (url.pathname === "/preview" && request.method === "GET") {
      const p = await this.load();
      if (!p) return error(404, "no_such_party", "No party with that code.");
      const host = p.members.find((m) => m.isHost);
      return json({
        code: p.code, hostName: host?.displayName || "", memberCount: p.members.length,
        maxMembers: p.maxMembers, isFull: p.members.length >= p.maxMembers,
        hostOnlyControl: p.hostOnlyControl,
        users: [...p.members].sort((a, b) => a.joinedAtMs - b.joinedAtMs).map((m) => ({
          displayName: m.displayName, avatarUrl: m.avatarUrl || null, isHost: m.isHost,
        })),
      });
    }
    if (url.pathname === "/leave" && request.method === "POST") {
      const p = await this.load();
      if (!p) return error(404, "no_such_party", "No party with that code.");
      const token = bearer(request);
      const index = p.members.findIndex((m) => m.token === token);
      if (!token || index < 0) return error(401, "bad_token", "This device is not a member of that party.");
      const [removed] = p.members.splice(index, 1);
      if (removed.isHost && p.members.length) { p.members[0].isHost = true; await this.activity(p, p.members[0].displayName, "host_transfer", "became the host after the previous host left."); }
      p.musicControllerIds = (p.musicControllerIds || []).filter((id) => p.members.some((m) => m.memberId === id));
      if (p.members.length) {
        await this.save(p);
        this.broadcast(p, { type: "members", members: p.members.map(m => this.memberWire(m, p)), maxMembers: p.maxMembers, hostOnlyControl: p.hostOnlyControl });
        await this.activity(p, removed.displayName, "leave", "left the party.");
        await this.save(p);
      }
      if (!p.members.length) {
        await this.ctx.storage.delete(this.key);
        await firebaseDeleteParty(this.env, p.code);
        await updateDirectory(this.env, "remove", p.code);
      }
      return json({ ok: true });
    }
    if (url.pathname === "/websocket" && request.method === "GET") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return error(426, "upgrade_required", "WebSocket upgrade required.");
      const offered = (request.headers.get("Sec-WebSocket-Protocol") || "").split(",").map(v => v.trim());
      const token = bearer(request) || offered.find(v => v.startsWith("bitchord.token."))?.slice("bitchord.token.".length) || "";
      const p = await this.load();
      if (!p) return error(404, "no_such_party", "No party with that code.");
      const member = p.members.find(m => m.token === token);
      if (!token || !member) return error(401, "bad_token", "This device is not a member of that party.");
      const pair = new WebSocketPair();
      const client = pair[0], server = pair[1];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ memberId: member.memberId });
      member.connected = true;
      member.lastSeenMs = Date.now();
      await this.ctx.storage.setAlarm(Date.now() + 5000);
      await this.save(p);
      server.send(JSON.stringify({ type: "welcome", you: this.memberWire(member, p), party: partyWire(p), serverMs: Date.now() }));
      for (const event of (p.recentActivities || []).slice(-100)) {
        server.send(JSON.stringify({ type: "activity", ...event, replay: true }));
      }
      this.broadcast(p, { type: "members", members: p.members.map(m => this.memberWire(m, p)), maxMembers: p.maxMembers, hostOnlyControl: p.hostOnlyControl });
      const headers = new Headers();
      if (offered.includes("bitchord.v1")) headers.set("Sec-WebSocket-Protocol", "bitchord.v1");
      return new Response(null, { status: 101, webSocket: client, headers } as ResponseInit);
    }
    return error(404, "not_found", "Not found.");
  }
}
