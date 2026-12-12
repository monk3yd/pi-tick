// discord/api.mjs — the minimal Discord REST v10 client pi-tick needs.
//
// Native fetch only: no discord.js, no node-fetch. The four calls cover the
// whole integration:
//
//   postMessage            POST  /channels/:id/messages        (JSON or multipart)
//   editMessage            PATCH /channels/:id/messages/:mid   (live daily digest)
//   createThreadFromMessage POST /channels/:id/messages/:id/threads
//   sendTyping             POST /channels/:id/typing
//   getGatewayBot          GET  /gateway/bot                 (WebSocket URL)
//
// Rate limits: Discord answers 429 with `retry_after` (seconds, may be
// fractional) in the body and/or a `Retry-After` header (seconds). We honour
// it with a bounded retry (2 by default) and give up with DiscordApiError
// rather than blocking a scheduler callback forever. `fetchFn`/`sleepFn` are
// injectable so tests never touch the network or the clock.
//
// The token is only ever placed in the Authorization header; no error message
// or thrown object contains it.

export const DISCORD_API_BASE = "https://discord.com/api/v10";

export class DiscordApiError extends Error {
  constructor(message, { status = 0, code = null, body = null } = {}) {
    super(message);
    this.name = "DiscordApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function retryAfterMs(res, body) {
  const fromBody = body && (body.retry_after ?? body.retryAfter);
  if (typeof fromBody === "number" && Number.isFinite(fromBody)) {
    return Math.max(0, Math.round(fromBody * 1000));
  }
  const header = res?.headers?.get?.("retry-after");
  if (header != null) {
    const secs = Number(header);
    if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000));
  }
  return 1000;
}

function describeBody(body) {
  if (body == null) return "";
  if (typeof body === "string") return body.slice(0, 300);
  if (typeof body.message === "string") return body.message.slice(0, 300);
  try { return JSON.stringify(body).slice(0, 300); } catch { return ""; }
}

export function createDiscordApi(opts = {}) {
  const token = opts.token ?? process.env.PI_TICK_DISCORD_TOKEN ?? "";
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const baseUrl = String(opts.baseUrl ?? process.env.PI_TICK_DISCORD_API_BASE ?? DISCORD_API_BASE).replace(/\/+$/, "");
  const maxRetries = Number.isInteger(opts.maxRetries) ? Math.max(0, opts.maxRetries) : 2;
  // Cap a single wait: a rate-limit answer must never stall the caller for
  // longer than the reply timeout would allow anyway.
  const maxWaitMs = Number.isFinite(opts.maxWaitMs) ? opts.maxWaitMs : 60_000;
  const sleepFn = opts.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const userAgent = opts.userAgent ?? "pi-tick (https://github.com/gscode1/pi-tick, 0)";

  if (typeof fetchFn !== "function") {
    throw new Error("discord: no fetch implementation available (Node >= 18 required)");
  }

  function buildHeaders(extra = {}) {
    const headers = { "User-Agent": userAgent, ...extra };
    if (token) headers.Authorization = `Bot ${token}`;
    return headers;
  }

  function encode(body) {
    if (body === undefined) return { headers: buildHeaders(), body: undefined };
    if (body && body.__multipart) {
      // FormData owns the Content-Type (including the boundary); setting one
      // ourselves would break the upload.
      const fd = new FormData();
      fd.set("payload_json", JSON.stringify(body.payload ?? {}));
      const files = Array.isArray(body.files) ? body.files : [];
      files.forEach((file, i) => {
        const blob = file.blob instanceof Blob ? file.blob : new Blob([file.data]);
        fd.set(`files[${i}]`, blob, file.name || `file-${i}`);
      });
      return { headers: buildHeaders(), body: fd };
    }
    return {
      headers: buildHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    };
  }

  async function request(method, path, payload) {
    if (!token) throw new DiscordApiError("discord: bot token is not configured", { status: 0 });
    const url = `${baseUrl}${path}`;
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const encoded = encode(payload);
      let res;
      try {
        res = await fetchFn(url, { method, headers: encoded.headers, body: encoded.body });
      } catch (err) {
        lastError = new DiscordApiError(`discord: ${method} ${path} failed: ${err?.message || err}`, { status: 0 });
        if (attempt < maxRetries) { await sleepFn(Math.min(500 * 2 ** attempt, maxWaitMs)); continue; }
        throw lastError;
      }

      let body = null;
      const text = typeof res.text === "function" ? await res.text() : "";
      if (text) {
        try { body = JSON.parse(text); } catch { body = text; }
      }

      if (res.status === 429) {
        const wait = Math.min(retryAfterMs(res, body), maxWaitMs);
        lastError = new DiscordApiError(`discord: rate limited on ${method} ${path}`, { status: 429, body });
        if (attempt < maxRetries) { await sleepFn(wait); continue; }
        throw lastError;
      }

      if (!res.ok) {
        // A 5xx is usually transient (Discord restart); retry it like a 429.
        lastError = new DiscordApiError(
          `discord: ${method} ${path} -> HTTP ${res.status}${describeBody(body) ? `: ${describeBody(body)}` : ""}`,
          { status: res.status, code: body && typeof body === "object" ? body.code ?? null : null, body },
        );
        if (res.status >= 500 && attempt < maxRetries) {
          await sleepFn(Math.min(500 * 2 ** attempt, maxWaitMs));
          continue;
        }
        throw lastError;
      }

      return body === null || body === "" ? {} : body;
    }
    /* istanbul ignore next -- unreachable: the loop returns or throws */
    throw lastError ?? new DiscordApiError(`discord: ${method} ${path} failed`, {});
  }

  return {
    request,
    token,
    baseUrl,
    // payload: { content?, embeds?, files?: [{ name, data|blob }] }
    postMessage(channelId, payload) {
      const multipart = Array.isArray(payload?.files) && payload.files.length > 0;
      const body = multipart
        ? {
          __multipart: true,
          payload: { ...payload, files: undefined },
          files: payload.files,
        }
        : payload;
      return request("POST", `/channels/${channelId}/messages`, body);
    },
    // Edit a message the bot already posted. A 404 here means the message was
    // deleted by hand, which callers treat as "post a fresh one".
    editMessage(channelId, messageId, payload) {
      return request("PATCH", `/channels/${channelId}/messages/${messageId}`, payload);
    },
    createThreadFromMessage(channelId, messageId, name, opts2 = {}) {
      return request("POST", `/channels/${channelId}/messages/${messageId}/threads`, {
        name: String(name).slice(0, 100),
        auto_archive_duration: opts2.autoArchiveDuration ?? 1440,
      });
    },
    sendTyping(channelId) {
      return request("POST", `/channels/${channelId}/typing`, undefined);
    },
    getGatewayBot() {
      return request("GET", "/gateway/bot");
    },
  };
}
