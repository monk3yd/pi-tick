// test/run-env.test.ts — the child environment carries the run's identity:
// PI_TICK_RUN_ID (the runId recorded in runs.jsonl, the one `pi-tick show
// --run-id` takes and sessions/<jobId>/<runId>.jsonl is named after) and
// PI_TICK_JOB_ID (the job's id), for every agent adapter and for the `--when`
// guard, the `--on-complete` hook, and each retry attempt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runJob } from "../extensions/tick/bin/runner.mjs";
import { createTick } from "../extensions/tick/bin/commands/add.mjs";
import { tempDir } from "./_helpers.ts";

const quiet = { write() { return true; } };

function setup(id: string) {
  const dir = tempDir(`tick-${id}-`);
  process.env.PI_TICK_DATA_DIR = dir;
  const logsDir = join(dir, "logs");
  mkdirSync(logsDir, { recursive: true });
  return { dir, options: { transcriptsDir: join(dir, "runs"), logsDir, stderr: quiet } };
}

function runs(dir: string, jobId: string): any[] {
  const p = join(dir, "runs.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").trim().split("\n").filter(Boolean)
    .map((l) => JSON.parse(l)).filter((r) => r.jobId === jobId);
}

// A spawnFn that records each child's env and closes it with `code` (after
// emitting `lines` on stdout).
function captureSpawn({ lines = [] as string[], code = 0 } = {}) {
  const envs: Record<string, string | undefined>[] = [];
  const fn = (_exe: string, _args: string[], opts: any) => {
    envs.push(opts.env);
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      for (const l of lines) child.stdout.emit("data", Buffer.from(l + "\n"));
      child.emit("close", code, null);
    }, 5);
    return child;
  };
  return { envs, fn };
}

test("pi job: the child gets PI_TICK_RUN_ID (the recorded runId) and PI_TICK_JOB_ID", async () => {
  const { dir, options } = setup("runenv-pi");
  const job = await createTick({ jobId: "runenv-pi", prompt: "summarize the day", cwd: dir,
    scheduleKind: "daily", scheduleOpts: { time: "09:00" } }, { stdout: quiet });
  const cap = captureSpawn();
  // A stale value inherited from the parent (e.g. a run started from inside a
  // tick run) is replaced, never passed through.
  const saved = { run: process.env.PI_TICK_RUN_ID, job: process.env.PI_TICK_JOB_ID };
  process.env.PI_TICK_RUN_ID = "deadbeef";
  process.env.PI_TICK_JOB_ID = "other-job";
  let res: any;
  try {
    res = await runJob(job, "manual", { ...options, executable: "/usr/bin/pi", spawnFn: cap.fn });
  } finally {
    if (saved.run === undefined) delete process.env.PI_TICK_RUN_ID; else process.env.PI_TICK_RUN_ID = saved.run;
    if (saved.job === undefined) delete process.env.PI_TICK_JOB_ID; else process.env.PI_TICK_JOB_ID = saved.job;
  }

  const recorded = runs(dir, job.id);
  assert.equal(recorded.length, 1);
  assert.equal(cap.envs.length, 1);
  assert.equal(cap.envs[0].PI_TICK_RUN_ID, res.runId);
  assert.equal(cap.envs[0].PI_TICK_RUN_ID, recorded[0].runId, "matches runs.jsonl");
  assert.match(String(cap.envs[0].PI_TICK_RUN_ID), /^[0-9a-f]{8}$/, "the 8-hex-char runId");
  assert.equal(cap.envs[0].PI_TICK_JOB_ID, job.id);
  assert.equal(recorded[0].jobId, cap.envs[0].PI_TICK_JOB_ID);
});

test("every agent adapter spawns its child with both variables", async () => {
  const { dir, options } = setup("runenv-agents");
  for (const agent of ["pi", "command", "claude", "agy"]) {
    const id = `env-${agent}`;
    const cap = captureSpawn();
    const res: any = await runJob({ id, prompt: "hi", cwd: dir, agent }, "manual",
      { ...options, executable: "/usr/bin/fake-agent", spawnFn: cap.fn });
    assert.equal(cap.envs.length, 1, agent);
    assert.equal(cap.envs[0].PI_TICK_RUN_ID, res.runId, agent);
    assert.equal(cap.envs[0].PI_TICK_JOB_ID, id, agent);
    const recorded = runs(dir, id);
    assert.equal(recorded.length, 1, agent);
    assert.equal(cap.envs[0].PI_TICK_RUN_ID, recorded[0].runId, `${agent}: matches runs.jsonl`);
  }
});

test("--when guard: the guard command sees the same run identity as the agent", async () => {
  const { dir, options } = setup("runenv-guard");
  const job = await createTick({ jobId: "runenv-guard", prompt: "go", cwd: dir, when: "true",
    scheduleKind: "daily", scheduleOpts: { time: "09:00" } }, { stdout: quiet });
  const guard = captureSpawn();
  const agent = captureSpawn();
  const res: any = await runJob(job, "manual", { ...options, executable: "/usr/bin/pi",
    spawnFn: agent.fn, guardSpawnFn: guard.fn });

  assert.equal(guard.envs.length, 1, "guard spawned");
  assert.equal(agent.envs.length, 1, "agent spawned");
  assert.equal(guard.envs[0].PI_TICK_RUN_ID, res.runId);
  assert.equal(guard.envs[0].PI_TICK_RUN_ID, agent.envs[0].PI_TICK_RUN_ID);
  assert.equal(guard.envs[0].PI_TICK_JOB_ID, job.id);
  assert.equal(agent.envs[0].PI_TICK_JOB_ID, job.id);
});

test("retries: each attempt's child sees that attempt's runId", async () => {
  const { dir, options } = setup("runenv-retry");
  const job = {
    id: "runenv-retry", prompt: "p", cwd: tmpdir(), enabled: true, model: null,
    schedule: { kind: "daily", value: { time: "09:00" } },
    createdAt: "x", updatedAt: "x", lastRun: null, retries: 1, retryDelayMs: 1,
  };
  const fail = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "overloaded" } });
  const ok = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
  const envs: Record<string, string | undefined>[] = [];
  const seq = [{ line: fail, code: 1 }, { line: ok, code: 0 }]; // fail, then succeed
  const spawnFn = (_exe: string, _args: string[], opts: any) => {
    envs.push(opts.env);
    const { line, code } = seq[Math.min(envs.length, seq.length) - 1];
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit("data", Buffer.from(line + "\n"));
      child.emit("close", code, null);
    }, 5);
    return child;
  };
  // Injected clock: the 1s backoff costs nothing and is not a hot spin.
  const clock = { t: Date.parse("2026-12-01T10:00:00.000Z"), now: () => clock.t, sleep: async (ms: number) => { clock.t += ms; } };
  const res: any = await runJob(job, "external", { ...options, executable: "/usr/bin/pi",
    spawnFn, now: clock.now, sleep: clock.sleep, retryPollMs: 500 });

  const recorded = runs(dir, job.id);
  assert.equal(envs.length, 2, "two attempts");
  assert.equal(recorded.length, 2);
  assert.notEqual(recorded[0].runId, recorded[1].runId);
  assert.equal(envs[0].PI_TICK_RUN_ID, recorded[0].runId, "attempt 1");
  assert.equal(envs[1].PI_TICK_RUN_ID, recorded[1].runId, "attempt 2");
  assert.equal(envs[1].PI_TICK_RUN_ID, res.runId, "the final attempt's runId");
  assert.deepEqual(envs.map((e) => e.PI_TICK_JOB_ID), [job.id, job.id]);
});

test("--on-complete: the hook's environment carries the run identity too", async () => {
  const { dir, options } = setup("runenv-callback");
  const seen = join(dir, "callback-env.txt");
  const hook = join(dir, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\nprintf '%s %s' "$PI_TICK_RUN_ID" "$PI_TICK_JOB_ID" > '${seen}'\n`, { mode: 0o755 });
  const job = await createTick({ jobId: "runenv-callback", prompt: "echo hi", cwd: dir, agent: "command",
    onComplete: hook, scheduleKind: "daily", scheduleOpts: { time: "09:00" } }, { stdout: quiet });
  const res: any = await runJob(job, "manual", options);
  assert.equal(await res.callback, "exit 0");
  assert.equal(readFileSync(seen, "utf8"), `${res.runId} ${job.id}`);
});
