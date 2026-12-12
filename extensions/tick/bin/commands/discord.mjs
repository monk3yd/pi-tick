// commands/discord.mjs — `pi-tick discord <init|test|notify|bot|install|uninstall|status>`
//
// This is the only CLI surface for the integration; everything it does lives
// in bin/discord/*.mjs. `notify` is what the installed hook wrapper runs (the
// run record arrives as one JSON line on stdin); `bot` is the long-running
// Gateway daemon the systemd unit starts.

import { ensureDataDirs } from "../catalog.mjs";
import { dataDir, stableCliPath } from "../paths.mjs";
import { augmentedPath, resolveNodePath } from "../bin-resolve.mjs";
import { parseFlags } from "../argv.mjs";
import { fail } from "../errors.mjs";
import { createDiscordApi } from "../discord/api.mjs";
import {
  discordConfigPath,
  initDiscordConfig,
  loadDiscordConfig,
  resolveChannelId,
} from "../discord/config.mjs";
import { runBot } from "../discord/bot.mjs";
import { notifyRun } from "../discord/notify.mjs";
import {
  DISCORD_SERVICE_NAME,
  discordServicePath,
  discordServiceStatus,
  installDiscordService,
  uninstallDiscordService,
} from "../discord/systemd.mjs";

export const DISCORD_HELP = `pi-tick discord — Discord notifications and 2-way thread follow-ups

Usage:
  pi-tick discord init                 write ~/.pi/agent/tick/discord.json (0600)
                                       and print the setup steps; never overwrites
  pi-tick discord test [jobId]         verify config and post a test embed to
                                       jobChannels[jobId] || defaultChannelId
  pi-tick discord notify               read a run record (one JSON line) on stdin
                                       and post it (used by the installed hook)
  pi-tick discord bot                  run the Gateway daemon in the foreground
  pi-tick discord install              write + enable pi-tick-discord.service
  pi-tick discord uninstall            disable and remove the service
  pi-tick discord status               show service state and config paths

Config (${"`"}discord.json${"`"}):
  botToken          bot token (PI_TICK_DISCORD_TOKEN overrides it)
  defaultChannelId  channel for every job without a jobChannels entry
  jobChannels       { "<jobId>": "<channelId>" } per-job overrides
  allowedUserIds    Discord user ids allowed to reply in a thread (empty = none)
  artifactRoots     where to look for a job's .md/.html report (default raw/crons)
  replyTimeoutMs    per-follow-up timeout (default 300000)
  reportBaseUrl     public URL reports are served from, e.g.
                    "https://reports.example.com"; when set, notifications post
                    clickable links instead of uploading the .html blob
  attachHtml        attach the .html dashboard as a file (default: true only
                    when reportBaseUrl is empty; set true to force it)
  syncCommand       optional command run in the job cwd before posting, so a
                    fresh report reaches the web viewer first (20s, non-fatal)
  dailyChannelId    channel that holds ONE live daily digest message: every
                    run is appended and the same message is edited, so a day
                    is one message instead of N. Empty = disabled

Attach a job to the notifier:
  pi-tick add <jobId> ... --on-complete ~/.pi/agent/tick/pi-tick-discord-notify

The MESSAGE CONTENT intent must be enabled for the bot in the Discord
developer portal, and it needs Send Messages + Create Public Threads.
Follow-ups run pi read-only against the run's --persist-session session.
`;

function readStdin(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function firstJsonLine(text) {
  for (const line of String(text ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { return JSON.parse(trimmed); } catch { /* keep looking */ }
  }
  return null;
}

async function cmdInit({ stdout }) {
  ensureDataDirs();
  const { created, path } = initDiscordConfig({ dataDir: dataDir() });
  stdout.write(`${created ? "created" : "kept"} ${path} (mode 0600)\n`);
  if (!created) {
    stdout.write("discord.json already exists; leaving it untouched.\n\n");
  }
  stdout.write(`Next steps:
  1. Create a bot: https://discord.com/developers/applications
  2. Enable the MESSAGE CONTENT privileged intent (Bot -> Privileged Gateway Intents).
  3. Invite it with the bot scope and Send Messages + Create Public Threads.
  4. Set "botToken" in ${path} (or export PI_TICK_DISCORD_TOKEN).
  5. Set "defaultChannelId", or per-job "jobChannels": {"<jobId>": "<channelId>"}.
  6. Add your Discord user id(s) to "allowedUserIds" to enable thread follow-ups.
  7. Attach the notifier to a job:
       pi-tick add <jobId> ... --on-complete ~/.pi/agent/tick/pi-tick-discord-notify
  8. Test it:            pi-tick discord test [jobId]
  9. Follow-ups as a service:  pi-tick discord install
`);
  return 0;
}

async function cmdTest(pos, { stdout, stderr }) {
  const jobId = pos[1];
  const loaded = loadDiscordConfig({ dataDir: dataDir() });
  if (!loaded.configured) {
    stderr.write(`pi-tick discord: no bot token in ${loaded.path}; run 'pi-tick discord init' and set botToken (or PI_TICK_DISCORD_TOKEN)\n`);
    return 1;
  }
  const channelId = resolveChannelId(loaded.config, jobId);
  if (!channelId) {
    stderr.write(jobId
      ? `pi-tick discord: no channel for job '${jobId}'; set jobChannels['${jobId}'] or defaultChannelId in ${loaded.path}\n`
      : `pi-tick discord: no defaultChannelId in ${loaded.path}\n`);
    return 1;
  }
  const api = createDiscordApi({ token: loaded.botToken });
  try {
    const message = await api.postMessage(channelId, {
      embeds: [{
        title: "pi-tick discord test",
        description: jobId ? `Configuration works for job \`${jobId}\`.` : "Configuration works.",
        color: 0x5865f2,
        timestamp: new Date().toISOString(),
        footer: { text: "pi-tick" },
      }],
      allowed_mentions: { parse: [] },
    });
    stdout.write(`discord: posted test message ${message?.id ?? "?"} to channel ${channelId}\n`);
    return 0;
  } catch (err) {
    stderr.write(`pi-tick discord: test failed: ${err?.message || err}\n`);
    return 1;
  }
}

async function cmdNotify(opts, io) {
  const text = await readStdin(opts.stdin ?? process.stdin);
  const record = firstJsonLine(text);
  if (!record) {
    io.stderr.write("pi-tick discord: notify expects a run record JSON object on stdin\n");
    return 1;
  }
  return notifyRun(record, {
    stdout: io.stdout,
    stderr: io.stderr,
    dataDir: dataDir(),
    fetchFn: opts.fetchFn,
  });
}

function cmdInstall({ stdout, stderr }) {
  const nodePath = resolveNodePath();
  if (!nodePath) {
    stderr.write("pi-tick discord: could not find node on PATH; cannot render a systemd unit\n");
    return 1;
  }
  const res = installDiscordService({
    nodePath,
    cliPath: stableCliPath(),
    dataDir: dataDir(),
    envPath: augmentedPath(),
  });
  if (!res.ok) {
    stderr.write(`pi-tick discord: install failed: ${res.error}\n`);
    return 1;
  }
  stdout.write(`discord: installed ${DISCORD_SERVICE_NAME} at ${res.path}\n`);
  stdout.write(`discord: check it with 'systemctl --user status ${DISCORD_SERVICE_NAME}' and 'pi-tick discord status'\n`);
  return 0;
}

function cmdUninstall({ stdout, stderr }) {
  const res = uninstallDiscordService();
  if (!res.ok) {
    stderr.write(`pi-tick discord: uninstall failed: ${res.error}\n`);
    return 1;
  }
  stdout.write(res.removed
    ? `discord: removed ${discordServicePath()}\n`
    : `discord: ${DISCORD_SERVICE_NAME} was not installed\n`);
  return 0;
}

function cmdStatus({ stdout }) {
  const status = discordServiceStatus();
  const loaded = loadDiscordConfig({ dataDir: dataDir() });
  stdout.write(`config: ${loaded.path} ${loaded.exists ? (loaded.malformed ? "(invalid JSON)" : "(present)") : "(missing)"}\n`);
  stdout.write(`token: ${loaded.configured ? "configured" : "not configured"}\n`);
  stdout.write(`service: ${status.path}\n`);
  if (!status.installed) {
    stdout.write("  installed: no\n");
    return 0;
  }
  stdout.write(`  installed: yes\n`);
  stdout.write(`  active: ${status.active === null ? "unknown" : status.active ? "yes" : "no"}\n`);
  stdout.write(`  enabled: ${status.enabled === null ? "unknown" : status.enabled ? "yes" : "no"}\n`);
  return 0;
}

export async function cmdDiscord(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const flags = parseFlags(argv, { flags: ["json"], positionals: 2 });
  const pos = flags._;
  const sub = pos[0];

  if (!sub || sub === "help") {
    stdout.write(DISCORD_HELP);
    return 0;
  }

  switch (sub) {
    case "init":
      return cmdInit({ stdout });
    case "test":
      return cmdTest(pos, { stdout, stderr });
    case "notify":
      return cmdNotify({ stdin: io.stdin, fetchFn: io.fetchFn }, { stdout, stderr });
    case "bot": {
      const code = await runBot({ stderr, dataDir: dataDir() });
      return code;
    }
    case "install":
      return cmdInstall({ stdout, stderr });
    case "uninstall":
      return cmdUninstall({ stdout, stderr });
    case "status":
      return cmdStatus({ stdout });
    default:
      fail(`discord: unknown subcommand '${sub}'; expected init|test|notify|bot|install|uninstall|status`, 2);
  }
}
