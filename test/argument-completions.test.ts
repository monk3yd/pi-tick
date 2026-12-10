// test/argument-completions.test.ts — `/tick` argument autocomplete.
//
// Regression: `/tick run <id>` completions returned the bare job id as
// `value`. Pi's CombinedAutocompleteProvider replaces the ENTIRE argument
// text (everything after `/tick `) with `value`, so selecting an id turned
// `/tick run ` into `/tick alpha` and erased the subcommand.
//
// Contract under test (pi-tui 1.7.0, CombinedAutocompleteProvider):
//   getArgumentCompletions(argumentText)  // "run te", not "/tick run te"
//   applyCompletion(...) => beforePrefix + item.value + afterCursor
//   where beforePrefix = line minus the whole argumentText.
// So `value` must always re-emit the subcommand and any earlier arguments.

import { test } from "node:test";
import assert from "node:assert/strict";
import { withTempDir, setupEnv, withEnv, teardownEnv } from "./_helpers.ts";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// ─── A minimal ExtensionAPI stub ─────────────────────────────────────────
// The extension only needs registerCommand/registerTool/on at load time;
// completions read the catalog in-process via the dispatcher.
function makeFakePi() {
  const commands = new Map<string, { getArgumentCompletions?: (prefix: string) => any }>();
  return {
    commands,
    registerCommand: (name: string, def: any) => { commands.set(name, def); },
    registerTool: () => { /* not used here */ },
    on: () => { /* not used here */ },
  };
}

async function loadExtension() {
  const extPath = new URL("../extensions/tick/index.ts", import.meta.url).pathname;
  return import(`${pathToFileURL(extPath).href}?t=${Date.now()}-${Math.random()}`);
}

// A catalog-valid job record (same shape extension.test.ts seeds).
function makeJob(id: string) {
  return {
    id,
    prompt: "hello",
    cwd: "/tmp",
    schedule: { kind: "daily", value: { time: "09:00" } },
    enabled: false,
    model: null,
    piPath: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastRun: null,
  };
}

// Seed a temp catalog, load the extension, hand `fn` the /tick command def.
async function withTickCommand(
  ids: string[],
  fn: (cmd: any) => Promise<void> | void,
): Promise<void> {
  await withTempDir(async (home) => {
    const dataDir = join(home, ".pi", "agent", "tick");
    const env = setupEnv({ dataDir, plistDir: join(home, "agents") });
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(
        join(dataDir, "jobs.json"),
        JSON.stringify({ version: 1, jobs: ids.map(makeJob) }, null, 2),
        "utf8",
      );
      await withEnv(env, async () => {
        const ext = await loadExtension();
        const fake = makeFakePi();
        ext.default(fake as any);
        await fn(fake.commands.get("tick"));
      });
    } finally {
      teardownEnv(env);
    }
  });
}

async function valuesFor(cmd: any, prefix: string): Promise<string[] | undefined> {
  const completions = await cmd.getArgumentCompletions(prefix);
  return completions === null || completions === undefined
    ? undefined
    : completions.map((c: any) => c.value);
}

// Mirror of CombinedAutocompleteProvider.applyCompletion for slash-command
// argument completions (pi-tui 1.7.0): the whole argument text is the prefix.
function applyArgumentCompletion(
  line: string,
  command: string,
  item: { value: string },
): { line: string; cursorCol: number; beforePrefix: string } {
  const argPrefix = line.slice(`/${command} `.length);
  const beforePrefix = line.slice(0, line.length - argPrefix.length);
  const afterCursor = line.slice(line.length);
  const newLine = beforePrefix + item.value + afterCursor;
  return { line: newLine, cursorCol: beforePrefix.length + item.value.length, beforePrefix };
}

// ─── Subcommand completion ────────────────────────────────────────────────

test("completions: /tick offers every subcommand", async () => {
  await withTickCommand([], async (cmd) => {
    assert.deepEqual(await valuesFor(cmd, ""), [
      "list", "run", "kill", "enable", "disable", "delete", "log", "show", "doctor",
    ]);
  });
});

test("completions: a partial subcommand is completed as a subcommand", async () => {
  await withTickCommand(["alpha"], async (cmd) => {
    assert.deepEqual(await valuesFor(cmd, "ru"), ["run"]);
    assert.deepEqual(await valuesFor(cmd, "d"), ["disable", "delete", "doctor"]);
    // A bare subcommand with no trailing space is still the subcommand itself.
    assert.deepEqual(await valuesFor(cmd, "run"), ["run"]);
    assert.equal(await valuesFor(cmd, "nope"), undefined);
  });
});

// ─── Job-id completion (the bug) ──────────────────────────────────────────

test("completions: /tick run <id> values keep `run` (regression)", async () => {
  await withTickCommand(["alpha", "beta"], async (cmd) => {
    const completions = await cmd.getArgumentCompletions("run ");
    assert.deepEqual(
      completions.map((c: any) => c.value),
      ["run alpha", "run beta"],
    );
    // Labels stay the bare id so the menu reads well.
    assert.deepEqual(
      completions.map((c: any) => c.label),
      ["alpha", "beta"],
    );
  });
});

test("completions: /tick run <partial> filters and keeps `run`", async () => {
  await withTickCommand(["alpha", "tech-job"], async (cmd) => {
    assert.deepEqual(await valuesFor(cmd, "run t"), ["run tech-job"]);
    assert.deepEqual(await valuesFor(cmd, "run te"), ["run tech-job"]);
    assert.deepEqual(await valuesFor(cmd, "run z"), undefined);
  });
});

test("completions: every id-taking subcommand keeps its name in `value`", async () => {
  await withTickCommand(["alpha"], async (cmd) => {
    for (const sub of ["run", "kill", "enable", "disable", "delete", "log", "show", "doctor"]) {
      assert.deepEqual(await valuesFor(cmd, `${sub} `), [`${sub} alpha`], sub);
      assert.deepEqual(await valuesFor(cmd, `${sub} al`), [`${sub} alpha`], sub);
    }
  });
});

test("completions: /tick list takes no arguments", async () => {
  await withTickCommand(["alpha"], async (cmd) => {
    assert.deepEqual(await valuesFor(cmd, "list "), []);
    assert.equal(await valuesFor(cmd, "list --"), undefined);
  });
});

// ─── Flag completion (third-level arguments) ──────────────────────────────

test("completions: /tick show <id> -- completes show flags", async () => {
  await withTickCommand(["alpha"], async (cmd) => {
    assert.deepEqual(await valuesFor(cmd, "show alpha --"), [
      "show alpha --run",
      "show alpha --run-id",
      "show alpha --tail",
      "show alpha --raw",
      "show alpha --diff",
      "show alpha --no-meta",
    ]);
    assert.deepEqual(await valuesFor(cmd, "show alpha --run"), [
      "show alpha --run",
      "show alpha --run-id",
    ]);
    // A value flag with a trailing space has nothing useful to suggest.
    assert.equal(await valuesFor(cmd, "show alpha --run-id "), undefined);
    assert.equal(await valuesFor(cmd, "show alpha --tail "), undefined);
  });
});

test("completions: /tick log <id> -- and /tick run <id> -- complete flags", async () => {
  await withTickCommand(["alpha"], async (cmd) => {
    assert.deepEqual(await valuesFor(cmd, "log alpha --"), [
      "log alpha --limit",
      "log alpha --failed",
      "log alpha --since",
      "log alpha --all",
    ]);
    assert.deepEqual(await valuesFor(cmd, "run alpha --"), [
      "run alpha --manual",
      "run alpha --no-when",
    ]);
    // Flags are also offered before the optional id (`log`, `doctor`).
    assert.deepEqual(await valuesFor(cmd, "doctor --f"), ["doctor --fix"]);
  });
});

// ─── Pi's applyCompletion semantics ───────────────────────────────────────

test("completions: applying a /tick run id keeps `run` on the line", async () => {
  await withTickCommand(["alpha", "tech-job"], async (cmd) => {
    const item = (await cmd.getArgumentCompletions("run te"))[0];
    const applied = applyArgumentCompletion("/tick run te", "tick", item);
    assert.equal(applied.beforePrefix, "/tick ");
    assert.equal(applied.line, "/tick run tech-job");
    assert.equal(applied.cursorCol, "/tick run tech-job".length);
  });
});

test("completions: applying an id after `/tick run ` keeps the space and run", async () => {
  await withTickCommand(["alpha"], async (cmd) => {
    const item = (await cmd.getArgumentCompletions("run "))[0];
    const applied = applyArgumentCompletion("/tick run ", "tick", item);
    assert.equal(applied.line, "/tick run alpha");
  });
});

test("completions: applying a subcommand and a flag completes the line", async () => {
  await withTickCommand(["alpha"], async (cmd) => {
    const sub = (await cmd.getArgumentCompletions(""))[1]; // "run"
    assert.equal(applyArgumentCompletion("/tick ", "tick", sub).line, "/tick run");

    const flag = (await cmd.getArgumentCompletions("show alpha --"))[0];
    assert.equal(
      applyArgumentCompletion("/tick show alpha --", "tick", flag).line,
      "/tick show alpha --run",
    );
  });
});

// ─── Real CombinedAutocompleteProvider, when available ────────────────────

test("completions: real CombinedAutocompleteProvider completes `/tick run <id>`", async (t) => {
  let CombinedAutocompleteProvider: any;
  try {
    ({ CombinedAutocompleteProvider } = await import("@earendil-works/pi-tui"));
  } catch {
    t.skip("@earendil-works/pi-tui is not installed");
    return;
  }

  await withTickCommand(["alpha", "tech-job"], async (cmd) => {
    const provider = new CombinedAutocompleteProvider(
      [{ name: "tick", getArgumentCompletions: cmd.getArgumentCompletions }],
      process.cwd(),
    );

    for (const [line, expected] of [
      ["/tick run ", "/tick run alpha"],
      ["/tick run te", "/tick run tech-job"],
    ] as const) {
      const lines = [line];
      const suggestions = await provider.getSuggestions(lines, 0, line.length, {});
      assert.ok(suggestions, `expected suggestions for ${line}`);
      const applied = provider.applyCompletion(
        lines,
        0,
        line.length,
        suggestions.items[0],
        suggestions.prefix,
      );
      assert.equal(applied.lines[0], expected);
      assert.equal(applied.cursorCol, expected.length);
    }
  });
});
