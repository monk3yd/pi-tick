// test/backend-select.test.ts — backends/index.mjs dispatch.
//
// PI_TICK_BACKEND wins over everything; otherwise darwin → launchd, and on
// Linux the choice between cron and systemd depends on which binaries the
// host actually has: a host without `crontab` but with `systemctl` (NixOS,
// minimal containers) cannot be served by cron at all. `process.platform` and
// PATH are stubbed so the test is not bound to the host it runs on.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeStub } from "./_helpers.ts";
import { getBackend, launchdBackend, cronBackend, systemdBackend } from "../extensions/tick/bin/backends/index.mjs";

type Options = { platform?: string; path: string; backend?: string };

function withSelection(opts: Options, fn: () => void) {
  const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const savedPath = process.env.PATH;
  const savedBackend = process.env.PI_TICK_BACKEND;
  try {
    Object.defineProperty(process, "platform", { value: opts.platform ?? savedPlatform.value, configurable: true });
    process.env.PATH = opts.path;
    if (opts.backend === undefined) delete process.env.PI_TICK_BACKEND;
    else process.env.PI_TICK_BACKEND = opts.backend;
    fn();
  } finally {
    Object.defineProperty(process, "platform", savedPlatform);
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    if (savedBackend === undefined) delete process.env.PI_TICK_BACKEND; else process.env.PI_TICK_BACKEND = savedBackend;
  }
}

// The decision is synchronous (help and schedule.mjs call it at module scope),
// so a promise-based temp dir would hide an async regression.
function withBins(names: string[], fn: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "pi-tick-select-"));
  try {
    for (const n of names) writeStub({ __stubDir: dir } as any, n, "exit 0");
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("PI_TICK_BACKEND selects each backend explicitly", () => {
  withBins([], (path) => {
    const cases = [["launchd", launchdBackend], ["cron", cronBackend], ["systemd", systemdBackend]] as const;
    for (const [name, backend] of cases) {
      for (const platform of ["linux", "darwin"]) {
        withSelection({ path, backend: name, platform }, () => assert.equal(getBackend(), backend, `${name} on ${platform}`));
      }
    }
  });
});

test("an unknown or empty PI_TICK_BACKEND falls back to the platform default", () => {
  withBins(["crontab"], (path) => {
    withSelection({ path, backend: "bogus", platform: "linux" }, () => assert.equal(getBackend(), cronBackend));
    withSelection({ path, backend: "", platform: "darwin" }, () => assert.equal(getBackend(), launchdBackend));
  });
});

test("darwin selects launchd even when systemctl is on PATH", () => {
  withBins(["systemctl"], (path) => {
    withSelection({ path, platform: "darwin" }, () => assert.equal(getBackend(), launchdBackend));
  });
});

test("linux with crontab keeps the cron backend (existing installs unchanged)", () => {
  withBins(["crontab", "systemctl"], (path) => {
    withSelection({ path, platform: "linux" }, () => assert.equal(getBackend(), cronBackend));
  });
});

test("linux without crontab but with systemctl selects systemd (NixOS)", () => {
  withBins(["systemctl"], (path) => {
    withSelection({ path, platform: "linux" }, () => assert.equal(getBackend(), systemdBackend));
  });
});

test("linux with neither crontab nor systemctl still selects cron (it reports the missing tool)", () => {
  withBins([], (path) => {
    withSelection({ path, platform: "linux" }, () => assert.equal(getBackend(), cronBackend));
  });
});
