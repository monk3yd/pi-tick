// backends/systemd.mjs — Linux systemd --user backend.
//
// Two unit files per job, written to ~/.config/systemd/user (or
// PI_TICK_SYSTEMD_DIR) and activated with `systemctl --user daemon-reload`
// plus `systemctl --user enable --now`:
//
//   pi-tick-<id>.service   Type=oneshot  — runs the CLI once
//   pi-tick-<id>.timer     [Timer] — fires the service
//
// Schedule mapping (see renderUnits):
//   interval, no offset  → OnActiveSec + OnUnitActiveSec: the first fire after
//                          n seconds, then n seconds after each activation,
//                          exactly like launchd's StartInterval, so any
//                          cadence ≥ the backend minimum works.
//   interval with offset → OnCalendar= (a wall-clock phase is needed; see
//                          intervalCalendarForm, shared with launchd/cron).
//   daily / weekly / once → OnCalendar= with Persistent=true, so a fire
//                          missed while the machine was off/asleep runs once
//                          at the next boot/login (what launchd does on wake).
//
// Escaping: a unit file is line-oriented, so a path/value containing a newline
// cannot be represented — renderUnits() returns { error } for those, the way
// the cron backend refuses a crontab line it cannot hold. `%` always starts a
// specifier (`%%` is its literal form).
//
// Three different parsers are involved, all verified against a real user
// manager (systemd 262):
//   ExecStart argv[0]  quoted; `%` expanded, `$` NOT expanded — so `$` is
//                      emitted literally (`$$` would stay two dollars and the
//                      binary would not be found).
//   ExecStart args     quoted; `%` and `$` both expand (a `cliPath` is an
//                      argument: `${VAR}` in it would be substituted), so `$$`
//                      is the literal form.
//   Environment=       quoted; `%` expands, `$` does not — `$$` stays `$$`.
//   WorkingDirectory=/StandardOutput=/StandardError=
//                      taken verbatim: no quoting and no backslash escapes
//                      (they would end up in the path), a raw space is fine,
//                      but leading/trailing whitespace is stripped and a
//                      trailing backslash is a line continuation — such a path
//                      cannot be represented and is refused.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";

import { logsDir as defaultLogsDir } from "../paths.mjs";
import { resolveScheduleFields, intervalCalendarForm, CALENDAR_INTERVAL_HINT } from "../schedule.mjs";

const UNIT_PREFIX = "pi-tick-";
// systemd wants abbreviated English weekday names in calendar expressions;
// schedule.mjs numbers them Sun=0..Sat=6, the same as launchd and cron.
const SYSTEMD_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function unitDir() {
  return process.env.PI_TICK_SYSTEMD_DIR || join(homedir(), ".config", "systemd", "user");
}

export function servicePath(jobId) {
  return join(unitDir(), `${UNIT_PREFIX}${jobId}.service`);
}

export function timerPath(jobId) {
  return join(unitDir(), `${UNIT_PREFIX}${jobId}.timer`);
}

// Neither file may contain a raw newline/CR/NUL: a unit file is line-oriented,
// so such a value would split into two directives. Callers get { error }
// instead of a unit that silently does something else.
function representable(value) {
  return !/[\r\n\0]/.test(String(value));
}

// The program ExecStart= runs (argv[0]). systemd expands `%` specifiers there
// but NOT variables, so a `$` must be emitted as-is: `$$` is not collapsed in
// the executable position (verified — `systemd-analyze verify` then reports the
// `co$$st` path as non-executable and the service fails with 203/EXEC).
export function execPath(value) {
  const s = String(value);
  return `"${s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%")}"`;
}

// Any other ExecStart argument. Double-quoted, so spaces and `;` (the
// ExecStart command separator) survive; `%%` and `$$` are the literal forms of
// its specifier and variable-expansion prefixes.
export function execArg(value) {
  const s = String(value);
  return `"${s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "$$$$")
    .replace(/%/g, "%%")}"`;
}

// One Environment= value. Quoted too (`Environment=` does unquote), with the
// same specifier escape: `%` is expanded there as well.
export function envValue(value) {
  const s = String(value);
  return `"${s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/%/g, "%%")}"`;
}

// Path settings (WorkingDirectory=, StandardOutput=, StandardError=) are taken
// verbatim by systemd: quotes AND backslash escapes would end up in the path
// (verified against a real user manager), so a space is simply left alone.
// `%` is still a specifier prefix, and `%%` is its literal form.
export function pathValue(value) {
  return String(value).replace(/%/g, "%%");
}

// Why a verbatim path setting cannot hold this path, or null. Quoting is not an
// option (see pathValue): systemd trims leading/trailing whitespace and treats
// a trailing backslash as a line continuation, which would silently change the
// path or swallow the next directive.
export function verbatimPathProblem(value) {
  const s = String(value);
  if (/^\s/.test(s) || /\s$/.test(s)) {
    return "has leading or trailing whitespace, which systemd strips from a path setting";
  }
  if (/\\$/.test(s)) {
    return "ends with a backslash, which systemd reads as a line continuation";
  }
  return null;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

// An interval's offset needs a calendar form; without one any cadence works.
function intervalError(fields) {
  if (fields.offsetSeconds === 0) return null;
  const form = intervalCalendarForm(fields.totalSeconds, fields.offsetSeconds);
  if (form.error) {
    return `systemd cannot render this interval offset: ${form.error} (offsets must be whole minutes smaller than the interval; ${CALENDAR_INTERVAL_HINT})`;
  }
  return null;
}

// The [Timer] schedule directives for a schedule, or { error }.
export function scheduleDirectives(s) {
  const fields = resolveScheduleFields(s);
  if (s.kind === "interval") {
    if (fields.offsetSeconds === 0) {
      // Monotonic: same semantics as launchd's StartInterval (counts from the
      // previous activation), so sub-minute and non-minute-multiple intervals
      // are expressible and no wall-clock phase is implied. OnUnitActiveSec
      // alone never arms the FIRST fire (it is relative to the last
      // activation, which does not exist yet), so OnActiveSec — relative to
      // the timer's own activation — schedules that one.
      const secs = `${fields.totalSeconds}s`;
      return { lines: [`OnActiveSec=${secs}`, `OnUnitActiveSec=${secs}`] };
    }
    const problem = intervalError(fields);
    if (problem) return { error: problem };
    const form = intervalCalendarForm(fields.totalSeconds, fields.offsetSeconds);
    const hours = form.hours === null ? "*" : form.hours.map(pad2).join(",");
    const minutes = form.minutes.map(pad2).join(",");
    return { lines: [`OnCalendar=*-*-* ${hours}:${minutes}:00`] };
  }
  if (s.kind === "daily") {
    return {
      lines: [`OnCalendar=*-*-* ${pad2(fields.hour)}:${pad2(fields.minute)}:00`, "Persistent=true"],
    };
  }
  if (s.kind === "weekly") {
    const days = fields.weekdays.map((d) => SYSTEMD_WEEKDAYS[d]).join(",");
    return {
      lines: [`OnCalendar=${days} *-*-* ${pad2(fields.hour)}:${pad2(fields.minute)}:00`, "Persistent=true"],
    };
  }
  if (s.kind === "once") {
    // The year is part of the expression: without it, "07-22 15:30" would fire
    // every year instead of once.
    const date = `${fields.year}-${pad2(fields.month)}-${pad2(fields.day)}`;
    return {
      lines: [`OnCalendar=${date} ${pad2(fields.hour)}:${pad2(fields.minute)}:00`, "Persistent=true"],
    };
  }
  return { error: `unknown schedule kind: ${s.kind}` };
}

// Render both unit files for a job. Returns { service, timer, outLog, errLog }
// or { error }. `opts.logsDir` may be a string or a function returning one,
// like the other backends.
export function renderUnits(job, opts) {
  const unitName = `${UNIT_PREFIX}${job.id}`;
  const logsPath = typeof opts.logsDir === "function" ? opts.logsDir()
    : (opts.logsDir || defaultLogsDir());
  const outLog = join(logsPath, `${job.id}.out.log`);
  const errLog = join(logsPath, `${job.id}.err.log`);
  // systemd starts units with a minimal environment (and none of the enable-
  // time PI_TICK_* overrides), so both are baked in: the caller's PATH is what
  // makes version-manager tools resolve, same as the launchd/cron backends.
  const envVars = { ...(opts.envVars || {}) };
  if (opts.envPath) envVars.PATH = opts.envPath;
  const envEntries = Object.entries(envVars)
    .filter(([, v]) => v !== undefined && v !== "" && representable(v))
    .map(([k, v]) => `Environment=${envValue(`${k}=${v}`)}`);

  const sched = scheduleDirectives(job.schedule);
  if (sched.error) return { error: sched.error };

  const pathChecks = [
    ["node path", opts.nodePath],
    ["CLI path", opts.cliPath],
    ["cwd", job.cwd],
    ["logs dir", logsPath],
    ["job id", job.id],
  ];
  for (const [what, value] of pathChecks) {
    if (!representable(value)) {
      return { error: `${what} contains a newline, which a systemd unit file cannot hold: ${JSON.stringify(value)}` };
    }
  }
  // These three are rendered verbatim (no quoting possible), so a path systemd
  // would alter has to be refused instead of silently mangled.
  for (const [what, value] of [["cwd", job.cwd], ["logs dir", logsPath]]) {
    const problem = verbatimPathProblem(value);
    if (problem) return { error: `${what} ${problem}: ${JSON.stringify(value)}` };
  }

  const service = `[Unit]
Description=pi-tick job ${job.id}

[Service]
Type=oneshot
WorkingDirectory=${pathValue(job.cwd)}
${envEntries.length > 0 ? envEntries.join("\n") + "\n" : ""}ExecStart=${execPath(opts.nodePath)} ${execArg(opts.cliPath)} ${execArg("run")} ${execArg(job.id)}
StandardOutput=append:${pathValue(outLog)}
StandardError=append:${pathValue(errLog)}
`;

  const timer = `[Unit]
Description=pi-tick timer for job ${job.id}

[Timer]
${sched.lines.join("\n")}
AccuracySec=1s
Unit=${unitName}.service

[Install]
WantedBy=timers.target
`;
  return { service, timer, outLog, errLog };
}

export function fingerprint(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// What register stores and status compares: both unit files' contents.
function unitsFingerprint(service, timer) {
  return fingerprint(`${service}\n${timer}`);
}

// The C-style escapes envValue/execArg emit, as the unit parser reads them
// back.
const UNIT_ESCAPES = { "\\": "\\", '"': '"', n: "\n", r: "\r", t: "\t" };

// Undo the quoting and escaping shared by all of them (`%%` is literal `%`).
function uncode(s) {
  return s
    .replace(/\\(.)/g, (m, c) => (Object.hasOwn(UNIT_ESCAPES, c) ? UNIT_ESCAPES[c] : m))
    .replace(/%%/g, "%");
}

// Undo pathValue's escaping (percent only).
function unescapePath(s) {
  return s.replace(/%%/g, "%");
}

// Undo execPath (argv[0]): `$` was emitted literally, so `$$` must not collapse.
function unexecPath(word) {
  return uncode(word.startsWith('"') && word.endsWith('"') && word.length >= 2 ? word.slice(1, -1) : word);
}

// Undo execArg (any argument, `cliPath` included): `$$` was its literal-form
// escape.
function unexecArg(word) {
  return uncode(word.startsWith('"') && word.endsWith('"') && word.length >= 2 ? word.slice(1, -1) : word).replace(/\$\$/g, "$");
}

// Actually split a quoted ExecStart line (a path may contain spaces).
function splitExecArgs(line) {
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && i + 1 < line.length) { cur += c + line[++i]; continue; }
    if (c === '"') { quoted = !quoted; cur += c; continue; }
    if (!quoted && /\s/.test(c)) {
      if (cur !== "") { out.push(cur); cur = ""; }
      continue;
    }
    cur += c;
  }
  if (cur !== "") out.push(cur);
  return out;
}

// Paths baked into a rendered service unit: node, CLI, WorkingDirectory and
// PATH — the same shape launchd's parsePlistPaths returns, which `doctor` reads.
export function parseUnitPaths(service) {
  const exec = service.match(/^ExecStart=(.*)$/m);
  const words = exec ? splitExecArgs(exec[1]) : [];
  // argv[0] keeps `$$` literal (see execPath); every other word is an argument.
  const args = words.map((w, i) => (i === 0 ? unexecPath(w) : unexecArg(w)));
  const cwd = service.match(/^WorkingDirectory=(.*)$/m);
  const env = service.match(/^Environment="PATH=(.*)"$/m);
  return {
    nodePath: args[0] ?? null,
    cliPath: args[1] ?? null,
    cwd: cwd ? unescapePath(cwd[1]) : null,
    envPath: env ? uncode(env[1]) : null,
  };
}

function runSystemctl(args) {
  // Test override: PI_TICK_SYSTEMCTL points to a stub binary.
  const bin = process.env.PI_TICK_SYSTEMCTL || "systemctl";
  return spawnSync(bin, ["--user", ...args], { encoding: "utf8" });
}

// When systemctl itself cannot be spawned (missing PATH, no user session bus is
// a status, not an error) spawnSync returns { status: null, error: <Error> }
// with empty stderr/stdout — surface that message instead of "unknown error".
function systemctlErrorMessage(res) {
  if (res.error) return res.error.message;
  return (res.stderr || "") + (res.stdout || "") || "unknown error";
}

// Best-effort: a timer that is not loaded (first install) exits non-zero here,
// which is not an error for us.
function daemonReload() {
  return runSystemctl(["daemon-reload"]);
}

function readUnit(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

// Which of job `jobId`'s unit files exist on disk under that EXACT file name.
// Job ids are case-sensitive; read the directory instead of existsSync so a
// case-insensitive filesystem can never match (and delete) another job's unit.
export function exactUnitFiles(jobId) {
  let entries;
  try { entries = readdirSync(unitDir()); } catch { return []; }
  const names = [`${UNIT_PREFIX}${jobId}.service`, `${UNIT_PREFIX}${jobId}.timer`];
  return names.filter((n) => entries.includes(n)).map((n) => join(unitDir(), n));
}

// Remove the unit files, reporting (not swallowing) a failure to unlink one: a
// read-only unit dir or a permission problem leaves the timer installed, which
// the caller must not report as a clean unregister.
function removeUnits(jobId) {
  const problems = [];
  for (const f of exactUnitFiles(jobId)) {
    try {
      unlinkSync(f);
    } catch (err) {
      if (err.code !== "ENOENT") problems.push(`could not remove ${f}: ${err.message}`);
    }
  }
  return problems;
}

// Diagnostics that mean "there is no such unit to unload" (the exit-1 case on a
// first unregister). They only count on a line that also NAMES the unit: a bus
// or authorization failure can say "No such file or directory" too
// (`Failed to connect to bus: No such file or directory`), and that is a real
// error, not an absent unit.
const ABSENT_UNIT_PHRASES = [/does not exist/i, /not loaded/i, /not found/i];

export function isAbsentUnitResult(res, unitName) {
  const lines = `${res.stderr || ""}${res.stdout || ""}`.split("\n");
  return lines.some((line) =>
    line.includes(unitName) && ABSENT_UNIT_PHRASES.some((re) => re.test(line)));
}

// disable --now, then drop the files. Used by both unregister flavours:
// systemd keeps no "disabled but inspectable" copy (unlike launchd's
// .plist.disabled), so a removed unit file is the whole record.
async function stopAndRemove(jobId) {
  const timer = `${UNIT_PREFIX}${jobId}.timer`;
  const problems = [];
  // Stop it first. The files are removed regardless, but a genuine failure is
  // reported: the timer may still be loaded in the running manager.
  const stop = runSystemctl(["disable", "--now", timer]);
  if (stop.error) {
    problems.push(`systemctl --user unavailable: ${systemctlErrorMessage(stop)}`);
  } else if (stop.status !== 0 && !isAbsentUnitResult(stop, timer)) {
    problems.push(`systemctl --user disable --now failed: ${systemctlErrorMessage(stop).trim()}`);
  }
  problems.push(...removeUnits(jobId));
  const reload = daemonReload();
  if (reload.error) {
    problems.push(`systemctl --user unavailable: ${systemctlErrorMessage(reload)}`);
  } else if (reload.status !== 0) {
    problems.push(`systemctl --user daemon-reload failed: ${systemctlErrorMessage(reload).trim()}`);
  }
  if (problems.length > 0) return { ok: false, error: [...new Set(problems)].join("; ") };
  return { ok: true, referencePath: `${timer} (removed)` };
}

// The port both backends implement (issue #62): name, minimumIntervalSeconds,
// and label are plain data; register/unregister/unregisterAndDelete/
// listRegistered are uniformly async; status is synchronous so `list` stays
// synchronous. renderUnits/parseUnitPaths are systemd-only standalone exports
// for this module's tests, not on the shared port.
export const systemdBackend = {
  name: "systemd",
  minimumIntervalSeconds: 5,
  label: (jobId) => `${UNIT_PREFIX}${jobId}`,
  scheduleError: (schedule) => {
    if (schedule.kind !== "interval") return null;
    return intervalError(resolveScheduleFields(schedule));
  },
  listRegistered: async () => {
    if (!existsSync(unitDir())) return [];
    const out = [];
    for (const f of readdirSync(unitDir())) {
      if (f.startsWith(UNIT_PREFIX) && f.endsWith(".timer")) {
        out.push(f.slice(UNIT_PREFIX.length, -".timer".length));
      }
    }
    return out;
  },
  register: async (job, opts) => {
    const problem = systemdBackend.scheduleError(job.schedule);
    if (problem) return { ok: false, error: problem };
    const units = renderUnits(job, {
      nodePath: opts.nodePath,
      cliPath: opts.cliPath,
      logsDir: opts.logsDir,
      envPath: opts.envPath,
      envVars: opts.envVars,
    });
    if (units.error) return { ok: false, error: units.error };

    mkdirSync(unitDir(), { recursive: true });
    const sp = servicePath(job.id);
    const tp = timerPath(job.id);
    // Remember what we replaced, so a failed activation can put it back rather
    // than leave an enabled job with no timer and no service.
    const previous = { service: readUnit(sp), timer: readUnit(tp) };
    writeFileSync(sp, units.service, { encoding: "utf8" });
    writeFileSync(tp, units.timer, { encoding: "utf8" });
    const registeredFingerprint = unitsFingerprint(units.service, units.timer);

    const restore = () => {
      // If `enable` got as far as creating the WantedBy symlink before failing,
      // remove it again; a timer we just created has nothing to fall back to.
      // (A re-register restores the previous files, and its symlink was already
      // there.)
      if (previous.timer === null) runSystemctl(["disable", `${UNIT_PREFIX}${job.id}.timer`]);
      try {
        if (previous.service === null) unlinkSync(sp);
        else writeFileSync(sp, previous.service, { encoding: "utf8" });
      } catch { /* nothing more we can do */ }
      try {
        if (previous.timer === null) unlinkSync(tp);
        else writeFileSync(tp, previous.timer, { encoding: "utf8" });
      } catch { /* nothing more we can do */ }
      daemonReload();
    };

    // The manager reads unit files only after daemon-reload, and enable --now
    // both installs the WantedBy symlink and starts the timer.
    const reload = daemonReload();
    if (reload.status !== 0) {
      restore();
      return { ok: false, error: `systemctl --user daemon-reload failed: ${systemctlErrorMessage(reload).trim()}` };
    }
    const start = runSystemctl(["enable", "--now", `${UNIT_PREFIX}${job.id}.timer`]);
    if (start.status !== 0) {
      restore();
      return { ok: false, error: `systemctl --user enable --now failed: ${systemctlErrorMessage(start).trim() || "unknown error"}` };
    }
    return { ok: true, referencePath: tp, fingerprint: registeredFingerprint };
  },
  // Read-only, and synchronous (unlike the rest of the port) so `list` can
  // stay synchronous. `loaded` is null when systemctl itself can't be run.
  status: (jobId) => {
    const service = readUnit(servicePath(jobId));
    const timer = readUnit(timerPath(jobId));
    if (service === null || timer === null) {
      return { registered: false, loaded: null, fingerprint: null, paths: null };
    }
    const res = runSystemctl(["is-active", `${UNIT_PREFIX}${jobId}.timer`]);
    const loaded = res.error ? null : res.status === 0;
    return {
      registered: true,
      loaded,
      fingerprint: unitsFingerprint(service, timer),
      paths: parseUnitPaths(service),
    };
  },
  unregister: async (jobId) => stopAndRemove(jobId),
  unregisterAndDelete: async (jobId) => stopAndRemove(jobId),
};
