// test/systemd-backend.test.ts — Linux systemd --user backend unit tests.
//
// Like the cron backend tests, these run everywhere: the backend is exercised
// directly with a stubbed `systemctl` on PATH (PI_TICK_SYSTEMD_DIR keeps the
// unit files in a temp dir), so nothing ever touches the real user manager.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import {
  withTempDir,
  setupEnv,
  withEnv,
  teardownEnv,
  writeStub,
  readStubLog,
  type TestEnv,
} from "./_helpers.ts";
import {
  systemdBackend,
  renderUnits,
  scheduleDirectives,
  parseUnitPaths,
  execArg,
  execPath,
  envValue,
  pathValue,
  verbatimPathProblem,
  servicePath,
  timerPath,
  fingerprint,
} from "../extensions/tick/bin/backends/systemd.mjs";

const FAKE_LOGS = "/tmp/fake-logs";
const FAKE_NODE = "/usr/bin/node";
const FAKE_CLI = "/opt/pi-tick/pi-tick.mjs";

function job(schedule: any, over: Record<string, unknown> = {}) {
  return { id: "j1", cwd: "/work/dir", prompt: "p", schedule, ...over };
}

function opts(extra: Record<string, unknown> = {}) {
  return { nodePath: FAKE_NODE, cliPath: FAKE_CLI, logsDir: () => FAKE_LOGS, ...extra };
}

// Set/restore a handful of env vars synchronously (no TestEnv needed).
function withEnvVars(vars: Record<string, string>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(vars)) process.env[k] = v;
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

function withTempDirsSync(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "pi-tick-unit-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

// The unit paths for this test's PI_TICK_SYSTEMD_DIR (join(dir, "units")).
// Called with an explicit dir so no assertion depends on process.env being
// swapped in at that moment.
const svc = (dir: string, id = "j1") => join(dir, "units", `pi-tick-${id}.service`);
const tmr = (dir: string, id = "j1") => join(dir, "units", `pi-tick-${id}.timer`);

// A homedir-independent env whose PATH starts with the stub dir, so the
// stubbed systemctl wins over a real one.
function systemdEnv(dir: string, extra: Record<string, string> = {}): TestEnv {
  const env = setupEnv({ dataDir: join(dir, "data"), plistDir: join(dir, "agents") });
  return {
    ...env,
    PI_TICK_SYSTEMD_DIR: join(dir, "units"),
    PI_TICK_SYSTEMCTL: "systemctl",
    ...extra,
  } as TestEnv;
}

function okSystemctl(env: TestEnv, log = "systemctl.log") {
  return writeStub(env, "systemctl", `log "$@"`, { log });
}

// ─── Interface shape ───────────────────────────────────────────────────

test("systemd backend exposes the 9-member port", () => {
  assert.equal(systemdBackend.name, "systemd");
  assert.equal(systemdBackend.minimumIntervalSeconds, 5);
  assert.equal(systemdBackend.label("abc"), "pi-tick-abc");
  for (const fn of ["scheduleError", "listRegistered", "register", "unregister", "unregisterAndDelete", "status"]) {
    assert.equal(typeof (systemdBackend as any)[fn], "function", fn);
  }
  // status must stay synchronous: `list` calls it without awaiting.
  const sync = systemdBackend.status("nope");
  assert.equal(typeof (sync as any).then, "undefined");
  assert.deepEqual(sync, { registered: false, loaded: null, fingerprint: null, paths: null });
});

// ─── Schedule mapping ──────────────────────────────────────────────────

test("schedule: interval without offset is a monotonic OnUnitActiveSec (any cadence >= 5s)", () => {
  // OnActiveSec arms the first fire (OnUnitActiveSec alone is relative to a
  // previous activation that does not exist yet, so the timer never fires).
  assert.deepEqual(scheduleDirectives({ kind: "interval", value: { minutes: 2, seconds: 0 } }), {
    lines: ["OnActiveSec=120s", "OnUnitActiveSec=120s"],
  });
  assert.deepEqual(scheduleDirectives({ kind: "interval", value: { minutes: 0, seconds: 5 } }), {
    lines: ["OnActiveSec=5s", "OnUnitActiveSec=5s"],
  });
  // Old catalog entries have no `offset` key.
  assert.deepEqual(scheduleDirectives({ kind: "interval", value: { minutes: 1, seconds: 30 } }), {
    lines: ["OnActiveSec=90s", "OnUnitActiveSec=90s"],
  });
});

test("schedule: interval with an offset uses the shared calendar form", () => {
  // 15m at +3m → minutes 3,18,33,48 every hour.
  assert.deepEqual(
    scheduleDirectives({ kind: "interval", value: { minutes: 15, seconds: 0, offset: { minutes: 3, seconds: 0 } } }),
    { lines: ["OnCalendar=*-*-* *:03,18,33,48:00"] },
  );
  // 8h at +1h30 → 01,09,17 at minute 30.
  assert.deepEqual(
    scheduleDirectives({ kind: "interval", value: { minutes: 480, seconds: 0, offset: { minutes: 90, seconds: 0 } } }),
    { lines: ["OnCalendar=*-*-* 01,09,17:30:00"] },
  );
});

test("schedule: an offset with no calendar form is refused (like launchd/cron)", () => {
  const bad = { kind: "interval", value: { minutes: 7, seconds: 0, offset: { minutes: 2, seconds: 0 } } };
  const r = scheduleDirectives(bad);
  assert.match(r.error, /cannot render this interval offset/);
  assert.match(systemdBackend.scheduleError(bad) ?? "", /cannot render this interval offset/);
  // No-offset intervals are never refused: the minimum is the backend's 5s.
  assert.equal(systemdBackend.scheduleError({ kind: "interval", value: { minutes: 0, seconds: 5 } }), null);
  assert.equal(systemdBackend.scheduleError({ kind: "daily", value: { time: "09:00" } }), null);
});

test("schedule: daily is a persistent calendar event", () => {
  assert.deepEqual(scheduleDirectives({ kind: "daily", value: { time: "09:30" } }), {
    lines: ["OnCalendar=*-*-* 09:30:00", "Persistent=true"],
  });
  assert.deepEqual(scheduleDirectives({ kind: "daily", value: { time: "00:05" } }), {
    lines: ["OnCalendar=*-*-* 00:05:00", "Persistent=true"],
  });
});

test("schedule: weekly renders systemd weekday names", () => {
  assert.deepEqual(scheduleDirectives({ kind: "weekly", value: { days: ["monday", "wednesday"], time: "07:05" } }), {
    lines: ["OnCalendar=Mon,Wed *-*-* 07:05:00", "Persistent=true"],
  });
  // Sunday is 0 in schedule.mjs's numbering, and "Sun" in systemd's.
  assert.deepEqual(scheduleDirectives({ kind: "weekly", value: { days: ["sunday", "sat"], time: "23:59" } }), {
    lines: ["OnCalendar=Sun,Sat *-*-* 23:59:00", "Persistent=true"],
  });
});

test("schedule: once includes the full year (so it cannot fire again next year)", () => {
  const at = "2099-07-22T15:30:00.000Z";
  const local = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  const expected = `OnCalendar=2099-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ${pad(local.getHours())}:${pad(local.getMinutes())}:00`;
  assert.deepEqual(scheduleDirectives({ kind: "once", value: { at } }), {
    lines: [expected, "Persistent=true"],
  });
  assert.match(expected, /^OnCalendar=2099-/);
});

// ─── Unit generation ───────────────────────────────────────────────────

test("renderUnits: service runs the CLI once and appends both logs", () => {
  const u = renderUnits(job({ kind: "daily", value: { time: "09:30" } }), opts());
  assert.equal(u.error, undefined);
  assert.match(u.service, /^\[Unit\]$/m);
  assert.match(u.service, /^Description=pi-tick job j1$/m);
  assert.match(u.service, /^Type=oneshot$/m);
  assert.match(u.service, /^WorkingDirectory=\/work\/dir$/m);
  assert.match(u.service, new RegExp(`^ExecStart="${FAKE_NODE}" "${FAKE_CLI}" "run" "j1"$`, "m"));
  assert.match(u.service, new RegExp(`^StandardOutput=append:${FAKE_LOGS}/j1\\.out\\.log$`, "m"));
  assert.match(u.service, new RegExp(`^StandardError=append:${FAKE_LOGS}/j1\\.err\\.log$`, "m"));
  // No timeout: a oneshot's start timeout is disabled by default, so a long
  // agent run is never SIGTERMed mid-flight.
  assert.doesNotMatch(u.service, /TimeoutStartSec/);
});

test("renderUnits: timer is installed into timers.target with 1s accuracy", () => {
  const u = renderUnits(job({ kind: "daily", value: { time: "09:30" } }), opts());
  assert.match(u.timer, /^\[Timer\]$/m);
  assert.match(u.timer, /^OnCalendar=\*-\*-\* 09:30:00$/m);
  assert.match(u.timer, /^AccuracySec=1s$/m);
  assert.match(u.timer, /^Unit=pi-tick-j1\.service$/m);
  assert.match(u.timer, /^\[Install\]$/m);
  assert.match(u.timer, /^WantedBy=timers\.target$/m);
});

test("renderUnits: PATH (envPath) and PI_TICK_* overrides are baked in", () => {
  const u = renderUnits(
    job({ kind: "interval", value: { minutes: 5, seconds: 0 } }),
    opts({ envPath: "/a/bin:/b/bin", envVars: { PI_TICK_DATA_DIR: "/data", PI_TICK_EMPTY: "", PI_TICK_SKIP: undefined } }),
  );
  assert.match(u.service, /^Environment="PI_TICK_DATA_DIR=\/data"$/m);
  assert.match(u.service, /^Environment="PATH=\/a\/bin:\/b\/bin"$/m);
  assert.doesNotMatch(u.service, /PI_TICK_EMPTY/);
  assert.doesNotMatch(u.service, /PI_TICK_SKIP/);
});

test("renderUnits: logsDir may be a plain string, a function, or absent", () => {
  const s = job({ kind: "daily", value: { time: "09:30" } });
  assert.match(renderUnits(s, { nodePath: FAKE_NODE, cliPath: FAKE_CLI, logsDir: FAKE_LOGS }).service,
    new RegExp(`StandardOutput=append:${FAKE_LOGS}/j1\\.out\\.log`));
  assert.match(renderUnits(s, { nodePath: FAKE_NODE, cliPath: FAKE_CLI, logsDir: () => FAKE_LOGS }).service,
    new RegExp(`StandardOutput=append:${FAKE_LOGS}/j1\\.out\\.log`));
  // Falls back to the data dir's logs/ (never undefined, which would render
  // an invalid append:<undefined>). Needs PI_TICK_DATA_DIR set: paths.mjs
  // refuses the real ~/.pi under `node --test`, so this test is self-contained.
  withTempDirsSync((dir) => {
    withEnvVars({ PI_TICK_DATA_DIR: dir }, () => {
      const fallback = renderUnits(s, { nodePath: FAKE_NODE, cliPath: FAKE_CLI }).service;
      assert.doesNotMatch(fallback, /undefined/);
      assert.match(fallback, new RegExp(`StandardOutput=append:${dir}/logs/j1\\.out\\.log`));
    });
  });
});

test("verbatimPathProblem: paths systemd would alter are refused", () => {
  assert.equal(verbatimPathProblem("/tmp/plain"), null);
  assert.equal(verbatimPathProblem("/tmp/with space"), null);
  // A trailing backslash is a line continuation: it would swallow the next
  // directive (`Environment="PATH=..."`), so the unit would be corrupt.
  assert.match(verbatimPathProblem("/tmp/trailing\\") ?? "", /line continuation/);
  // Leading/trailing whitespace is trimmed: the path would silently change.
  assert.match(verbatimPathProblem("/tmp/trailing ") ?? "", /whitespace/);
  assert.match(verbatimPathProblem(" /tmp/leading-space") ?? "", /whitespace/);
  assert.match(verbatimPathProblem("/tmp/tab\t") ?? "", /whitespace/);
});

test("renderUnits: a unrepresentable cwd/logs path is an error, not a corrupt unit", () => {
  const daily = { kind: "daily", value: { time: "09:00" } };
  const trailingBackslash = renderUnits(job(daily, { cwd: "/work/trailing\\" }), opts());
  assert.match(trailingBackslash.error, /cwd ends with a backslash/);
  const trailingSpace = renderUnits(job(daily, { cwd: "/work/trailing " }), opts());
  assert.match(trailingSpace.error, /cwd has leading or trailing whitespace/);
  const badLogs = renderUnits(job(daily), opts({ logsDir: "/var/log/pi\tick " }));
  assert.match(badLogs.error, /logs dir has leading or trailing whitespace/);
  // A space in the middle is fine (verified live).
  assert.equal(renderUnits(job(daily, { cwd: "/work/my dir" }), opts()).error, undefined);
});

test("renderUnits: a value a unit file cannot hold is an error, not a broken unit", () => {
  const withNewline = renderUnits(job({ kind: "daily", value: { time: "09:00" } }, { cwd: "/has\nnewline" }), opts());
  assert.match(withNewline.error, /cwd contains a newline/);
  const badNode = renderUnits(job({ kind: "daily", value: { time: "09:00" } }), opts({ nodePath: "/n\node" }));
  assert.match(badNode.error, /node path contains a newline/);
});

// ─── Escaping ──────────────────────────────────────────────────────────

test("execPath: argv[0] keeps `$` literal and only escapes % (systemd expands no variables there)", () => {
  assert.equal(execPath("/usr/bin/node"), '"/usr/bin/node"');
  assert.equal(execPath("/dir with space/node"), '"/dir with space/node"');
  // `$$` stays two dollars in the executable position and makes systemd look
  // for a non-existent binary (`systemd-analyze verify` rejects it, 203/EXEC).
  assert.equal(execPath("/opt/co$st-node/bin/node"), '"/opt/co$st-node/bin/node"');
  assert.equal(execPath("/100%-cpu/node"), '"/100%%-cpu/node"');
  assert.equal(execPath('/weird"quote'), '"/weird\\"quote"');
  assert.equal(execPath("/back\\slash"), '"/back\\\\slash"');
});

test("renderUnits: only argv[0] keeps `$` literal; the CLI path is an argument and escapes it", () => {
  const u = renderUnits(job({ kind: "daily", value: { time: "09:30" } }), opts({
    nodePath: "/opt/co$st-node/bin/node",
    cliPath: "/tmp/${HOME}/cli.mjs",
  }));
  assert.equal(u.error, undefined);
  const exec = u.service.match(/^ExecStart=(.*)$/m)![1];
  // argv[0]: `$` literal (systemd expands no variables there — `$$` would stay
  // two dollars and the binary would not be found).
  // argv[1]: `$` doubles, because systemd DOES expand `${VAR}` in arguments.
  assert.equal(exec, '"/opt/co$st-node/bin/node" "/tmp/$${HOME}/cli.mjs" "run" "j1"');
  assert.doesNotMatch(exec.split(" ")[0], /\$\$/, "argv[0] must not contain $$");
  // ...and both parse back to the exact same strings for doctor.
  assert.equal(parseUnitPaths(u.service).nodePath, "/opt/co$st-node/bin/node");
  assert.equal(parseUnitPaths(u.service).cliPath, "/tmp/${HOME}/cli.mjs");
});

test("renderUnits: a node path with `$$` in it round-trips literally (argv[0] is not an expansion)", () => {
  const u = renderUnits(job({ kind: "daily", value: { time: "09:30" } }), opts({
    nodePath: "/opt/co$$st-node/bin/node",
  }));
  assert.equal(u.error, undefined);
  assert.equal(parseUnitPaths(u.service).nodePath, "/opt/co$$st-node/bin/node");
});

test("renderUnits: PATH keeps `$$` verbatim (Environment= expands no variables)", () => {
  const envPath = "/tmp/co$$st/bin:/a${HOME}/bin:/b$$x";
  const u = renderUnits(job({ kind: "daily", value: { time: "09:30" } }), opts({ envPath }));
  assert.equal(u.error, undefined);
  assert.match(u.service, /^Environment="PATH=\/tmp\/co\$\$st\/bin:\/a\$\{HOME\}\/bin:\/b\$\$x"$/m);
  assert.equal(parseUnitPaths(u.service).envPath, envPath);
});

test("execArg: quotes spaces and neutralises % specifiers and $ expansion", () => {
  assert.equal(execArg("/plain/path"), '"/plain/path"');
  assert.equal(execArg("/dir with space/cli.mjs"), '"/dir with space/cli.mjs"');
  assert.equal(execArg("/100%-cpu"), '"/100%%-cpu"');
  assert.equal(execArg("/cost$x"), '"/cost$$x"');
  assert.equal(execArg('/weird"quote'), '"/weird\\"quote"');
  assert.equal(execArg("/back\\slash"), '"/back\\\\slash"');
});

test("pathValue: taken verbatim except %% (systemd quotes nothing in these settings)", () => {
  assert.equal(pathValue("/plain"), "/plain");
  // Verified against a real user manager: a literal space works, a backslash
  // escape or a quote would end up in the file name.
  assert.equal(pathValue("/dir with space"), "/dir with space");
  assert.equal(pathValue("/back\\slash"), "/back\\slash");
  assert.equal(pathValue('/quo"te'), '/quo"te');
  assert.equal(pathValue("/100%"), "/100%%");
});

test("envValue: quoted values keep spaces, and newlines are C-escaped", () => {
  assert.equal(envValue("K=a b"), '"K=a b"');
  assert.equal(envValue("K=a\nb"), '"K=a\\nb"');
  assert.equal(envValue("PATH=/a:/b%c"), '"PATH=/a:/b%%c"');
});

test("renderUnits: a path with a space and special characters round-trips through parseUnitPaths", () => {
  const weird = {
    nodePath: "/opt/my node/bin/node",
    cliPath: "/opt/pi tick/100%cli.mjs",
    logsDir: "/var/log/pi tick",
  };
  const u = renderUnits(job({ kind: "daily", value: { time: "09:30" } }, { cwd: "/work/my dir" }), weird);
  assert.equal(u.error, undefined);
  const parsed = parseUnitPaths(u.service);
  assert.equal(parsed.nodePath, weird.nodePath);
  assert.equal(parsed.cliPath, weird.cliPath);
  assert.equal(parsed.cwd, "/work/my dir");
  assert.match(u.service, /^StandardOutput=append:\/var\/log\/pi tick\/j1\.out\.log$/m);
});

test("parseUnitPaths: PATH with C escapes (tab, backslash, quote) round-trips exactly", () => {
  const envPath = "/a\tb:/c\\d:/e\"f:/100%g";
  const u = renderUnits(job({ kind: "daily", value: { time: "09:30" } }), opts({ envPath }));
  assert.equal(u.error, undefined);
  // envValue emits the C escapes...
  assert.match(u.service, /\\t/);
  // ...and status()/doctor get the original string back.
  assert.equal(parseUnitPaths(u.service).envPath, envPath);
});

test("parseUnitPaths: reads the baked PATH for doctor's agent lookup", () => {
  const u = renderUnits(job({ kind: "daily", value: { time: "09:30" } }), opts({ envPath: "/a/bin:/b/bin" }));
  assert.equal(parseUnitPaths(u.service).envPath, "/a/bin:/b/bin");
  assert.equal(parseUnitPaths(u.service).nodePath, FAKE_NODE);
  assert.equal(parseUnitPaths(u.service).cliPath, FAKE_CLI);
  assert.equal(parseUnitPaths(u.service).cwd, "/work/dir");
});

// ─── register / status / unregister (stubbed systemctl) ────────────────

test("register: writes both units, daemon-reloads, then enables the timer", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    try {
      const r = await withEnv(env, () => systemdBackend.register(job({ kind: "daily", value: { time: "09:30" } }) as any, opts()));
      assert.equal(r.ok, true, r.error);
      assert.equal(r.referencePath, tmr(dir));
      assert.ok(existsSync(svc(dir)));
      assert.ok(existsSync(tmr(dir)));
      const log = readStubLog(env, "systemctl.log").trim().split("\n");
      assert.deepEqual(log, [
        "--user daemon-reload",
        "--user enable --now pi-tick-j1.timer",
      ]);
      // The stored fingerprint is what status() recomputes from disk.
      const st = await withEnv(env, () => systemdBackend.status("j1"));
      assert.equal(r.fingerprint, st.fingerprint);
      assert.equal(st.registered, true);
    } finally { teardownEnv(env); }
  });
});

test("register: a failing enable returns an error and leaves no unit behind", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    writeStub(env, "systemctl", `case "$*" in *enable*) echo "no bus" >&2; exit 1;; esac; log "$@"`, { log: "systemctl.log" });
    try {
      const r = await withEnv(env, () => systemdBackend.register(job({ kind: "daily", value: { time: "09:30" } }) as any, opts()));
      assert.equal(r.ok, false);
      assert.match(r.error, /systemctl --user enable --now failed: no bus/);
      assert.equal(existsSync(svc(dir)), false);
      assert.equal(existsSync(tmr(dir)), false);
      assert.equal(systemdBackend.status("j1").registered, false);
    } finally { teardownEnv(env); }
  });
});

test("register: a failed re-register restores the previous units", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    writeStub(env, "systemctl", `case "$*" in *enable*) exit 1;; esac`);
    try {
      const r = await withEnv(env, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(svc(dir), "[Service]\n# old service\n");
        writeFileSync(tmr(dir), "[Timer]\n# old timer\n");
        return systemdBackend.register(job({ kind: "daily", value: { time: "10:30" } }) as any, opts());
      });
      assert.equal(r.ok, false);
      assert.match(readFileSync(svc(dir), "utf8"), /# old service/);
      assert.match(readFileSync(tmr(dir), "utf8"), /# old timer/);
    } finally { teardownEnv(env); }
  });
});

test("register: a real no-bus daemon-reload failure is reported, not swallowed", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    writeStub(env, "systemctl", `echo "Failed to connect to bus: No medium found" >&2; exit 1`);
    try {
      const r = await withEnv(env, () => systemdBackend.register(job({ kind: "daily", value: { time: "09:30" } }) as any, opts()));
      assert.equal(r.ok, false);
      assert.match(r.error, /daemon-reload failed: .*Failed to connect to bus/);
      assert.equal(existsSync(tmr(dir)), false);
    } finally { teardownEnv(env); }
  });
});

test("register: an unrenderable schedule is refused before touching the disk", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    try {
      const r = await withEnv(env, () => systemdBackend.register(
        job({ kind: "interval", value: { minutes: 7, seconds: 0, offset: { minutes: 2, seconds: 0 } } }) as any, opts()));
      assert.equal(r.ok, false);
      assert.match(r.error, /cannot render this interval offset/);
      assert.deepEqual(readStubLog(env, "systemctl.log"), "");
      assert.equal(existsSync(svc(dir)), false);
    } finally { teardownEnv(env); }
  });
});

test("status: reports loaded from `is-active` and drift from the unit contents", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    try {
      const { reg, st } = await withEnv(env, async () => {
        const reg = await systemdBackend.register(job({ kind: "daily", value: { time: "09:30" } }) as any, opts());
        return { reg, st: systemdBackend.status("j1") };
      });
      assert.ok(reg.ok);
      assert.equal(st.loaded, true);
      assert.equal(st.fingerprint, reg.fingerprint);
      assert.deepEqual(st.paths, { nodePath: FAKE_NODE, cliPath: FAKE_CLI, cwd: "/work/dir", envPath: null });

      // A hand-edited unit no longer matches what enable wrote (doctor: drift).
      const after = await withEnv(env, () => {
        writeFileSync(tmr(dir), readFileSync(tmr(dir), "utf8").replace("09:30", "11:30"));
        return systemdBackend.status("j1");
      });
      assert.notEqual(after.fingerprint, reg.fingerprint);
      assert.equal(after.fingerprint, fingerprint(`${readFileSync(svc(dir), "utf8")}\n${readFileSync(tmr(dir), "utf8")}`));
    } finally { teardownEnv(env); }
  });
});

test("status: an inactive timer is registered but not loaded", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    writeStub(env, "systemctl", `log "$@"; case "$*" in *is-active*) echo inactive; exit 3;; esac`, { log: "systemctl.log" });
    try {
      await withEnv(env, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(svc(dir), "[Service]\n");
        writeFileSync(tmr(dir), "[Timer]\n");
        const st = systemdBackend.status("j1");
        assert.deepEqual([st.registered, st.loaded], [true, false]);
      });
      assert.match(readStubLog(env, "systemctl.log"), /--user is-active pi-tick-j1\.timer/);
    } finally { teardownEnv(env); }
  });
});

test("status: a missing systemctl yields loaded=null (unknown) instead of a lie", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    try {
      // No systemctl stub is written: PI_TICK_SYSTEMCTL names a binary that
      // does not exist anywhere on the isolated test PATH.
      const missing = { ...env, PI_TICK_SYSTEMCTL: join(dir, "no-such-systemctl") } as TestEnv;
      const st = await withEnv(missing, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(svc(dir), "[Service]\n");
        writeFileSync(tmr(dir), "[Timer]\n");
        return systemdBackend.status("j1");
      });
      assert.equal(st.registered, true);
      assert.equal(st.loaded, null);
    } finally { teardownEnv(env); }
  });
});

test("unregister: disables the timer, removes both units, then daemon-reloads", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    try {
      await withEnv(env, () => systemdBackend.register(job({ kind: "daily", value: { time: "09:30" } }) as any, opts()));
      writeFileSync(join(env.__stubDir, "systemctl.log"), "");
      const r = await withEnv(env, () => systemdBackend.unregister("j1"));
      assert.equal(r.ok, true, r.error);
      assert.match(r.referencePath, /pi-tick-j1\.timer/);
      assert.equal(existsSync(svc(dir)), false);
      assert.equal(existsSync(tmr(dir)), false);
      assert.deepEqual(readStubLog(env, "systemctl.log").trim().split("\n"), [
        "--user disable --now pi-tick-j1.timer",
        "--user daemon-reload",
      ]);
    } finally { teardownEnv(env); }
  });
});

test("unregister: idempotent when nothing is registered, and unregisterAndDelete matches", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    try {
      const a = await withEnv(env, () => systemdBackend.unregister("never"));
      assert.equal(a.ok, true, a.error);
      const b = await withEnv(env, () => systemdBackend.unregisterAndDelete("never"));
      assert.equal(b.ok, true, b.error);
    } finally { teardownEnv(env); }
  });
});

test("unregisterAndDelete: removes a registered job's units exactly as unregister does", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    try {
      await withEnv(env, () => systemdBackend.register(job({ kind: "once", value: { at: "2099-07-22T15:30:00.000Z" } }) as any, opts()));
      const r = await withEnv(env, () => systemdBackend.unregisterAndDelete("j1"));
      assert.equal(r.ok, true, r.error);
      assert.equal(existsSync(svc(dir)), false);
      assert.equal(existsSync(tmr(dir)), false);
    } finally { teardownEnv(env); }
  });
});

test("unregister: `disable --now` reporting a missing unit is not an error", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    // Verbatim what systemd 262 prints for an unloaded timer (exit 1).
    writeStub(env, "systemctl", `case "$*" in *"disable --now"*) echo "Failed to disable unit: Unit file pi-tick-j1.timer does not exist" >&2; exit 1;; esac`);
    try {
      const r = await withEnv(env, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(svc(dir), "[Service]\n");
        writeFileSync(tmr(dir), "[Timer]\n");
        return systemdBackend.unregister("j1");
      });
      assert.equal(r.ok, true, r.error);
      assert.equal(existsSync(tmr(dir)), false);
    } finally { teardownEnv(env); }
  });
});

test("unregister: a real disable failure (bus/auth) is reported, not swallowed", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    writeStub(env, "systemctl", `case "$*" in *"disable --now"*) echo "Failed to connect to bus: Permission denied" >&2; exit 1;; esac`);
    try {
      const r = await withEnv(env, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(svc(dir), "[Service]\n");
        writeFileSync(tmr(dir), "[Timer]\n");
        return systemdBackend.unregister("j1");
      });
      assert.equal(r.ok, false);
      assert.match(r.error, /disable --now failed: .*Failed to connect to bus/);
      // The files are still removed, so a retry cannot loop forever.
      assert.equal(existsSync(tmr(dir)), false);
    } finally { teardownEnv(env); }
  });
});

test("unregister: a bus failure mentioning 'No such file or directory' is not a missing unit", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    // systemctl could not reach the manager at all — the message overlaps with
    // "unit is absent" wording, so only unit-named diagnostics may pass.
    writeStub(env, "systemctl", `case "$*" in *"disable --now"*) echo "Failed to connect to bus: No such file or directory" >&2; exit 1;; esac`);
    try {
      const r = await withEnv(env, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(tmr(dir), "[Timer]\n");
        return systemdBackend.unregister("j1");
      });
      assert.equal(r.ok, false);
      assert.match(r.error, /disable --now failed: .*Failed to connect to bus/);
    } finally { teardownEnv(env); }
  });
});

test("unregister: 'Unit ... not loaded' also counts as absent", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    writeStub(env, "systemctl", `case "$*" in *"disable --now"*) echo "Unit pi-tick-j1.timer not loaded." >&2; exit 1;; esac`);
    try {
      const r = await withEnv(env, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(tmr(dir), "[Timer]\n");
        return systemdBackend.unregister("j1");
      });
      assert.equal(r.ok, true, r.error);
    } finally { teardownEnv(env); }
  });
});

test("unregister: a bare non-zero exit with no message is a failure, not a success", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    writeStub(env, "systemctl", `case "$*" in *"disable --now"*) exit 1;; esac`);
    try {
      const r = await withEnv(env, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(tmr(dir), "[Timer]\n");
        return systemdBackend.unregister("j1");
      });
      assert.equal(r.ok, false);
      assert.match(r.error, /disable --now failed: unknown error/);
    } finally { teardownEnv(env); }
  });
});

test("unregister: a daemon-reload failure is reported too", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    writeStub(env, "systemctl", `case "$*" in *daemon-reload*) echo "Failed to reload: busy" >&2; exit 1;; esac`);
    try {
      const r = await withEnv(env, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(tmr(dir), "[Timer]\n");
        return systemdBackend.unregister("j1");
      });
      assert.equal(r.ok, false);
      assert.match(r.error, /daemon-reload failed: .*Failed to reload/);
    } finally { teardownEnv(env); }
  });
});

test("unregister: an unlink that fails for a reason other than ENOENT is reported", async () => {
  if (process.getuid?.() === 0) return; // root ignores the read-only dir
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    const units = join(dir, "units");
    try {
      await withEnv(env, () => {
        mkdirSync(units, { recursive: true });
        writeFileSync(tmr(dir), "[Timer]\n");
      });
      // Make the directory read-only: unlink of an existing entry now fails
      // with EACCES, which must not be mistaken for "already gone".
      chmodSync(units, 0o555);
      const r = await withEnv(env, () => systemdBackend.unregister("j1"));
      assert.equal(r.ok, false);
      assert.match(r.error, /could not remove .*pi-tick-j1\.timer: .*(EACCES|permission)/i);
    } finally {
      try { chmodSync(units, 0o755); } catch { /* */ }
      teardownEnv(env);
    }
  });
});

test("unregister: a systemctl that cannot run at all is reported (units are still removed)", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    try {
      const missing = { ...env, PI_TICK_SYSTEMCTL: join(dir, "no-such-systemctl") } as TestEnv;
      const r = await withEnv(missing, () => {
        mkdirSync(join(dir, "units"), { recursive: true });
        writeFileSync(svc(dir), "[Service]\n");
        writeFileSync(tmr(dir), "[Timer]\n");
        return systemdBackend.unregister("j1");
      });
      assert.equal(r.ok, false);
      assert.match(r.error, /systemctl --user unavailable/);
      assert.equal(existsSync(join(dir, "units", "pi-tick-j1.timer")), false);
    } finally { teardownEnv(env); }
  });
});

test("listRegistered: returns the ids of our timer units only", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    try {
      const units = join(dir, "units");
      mkdirSync(units, { recursive: true });
      for (const f of ["pi-tick-a.timer", "pi-tick-b.timer", "pi-tick-a.service", "other.timer", "pi-tick-c.timer.disabled"]) {
        writeFileSync(join(units, f), "");
      }
      assert.deepEqual(await withEnv(env, () => systemdBackend.listRegistered()), ["a", "b"]);
    } finally { teardownEnv(env); }
  });
});

test("listRegistered: an absent unit dir is empty, not an error", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    try {
      assert.deepEqual(await withEnv(env, () => systemdBackend.listRegistered()), []);
    } finally { teardownEnv(env); }
  });
});

test("PI_TICK_SYSTEMD_DIR defaults to ~/.config/systemd/user", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    const savedSystemdDir = process.env.PI_TICK_SYSTEMD_DIR;
    const savedHome = process.env.HOME;
    try {
      delete process.env.PI_TICK_SYSTEMD_DIR;
      process.env.HOME = dir;
      // homedir() reads the passwd entry on POSIX, so assert the shape rather
      // than the value: it must end in the standard unit dir, not the data dir.
      assert.match(servicePath("j1"), /\.config\/systemd\/user\/pi-tick-j1\.service$/);
      assert.match(timerPath("j1"), /\.config\/systemd\/user\/pi-tick-j1\.timer$/);
    } finally {
      if (savedSystemdDir !== undefined) process.env.PI_TICK_SYSTEMD_DIR = savedSystemdDir;
      if (savedHome !== undefined) process.env.HOME = savedHome; else delete process.env.HOME;
      teardownEnv(env);
    }
  });
});

// `pi-tick delete <id>` for an id the catalog no longer has must still clean up
// the scheduler files `enable` left behind (the launchd path already did).
test("cmdDelete: removes orphan systemd units for an id missing from the catalog", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    const { cmdDelete } = await import("../extensions/tick/bin/commands/delete.mjs");
    const { ensureDataDirs } = await import("../extensions/tick/bin/catalog.mjs");
    try {
      const out = await withEnv({ ...env, PI_TICK_BACKEND: "systemd" } as TestEnv, async () => {
        ensureDataDirs();
        mkdirSync(join(dir, "units"), { recursive: true });
        for (const f of ["pi-tick-orph.service", "pi-tick-orph.timer", "pi-tick-other.timer", "other.timer"]) {
          writeFileSync(join(dir, "units", f), "");
        }
        let text = "";
        const sink = { write: (c: string) => { text += c; return true; } } as any;
        const code = await cmdDelete(["orph"], { stdout: sink, stderr: sink });
        return { code, text };
      });
      assert.equal(out.code, 0, out.text);
      assert.match(out.text, /removed orphan systemd scheduler file/);
      assert.equal(existsSync(svc(dir, "orph")), false);
      assert.equal(existsSync(tmr(dir, "orph")), false);
      // Another id's units (and foreign files) are untouched.
      assert.equal(existsSync(tmr(dir, "other")), true);
      assert.equal(existsSync(join(dir, "units", "other.timer")), true);
    } finally { teardownEnv(env); }
  });
});

test("cmdDelete: an id missing from the catalog with no units stays a plain no-op", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    const { cmdDelete } = await import("../extensions/tick/bin/commands/delete.mjs");
    const { ensureDataDirs } = await import("../extensions/tick/bin/catalog.mjs");
    try {
      const code = await withEnv({ ...env, PI_TICK_BACKEND: "systemd" } as TestEnv, async () => {
        ensureDataDirs();
        const sink = { write: () => true } as any;
        return cmdDelete(["nothing-here"], { stdout: sink, stderr: sink });
      });
      assert.equal(code, 0);
    } finally { teardownEnv(env); }
  });
});

test("doctor integration: a missing unit is reported as not-registered and fixable", async () => {
  await withTempDir(async (dir) => {
    const env = systemdEnv(dir);
    okSystemctl(env);
    const { diagnoseJob } = await import("../extensions/tick/bin/commands/doctor.mjs");
    try {
      const enabledJob = { id: "j1", enabled: true, cwd: "/work/dir", agent: "command", prompt: "true",
        schedule: { kind: "daily", value: { time: "09:30" } }, createdAt: new Date().toISOString() };
      const r = await withEnv(env, () => diagnoseJob(enabledJob as any, { backend: systemdBackend as any, running: false }));
      assert.equal(r.status, "stale");
      assert.ok(r.problems.some((p: any) => p.code === "not-registered" && p.fixable), JSON.stringify(r.problems));
    } finally { teardownEnv(env); }
  });
});
