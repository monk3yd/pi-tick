// test/bin-resolve.test.ts — PATH construction for scheduled jobs.
//
// The interesting case is NixOS: a package's node runs from
// /nix/store/<hash>-nodejs-*/bin/node, and that store path is what
// process.execPath reports. Baking it ahead of the stable profile symlinks
// (/etc/profiles/per-user/$USER/bin, /run/current-system/sw/bin) would point
// every plist/crontab/unit at a directory a `nix-collect-garbage` can delete.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { writeStub } from "./_helpers.ts";
import { augmentedPath, resolveNodePath } from "../extensions/tick/bin/bin-resolve.mjs";

const NIX_NODE = "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-nodejs-slim-24.0.0/bin/node";

// Run fn with process.execPath and PATH swapped, restoring both afterwards.
function withExecPath(execPath: string, path: string, fn: () => void) {
  const savedExec = Object.getOwnPropertyDescriptor(process, "execPath")!;
  const savedPath = process.env.PATH;
  try {
    Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
    process.env.PATH = path;
    fn();
  } finally {
    Object.defineProperty(process, "execPath", savedExec);
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  }
}

function withBinDir(names: string[], fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "pi-tick-binres-"));
  try {
    for (const n of names) writeStub({ __stubDir: dir } as any, n, "exit 0");
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("augmentedPath: a non-store execPath still leads (mac/Ubuntu behaviour unchanged)", () => {
  withBinDir(["node", "pi"], (dir) => {
    withExecPath("/usr/local/node/bin/node", dir, () => {
      const parts = augmentedPath("/usr/bin:/bin").split(":");
      assert.equal(parts[0], "/usr/local/node/bin");
      assert.equal(parts.filter((d) => d === "").length, 0);
    });
  });
});

test("augmentedPath: a /nix/store execPath is not placed ahead of the resolved node", () => {
  withBinDir(["node", "pi"], (dir) => {
    withExecPath(NIX_NODE, dir, () => {
      const parts = augmentedPath("/usr/bin:/bin").split(":");
      // resolveNodePath() found the stub, so its (stable) dir is the anchor and
      // the collectable store dir is not baked in at all.
      assert.equal(parts[0], dir);
      assert.equal(parts.includes(dirname(NIX_NODE)), false,
        `the store dir must not be baked in: ${parts.join(":")}`);
    });
  });
});

test("augmentedPath: a /nix/store execPath is the last-resort node dir", () => {
  withBinDir([], (dir) => {
    withExecPath(NIX_NODE, dir, () => {
      const parts = augmentedPath("/usr/bin:/bin").split(":");
      // Only when resolveNodePath() found nothing may the store dir be used —
      // and even then it sits before the POSIX system dirs, not in front of
      // the tool dirs. (A host with a brew/mise node resolves one instead, in
      // which case there is nothing to fall back to and the store dir is not
      // baked in at all.)
      if (resolveNodePath() === null) {
        assert.ok(parts.includes(dirname(NIX_NODE)), `store dir missing from ${parts.join(":")}`);
        assert.ok(parts.indexOf(dirname(NIX_NODE)) < parts.indexOf("/usr/bin"));
      }
      for (const sys of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) assert.ok(parts.includes(sys), sys);
      assert.equal(new Set(parts).size, parts.length, "no duplicates");
    });
  });
});

test("augmentedPath: extraDirs (the agent binary's dir) follow the tool dirs closely", () => {
  withBinDir(["node"], (dir) => {
    withExecPath(NIX_NODE, dir, () => {
      const parts = augmentedPath("/usr/bin", { extraDirs: ["/opt/agent/bin"] }).split(":");
      assert.ok(parts.includes("/opt/agent/bin"));
      // Right after the discovered tool dirs, well ahead of the system dirs.
      assert.ok(parts.indexOf("/opt/agent/bin") < parts.indexOf("/usr/bin"));
    });
  });
});
