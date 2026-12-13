// discord/notify.mjs — the `--on-complete` side of the integration.
//
// Invoked as `<dataDir>/pi-tick-discord-notify`, which `pi-tick add
// --on-complete` spawns with no arguments and the run record as one JSON line
// on stdin. What it does:
//
//   1. read discord.json (token optional from PI_TICK_DISCORD_TOKEN)
//   2. resolve the channel: jobChannels[jobId] || defaultChannelId
//   3. optionally run syncCommand so a freshly written report reaches the
//      web viewer before its link is posted (20s cap, non-fatal)
//   4. post an embed: clickable report links when reportBaseUrl is set,
//      otherwise the job's .html dashboard as an upload
//   5. create a public thread off that message and remember it in
//      discord-threads.json, so the Gateway bot can accept replies
//   6. post a short welcome line that says whether follow-up is enabled
//   7. when dailyChannelId is set, upsert this run into the ONE live daily
//      digest message in that channel (discord-daily.json): the first run of
//      the day POSTs it, every later run PATCHes the same message. Pure
//      formatting, zero LLM cost, no message spam. A failure here only logs a
//      warning: the per-run notification is already delivered.
//
// A failure here must never fail the job: callback.mjs captures stdout/stderr
// into <jobId>.callback.log and records the hook's exit status alongside a run
// that already succeeded. That is why the only output is one plain line and
// why the token is never written anywhere.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { dataDir as defaultDataDir } from "../paths.mjs";
import { createDiscordApi, DiscordApiError } from "./api.mjs";
import {
  addThread,
  loadDaily,
  loadDiscordConfig,
  loadThreads,
  resolveChannelId,
  saveDaily,
  upsertDailyEntry,
} from "./config.mjs";
import {
  buildDailyEmbed,
  buildEmbed,
  buildReportLinks,
  discoverArtifact,
  discoverReportFiles,
  extractSummary,
  inferSeverity,
  threadName,
  welcomeMessage,
} from "./format.mjs";

const SYNC_TIMEOUT_MS = 20_000;

function fail(stderr, message) {
  stderr.write(`pi-tick discord: ${message}\n`);
  return 1;
}

// Run the optional sync command in the job cwd. It exists so a report that was
// just written can be copied to the web viewer before its link is posted. A
// failure or a 20s timeout is never fatal: the notification still goes out and
// the user gets exactly one warning line.
function runSyncCommand(command, { cwd, jobId, runId, stderr }) {
  const cmd = String(command ?? "").trim();
  if (!cmd) return;
  const env = {
    ...process.env,
    PI_TICK_JOB_ID: String(jobId ?? ""),
    PI_TICK_RUN_ID: String(runId ?? ""),
    PI_TICK_CWD: String(cwd ?? ""),
  };
  let res;
  try {
    res = spawnSync(cmd, {
      shell: true,
      cwd: cwd || undefined,
      env,
      timeout: SYNC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  } catch (err) {
    stderr.write(`pi-tick discord: syncCommand failed: ${err?.message || err}; posting the notification anyway\n`);
    return;
  }
  if (res.error || res.status !== 0) {
    const why = res.error
      ? (res.error.code === "ETIMEDOUT" ? "timed out after 20s" : res.error.message)
      : `exit ${res.status}`;
    stderr.write(`pi-tick discord: syncCommand failed (${why}); posting the notification anyway\n`);
  }
}

// Find the job in jobs.json without letting a missing/corrupt catalog lose the
// notification: schedule metadata is nice-to-have, not required. Reads the
// file directly (rather than through catalog.mjs's locked loader) so it can
// look in the notifier's own data dir even when PI_TICK_DATA_DIR is not set.
function lookupJob(jobId, dir) {
  if (!jobId) return null;
  try {
    const catalog = JSON.parse(readFileSync(join(dir ?? defaultDataDir(), "jobs.json"), "utf8"));
    if (!Array.isArray(catalog?.jobs)) return null;
    return catalog.jobs.find((j) => j.id === jobId) ?? null;
  } catch {
    return null;
  }
}

// Local-time day bucket + HH:MM for a run record. Uses the record's own
// timestamp (finishedAt, then startedAt) so a run that finished at 23:59 lands
// in its own day even when the hook runs a second later; the wall clock is
// only a fallback for records that carry neither field.
function localStamp(iso, fallbackMs) {
  const date = new Date(iso || fallbackMs);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return {
    dateKey: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  };
}

// Keep the single live digest message in sync with today's runs. State lives in
// discord-daily.json:
//
//   { "2026-01-02": { channelId, messageId, entries: [{ runId, ... }] } }
//
// The message is POSTed once and PATCHed afterwards; a 404 means someone
// deleted it by hand, so we post a fresh one and remember the new id. Returns
// the day bucket it wrote, or null when the record has no usable timestamp.
async function updateDailyDigest({ api, channelId, record, severity, reportUrl, opts, stderr }) {
  const stamp = localStamp(record.finishedAt || record.startedAt, opts.now ?? Date.now());
  if (!stamp) return null;

  const state = loadDaily({ dataDir: opts.dataDir });
  const previous = state[stamp.dateKey] ?? null;
  const next = upsertDailyEntry(
    state,
    stamp.dateKey,
    {
      runId: record.runId ?? null,
      jobId: record.jobId ?? null,
      time: stamp.time,
      severity,
      reportUrl: reportUrl ?? null,
    },
    { channelId },
  );
  const bucket = next[stamp.dateKey];
  const payload = {
    embeds: [buildDailyEmbed(stamp.dateKey, bucket.entries)],
    allowed_mentions: { parse: [] },
  };

  // Persist the entry before touching the network: a failed POST must not lose
  // the run, and the next run's upsert-by-runId keeps it a single line.
  saveDaily(next, { dataDir: opts.dataDir });

  let messageId = bucket.messageId && bucket.channelId === channelId ? bucket.messageId : null;
  if (messageId) {
    try {
      await api.editMessage(channelId, messageId, payload);
    } catch (err) {
      if (err?.status !== 404) throw err;
      stderr.write(`pi-tick discord: daily digest message ${messageId} is gone (404); posting a new one\n`);
      messageId = null;
    }
  }
  if (!messageId) {
    const message = await api.postMessage(channelId, payload);
    messageId = message?.id ?? null;
  }
  if (messageId && messageId !== previous?.messageId) {
    saveDaily(
      { ...next, [stamp.dateKey]: { ...next[stamp.dateKey], messageId, channelId } },
      { dataDir: opts.dataDir },
    );
  }
  return next[stamp.dateKey];
}

export async function notifyRun(record, opts = {}) {
  const stderr = opts.stderr ?? process.stderr;
  const stdout = opts.stdout ?? process.stdout;
  if (!record || typeof record !== "object") {
    return fail(stderr, "notify: expected a run record JSON object on stdin");
  }

  const loaded = loadDiscordConfig({ dataDir: opts.dataDir });
  if (opts.config) loaded.config = { ...loaded.config, ...opts.config };
  const token = opts.botToken ?? (opts.config?.botToken || loaded.botToken);
  if (!token) {
    const why = loaded.malformed
      ? `${loaded.path} is not valid JSON`
      : `no bot token in ${loaded.path}`;
    return fail(stderr, `not configured: ${why}; run 'pi-tick discord init' and set botToken (or PI_TICK_DISCORD_TOKEN)`);
  }

  const channelId = opts.channelId ?? resolveChannelId(loaded.config, record.jobId);
  if (!channelId) {
    return fail(stderr, `no channel for job '${record.jobId ?? "?"}': set jobChannels['${record.jobId ?? ""}'] or defaultChannelId in ${loaded.path}`);
  }

  const job = opts.job !== undefined ? opts.job : lookupJob(record.jobId, opts.dataDir);
  const cwd = job?.cwd ?? record.cwd;

  // Sync first: the report the link points at must exist in the viewer.
  if (loaded.config.syncCommand) {
    runSyncCommand(loaded.config.syncCommand, {
      cwd,
      jobId: record.jobId,
      runId: record.runId,
      stderr,
    });
  }

  const summary = opts.summary ?? extractSummary(record);
  const severity = opts.severity ?? inferSeverity(record, summary);
  const reportFiles = opts.reportFiles !== undefined
    ? opts.reportFiles
    : discoverReportFiles({
      cwd,
      jobId: record.jobId,
      runId: record.runId,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      artifactRoots: loaded.config.artifactRoots,
    });
  const links = opts.links !== undefined
    ? opts.links
    : buildReportLinks(loaded.config.reportBaseUrl, record.jobId, reportFiles);

  // Links-only once reportBaseUrl is set; an explicit attachHtml: true wins,
  // and an empty base URL keeps the historical attach-the-dashboard default.
  const shouldAttachHtml = loaded.config.attachHtml === true
    || (loaded.config.attachHtml == null && !loaded.config.reportBaseUrl);
  const artifact = opts.artifact !== undefined
    ? opts.artifact
    : shouldAttachHtml
      ? discoverArtifact({
        cwd,
        jobId: record.jobId,
        runId: record.runId,
        roots: loaded.config.artifactRoots,
      })
      : null;

  const api = opts.api ?? createDiscordApi({
    token,
    fetchFn: opts.fetchFn,
    sleepFn: opts.sleepFn,
    baseUrl: opts.baseUrl,
  });

  const embed = buildEmbed(record, { job, summary, severity, artifact, links });
  const payload = { embeds: [embed], allowed_mentions: { parse: [] } };
  if (artifact && shouldAttachHtml) {
    try {
      payload.files = [{ name: artifact.name, data: readFileSync(artifact.path) }];
    } catch (err) {
      return fail(stderr, `could not read dashboard ${artifact.path}: ${err?.message || err}`);
    }
  }

  try {
    const message = await api.postMessage(channelId, payload);
    const thread = await api.createThreadFromMessage(channelId, message.id, threadName(record), {
      autoArchiveDuration: 1440,
    });
    const entry = {
      jobId: record.jobId ?? null,
      runId: record.runId ?? null,
      sessionPath: record.sessionPath ?? null,
      cwd: job?.cwd ?? record.cwd ?? null,
      model: record.model ?? job?.model ?? null,
      thinking: job?.thinking ?? null,
      agentDir: job?.agentDir ?? record.agentDir ?? null,
      createdAt: new Date(opts.now ?? Date.now()).toISOString(),
    };
    addThread(opts.threads ?? loadThreads({ dataDir: opts.dataDir }), thread.id, entry, {
      dataDir: opts.dataDir,
      save: opts.saveThreads !== false,
    });
    await api.postMessage(thread.id, {
      content: welcomeMessage(entry),
      allowed_mentions: { parse: [] },
    });
    if (!opts.quiet) {
      stdout.write(`discord: notified ${record.jobId ?? "?"} run ${record.runId ?? "?"} in channel ${channelId} (thread ${thread.id})\n`);
    }

    // The digest is a convenience, never a reason to lose the notification.
    if (loaded.config.dailyChannelId) {
      try {
        await updateDailyDigest({
          api,
          channelId: loaded.config.dailyChannelId,
          record,
          severity,
          reportUrl: links.htmlUrl || links.mdUrl || null,
          opts,
          stderr,
        });
      } catch (err) {
        stderr.write(`pi-tick discord: daily digest update failed: ${err?.message || err}; the notification was already posted\n`);
      }
    }
    return 0;
  } catch (err) {
    if (err instanceof DiscordApiError) {
      return fail(stderr, `notify failed: ${err.message}`);
    }
    return fail(stderr, `notify failed: ${err?.message || err}`);
  }
}
