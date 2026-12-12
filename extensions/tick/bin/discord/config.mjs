// discord/config.mjs — the two files the Discord integration owns, plus the
// pure helpers that read and write them.
//
//   <dataDir>/discord.json          settings (`0600`, never overwritten by init)
//   <dataDir>/discord-threads.json  threadId -> run/session state (`0600`)
//   <dataDir>/discord-daily.json    YYYY-MM-DD -> live daily-digest state (`0600`)
//
// `botToken` may also come from PI_TICK_DISCORD_TOKEN (systemd
// EnvironmentFile), which wins over the file. Nothing in this module ever
// logs or prints the token: callers get it in `botToken` and hand it straight
// to the REST client.
//
// Kept separate from discord/api.mjs and discord/notify.mjs so both the
// `--on-complete` notifier and the Gateway daemon share exactly one notion of
// where the files are and how a channel is resolved.

import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { dataDir as defaultDataDir } from "../paths.mjs";

// Newest-first cap for discord-threads.json. A thread whose entry is pruned
// simply stops accepting follow-ups (the bot ignores unknown thread ids).
export const DISCORD_THREADS_MAX = 500;

// discord-daily.json keeps one bucket per day. Only the current day is ever
// edited; the rest exist so a late-arriving run can still be added to
// yesterday's digest, and so nothing grows without bound.
export const DISCORD_DAILY_KEEP_DAYS = 14;

// The template `pi-tick discord init` writes. Every key is present so a user
// can see what is configurable without reading the docs.
export const DISCORD_CONFIG_TEMPLATE = {
  botToken: "",
  defaultChannelId: "",
  jobChannels: {},
  allowedUserIds: [],
  artifactRoots: ["raw/crons"],
  replyTimeoutMs: 300000,
  // Public base URL the generated reports are served from, e.g.
  // "https://reports.example.com". When set, notifications link to the report
  // instead of uploading the .html blob. Empty keeps the old behaviour.
  reportBaseUrl: "",
  // Attach the .html dashboard as a file. `null` means "auto": false when
  // reportBaseUrl is set, true when it is empty (backwards compatible).
  attachHtml: null,
  // Optional command run in the job cwd before posting, so a freshly written
  // report can be synced to the web viewer the link points at. Failure is
  // non-fatal (one warning on stderr, the notification still posts).
  syncCommand: "",
  // Channel that holds ONE live daily digest message, edited on every run so
  // it always lists today's runs (zero LLM cost, no message spam). Empty
  // disables the digest entirely.
  dailyChannelId: "",
};

// Strip trailing slashes so `${base}/${jobId}/${name}` never doubles them.
export function normalizeReportBaseUrl(value) {
  return String(value ?? "").trim().replace(/\/+$/, "");
}

export function discordConfigPath(dir = defaultDataDir()) {
  return join(dir, "discord.json");
}

export function discordThreadsPath(dir = defaultDataDir()) {
  return join(dir, "discord-threads.json");
}

export function discordDailyPath(dir = defaultDataDir()) {
  return join(dir, "discord-daily.json");
}

function readJson(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { exists: false, value: null };
    throw err;
  }
  try {
    return { exists: true, value: JSON.parse(raw) };
  } catch {
    // A hand-edited file with a typo is the user's, not ours to delete: treat
    // it as empty (the caller reports "not configured") but keep it.
    return { exists: true, value: null, malformed: true };
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Load discord.json merged over the template. The returned object is
// `{ path, exists, malformed, configured, botToken, config }`:
//  - `config` is safe to read directly (all keys are the right type)
//  - `botToken` has the PI_TICK_DISCORD_TOKEN override applied
//  - `configured` is true only when a token is available
export function loadDiscordConfig(opts = {}) {
  const path = discordConfigPath(opts.dataDir);
  const { exists, value, malformed } = readJson(path);
  const raw = isPlainObject(value) ? value : {};
  const config = {
    ...DISCORD_CONFIG_TEMPLATE,
    ...raw,
    jobChannels: isPlainObject(raw.jobChannels) ? raw.jobChannels : {},
    allowedUserIds: Array.isArray(raw.allowedUserIds)
      ? raw.allowedUserIds.map((id) => String(id))
      : [],
    artifactRoots: Array.isArray(raw.artifactRoots)
      ? raw.artifactRoots.filter((r) => typeof r === "string" && r.length > 0)
      : [...DISCORD_CONFIG_TEMPLATE.artifactRoots],
    replyTimeoutMs: Number.isFinite(raw.replyTimeoutMs) && raw.replyTimeoutMs > 0
      ? Math.min(raw.replyTimeoutMs, 24 * 60 * 60 * 1000)
      : DISCORD_CONFIG_TEMPLATE.replyTimeoutMs,
    reportBaseUrl: normalizeReportBaseUrl(raw.reportBaseUrl),
    // Explicit true/false wins; otherwise derive from reportBaseUrl so setting
    // a base URL defaults to links-only (no blob) without extra config.
    attachHtml: typeof raw.attachHtml === "boolean"
      ? raw.attachHtml
      : normalizeReportBaseUrl(raw.reportBaseUrl).length === 0,
    syncCommand: typeof raw.syncCommand === "string" ? raw.syncCommand.trim() : "",
    dailyChannelId: typeof raw.dailyChannelId === "string" ? raw.dailyChannelId.trim() : "",
  };
  const envToken = String(process.env.PI_TICK_DISCORD_TOKEN || "").trim();
  const fileToken = typeof config.botToken === "string" ? config.botToken.trim() : "";
  const botToken = envToken || fileToken;
  return {
    path,
    exists,
    malformed: !!malformed,
    configured: botToken.length > 0,
    botToken,
    config,
  };
}

// Atomic write with a 0600 file mode: a sibling temp file is created with the
// final mode (so the secret is never briefly world-readable) and renamed over
// the target.
function writeJson0600(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  const data = JSON.stringify(value, null, 2) + "\n";
  let fd;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  } catch (err) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* */ }
    try { unlinkSync(tmp); } catch { /* */ }
    throw err;
  }
}

export function saveDiscordConfig(config, opts = {}) {
  const path = discordConfigPath(opts.dataDir);
  writeJson0600(path, { ...DISCORD_CONFIG_TEMPLATE, ...config });
  return path;
}

// Write the template only when the file does not exist. Returns
// { created, path }. Never overwrites (and never touches) an existing config.
export function initDiscordConfig(opts = {}) {
  const path = discordConfigPath(opts.dataDir);
  try {
    // Exclusive create: the file appears already at 0600 and a concurrent
    // init loses cleanly instead of truncating the winner's file.
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify(DISCORD_CONFIG_TEMPLATE, null, 2) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(path, 0o600);
    return { created: true, path };
  } catch (err) {
    if (err && err.code === "EEXIST") return { created: false, path };
    if (err && err.code === "ENOENT") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      return initDiscordConfig(opts);
    }
    throw err;
  }
}

// threadId -> { jobId, runId, sessionPath, cwd, model, thinking, createdAt }
export function loadThreads(opts = {}) {
  const path = discordThreadsPath(opts.dataDir);
  const { value } = readJson(path);
  // Accept both the bare map and a future `{ threads: {...} }` wrapper.
  const map = isPlainObject(value) && isPlainObject(value.threads) ? value.threads : value;
  if (!isPlainObject(map)) return {};
  const out = {};
  for (const [id, entry] of Object.entries(map)) {
    if (isPlainObject(entry)) out[id] = entry;
  }
  return out;
}

export function pruneThreads(threads, max = DISCORD_THREADS_MAX) {
  const entries = Object.entries(threads);
  if (entries.length <= max) return threads;
  entries.sort(([, a], [, b]) => {
    const ta = Date.parse(a?.createdAt || 0) || 0;
    const tb = Date.parse(b?.createdAt || 0) || 0;
    return tb - ta;
  });
  return Object.fromEntries(entries.slice(0, max));
}

export function saveThreads(threads, opts = {}) {
  const path = discordThreadsPath(opts.dataDir);
  writeJson0600(path, pruneThreads(threads));
  return path;
}

// ─── daily digest state (discord-daily.json) ───────────────────────────────
//
// {
//   "2026-01-02": {
//     channelId: "...",
//     messageId: "...",          // null until the first POST lands
//     entries: [{ runId, jobId, time, severity, reportUrl }]
//   }
// }
//
// Read/merge helpers are pure; only saveDaily() touches the disk.
function isDateKey(key) {
  return typeof key === "string" && /^\d{4}-\d{2}-\d{2}$/.test(key);
}

// Keep the `max` newest dates (string sort on YYYY-MM-DD is chronological).
export function pruneDaily(daily, max = DISCORD_DAILY_KEEP_DAYS) {
  const entries = Object.entries(daily).filter(([key]) => isDateKey(key));
  if (entries.length <= max) return Object.fromEntries(entries);
  entries.sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0));
  return Object.fromEntries(entries.slice(0, max));
}

export function loadDaily(opts = {}) {
  const path = discordDailyPath(opts.dataDir);
  const { value } = readJson(path);
  const map = isPlainObject(value) && isPlainObject(value.daily) ? value.daily : value;
  if (!isPlainObject(map)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(map)) {
    if (!isDateKey(key) || !isPlainObject(entry)) continue;
    out[key] = {
      channelId: entry.channelId == null ? null : String(entry.channelId),
      messageId: entry.messageId == null ? null : String(entry.messageId),
      entries: Array.isArray(entry.entries)
        ? entry.entries.filter((e) => isPlainObject(e)).map((e) => ({
          runId: e.runId == null ? null : String(e.runId),
          jobId: e.jobId == null ? null : String(e.jobId),
          time: typeof e.time === "string" ? e.time : "",
          severity: typeof e.severity === "string" ? e.severity : "ok",
          reportUrl: typeof e.reportUrl === "string" && e.reportUrl ? e.reportUrl : null,
        }))
        : [],
    };
  }
  return out;
}

export function saveDaily(daily, opts = {}) {
  const path = discordDailyPath(opts.dataDir);
  writeJson0600(path, pruneDaily(daily));
  return path;
}

// Upsert `entry` into `daily[dateKey]` by runId, so notifying the same run
// twice (a manual re-notify, a retry of the hook) updates one line instead of
// adding a duplicate. Returns a new map; nothing is written.
export function upsertDailyEntry(daily, dateKey, entry, { channelId = null } = {}) {
  if (!isDateKey(dateKey)) return daily;
  const prev = daily[dateKey] ?? { channelId: null, messageId: null, entries: [] };
  const others = (prev.entries ?? []).filter((e) => !entry?.runId || e.runId !== entry.runId);
  const next = {
    channelId: channelId ?? prev.channelId ?? null,
    // A channel switch starts a new message: the old one is not ours to edit.
    messageId: channelId != null && prev.channelId != null && channelId !== prev.channelId
      ? null
      : prev.messageId ?? null,
    entries: [...others, entry],
  };
  return pruneDaily({ ...daily, [dateKey]: next });
}

export function addThread(threads, threadId, entry, opts = {}) {
  const next = { ...threads, [threadId]: entry };
  const pruned = pruneThreads(next);
  if (opts.save !== false) saveThreads(pruned, opts);
  return pruned;
}

// `jobChannels[jobId] || defaultChannelId`, as a string or null.
export function resolveChannelId(config, jobId) {
  const map = isPlainObject(config?.jobChannels) ? config.jobChannels : {};
  const perJob = jobId != null ? map[jobId] : undefined;
  const id = perJob ?? config?.defaultChannelId;
  if (id === undefined || id === null) return null;
  const s = String(id).trim();
  return s.length > 0 ? s : null;
}

// Split text into Discord-sized messages (default 1950, under the 2000-char
// limit so a code fence's closing marker still fits). Splits on newlines and
// keeps fenced blocks self-contained: a chunk that ends inside a fence gets a
// closing ``` and the next chunk reopens it, so each message renders as valid
// markdown on its own. An over-long single line is hard-split.
export function chunkMessage(text, maxLen = 1950) {
  const s = String(text ?? "");
  const limit = Math.max(64, Number(maxLen) || 1950);
  if (s.length <= limit) return [s];

  const FENCE = "```";
  const RESERVE = FENCE.length + 2; // "\n```" plus a newline of slack
  const fenceMarker = (line) => {
    const m = /^\s*(```|~~~)/.exec(line);
    return m ? m[1] : null;
  };

  const chunks = [];
  let cur = "";
  let fence = null; // the open fence marker, if any

  const append = (line) => {
    cur = cur === "" ? line : `${cur}\n${line}`;
  };
  const flush = () => {
    if (cur === "") return;
    if (cur === fence) return; // only the reopened marker so far
    if (fence) {
      chunks.push(`${cur}\n${fence}`);
      cur = fence; // reopen in the next chunk
    } else {
      chunks.push(cur);
      cur = "";
    }
  };

  for (const line of s.split("\n")) {
    const marker = fenceMarker(line);
    if (marker) {
      // Fence lines are short; never split them away from their block.
      if (cur !== "" && cur.length + 1 + line.length > limit - (fence ? RESERVE : 0)) flush();
      append(line);
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    const room = cur === "" ? limit - (fence ? RESERVE : 0) : limit - (fence ? RESERVE : 0) - cur.length - 1;
    if (line.length <= room) {
      append(line);
      continue;
    }
    // Does not fit: flush what we have, then emit the line in pieces.
    flush();
    let rest = line;
    while (rest.length > 0) {
      const roomNow = limit - (fence ? RESERVE : 0) - (cur === "" ? 0 : cur.length + 1);
      if (roomNow <= 0) { flush(); continue; }
      const piece = rest.slice(0, roomNow);
      append(piece);
      rest = rest.slice(piece.length);
      if (rest.length > 0) flush();
    }
  }
  if (cur !== "" && cur !== fence) flush();
  else if (cur === fence && chunks.length === 0) chunks.push(cur);
  return chunks.length > 0 ? chunks : [""];
}
