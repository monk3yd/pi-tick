// test/pi-options.test.ts — pi-only invocation controls: --thinking, --tools,
// --skills, and --persist-session (session allocation, retention,
// show/list/delete).

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, statSync, utimesSync, readdirSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import { withTempDir, setupEnv, withEnv, teardownEnv, writeStub, readStubLog } from "./_helpers.ts";
import { validateThinking, validateTools, validateSkills, THINKING_LEVELS } from "../extensions/tick/bin/validate.mjs";
import { createTick, cmdAdd } from "../extensions/tick/bin/commands/add.mjs";
import { cmdRun } from "../extensions/tick/bin/commands/run.mjs";
import { cmdDelete } from "../extensions/tick/bin/commands/delete.mjs";
import { cmdList } from "../extensions/tick/bin/commands/list.mjs";
import { cmdShow } from "../extensions/tick/bin/commands/show.mjs";
import { plan, skillArgs } from "../extensions/tick/bin/agents/pi.mjs";
import { pruneSessions } from "../extensions/tick/bin/runner.mjs";
import { loadCatalog, saveCatalog, safeTimestamp, appendJsonl } from "../extensions/tick/bin/catalog.mjs";
import { sessionsDir, sessionJobDir, sessionPathFor, transcriptsDir, runsFile } from "../extensions/tick/bin/paths.mjs";

const quiet = { write: () => true } as any;

function capture() {
  const chunks: string[] = [];
  const w = { write: (s: string) => { chunks.push(String(s)); return true; } } as any;
  return { io: { stdout: w, stderr: w }, text: () => chunks.join("") };
}

async function inEnv<T>(fn: (ctx: { dir: string; dataDir: string; env: any }) => Promise<T> | T): Promise<T> {
  return withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const env = { ...setupEnv({ dataDir, plistDir: join(dir, "agents") }), PI_TICK_BACKEND: "launchd" };
    try {
      return await withEnv(env, () => fn({ dir, dataDir, env }));
    } finally {
      teardownEnv(env);
    }
  });
}

// ─── validation ─────────────────────────────────────────────────────────

test("thinking levels match pi --help exactly and are validated", () => {
  assert.deepEqual(THINKING_LEVELS, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  for (const level of THINKING_LEVELS) assert.equal(validateThinking(level), level);
  assert.equal(validateThinking(undefined), null);
  assert.equal(validateThinking(null), null);
  for (const bad of ["HIGH", "none", "", " max", true]) {
    assert.throws(() => validateThinking(bad), /--thinking/);
  }
});

test("tools: comma-separated allowlists are trimmed, deduped and validated", () => {
  assert.equal(validateTools(" read, bash,read ,, grep "), "read,bash,grep");
  assert.equal(validateTools("none"), "none");
  assert.equal(validateTools("+codemode,-ask_question"), "+codemode,-ask_question");
  assert.equal(validateTools("mcp__radius__*"), "mcp__radius__*");
  assert.equal(validateTools(undefined), null);
  for (const bad of ["", " , , ", "read bash", "none,read", "read,+bash", "+re*", "-a*", "read+write", "+", "-", true, 42]) {
    assert.throws(() => validateTools(bad as any), /--tools/);
  }
});

test("skills: paths are trimmed, deduped and validated; none is a lone keyword", () => {
  assert.equal(validateSkills(" path/a , path/b,path/a "), "path/a,path/b");
  assert.equal(validateSkills("none"), "none");
  assert.equal(validateSkills(" NONE "), "none");
  assert.equal(validateSkills(".pi/skills/wiki/llm-wiki-lint,.pi/skills/wiki/llm-wiki-maintain"),
    ".pi/skills/wiki/llm-wiki-lint,.pi/skills/wiki/llm-wiki-maintain");
  assert.equal(validateSkills(undefined), null);
  assert.equal(validateSkills(null), null);
  for (const bad of ["", "   ", "a,,b", "a, ,b", "none,a", "a,NONE", "-missing", "a\nb", true, 42]) {
    assert.throws(() => validateSkills(bad as any), /--skills/);
  }
});

test("skillArgs: no flags when unset, --no-skills for none, repeatable --skill for paths", () => {
  assert.deepEqual(skillArgs(undefined), []);
  assert.deepEqual(skillArgs(null), []);
  assert.deepEqual(skillArgs(""), []);
  assert.deepEqual(skillArgs("none"), ["--no-skills"]);
  assert.deepEqual(skillArgs("path/a,path/b"), ["--no-skills", "--skill", "path/a", "--skill", "path/b"]);
});

// ─── createTick / cmdAdd ────────────────────────────────────────────────

test("createTick persists thinking/tools/skills/persistSession and defaults them for every job", async () => {
  await inEnv(async ({ dataDir }) => {
    const job = await createTick({
      jobId: "opts", prompt: "hi", cwd: "/tmp", scheduleKind: "interval",
      scheduleOpts: { minutes: 5 }, thinking: "xhigh", tools: " read, bash ",
      skills: " path/a , path/b,path/a ", persistSession: true,
    }, { stdout: quiet, stderr: quiet });
    assert.equal(job.thinking, "xhigh");
    assert.equal(job.tools, "read,bash");
    assert.equal(job.skills, "path/a,path/b");
    assert.equal(job.persistSession, true);
    const stored = JSON.parse(readFileSync(join(dataDir, "jobs.json"), "utf8")).jobs[0];
    assert.equal(stored.thinking, "xhigh");
    assert.equal(stored.tools, "read,bash");
    assert.equal(stored.skills, "path/a,path/b");
    assert.equal(stored.persistSession, true);

    const disabled = await createTick({
      jobId: "skills-none", prompt: "hi", cwd: "/tmp", scheduleKind: "interval",
      scheduleOpts: { minutes: 5 }, skills: "NONE",
    }, { stdout: quiet, stderr: quiet });
    assert.equal(disabled.skills, "none");

    const plain = await createTick({
      jobId: "plain", prompt: "hi", cwd: "/tmp", scheduleKind: "interval", scheduleOpts: { minutes: 5 },
    }, { stdout: quiet, stderr: quiet });
    assert.equal(plain.thinking, null);
    assert.equal(plain.tools, null);
    assert.equal(plain.skills, null);
    assert.equal(plain.persistSession, false);
  });
});

test("createTick rejects pi-only options on non-pi agents and bad values", async () => {
  await inEnv(async () => {
    const base = { jobId: "x", prompt: "hi", cwd: "/tmp", scheduleKind: "interval", scheduleOpts: { minutes: 5 } };
    for (const [field, value, re] of [
      ["thinking", "low", /command jobs take no --thinking/],
      ["tools", "read", /command jobs take no --tools/],
      ["skills", "none", /command jobs take no --skills/],
      ["skills", "path/a", /command jobs take no --skills/],
      ["persistSession", true, /command jobs take no --persist-session/],
    ] as const) {
      await assert.rejects(
        createTick({ ...base, agent: "command", [field]: value }, { stdout: quiet, stderr: quiet }),
        re,
      );
    }
    await assert.rejects(
      createTick({ ...base, thinking: "HUGE" }, { stdout: quiet, stderr: quiet }),
      /--thinking must be one of/,
    );
    await assert.rejects(
      createTick({ ...base, tools: "read,bash grep" }, { stdout: quiet, stderr: quiet }),
      /invalid tool name/,
    );
    await assert.rejects(
      createTick({ ...base, skills: "none,path/a" }, { stdout: quiet, stderr: quiet }),
      /--skills: 'none' must be used alone/,
    );
    // Explicitly absent/false is fine for non-pi.
    await createTick({ ...base, jobId: "cmd", agent: "command", persistSession: false }, { stdout: quiet, stderr: quiet });
  });
});

test("cmdAdd parses --thinking/--tools/--skills/--persist-session (including = values) and rejects invalid input", async () => {
  await inEnv(async ({ dataDir }) => {
    const argv = (id: string, ...extra: string[]) => [
      id, "--prompt", "p", "--cwd", "/tmp", "--kind", "interval", "--minutes", "5", ...extra,
    ];
    assert.equal(await cmdAdd(argv("a1", "--thinking", "medium", "--tools", "read,bash", "--skills", "path/a,path/b", "--persist-session"), { stdout: quiet, stderr: quiet }), 0);
    let job = JSON.parse(readFileSync(join(dataDir, "jobs.json"), "utf8")).jobs.find((j: any) => j.id === "a1");
    assert.equal(job.thinking, "medium");
    assert.equal(job.tools, "read,bash");
    assert.equal(job.skills, "path/a,path/b");
    assert.equal(job.persistSession, true);

    await cmdAdd(argv("a2", "--thinking=high", "--tools=read", "--skills=none", "--persist-session=false"), { stdout: quiet, stderr: quiet });
    job = JSON.parse(readFileSync(join(dataDir, "jobs.json"), "utf8")).jobs.find((j: any) => j.id === "a2");
    assert.equal(job.thinking, "high");
    assert.equal(job.tools, "read");
    assert.equal(job.skills, "none");
    assert.equal(job.persistSession, false);

    await cmdAdd(argv("a3"), { stdout: quiet, stderr: quiet });
    job = JSON.parse(readFileSync(join(dataDir, "jobs.json"), "utf8")).jobs.find((j: any) => j.id === "a3");
    assert.equal(job.skills, null);

    await assert.rejects(cmdAdd(argv("bad1", "--thinking", "loud")), /--thinking must be one of/);
    await assert.rejects(cmdAdd(argv("bad2", "--thinking")), /--thinking requires a value/);
    await assert.rejects(cmdAdd(argv("bad3", "--tools")), /--tools requires a value/);
    await assert.rejects(cmdAdd(argv("bad4", "--agent", "command", "--thinking", "low")), /command jobs take no --thinking/);
    await assert.rejects(cmdAdd(argv("bad5", "--agent", "command", "--persist-session")), /command jobs take no --persist-session/);
    await assert.rejects(cmdAdd(argv("bad6", "--skills")), /--skills requires a value/);
    await assert.rejects(cmdAdd(argv("bad7", "--skills", "a,,b")), /empty path/);
    await assert.rejects(cmdAdd(argv("bad8", "--agent", "command", "--skills", "none")), /command jobs take no --skills/);
    await assert.rejects(cmdAdd(argv("bad9", "--skills", "none,path/a")), /'none' must be used alone/);
    assert.equal(existsSync(join(dataDir, "jobs.json")), true);
    assert.equal(JSON.parse(readFileSync(join(dataDir, "jobs.json"), "utf8")).jobs.some((j: any) => j.id.startsWith("bad")), false);
  });
});

// ─── pi plan / argv ─────────────────────────────────────────────────────

test("pi plan: thinking, tools and session argv in json and rpc modes", async () => {
  await inEnv(async () => {
    const base = { id: "argv", prompt: "hello", model: "m" };
    assert.deepEqual(plan({ ...base, thinking: "high", tools: "read,bash" }, {}), {
      args: ["--mode", "json", "-p", "--no-session", "--model", "m", "--thinking", "high", "--tools", "read,bash", "hello"],
      stdin: "ignore", prompt: "hello", effectiveModel: "m",
    });
    assert.deepEqual(plan({ ...base, prompt: "/compact", thinking: "off", tools: "none" }, {}), {
      args: ["--mode", "rpc", "--no-session", "--model", "m", "--thinking", "off", "--tools", "none"],
      stdin: "rpc", prompt: "/compact", effectiveModel: "m",
    });
    const p = plan({ ...base, persistSession: true }, { runId: "ab12" });
    assert.deepEqual(p.args, [
      "--mode", "json", "-p", "--session", sessionPathFor("argv", "ab12"), "--model", "m", "hello",
    ]);
    assert.equal(p.args.includes("--no-session"), false);
    assert.equal(p.sessionPath, sessionPathFor("argv", "ab12"));
    assert.throws(() => plan({ ...base, persistSession: true }, {}), /requires a runId/);
    // A taskflow prompt keeps only the taskflow tool, overriding --tools.
    const tf = plan({ ...base, prompt: "/tf:daily x=1", tools: "read,bash" }, {});
    assert.equal(tf.args.includes("--tools"), true);
    assert.equal(tf.args[tf.args.indexOf("--tools") + 1], "taskflow");
  });
});

test("pi plan: --skills none and explicit paths in json and rpc modes, omitted adds nothing", async () => {
  await inEnv(async () => {
    const base = { id: "skills", prompt: "hello", model: "m" };
    // Omitted: neither --no-skills nor --skill is passed.
    const omitted = plan(base, {});
    assert.equal(omitted.args.includes("--no-skills"), false);
    assert.equal(omitted.args.includes("--skill"), false);

    assert.deepEqual(plan({ ...base, skills: "none" }, {}), {
      args: ["--mode", "json", "-p", "--no-session", "--model", "m", "--no-skills", "hello"],
      stdin: "ignore", prompt: "hello", effectiveModel: "m",
    });
    assert.deepEqual(plan({ ...base, skills: "path/a,path/b" }, {}), {
      args: [
        "--mode", "json", "-p", "--no-session", "--model", "m",
        "--no-skills", "--skill", "path/a", "--skill", "path/b", "hello",
      ],
      stdin: "ignore", prompt: "hello", effectiveModel: "m",
    });
    // RPC (slash-command) jobs get the same skill flags; there is no prompt arg.
    assert.deepEqual(plan({ ...base, prompt: "/compact", skills: "none" }, {}), {
      args: ["--mode", "rpc", "--no-session", "--model", "m", "--no-skills"],
      stdin: "rpc", prompt: "/compact", effectiveModel: "m",
    });
  });
});

// ─── persistent sessions end-to-end ────────────────────────────────────

// A pi stub that records its argv, echoes one clean assistant message and
// materializes the --session file so the runner can stat/chmod it.
function sessionPi() {
  return `echo "$@" >> "$LOG"
prev=""
for a in "$@"; do
  if [ "$prev" = "--session" ]; then
    mkdir -p "\${a%/*}"
    : > "$a"
  fi
  prev="$a"
done
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"session ok"}],"usage":{"input":1,"output":2}}}'
exit 0
`;
}

async function seedAndRun(id: string, extra: any, env: any, dir: string) {
  const job = await createTick({
    jobId: id, prompt: "hi", cwd: "/tmp", scheduleKind: "interval", scheduleOpts: { minutes: 5 }, ...extra,
  }, { stdout: quiet, stderr: quiet });
  const cat = loadCatalog();
  const cur = cat.jobs.find((j: any) => j.id === id)!;
  cur.piPath = join(env.__stubDir, "pi");
  saveCatalog(cat);
  const code = await cmdRun([id, "--manual"], { stdout: quiet, stderr: quiet });
  assert.equal(code, 0);
  return job;
}

test("persist-session: args, RunRecord, list --json, show hint, modes", async () => {
  await inEnv(async ({ dir, env }) => {
    writeStub(env, "pi", sessionPi(), { log: "pi-args.log" });
    await seedAndRun("sess", { persistSession: true, thinking: "medium", tools: "read,bash" }, env, dir);

    const args = readStubLog(env, "pi-args.log").trim().split(/\s+/);
    assert.equal(args.includes("--no-session"), false);
    const sIdx = args.indexOf("--session");
    assert.ok(sIdx >= 0, "argv has --session");
    assert.equal(args[args.indexOf("--thinking") + 1], "medium");
    assert.equal(args[args.indexOf("--tools") + 1], "read,bash");

    const rec = JSON.parse(readFileSync(join(env.PI_TICK_DATA_DIR, "runs.jsonl"), "utf8").trim());
    const expected = sessionPathFor("sess", rec.runId);
    assert.equal(rec.sessionPath, expected);
    assert.equal(args[sIdx + 1], expected);
    assert.ok(existsSync(expected), "pi created the session file");
    assert.equal(statSync(expected).mode & 0o777, 0o600);
    assert.equal(statSync(sessionJobDir("sess")).mode & 0o777, 0o700);

    // list --json carries it on lastRun.
    const list = capture();
    await cmdList(["--json"], list.io);
    const json = JSON.parse(list.text());
    const listed = json.find((j: any) => j.id === "sess");
    assert.equal(listed.persistSession, true);
    assert.equal(listed.lastRun.sessionPath, expected);

    const shown = capture();
    await cmdShow(["sess"], shown.io);
    assert.match(shown.text(), new RegExp(`Session: ${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(resume with: pi --session `));
  });
});

function sessionPiWhileRunning() {
  return `echo "$@" >> "$LOG"
: > "$LOG.running"
sleep 0.5
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"session ok"}],"usage":{"input":1,"output":2}}}'
exit 0
`;
}

test("persist-session: session file is 0600 while the child is running (umask 022)", async () => {
  await inEnv(async ({ env }) => {
    writeStub(env, "pi", sessionPiWhileRunning(), { log: "pi-args.log" });
    await createTick({
      jobId: "running-sess", prompt: "hi", cwd: "/tmp", scheduleKind: "interval",
      scheduleOpts: { minutes: 5 }, persistSession: true,
    }, { stdout: quiet, stderr: quiet });
    const cat = loadCatalog();
    cat.jobs.find((j: any) => j.id === "running-sess").piPath = join(env.__stubDir, "pi");
    saveCatalog(cat);

    const oldUmask = process.umask(0o022);
    const runPromise = cmdRun(["running-sess", "--manual"], { stdout: quiet, stderr: quiet });
    try {
      const marker = join(env.__stubDir, "pi-args.log.running");
      const deadline = Date.now() + 5000;
      while (!existsSync(marker) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(existsSync(marker), "child started");
      const files = readdirSync(sessionJobDir("running-sess"));
      assert.equal(files.length, 1);
      const sessionFile = join(sessionJobDir("running-sess"), files[0]);
      assert.equal(statSync(sessionFile).mode & 0o777, 0o600, "session file is private while pi runs");
    } finally {
      assert.equal(await runPromise, 0);
      process.umask(oldUmask);
    }
  });
});

test("without persist-session runs keep upstream --no-session and allocate no session", async () => {
  await inEnv(async ({ dir, env }) => {
    writeStub(env, "pi", sessionPi(), { log: "pi-args.log" });
    await seedAndRun("ephemeral", {}, env, dir);
    const args = readStubLog(env, "pi-args.log").trim().split(/\s+/);
    assert.ok(args.includes("--no-session"));
    assert.equal(args.includes("--session"), false);
    assert.equal(existsSync(join(env.PI_TICK_DATA_DIR, "sessions", "ephemeral")), false);
    const rec = JSON.parse(readFileSync(join(env.PI_TICK_DATA_DIR, "runs.jsonl"), "utf8").trim());
    assert.equal(rec.sessionPath, undefined);
  });
});

test("skills: args reach the spawned pi and show displays the job's skills", async () => {
  await inEnv(async ({ dir, env }) => {
    writeStub(env, "pi", sessionPi(), { log: "pi-args.log" });
    await seedAndRun("skilljob", { skills: "path/a,path/b" }, env, dir);
    const args = readStubLog(env, "pi-args.log").trim().split(/\s+/);
    const idx = args.indexOf("--no-skills");
    assert.ok(idx >= 0, "argv has --no-skills");
    assert.deepEqual(args.slice(idx, idx + 5), ["--no-skills", "--skill", "path/a", "--skill", "path/b"]);

    const shown = capture();
    await cmdShow(["skilljob"], shown.io);
    assert.match(shown.text(), /skills: path\/a,path\/b/);

    // `none` also reaches the runner as a single --no-skills flag.
    writeStub(env, "pi", sessionPi(), { log: "pi-args-none.log" });
    await seedAndRun("skill-none", { skills: "none" }, env, dir);
    const noneArgs = readStubLog(env, "pi-args-none.log").trim().split(/\s+/);
    assert.ok(noneArgs.includes("--no-skills"));
    assert.equal(noneArgs.includes("--skill"), false);
  });
});

test("persist-session: retries get a per-attempt session (final record names the final run)", async () => {
  await inEnv(async ({ dir, env }) => {
    // First attempt creates its session then fails without a tool call, so it
    // is retryable; the second succeeds.
    const script = `echo "$@" >> "$LOG"
prev=""
for a in "$@"; do
  if [ "$prev" = "--session" ]; then
    mkdir -p "\${a%/*}"
    : > "$a"
  fi
  prev="$a"
done
if [ "\${RETRY_MARKER_EXISTS:-0}" = "1" ]; then
  echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"retry ok"}]}}'
  exit 0
fi
: > "$LOG.retried"
exit 1
`;
    // Use the marker file through the environment: the stub checks it itself.
    writeStub(env, "pi", script.replace('if [ "${RETRY_MARKER_EXISTS:-0}" = "1" ]; then', 'if [ -f "$LOG.retried" ]; then'), { log: "pi-args.log" });
    await seedAndRun("retry-sess", {
      persistSession: true, scheduleKind: "daily", scheduleOpts: { time: "09:00" }, retries: 1, retryDelay: "1s",
    } as any, env, dir);
    const recs = readFileSync(join(env.PI_TICK_DATA_DIR, "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(recs.length, 2);
    assert.equal(recs[0].sessionPath, sessionPathFor("retry-sess", recs[0].runId));
    assert.equal(recs[1].sessionPath, sessionPathFor("retry-sess", recs[1].runId));
    assert.notEqual(recs[0].sessionPath, recs[1].sessionPath);
    assert.ok(existsSync(recs[0].sessionPath) && existsSync(recs[1].sessionPath));
  });
});

test("pruneSessions applies the transcript age + size policy and keeps the newest", () => {
  return inEnv(async () => {
    const now = Date.now();
    const DAY = 86400_000;
    const jobDir = sessionJobDir("prune");
    mkdirSync(jobDir, { recursive: true });
    const old = join(jobDir, "aaaa1111.jsonl");
    const mid = join(jobDir, "bbbb2222.jsonl");
    const newest = join(jobDir, "cccc3333.jsonl");
    writeFileSync(old, Buffer.alloc(100));
    writeFileSync(mid, Buffer.alloc(100));
    writeFileSync(newest, Buffer.alloc(1000));
    utimesSync(old, new Date(now - 20 * DAY), new Date(now - 20 * DAY));
    utimesSync(mid, new Date(now - 2 * DAY), new Date(now - 2 * DAY));
    utimesSync(newest, new Date(now - 1 * DAY), new Date(now - 1 * DAY));
    pruneSessions("prune", sessionsDir(), { now });
    assert.deepEqual(readdirSync(jobDir).sort(), ["bbbb2222.jsonl", "cccc3333.jsonl"]);
    pruneSessions("prune", sessionsDir(), { now, maxBytes: 50 });
    assert.deepEqual(readdirSync(jobDir), ["cccc3333.jsonl"], "newest survives even above the cap");
    writeFileSync(mid, Buffer.alloc(100));
    // Older than newest, so only `keep` can save it.
    utimesSync(mid, new Date(now - 2 * DAY), new Date(now - 2 * DAY));
    pruneSessions("prune", sessionsDir(), { now, maxBytes: 0, keep: [mid] });
    assert.ok(existsSync(mid) && existsSync(newest), "keep protects the named file");
  });
});

function seedShowRun(jobId: string, runId: string, sessionPath: string) {
  const startedAt = new Date().toISOString();
  const tDir = join(transcriptsDir(), jobId);
  mkdirSync(tDir, { recursive: true });
  writeFileSync(
    join(tDir, `${safeTimestamp(startedAt)}_${runId}.jsonl`),
    `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } })}\n`,
  );
  appendJsonl(runsFile(), {
    runId, jobId, triggerKind: "external", startedAt, finishedAt: startedAt,
    exitCode: 0, reason: "exit_code", model: null, sessionPath,
  });
}

test("show: session hint reports a missing file and shell-quotes paths with spaces/metacharacters", async () => {
  await inEnv(async ({ dir }) => {
    const missing = join(dir, "sessions", "gone.jsonl");
    seedShowRun("show-miss", "aaaabbbb", missing);
    const a = capture();
    cmdShow(["show-miss"], a.io);
    assert.match(a.text(), /Session: .*gone\.jsonl \(not written\)/);
    assert.doesNotMatch(a.text(), /resume with/);

    const weird = join(dir, "session dir", "it's $weird.jsonl");
    mkdirSync(join(dir, "session dir"), { recursive: true });
    writeFileSync(weird, "{}\n");
    seedShowRun("show-quote", "ccccdddd", weird);
    const b = capture();
    cmdShow(["show-quote"], b.io);
    const quoted = "'" + weird.replace(/'/g, "'\\''") + "'";
    assert.ok(b.text().includes(`Session: ${weird} (resume with: pi --session ${quoted})`), b.text());
  });
});

test("delete removes the job's persistent session directory", async () => {
  await inEnv(async ({ dataDir, env, dir }) => {
    writeStub(env, "launchctl", "exit 0");
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "agents", "dev.pi.tick.del.plist"), "<plist/>");
    await createTick({ jobId: "del", prompt: "p", cwd: "/tmp", scheduleKind: "interval", scheduleOpts: { minutes: 5 }, persistSession: true }, { stdout: quiet, stderr: quiet });
    const sDir = sessionJobDir("del");
    mkdirSync(sDir, { recursive: true });
    writeFileSync(join(sDir, "deadbeef.jsonl"), "{}\n");
    assert.ok(existsSync(sDir));
    await cmdDelete(["del"], { stdout: quiet, stderr: quiet });
    assert.equal(existsSync(sDir), false);
    assert.equal(JSON.parse(readFileSync(join(dataDir, "jobs.json"), "utf8")).jobs.length, 0);
  });
});

// ─── tick_create tool ──────────────────────────────────────────────────

test("tick_create schema exposes and dispatches thinking/tools/skills/persistSession", async () => {
  await inEnv(async ({ dataDir }) => {
    const ext = await import(`${pathToFileURL(new URL("../extensions/tick/index.ts", import.meta.url).pathname).href}?t=${Date.now()}`);
    const tools = new Map<string, any>();
    const fake = {
      tools,
      commands: new Map(),
      handlers: new Map(),
      registerTool: (def: any) => tools.set(def.name, def),
      registerCommand: () => {},
      on: () => {},
      exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    } as any;
    ext.default(fake);
    const tool = tools.get("tick_create")!;
    for (const field of ["thinking", "tools", "skills", "persistSession"]) {
      assert.ok(tool.parameters.properties[field], `schema has ${field}`);
    }
    const res = await tool.execute("c1", {
      jobId: "tc", prompt: "hi", cwd: "/tmp", scheduleKind: "interval",
      scheduleValue: { minutes: 5 }, thinking: "high", tools: "read,bash",
      skills: " path/a, path/b ", persistSession: true,
    });
    assert.notEqual(res.isError, true);
    const job = JSON.parse(readFileSync(join(dataDir, "jobs.json"), "utf8")).jobs.find((j: any) => j.id === "tc");
    assert.equal(job.thinking, "high");
    assert.equal(job.tools, "read,bash");
    assert.equal(job.skills, "path/a,path/b");
    assert.equal(job.persistSession, true);

    const bad = await tool.execute("c2", {
      jobId: "tc-bad", prompt: "hi", cwd: "/tmp", scheduleKind: "interval",
      scheduleValue: { minutes: 5 }, thinking: "maximum",
    });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /thinking/);

    const badSkills = await tool.execute("c3", {
      jobId: "tc-bad-skills", prompt: "hi", cwd: "/tmp", scheduleKind: "interval",
      scheduleValue: { minutes: 5 }, skills: "none,path/a",
    });
    assert.equal(badSkills.isError, true);
    assert.match(badSkills.content[0].text, /skills/);
  });
});

// Keep imports used by the assertions above explicit (catches dead code in
// future edits): safeTimestamp is the transcript naming helper, not used for
// sessions (sessions are <runId>.jsonl).
void safeTimestamp;
void transcriptsDir;
