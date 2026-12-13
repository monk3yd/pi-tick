// discord/bot.mjs — the two-way half: a Discord Gateway v10 WebSocket daemon
// that turns replies in a notification thread into a read-only pi follow-up.
//
//   pi-tick discord bot          foreground (systemd unit runs this)
//
// Intents: GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT = 33281. MESSAGE_CONTENT
// is privileged and must be enabled for the bot in the Discord developer
// portal, otherwise thread replies arrive with empty content and are ignored.
//
// `handleMessageCreate` is exported and takes every side effect as a
// dependency (api, runPi, queues, clock), so the interesting behaviour —
// allowlisting, per-thread serialization, guardrails, chunking — is unit
// tested without a socket. `runBot` only owns the connection lifecycle:
// HELLO → IDENTIFY/RESUME, heartbeat + ACK, RECONNECT (op 7), INVALID_SESSION
// (op 9) and exponential-backoff reconnects.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

import { resolveAgentBinary } from "../bin-resolve.mjs";
import { createDiscordApi } from "./api.mjs";
import { chunkMessage, loadDiscordConfig, loadThreads } from "./config.mjs";

export const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 15); // 33281
export const TYPING_INTERVAL_MS = 8000;
export const DEFAULT_REPLY_TIMEOUT_MS = 300_000;
export const MAX_REPLY_CHARS = 1950;

// The prompt is a complete instruction: the follow-up runs against the run's
// persisted session, so it has the run's context, but it must not be able to
// undo or extend what the scheduled run did.
export const READ_ONLY_GUARDRAIL = [
  "You are answering a follow-up question about a completed background run.",
  "Work strictly READ-ONLY: you may inspect files and run read-only commands",
  "(ls, cat, head, tail, grep, find, git log/status/diff/show), but you must",
  "NEVER modify, create, move, rename or delete files, install packages, change",
  "git state (commit, push, checkout, reset, clean, stash, tag, merge, rebase),",
  "or run any other mutating command. If a change is requested, explain what",
  "you would do instead of doing it.",
  "Answer concisely, in the same language as the user's message.",
].join(" ");

export function buildFollowupPrompt(message) {
  return `${READ_ONLY_GUARDRAIL}\n\nUser follow-up:\n${String(message ?? "").trim()}`;
}

function ignored(reason) {
  return { action: "ignored", reason };
}

// Per-thread serialization: two messages in the same thread must never run pi
// against the same .jsonl session concurrently (pi appends to it). Tasks are
// chained; a rejected task does not break the chain.
export function serializeByKey(map, key, task) {
  const prev = map.get(key) ?? Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.then(() => {}, () => {});
  map.set(key, tail);
  tail.then(() => { if (map.get(key) === tail) map.delete(key); });
  return run;
}

const threadQueues = new Map();

function startTyping(api, channelId, intervalMs = TYPING_INTERVAL_MS) {
  let stopped = false;
  const ping = () => {
    try {
      const p = api.sendTyping(channelId);
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch { /* typing is best-effort */ }
  };
  ping();
  let timer = null;
  if (intervalMs > 0) {
    timer = setInterval(() => { if (!stopped) ping(); }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }
  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  };
}

// Default pi runner: argv only (the prompt is already in args), stdout capped
// so a chatty answer cannot exhaust the bot's memory, process group killed on
// timeout so a grandchild cannot outlive the reply.
export function spawnPi({ bin, args, cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, {
        cwd: cwd || process.cwd(),
        env: { ...process.env, ...(env || {}) },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      resolve({ code: 1, error: err?.message || String(err), stdout: "", stderr: "" });
      return;
    }
    const OUT_CAP = 256 * 1024;
    const ERR_CAP = 64 * 1024;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    }, Math.max(1000, timeoutMs));
    child.stdout?.on("data", (d) => { if (stdout.length < OUT_CAP) stdout += d.toString(); });
    child.stderr?.on("data", (d) => { if (stderr.length < ERR_CAP) stderr += d.toString(); });
    child.on("error", (err) => finish({ code: 1, error: err?.message || String(err), stdout, stderr }));
    child.on("close", (code, signal) => finish({
      code: typeof code === "number" ? code : 1,
      signal: signal ?? null,
      timedOut,
      stdout,
      stderr,
    }));
  });
}

function errorReply(result, timeoutMs) {
  if (result?.error) return `⚠️ Could not start pi: ${result.error}`;
  if (result?.timedOut) return `⏱️ pi did not finish within ${Math.round(timeoutMs / 1000)}s and was stopped.`;
  if (result?.signal) return `⚠️ pi was terminated by ${result.signal}.`;
  const tail = String(result?.stderr ?? "").trim().slice(-800);
  const text = String(result?.stdout ?? "").trim();
  const body = text || tail || "(no output)";
  return `⚠️ pi exited with code ${result?.code ?? 1}.\n\n${body}`;
}

async function postSafe(api, channelId, content, stderr) {
  try {
    await api.postMessage(channelId, { content, allowed_mentions: { parse: [] } });
    return true;
  } catch (err) {
    stderr.write(`pi-tick discord: could not post in thread ${channelId}: ${err?.message || err}\n`);
    return false;
  }
}

function getApi(deps) {
  if (deps.api) return deps.api;
  const loaded = loadDiscordConfig({ dataDir: deps.dataDir });
  return createDiscordApi({
    token: deps.token ?? deps.config?.botToken ?? loaded.botToken,
    fetchFn: deps.fetchFn,
    sleepFn: deps.sleepFn,
  });
}

// Pure-ish entry point: returns { action, reason? } and never throws for an
// expected condition. Every dependency is overridable:
//   api, config, threads, allowedUserIds, token, dataDir, stderr, pathEnv,
//   piBin, runPi, queues, typingIntervalMs, timeoutMs, env.
export async function handleMessageCreate(msg, deps = {}) {
  const stderr = deps.stderr ?? process.stderr;

  if (!msg || !msg.author) return ignored("malformed");
  if (msg.author.bot) return ignored("bot");
  const content = typeof msg.content === "string" ? msg.content.trim() : "";
  if (!content) return ignored("empty");

  const config = deps.config ?? loadDiscordConfig({ dataDir: deps.dataDir }).config;
  const threads = deps.threads ?? loadThreads({ dataDir: deps.dataDir });
  const threadId = msg.channel_id;
  const entry = threadId && Object.hasOwn(threads, threadId) ? threads[threadId] : null;
  if (!entry) return ignored("unknown_thread");

  const allowed = (deps.allowedUserIds ?? config.allowedUserIds ?? []).map(String);
  if (!allowed.includes(String(msg.author.id))) {
    // Share the "already logged" set across calls when the caller did not
    // provide one (the daemon calls handleMessageCreate per message).
    const warned = deps.warned ?? (deps.warned = new Set());
    if (!warned.has(String(msg.author.id))) {
      warned.add(String(msg.author.id));
      stderr.write(
        `pi-tick discord: ignoring message from unauthorized user ${msg.author.id} in thread ${threadId} (add it to allowedUserIds in discord.json)\n`,
      );
    }
    return ignored("unauthorized");
  }

  const api = getApi(deps);

  if (!entry.sessionPath || !existsSync(entry.sessionPath)) {
    await postSafe(
      api,
      threadId,
      "This run has no persisted pi session, so follow-up questions are not available. Run the job with `--persist-session` to enable them.",
      stderr,
    );
    return { action: "replied", reason: "no_session" };
  }

  const queues = deps.queues ?? threadQueues;
  return serializeByKey(queues, threadId, () => answerFollowup({ msg, entry, threadId, content, api, config, deps, stderr }));
}

async function answerFollowup({ entry, threadId, content, api, config, deps, stderr }) {
  const timeoutMs = deps.timeoutMs ?? config.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
  const piBin = deps.piBin ?? resolveAgentBinary("pi", deps.pathEnv ?? process.env.PATH ?? "");
  if (!piBin) {
    await postSafe(api, threadId, "⚠️ Follow-up is unavailable: the `pi` binary could not be found on PATH.", stderr);
    return { action: "error", reason: "missing_pi" };
  }

  const args = [
    "--session", entry.sessionPath,
    "--tools", "read,bash",
    "--no-skills",
    ...(entry.model ? ["--model", String(entry.model)] : []),
    "-p", buildFollowupPrompt(content),
  ];

  const stopTyping = startTyping(api, threadId, deps.typingIntervalMs ?? TYPING_INTERVAL_MS);
  let result;
  try {
    const runPi = deps.runPi ?? spawnPi;
    const env = entry.agentDir
      ? { ...(deps.env || {}), PI_CODING_AGENT_DIR: String(entry.agentDir) }
      : deps.env;
    result = await runPi({
      bin: piBin,
      args,
      cwd: entry.cwd || process.cwd(),
      timeoutMs,
      env,
      sessionPath: entry.sessionPath,
      prompt: content,
    });
  } catch (err) {
    result = { code: 1, error: err?.message || String(err), stdout: "", stderr: "" };
  } finally {
    stopTyping();
  }

  const failed = result?.error || result?.timedOut || result?.signal || result?.code !== 0;
  const text = failed
    ? errorReply(result, timeoutMs)
    : String(result?.stdout ?? "").trim() || "(pi returned no output)";

  let chunks = 0;
  for (const chunk of chunkMessage(text, MAX_REPLY_CHARS)) {
    if (!chunk) continue;
    if (!(await postSafe(api, threadId, chunk, stderr))) return { action: "error", reason: "post_failed", code: result?.code ?? 1 };
    chunks++;
  }
  return { action: "replied", chunks, code: result?.code ?? 0, failed: !!failed };
}

// ─── Gateway ─────────────────────────────────────────────────────────────

function gatewayUrl(base) {
  try {
    const u = new URL(String(base));
    u.searchParams.set("v", "10");
    u.searchParams.set("encoding", "json");
    return u.toString();
  } catch {
    const sep = String(base).includes("?") ? "&" : "?";
    return `${base}${sep}v=10&encoding=json`;
  }
}

// One gateway connection. Resolves when the socket closes, carrying the
// resume state forward (session id, resume URL, last sequence).
export function runConnection(ws, ctx = {}) {
  return new Promise((resolve) => {
    let seq = ctx.seq ?? null;
    let sessionId = ctx.sessionId ?? null;
    let resumeUrl = ctx.resumeUrl ?? null;
    let acked = true;
    let heartbeatTimer = null;
    let firstBeatTimer = null;
    let settled = false;

    const stopTimers = () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (firstBeatTimer) clearTimeout(firstBeatTimer);
      heartbeatTimer = null;
      firstBeatTimer = null;
    };
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      stopTimers();
      resolve({ sessionId, resumeUrl, seq, ...extra });
    };
    const send = (op, d) => {
      try { ws.send(JSON.stringify({ op, d })); } catch { /* closing */ }
    };
    const heartbeat = () => {
      if (!acked) {
        // No ACK since the previous beat: the connection is a zombie.
        try { ws.close(4000); } catch { /* already closed */ }
        return;
      }
      acked = false;
      send(1, seq);
    };

    ws.addEventListener("message", (event) => {
      let packet;
      try {
        const data = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
        packet = JSON.parse(data);
      } catch {
        return;
      }
      const { op, d, s, t } = packet;
      if (typeof s === "number") seq = s;

      if (op === 10) {
        const interval = Number(d?.heartbeat_interval) || 41_250;
        firstBeatTimer = setTimeout(() => {
          heartbeat();
          heartbeatTimer = setInterval(heartbeat, interval);
          if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
        }, Math.random() * interval);
        if (typeof firstBeatTimer.unref === "function") firstBeatTimer.unref();
        if (sessionId) send(6, { token: ctx.token, session_id: sessionId, seq });
        else {
          send(2, {
            token: ctx.token,
            intents: ctx.intents ?? DISCORD_INTENTS,
            properties: { os: process.platform, browser: "pi-tick", device: "pi-tick" },
          });
        }
        return;
      }
      if (op === 11) { acked = true; return; }
      if (op === 1) { heartbeat(); return; }
      if (op === 7) { finish(); try { ws.close(4000); } catch { /* */ } return; }
      if (op === 9) {
        if (!d) { sessionId = null; resumeUrl = null; seq = null; }
        finish();
        try { ws.close(4000); } catch { /* */ }
        return;
      }
      if (op === 0) {
        if (t === "READY") {
          sessionId = d?.session_id ?? sessionId;
          resumeUrl = d?.resume_gateway_url ?? resumeUrl;
          ctx.onReady?.();
        } else if (t === "MESSAGE_CREATE" && d) {
          // Never await the handler: the heartbeat must keep flowing.
          Promise.resolve()
            .then(() => ctx.onMessage?.(d))
            .catch((err) => ctx.onError?.(err));
        }
      }
    });
    ws.addEventListener("close", (event) => finish({ code: event?.code ?? null }));
    ws.addEventListener("error", (event) => finish({ error: event?.message || "gateway socket error" }));
  });
}

// Foreground daemon. Returns an exit code (0 only after a clean stop).
export async function runBot(opts = {}) {
  const stderr = opts.stderr ?? process.stderr;
  const loaded = opts.config
    ? { config: opts.config, botToken: opts.token ?? opts.config.botToken ?? "" }
    : loadDiscordConfig({ dataDir: opts.dataDir });
  const token = opts.token ?? loaded.botToken;
  if (!token) {
    stderr.write(`${loaded.path ?? "discord.json"}: no bot token; run 'pi-tick discord init' and set botToken (or PI_TICK_DISCORD_TOKEN)\n`);
    return 1;
  }
  const WebSocketImpl = opts.WebSocket ?? globalThis.WebSocket;
  if (typeof WebSocketImpl !== "function") {
    stderr.write("pi-tick discord: this Node has no global WebSocket (Node >= 22 required)\n");
    return 1;
  }
  const api = opts.api ?? createDiscordApi({ token, fetchFn: opts.fetchFn, sleepFn: opts.sleepFn });
  const sleep = opts.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = (message) => { if (!opts.quiet) stderr.write(`pi-tick discord: ${message}\n`); };

  const handleDeps = {
    ...(opts.handleDeps ?? {}),
    api,
    stderr,
    config: loaded.config,
    queues: opts.handleDeps?.queues ?? threadQueues,
  };

  let sessionId = null;
  let resumeUrl = null;
  let seq = null;
  let attempt = 0;
  let stopped = false;
  let ws = null;
  const stop = () => { stopped = true; try { ws?.close?.(1000); } catch { /* */ } };
  if (opts.signal) {
    if (opts.signal.aborted) stop();
    else opts.signal.addEventListener("abort", stop, { once: true });
  }

  try {
    while (!stopped) {
      let closing = null;
      try {
        let url;
        if (sessionId && resumeUrl) url = gatewayUrl(resumeUrl);
        else {
          const gateway = await api.getGatewayBot();
          url = gatewayUrl(gateway.url ?? gateway);
        }
        ws = new WebSocketImpl(url);
        if (opts.signal) {
          // Abort may have raced the socket creation.
          if (opts.signal.aborted) { try { ws.close(1000); } catch { /* */ } }
        }
        closing = await runConnection(ws, {
          token,
          intents: opts.intents ?? DISCORD_INTENTS,
          sessionId,
          resumeUrl,
          seq,
          onReady: () => { attempt = 0; log("connected"); },
          onMessage: (msg) => handleMessageCreate(msg, handleDeps),
          onError: (err) => log(`message handler failed: ${err?.message || err}`),
        });
        sessionId = closing.sessionId;
        resumeUrl = closing.resumeUrl;
        seq = closing.seq;
        if (closing.error) log(`gateway: ${closing.error}`);
      } catch (err) {
        log(`gateway: ${err?.message || err}`);
      } finally {
        ws = null;
      }
      if (stopped) break;
      attempt++;
      const wait = Math.min(60_000, 1000 * 2 ** Math.min(attempt - 1, 6));
      log(`reconnecting in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  } finally {
    try { ws?.close?.(1000); } catch { /* */ }
  }
  return 0;
}
