import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentAdapter } from "../extensions/tick/bin/agents/index.mjs";
import {
	validateAgentDir,
	validateIsolation,
} from "../extensions/tick/bin/validate.mjs";
import {
	createWorktree,
	finalizeWorktree,
	ISOLATE_JJ_WORKSPACE,
	isJjRepo,
	jjSync,
	listTickJjBookmarks,
	removeWorktree,
	resolveJjCommitSync,
	snapshotUntracked,
} from "../extensions/tick/bin/worktree.mjs";

test("validateAgentDir validates absolute existing directory and pi adapter.env injects PI_CODING_AGENT_DIR", () => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-tick-agentdir-"));
	try {
		assert.equal(validateAgentDir(null), null);
		assert.equal(validateAgentDir(tmp), tmp);
		assert.throws(() => validateAgentDir("relative/path"), /absolute path/);
		assert.throws(
			() => validateAgentDir(join(tmp, "missing")),
			/does not exist/,
		);

		const piAdapter = agentAdapter("pi");
		const env = piAdapter.env(
			{
				PATH: "/usr/bin",
				PI_SESSION_ID: "parent-sess",
				PI_MODEL: "parent-model",
				PI_PROVIDER: "parent-provider",
			},
			{ agentDir: tmp },
		);
		assert.equal(env.PI_CODING_AGENT_DIR, tmp);
		assert.equal(env.PI_SESSION_ID, undefined);
		assert.equal(env.PI_MODEL, undefined);
		assert.equal(env.PI_PROVIDER, undefined);
		assert.equal(env.PATH, "/usr/bin");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("jj-workspace isolation creates workspace, bookmarks changes, and cleans up", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-tick-jj-iso-"));
	const repo = join(tmp, "repo");
	const wtRoot = join(tmp, "workspaces");
	mkdirSync(repo, { recursive: true });

	try {
		execFileSync("jj", ["git", "init", repo], { stdio: "pipe" });
		execFileSync(
			"jj",
			["-R", repo, "config", "set", "--repo", "user.name", "Test"],
			{ stdio: "pipe" },
		);
		execFileSync(
			"jj",
			["-R", repo, "config", "set", "--repo", "user.email", "test@example.com"],
			{ stdio: "pipe" },
		);
		writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
		execFileSync("jj", ["-R", repo, "describe", "-m", "initial"], {
			stdio: "pipe",
		});
		execFileSync("jj", ["-R", repo, "bookmark", "create", "main", "-r", "@"], {
			stdio: "pipe",
		});
		execFileSync("jj", ["-R", repo, "new"], { stdio: "pipe" });

		assert.equal(isJjRepo(repo), true);
		const mainSha = resolveJjCommitSync(repo, "main");
		assert.ok(mainSha && /^[0-9a-f]{40}$/.test(mainSha));

		const isoCfg = validateIsolation({
			isolate: ISOLATE_JJ_WORKSPACE,
			base: "main",
			cwd: repo,
			jobId: "nightly-fix",
		});
		assert.equal(isoCfg.isolate, ISOLATE_JJ_WORKSPACE);
		assert.equal(isoCfg.base, "main");

		const job = {
			id: "nightly-fix",
			cwd: repo,
			isolate: ISOLATE_JJ_WORKSPACE,
			base: "main",
		};

		// 1. Run with changes -> creates bookmark tick/nightly-fix/a1b2c3d4
		const created = await createWorktree(job, {
			runId: "a1b2c3d4",
			root: wtRoot,
		});
		assert.equal(created.ok, true, created.error);
		assert.ok(existsSync(join(created.dir, ".jj")));
		writeFileSync(join(created.cwd, "change.txt"), "from agent\n", "utf8");

		const fin = await finalizeWorktree(job, {
			dir: created.dir,
			baseSha: created.baseSha,
			runId: "a1b2c3d4",
			reason: "completed",
		});
		assert.equal(fin.error, null);
		assert.equal(fin.branch, "tick/nightly-fix/a1b2c3d4");
		assert.ok(fin.diffstat && fin.diffstat.filesChanged === 1);

		const removed = await removeWorktree(repo, created.dir, {
			isolate: ISOLATE_JJ_WORKSPACE,
			workspaceName: created.workspaceName,
		});
		assert.equal(removed, true);
		assert.equal(existsSync(created.dir), false);
		assert.deepEqual(listTickJjBookmarks(repo, "nightly-fix"), [
			"tick/nightly-fix/a1b2c3d4",
		]);

		// 2. No-change run -> creates NO bookmark and cleans up
		const created2 = await createWorktree(job, {
			runId: "deadbeef",
			root: wtRoot,
		});
		assert.equal(created2.ok, true, created2.error);
		const fin2 = await finalizeWorktree(job, {
			dir: created2.dir,
			baseSha: created2.baseSha,
			runId: "deadbeef",
			reason: "completed",
		});
		assert.equal(fin2.error, null);
		assert.equal(fin2.branch, null);
		await removeWorktree(repo, created2.dir, {
			isolate: ISOLATE_JJ_WORKSPACE,
			workspaceName: created2.workspaceName,
		});
		assert.deepEqual(listTickJjBookmarks(repo, "nightly-fix"), [
			"tick/nightly-fix/a1b2c3d4",
		]);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("jj-workspace excludes setup artifacts, preserves existing workspaces on duplicate create, and supports non-colocated jj diff", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-tick-jj-edge-"));
	const repo = join(tmp, "repo");
	const wtRoot = join(tmp, "workspaces");
	mkdirSync(repo, { recursive: true });

	try {
		// Explicitly non-colocated jj repo (no .git in working tree)
		execFileSync("jj", ["git", "init", "--no-colocate", repo], {
			stdio: "pipe",
		});
		execFileSync(
			"jj",
			["-R", repo, "config", "set", "--repo", "user.name", "Test"],
			{ stdio: "pipe" },
		);
		execFileSync(
			"jj",
			["-R", repo, "config", "set", "--repo", "user.email", "test@example.com"],
			{ stdio: "pipe" },
		);
		writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
		execFileSync("jj", ["-R", repo, "describe", "-m", "initial"], {
			stdio: "pipe",
		});
		execFileSync("jj", ["-R", repo, "bookmark", "create", "main", "-r", "@"], {
			stdio: "pipe",
		});
		execFileSync("jj", ["-R", repo, "new"], { stdio: "pipe" });

		const job = {
			id: "sec-job",
			cwd: repo,
			isolate: ISOLATE_JJ_WORKSPACE,
			base: "main",
		};

		const created = await createWorktree(job, {
			runId: "11223344",
			root: wtRoot,
		});
		assert.equal(created.ok, true, created.error);

		// Simulate setup creating a secret file, then snapshotUntracked
		writeFileSync(
			join(created.cwd, "setup-secret.env"),
			"TOKEN=secret\n",
			"utf8",
		);
		const excludes = await snapshotUntracked(created.dir, ISOLATE_JJ_WORKSPACE);
		assert.deepEqual(excludes, ["setup-secret.env"]);

		// Simulate agent creating its own file
		writeFileSync(join(created.cwd, "agent.txt"), "safe change\n", "utf8");

		// Duplicate createWorktree with same runId must fail WITHOUT deleting existing workspace/files
		const dup = await createWorktree(job, { runId: "11223344", root: wtRoot });
		assert.equal(dup.ok, false);
		assert.equal(existsSync(join(created.cwd, "agent.txt")), true);

		// Finalize with setup excludes -> bookmark contains ONLY agent.txt, NOT setup-secret.env
		const fin = await finalizeWorktree(job, {
			dir: created.dir,
			baseSha: created.baseSha,
			runId: "11223344",
			reason: "completed",
			excludes,
		});
		assert.equal(fin.error, null);
		assert.equal(fin.branch, "tick/sec-job/11223344");

		const diffFiles = jjSync(
			["diff", "--from", created.baseSha, "--to", fin.branch, "--name-only"],
			{ cwd: repo },
		);
		assert.equal(diffFiles.ok, true);
		assert.deepEqual(diffFiles.stdout.trim().split("\n"), ["agent.txt"]);

		// Non-colocated jj diff (--git format, used by `show --diff`) works
		const gitDiff = jjSync(
			["diff", "--from", created.baseSha, "--to", fin.branch, "--git"],
			{ cwd: repo },
		);
		assert.equal(gitDiff.ok, true);
		assert.match(gitDiff.stdout, /\+safe change/);

		// removeWorktree with invalid repoCwd must fail instead of silently returning true
		const badRemove = await removeWorktree(
			join(tmp, "not-a-repo"),
			created.dir,
			{
				isolate: ISOLATE_JJ_WORKSPACE,
				workspaceName: created.workspaceName,
			},
		);
		assert.equal(badRemove, false);
		assert.equal(existsSync(created.dir), true);

		// Valid cleanup succeeds
		const okRemove = await removeWorktree(repo, created.dir, {
			isolate: ISOLATE_JJ_WORKSPACE,
			workspaceName: created.workspaceName,
		});
		assert.equal(okRemove, true);
		assert.equal(existsSync(created.dir), false);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("jj-workspace setup excludes strip secrets from ALL ancestor commits when agent runs jj new", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-tick-jj-anc-"));
	const repo = join(tmp, "repo");
	const wtRoot = join(tmp, "wt");
	try {
		mkdirSync(repo, { recursive: true });
		execFileSync("jj", ["git", "init", repo], { stdio: "pipe" });
		execFileSync(
			"jj",
			["-R", repo, "config", "set", "--repo", "user.name", "Test"],
			{ stdio: "pipe" },
		);
		execFileSync(
			"jj",
			["-R", repo, "config", "set", "--repo", "user.email", "test@example.com"],
			{ stdio: "pipe" },
		);
		writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
		execFileSync("jj", ["-R", repo, "describe", "-m", "initial"], {
			stdio: "pipe",
		});
		execFileSync("jj", ["-R", repo, "bookmark", "create", "main", "-r", "@"], {
			stdio: "pipe",
		});
		execFileSync("jj", ["-R", repo, "new"], { stdio: "pipe" });

		const job = {
			id: "anc-job",
			cwd: repo,
			isolate: ISOLATE_JJ_WORKSPACE,
			base: "main",
		};
		const created = await createWorktree(job, {
			runId: "aabbccdd",
			root: wtRoot,
		});
		assert.equal(created.ok, true, created.error);

		// Setup writes secret file -> snapshotUntracked captures it
		writeFileSync(
			join(created.cwd, "setup-secret.env"),
			"TOKEN=secret\n",
			"utf8",
		);
		const excludes = await snapshotUntracked(created.dir, ISOLATE_JJ_WORKSPACE);
		assert.deepEqual(excludes, ["setup-secret.env"]);

		// Agent writes a file, commits/advances with `jj new`, then writes another file
		writeFileSync(join(created.cwd, "step1.txt"), "one\n", "utf8");
		execFileSync("jj", ["-R", created.dir, "describe", "-m", "step 1"], {
			stdio: "pipe",
		});
		execFileSync("jj", ["-R", created.dir, "new"], { stdio: "pipe" });
		writeFileSync(join(created.cwd, "step2.txt"), "two\n", "utf8");
		execFileSync("jj", ["-R", created.dir, "describe", "-m", "step 2"], {
			stdio: "pipe",
		});
		execFileSync("jj", ["-R", created.dir, "new"], { stdio: "pipe" });

		const fin = await finalizeWorktree(job, {
			dir: created.dir,
			baseSha: created.baseSha,
			runId: "aabbccdd",
			reason: "completed",
			excludes,
		});
		assert.equal(fin.error, null);
		assert.equal(fin.branch, "tick/anc-job/aabbccdd");

		// Verify EVERY commit in (baseSha::branch) ~ baseSha lacks setup-secret.env
		const savedCommits = jjSync(
			[
				"log",
				"-r",
				`(${created.baseSha}::${fin.branch}) ~ ${created.baseSha}`,
				"--no-graph",
				"-T",
				'commit_id ++ "\\n"',
			],
			{ cwd: repo },
		);
		assert.equal(savedCommits.ok, true);
		const ids = savedCommits.stdout.trim().split("\n").filter(Boolean);
		assert.equal(ids.length, 2, `expected 2 saved commits, got ${ids.length}`);
		for (const cid of ids) {
			const showSecret = jjSync(
				["file", "show", "-r", cid, "setup-secret.env"],
				{ cwd: repo },
			);
			assert.equal(
				showSecret.ok,
				false,
				`setup-secret.env leaked into commit ${cid}`,
			);
		}

		// And net diff contains only step1.txt and step2.txt
		const diffFiles = jjSync(
			["diff", "--from", created.baseSha, "--to", fin.branch, "--name-only"],
			{ cwd: repo },
		);
		assert.equal(diffFiles.ok, true);
		assert.deepEqual(diffFiles.stdout.trim().split("\n").sort(), [
			"step1.txt",
			"step2.txt",
		]);

		await removeWorktree(repo, created.dir, {
			isolate: ISOLATE_JJ_WORKSPACE,
			workspaceName: created.workspaceName,
		});
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
