// discord/format.mjs — turn a run record into a Discord embed, and find the
// optional GenUI dashboard a job wrote next to its transcript.
//
// Three independent pieces, all pure or read-only so they are cheap to test:
//
//   extractSummary(record)   last assistant text from the pi JSONL transcript
//   inferSeverity(record, summary)  error | warn | ok (and its embed colour)
//   discoverReportFiles(...) <cwd>/<artifactRoot>/<jobId>/*<runId>.{md,html}
//   discoverArtifact(...)    the same .html file, size-capped (<=8 MiB)
//   buildReportLinks(...)    reportBaseUrl -> clickable .md/.html URLs
//
// The embed shows exactly ONE report link: the HTML dashboard when the job
// published one, otherwise the markdown report (Markdown is reserved for the
// wiki, so the .md URL never appears next to a published dashboard).
//
// The transcript reader mirrors transcript-view.mjs's `message_end` walk
// (each event carries the complete final content of its turn) but keeps only
// the final assistant text: the embed has no room for thinking or tool calls.

import { readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { formatLocal, durationSeconds, readTail } from "../format.mjs";
import { formatSchedule, humanizeSeconds } from "../display.mjs";

export const EMBED_DESCRIPTION_MAX = 3800;
// When the full report is one click away, the embed only needs to be a
// scannable preview: keep it well under the 4096 hard limit.
export const EMBED_DESCRIPTION_LINKED_MAX = 1800;
export const EMBED_FIELD_MAX = 1024;
export const ARTIFACT_MAX_BYTES = 8 * 1024 * 1024;
export const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

export const SEVERITY_COLORS = {
  error: 0xef4444,
  warn: 0xf59e0b,
  ok: 0x22c55e,
};

const SEVERITY_ICONS = { error: "❌", warn: "⚠️", ok: "✅" };

// Reasons that are failures even when the agent's own exit code somehow ended
// up 0 (the runner normalises this, but records from older versions exist).
const ERROR_REASONS = new Set([
  "spawn_error", "timeout", "idle_timeout", "output_cap", "killed", "terminated",
  "guard_failed", "setup_failed", "worktree_failed", "model_error",
  "taskflow_failed", "signal",
]);

// Pull the last assistant text out of a pi JSONL event stream. Handles a
// transcript cut mid-turn (no closing message_end) by falling back to the
// streamed deltas, exactly like transcript-view.mjs does.
export function assistantTextFromEvents(events) {
  let lastText = "";
  let streamed = "";
  for (const evt of events) {
    if (!evt || typeof evt.type !== "string") continue;
    if (evt.type === "content_block_delta" && evt.delta && typeof evt.delta.text === "string") {
      streamed += evt.delta.text;
      continue;
    }
    if ((evt.type === "message_start" || evt.type === "message_update") && evt.message?.role === "assistant") {
      const text = textParts(evt.message.content);
      if (text) streamed = text;
      continue;
    }
    if (evt.type !== "message_end" || evt.message?.role !== "assistant") continue;
    const text = textParts(evt.message.content);
    if (text) {
      lastText = text;
      streamed = "";
    }
  }
  return (lastText || streamed).trim();
}

function textParts(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

// Read the tail of a transcript and parse it as JSONL. A corrupt or oversized
// transcript yields no events instead of throwing: a notification is worth
// less than never failing the callback.
export function readTranscriptEvents(path, { maxBytes = TRANSCRIPT_TAIL_BYTES } = {}) {
  if (!path) return [];
  let lines;
  try {
    ({ lines } = readTail(path, { maxBytes, maxLines: Infinity }));
  } catch {
    return [];
  }
  const events = [];
  for (const line of lines) {
    try { events.push(JSON.parse(line)); } catch { /* skip malformed line */ }
  }
  return events;
}

export function extractAssistantSummary(transcriptPath) {
  return assistantTextFromEvents(readTranscriptEvents(transcriptPath));
}

// The summary shown in the embed: the transcript's last assistant answer,
// falling back to the record's own preview (command jobs, failed runs without
// a transcript). Always a single trimmed string.
export function extractSummary(record) {
  const fromTranscript = record?.transcriptPath ? extractAssistantSummary(record.transcriptPath) : "";
  if (fromTranscript) return fromTranscript;
  return String(record?.finalTextPreview ?? "").trim();
}

export function inferSeverity(record = {}, summary = "") {
  const exit = Number(record?.exitCode);
  if (Number.isFinite(exit) && exit !== 0) return "error";
  const reason = String(record?.reason ?? "");
  if (ERROR_REASONS.has(reason)) return "error";

  const text = String(summary ?? "");
  if (/\b(CRITICAL|STOP[-\s]THE[-\s]LINE|FATAL|ERROR|FAILED)\b/i.test(text)) return "error";
  const findings = /\b(\d+)\s+findings?\b/i.exec(text);
  if (findings) return Number(findings[1]) > 0 ? "warn" : "ok";
  if (/\b(WARN(?:ING)?|DEGRADED|ATTENTION)\b/i.test(text)) return "warn";
  if (/\bfindings?\b/i.test(text)) return "warn";
  return "ok";
}

export function severityColor(severity) {
  return SEVERITY_COLORS[severity] ?? SEVERITY_COLORS.ok;
}

const REPORT_SKIP_NAMES = new Set([
  "readme.md", "readme.html",
  "log.md", "log.html",
  "index.md", "index.html",
]);

// Pass 2 looks for a report written by the run itself when its filename does
// not carry the pi-tick run id: some jobs hand the write to a collector that
// mints its own hash (`2026-12-12T0945-0baf517055a8.html`). The run record's
// own timestamps bound the search, with a little slack for clock skew and for
// files stamped just before the runner recorded `startedAt`.
const REPORT_MTIME_SLACK_BEFORE_MS = 5_000;
const REPORT_MTIME_SLACK_AFTER_MS = 60_000;
const REPORT_DEFAULT_DURATION_MS = 300_000;

function parseTimeMs(value) {
  if (value == null || value === "") return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

// `[startMs - 5s, endMs + 60s]`, where a missing start is inferred as five
// minutes before the finish and a missing finish defaults to now. Returns null
// when neither timestamp is usable, which disables Pass 2 entirely.
function reportTimeWindow({ startedAt, finishedAt } = {}) {
  const start = parseTimeMs(startedAt);
  const end = parseTimeMs(finishedAt);
  if (start == null && end == null) return null;
  const startMs = start ?? (end - REPORT_DEFAULT_DURATION_MS);
  const endMs = end ?? Date.now();
  return {
    from: startMs - REPORT_MTIME_SLACK_BEFORE_MS,
    to: endMs + REPORT_MTIME_SLACK_AFTER_MS,
  };
}

function isSkippedReport(name) {
  const lower = name.toLowerCase();
  return REPORT_SKIP_NAMES.has(lower) || /-archive\.[^/]+$/.test(lower);
}

function listReportFiles(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  const files = [];
  for (const name of names) {
    if (isSkippedReport(name)) continue;
    const path = resolve(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (!st.isFile()) continue;
    files.push({ path, name, mtimeMs: st.mtimeMs });
  }
  return files;
}

function newestInWindow(files, ext, window) {
  const suffix = `.${ext}`;
  let best = null;
  for (const file of files) {
    if (!file.name.toLowerCase().endsWith(suffix)) continue;
    if (file.mtimeMs < window.from || file.mtimeMs > window.to) continue;
    if (!best || file.mtimeMs > best.mtimeMs) best = file;
  }
  return best;
}

// The report files a watchlist-style job writes next to its transcript:
//   <cwd>/<artifactRoot>/<jobId>/*<runId>.md
//   <cwd>/<artifactRoot>/<jobId>/*<runId>.html
// Pass 1 returns the newest exact `*<runId>.<ext>` match under the first root
// that has one, and always wins when present. Pass 2 (only when Pass 1 found
// neither kind) falls back to the newest `.html`/`.md` whose mtime lands in
// the run's own [startedAt, finishedAt] window, so collector-hashed filenames
// are still linked while stale reports from earlier runs are never picked.
// Missing files come back as null, never as an error: a run without a report
// still gets its notification.
export function discoverReportFiles({
  cwd,
  jobId,
  runId,
  startedAt,
  finishedAt,
  artifactRoots,
  roots,
} = {}) {
  const empty = { mdPath: null, mdName: null, htmlPath: null, htmlName: null };
  if (!cwd || !jobId) return empty;
  const rootList = Array.isArray(artifactRoots)
    ? artifactRoots
    : Array.isArray(roots)
      ? roots
      : ["raw/crons"];

  // Pass 1: exact run-id suffix.
  if (runId) {
    for (const root of rootList) {
      if (typeof root !== "string" || root.length === 0) continue;
      const dir = resolve(cwd, root, jobId);
      const found = { ...empty };
      const files = listReportFiles(dir);
      for (const ext of ["md", "html"]) {
        const suffix = `${runId}.${ext}`;
        let best = null;
        for (const file of files) {
          if (!file.name.endsWith(suffix)) continue;
          if (!best || file.mtimeMs > best.mtimeMs) best = file;
        }
        if (!best) continue;
        if (ext === "md") { found.mdPath = best.path; found.mdName = best.name; }
        else { found.htmlPath = best.path; found.htmlName = best.name; }
      }
      if (found.mdPath || found.htmlPath) return found;
    }
  }

  // Pass 2: mtime-window fallback for collector-generated filenames.
  const window = reportTimeWindow({ startedAt, finishedAt });
  if (!window) return empty;
  for (const root of rootList) {
    if (typeof root !== "string" || root.length === 0) continue;
    const dir = resolve(cwd, root, jobId);
    const files = listReportFiles(dir);
    const html = newestInWindow(files, "html", window);
    let md = null;
    if (html) {
      // Pair the markdown that shares the HTML's basename, if the run wrote both.
      const stem = html.name.slice(0, -"html".length);
      md = files.find((f) => f.name === `${stem}md`
        && f.mtimeMs >= window.from && f.mtimeMs <= window.to) ?? null;
    }
    if (!md) md = newestInWindow(files, "md", window);
    if (html || md) {
      return {
        mdPath: md?.path ?? null,
        mdName: md?.name ?? null,
        htmlPath: html?.path ?? null,
        htmlName: html?.name ?? null,
      };
    }
  }
  return empty;
}

// `${base}/${jobId}/${name}`, URL-encoded so spaces and unicode survive. A
// missing base or name yields null (the caller simply omits that link).
// Both URLs are always returned; buildEmbed() decides which single one the
// embed shows (HTML wins, MD is the fallback).
export function buildReportLinks(reportBaseUrl, jobId, { mdName, htmlName } = {}) {
  const base = String(reportBaseUrl ?? "").trim().replace(/\/+$/, "");
  if (!base || jobId == null || String(jobId).length === 0) {
    return { mdUrl: null, htmlUrl: null };
  }
  const job = encodeURIComponent(String(jobId));
  const url = (name) => (typeof name === "string" && name.length > 0
    ? `${base}/${job}/${encodeURIComponent(name)}`
    : null);
  return { mdUrl: url(mdName), htmlUrl: url(htmlName) };
}

// The optional dashboard a watchlist-style job writes:
//   <cwd>/<artifactRoot>/<jobId>/*<runId>.html
// Picks the newest matching file under the first root that has one; anything
// over `maxBytes` (Discord's upload ceiling for a bot without boosts) is
// skipped rather than uploaded and rejected.
export function discoverArtifact({
  cwd,
  jobId,
  runId,
  roots = ["raw/crons"],
  maxBytes = ARTIFACT_MAX_BYTES,
} = {}) {
  if (!cwd || !jobId || !runId) return null;
  const suffix = `${runId}.html`;
  for (const root of roots) {
    if (typeof root !== "string" || root.length === 0) continue;
    const dir = resolve(cwd, root, jobId);
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    const candidates = [];
    for (const name of names) {
      if (!name.endsWith(suffix)) continue;
      const path = resolve(dir, name);
      let st;
      try { st = statSync(path); } catch { continue; }
      if (!st.isFile() || st.size > maxBytes) continue;
      candidates.push({ path, name, size: st.size, mtimeMs: st.mtimeMs });
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const { path, name, size } = candidates[0];
      return { path, name, size };
    }
  }
  return null;
}

function truncate(text, max) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}

// Drop the parts of a raw report that render as unreadable noise in an embed:
// mermaid source blocks and markdown table rows. Ordinary prose is untouched.
function stripReportNoise(text) {
  return String(text ?? "")
    .replace(/```mermaid\b[\s\S]*?```/gi, "")
    .replace(/^\s*\|.*\|\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// A summary that is really a whole report file is cleaned up before it is
// truncated; a short answer is left exactly as the agent wrote it.
function prepareDescription(summary, max) {
  let text = String(summary ?? "").trim();
  if (!text) return "";
  const tableRows = (text.match(/^\s*\|/gm) || []).length;
  const looksRaw = text.length > max || /```mermaid\b/i.test(text) || tableRows >= 3;
  if (looksRaw) text = stripReportNoise(text);
  return truncate(text, max);
}

function statusLabel(record) {
  const reason = String(record?.reason ?? "");
  const exit = Number(record?.exitCode);
  const base = reason && reason !== "exit_code" ? reason : "exit";
  return Number.isFinite(exit) && (exit !== 0 || reason === "exit_code")
    ? `${base} ${exit}`
    : "ok";
}

// `<jobId> · <YYYY-MM-DD HH:MM> · <runId>` (Discord caps thread names at 100).
export function threadName(record) {
  const stamp = formatLocal(record?.finishedAt || record?.startedAt || new Date().toISOString());
  const at = stamp.length >= 16 ? stamp.slice(0, 16) : stamp;
  const parts = [record?.jobId, at, record?.runId].filter(Boolean).map(String);
  return truncate(parts.join(" · "), 100);
}

// Build the embed posted to the channel. `ctx`:
//   job       catalog job (optional; schedule/model/thinking metadata)
//   severity  inferSeverity() result
//   summary   extractSummary() result
//   artifact  discoverArtifact() result (only changes the footer)
//   links     buildReportLinks() result (adds a Links field + embed.url)
export function buildEmbed(record, ctx = {}) {
  const severity = ctx.severity ?? inferSeverity(record, ctx.summary ?? "");
  const summary = String(ctx.summary ?? "").trim();
  const job = ctx.job ?? null;
  const mdUrl = ctx.links?.mdUrl ?? null;
  const htmlUrl = ctx.links?.htmlUrl ?? null;
  // A published HTML dashboard is the only report link: the .md stays a wiki
  // source, never a second button. Without HTML (renderer failed, legacy run)
  // the .md link is the fallback so notifications keep pointing somewhere.
  const reportLine = htmlUrl
    ? `📊 [Abrir reporte](${htmlUrl})`
    : mdUrl
      ? `📄 [Ver reporte](${mdUrl})`
      : null;
  const hasLinks = Boolean(reportLine);
  const descriptionMax = hasLinks ? EMBED_DESCRIPTION_LINKED_MAX : EMBED_DESCRIPTION_MAX;

  let description;
  if (hasLinks) {
    description = reportLine;
  } else {
    description = prepareDescription(summary, descriptionMax);
    if (!description) description = "(no assistant output)";
  }
  const error = String(record?.error ?? "").trim();
  if (error && !description.toLowerCase().includes(error.toLowerCase())) {
    description = `**Error:** ${error}\n\n${description}`;
  }
  description = truncate(description, descriptionMax);

  const status = statusLabel(record);
  const fields = [
    { name: "Status", value: truncate(`${severity} · ${status}`, EMBED_FIELD_MAX), inline: true },
    { name: "Duration", value: truncate(durationLabel(record), EMBED_FIELD_MAX), inline: true },
    { name: "Run ID", value: truncate(`\`${record?.runId ?? "?"}\``, EMBED_FIELD_MAX), inline: true },
  ];
  fields.push({
    name: "Schedule",
    value: truncate(job?.schedule ? formatSchedule(job.schedule) : "—", EMBED_FIELD_MAX),
    inline: true,
  });
  fields.push({
    name: "Session",
    value: record?.sessionPath ? "persisted (follow-ups enabled)" : "none",
    inline: true,
  });

  const footer = ctx.artifact
    ? "pi-tick · dashboard attached below"
    : hasLinks
      ? "pi-tick · report linked"
      : "pi-tick";
  const embed = {
    title: truncate(`${SEVERITY_ICONS[severity] ?? "•"} ${record?.jobId ?? "job"}`, 256),
    color: severityColor(severity),
    description,
    fields,
    footer: { text: footer },
  };
  // Clicking the embed title opens the same single report as the link.
  if (hasLinks) embed.url = htmlUrl || mdUrl;
  if (record?.finishedAt || record?.startedAt) {
    embed.timestamp = new Date(record.finishedAt || record.startedAt).toISOString();
  }
  return embed;
}

export function durationLabel(record) {
  if (!record?.startedAt || !record?.finishedAt) return "—";
  const secs = durationSeconds(record.startedAt, record.finishedAt);
  return humanizeSeconds(secs);
}

// ─── daily digest ──────────────────────────────────────────────────────────

// Discord's hard limit is 4096; leave a little room for the trailing ellipsis.
export const DAILY_DESCRIPTION_MAX = 4000;

// "HH:MM" (or a full "YYYY-MM-DD HH:MM:SS") -> "HH:MM", for chronological sort
// and display. Anything unparseable is passed through untouched.
export function dailyTimeOf(entry) {
  const raw = String(entry?.time ?? "").trim();
  const hhmm = /(\d{2}:\d{2})(?::\d{2})?\s*$/.exec(raw);
  return hhmm ? hhmm[1] : raw;
}

// One line per run: `✅ 09:45 · **job** — [HTML](url)`. The link is the same
// single report the per-run notification points at (HTML dashboard when the
// job published one, the .md report otherwise); runs without a report keep a
// link-free line instead of a dead placeholder.
export function dailyLine(entry) {
  const severity = String(entry?.severity ?? "ok");
  const icon = SEVERITY_ICONS[severity] ?? "•";
  const time = dailyTimeOf(entry);
  const job = String(entry?.jobId ?? "?").trim() || "?";
  const url = typeof entry?.reportUrl === "string" ? entry.reportUrl.trim() : "";
  const stamp = time ? `${time} · ` : "";
  return `${icon} ${stamp}**${job}**${url ? ` — [HTML](${url})` : ""}`;
}

// The one live message in the digest channel. `entries` are the runs already
// notified today (see notify.mjs); the colour is the worst severity among them
// so a single failure makes the whole day read as red. Sorted by time so the
// list reads top-to-bottom like a log.
export function buildDailyEmbed(dateStr, entries = []) {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  const severities = list.map((e) => String(e?.severity ?? "ok"));
  const color = severities.includes("error")
    ? SEVERITY_COLORS.error
    : severities.includes("warn")
      ? SEVERITY_COLORS.warn
      : SEVERITY_COLORS.ok;

  const sorted = [...list].sort((a, b) => {
    const ta = dailyTimeOf(a);
    const tb = dailyTimeOf(b);
    if (ta === tb) return 0;
    return ta < tb ? -1 : 1;
  });
  const description = truncate(
    sorted.length > 0 ? sorted.map(dailyLine).join("\n") : "_Sin corridas todavía._",
    DAILY_DESCRIPTION_MAX,
  );

  return {
    title: truncate(`📅 ${dateStr}`, 256),
    color,
    description,
    footer: { text: `${list.length} corrida(s)` },
  };
}

// The first message inside the new thread. Says plainly whether the thread is
// a two-way channel for this run or just a notification.
export function welcomeMessage(entry) {
  const run = entry?.runId ? `\`${entry.runId}\`` : "this run";
  const job = entry?.jobId ? `\`${entry.jobId}\`` : "the job";
  if (entry?.sessionPath) {
    return [
      `👋 This thread follows ${run} of ${job}.`,
      "Interactive follow-up is **enabled**: reply here and pi will answer in this run's session.",
      "Replies are read-only — I can inspect files and run read-only commands, but will not modify, delete, commit or push anything.",
    ].join("\n");
  }
  return [
    `👋 This thread follows ${run} of ${job}.`,
    "This run has no persisted session, so interactive follow-up is **not** available.",
    "Use `pi-tick show` (or the transcript link in the run log) to inspect the full output.",
  ].join("\n");
}
