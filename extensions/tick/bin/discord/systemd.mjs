// discord/systemd.mjs — the `pi-tick-discord.service` user unit.
//
// One long-running service (Type=simple), unlike a job's oneshot+timer pair:
//
//   ~/.config/systemd/user/pi-tick-discord.service
//     ExecStart=<node> <stableCli> discord bot
//     Restart=on-failure, RestartSec=5, Environment=PATH=...
//
// Rendering reuses backends/systemd.mjs's escaping helpers (execPath/execArg/
// envValue), so `%`, `$`, quotes and spaces in a node/CLI/data path behave
// exactly as they do for job units. PI_TICK_SYSTEMD_DIR and
// PI_TICK_SYSTEMCTL keep tests off the real user manager, like the job
// backend.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { execArg, execPath, envValue } from "../backends/systemd.mjs";

export const DISCORD_SERVICE_NAME = "pi-tick-discord.service";

export function systemdUnitDir() {
  return process.env.PI_TICK_SYSTEMD_DIR || join(homedir(), ".config", "systemd", "user");
}

export function discordServicePath() {
  return join(systemdUnitDir(), DISCORD_SERVICE_NAME);
}

function representable(value) {
  return !/[\r\n\0]/.test(String(value));
}

// Render the unit. `opts`: nodePath, cliPath (stable shim), dataDir, envPath,
// envVars (optional extra Environment= entries).
export function renderDiscordService(opts = {}) {
  const checks = [
    ["node path", opts.nodePath],
    ["CLI path", opts.cliPath],
    ["data dir", opts.dataDir],
  ];
  for (const [what, value] of checks) {
    if (value === undefined || value === null || String(value) === "") {
      return { error: `missing ${what}` };
    }
    if (!representable(value)) {
      return { error: `${what} contains a newline, which a systemd unit file cannot hold: ${JSON.stringify(value)}` };
    }
  }

  const envVars = { ...(opts.envVars || {}) };
  if (opts.envPath) envVars.PATH = opts.envPath;
  envVars.PI_TICK_DATA_DIR = opts.dataDir;
  const envEntries = Object.entries(envVars)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== "" && representable(v))
    .map(([k, v]) => `Environment=${envValue(`${k}=${String(v)}`)}`);

  const service = `[Unit]
Description=pi-tick Discord bot (scheduled-run notifications and thread follow-ups)
After=network-online.target

[Service]
Type=simple
${envEntries.join("\n")}
ExecStart=${execPath(opts.nodePath)} ${execArg(opts.cliPath)} ${execArg("discord")} ${execArg("bot")}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
  return { service, path: discordServicePath() };
}

function runSystemctl(args) {
  const bin = process.env.PI_TICK_SYSTEMCTL || "systemctl";
  return spawnSync(bin, ["--user", ...args], { encoding: "utf8" });
}

function systemctlError(res) {
  if (res.error) return res.error.message;
  return (res.stderr || "") + (res.stdout || "") || "unknown error";
}

const ABSENT_UNIT_PHRASES = [/does not exist/i, /not loaded/i, /not found/i];

function isAbsentUnitResult(res, unitName) {
  const lines = `${res.stderr || ""}${res.stdout || ""}`.split("\n");
  return lines.some((line) => line.includes(unitName) && ABSENT_UNIT_PHRASES.some((re) => re.test(line)));
}

// Write the unit, reload the manager and enable+start it. Returns
// { ok, path } or { ok: false, error }. A failed enable restores the previous
// unit file (or removes the new one) so a half-install is not left enabled.
export function installDiscordService(opts = {}) {
  const rendered = renderDiscordService(opts);
  if (rendered.error) return { ok: false, error: rendered.error };

  const dir = systemdUnitDir();
  const path = rendered.path;
  mkdirSync(dir, { recursive: true });
  let previous = null;
  try { previous = readFileSync(path, "utf8"); } catch { /* first install */ }
  writeFileSync(path, rendered.service, "utf8");

  const restore = () => {
    try {
      if (previous === null) unlinkSync(path);
      else writeFileSync(path, previous, "utf8");
    } catch { /* nothing more we can do */ }
    runSystemctl(["daemon-reload"]);
  };

  const reload = runSystemctl(["daemon-reload"]);
  if (reload.error || reload.status !== 0) {
    restore();
    return { ok: false, error: `systemctl --user daemon-reload failed: ${systemctlError(reload).trim()}` };
  }
  const enable = runSystemctl(["enable", "--now", DISCORD_SERVICE_NAME]);
  if (enable.error || enable.status !== 0) {
    restore();
    return { ok: false, error: `systemctl --user enable --now ${DISCORD_SERVICE_NAME} failed: ${systemctlError(enable).trim()}` };
  }
  return { ok: true, path };
}

export function uninstallDiscordService() {
  const path = discordServicePath();
  const problems = [];
  const disable = runSystemctl(["disable", "--now", DISCORD_SERVICE_NAME]);
  if (disable.error) {
    problems.push(`systemctl --user unavailable: ${systemctlError(disable)}`);
  } else if (disable.status !== 0 && !isAbsentUnitResult(disable, DISCORD_SERVICE_NAME)) {
    problems.push(`systemctl --user disable --now failed: ${systemctlError(disable).trim()}`);
  }
  let removed = false;
  if (existsSync(path)) {
    try { unlinkSync(path); removed = true; } catch (err) { problems.push(`could not remove ${path}: ${err.message}`); }
  }
  const reload = runSystemctl(["daemon-reload"]);
  if (reload.error) problems.push(`systemctl --user unavailable: ${systemctlError(reload)}`);
  else if (reload.status !== 0) problems.push(`systemctl --user daemon-reload failed: ${systemctlError(reload).trim()}`);
  if (problems.length > 0) return { ok: false, error: [...new Set(problems)].join("; "), removed };
  return { ok: true, removed };
}

export function discordServiceStatus() {
  const path = discordServicePath();
  let unit = null;
  try { unit = readFileSync(path, "utf8"); } catch { /* not installed */ }
  if (unit === null) return { installed: false, active: null, enabled: null, path, unit: null };

  const activeRes = runSystemctl(["is-active", DISCORD_SERVICE_NAME]);
  const enabledRes = runSystemctl(["is-enabled", DISCORD_SERVICE_NAME]);
  return {
    installed: true,
    active: activeRes.error ? null : String(activeRes.stdout || "").trim() === "active",
    enabled: enabledRes.error ? null : String(enabledRes.stdout || "").trim() === "enabled",
    path,
    unit,
    // Keep the same shape as parseUnitPaths for the doctor-style reader.
    exec: (unit.match(/^ExecStart=(.*)$/m) || [])[1] ?? null,
    environment: (unit.match(/^Environment="PATH=(.*)"$/m) || [])[1] ?? null,
    dataDir: (unit.match(/^Environment="PI_TICK_DATA_DIR=(.*)"$/m) || [])[1] ?? null,
  };
}
