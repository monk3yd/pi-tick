// worktree.mjs — `--isolate worktree`: each run of an opted-in job gets a
// fresh detached git worktree of `--base`, the agent runs there, and whatever
// it changed ends up on a branch `tick/<jobId>/<runId>` (no changes, no
// branch). The worktree is removed right after the run; branches are never
// deleted by pi-tick.
//
// Pieces:
//   - git helpers (async for the runner, sync for add/doctor/show/delete);
//   - root resolution: job --worktree-dir > config worktree-dir >
//     <dataDir>/worktrees, always with `<jobId>/<runId>` appended;
//   - createWorktree / finalizeWorktree / removeWorktree, used by runner.mjs;
//   - leftover cleanup (crashed runs) for retention and `delete`.
//
// CLI-only (`pi-tick add --isolate`): the tick_create tool has no field for it.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, rmdirSync, readdirSync, statSync, lstatSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { join, dirname, basename, resolve, relative } from "node:path";
import { dataDir } from "./paths.mjs";

export const ISOLATE_WORKTREE = "worktree";
export const ISOLATE_JJ_WORKSPACE = "jj-workspace";
export const ISOLATE_MODES = [ISOLATE_WORKTREE, ISOLATE_JJ_WORKSPACE];
export const isIsolated = (job) => Boolean(job && ISOLATE_MODES.includes(job.isolate));
export const SETUP_DEFAULT_TIMEOUT_S = 300;
export const GIT_TIMEOUT_MS = 5 * 60 * 1000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const RUN_ID_DIR_RE = /^[0-9a-f]{8}$/;
export const WORKTREE_RETENTION_DAYS = 7;

// Never let a git hook, an inherited repository location or a prompt change
// what a pi-tick git call does.
export function gitEnv(base = process.env) {
  const env = { ...base, GIT_TERMINAL_PROMPT: "0" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"]) delete env[k];
  return env;
}

// Hooks (post-checkout, post-commit, ...) belong to the user's interactive
// workflow, not to unattended runs.
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

function lastMeaningfulLine(text) {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

function gitMessage(args, status, stderr, err) {
  if (err) return err.code === "ENOENT" ? "git not found" : err.message;
  return `git ${args[0]} failed (exit ${status})${stderr ? `: ${lastMeaningfulLine(stderr)}` : ""}`;
}

// → { ok, status, stdout, stderr, message }
export function gitSync(args, { cwd, input, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const r = spawnSync("git", args, {
    cwd, env: gitEnv(), input, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, timeout: timeoutMs,
  });
  const status = typeof r.status === "number" ? r.status : null;
  return {
    ok: status === 0 && !r.error, status, stdout: r.stdout ?? "", stderr: r.stderr ?? "",
    message: gitMessage(args, status, r.stderr, r.error),
  };
}

export function gitAsync(args, { cwd, input, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    let out = "";
    let err = "";
    let done = false;
    const finish = (status, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: status === 0 && !error, status, stdout: out, stderr: err, message: gitMessage(args, status, err, error) });
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish(null, new Error(`git ${args[0]} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    try {
      child = spawn("git", args, { cwd, env: gitEnv(), stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
    } catch (e) {
      finish(null, e);
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { if (out.length < GIT_MAX_BUFFER) out += c; });
    child.stderr.on("data", (c) => { err = (err + c).slice(-16384); });
    child.on("error", (e) => finish(null, e));
    child.on("close", (code) => finish(code, null));
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

// ─── jj helpers (for `--isolate jj-workspace`) ──────────────────────────
function jjMessage(args, status, stderr, err) {
  if (err) return err.code === "ENOENT" ? "jj not found" : err.message;
  return `jj ${args[0]} failed (exit ${status})${stderr ? `: ${lastMeaningfulLine(stderr)}` : ""}`;
}

export function jjSync(args, { cwd, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  const r = spawnSync("jj", args, {
    cwd, env: gitEnv(), encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, timeout: timeoutMs,
  });
  const status = typeof r.status === "number" ? r.status : null;
  return {
    ok: status === 0 && !r.error, status, stdout: r.stdout ?? "", stderr: r.stderr ?? "",
    message: jjMessage(args, status, r.stderr, r.error),
  };
}

export function jjAsync(args, { cwd, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise) => {
    let child;
    let out = "";
    let err = "";
    let done = false;
    const finish = (status, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise({ ok: status === 0 && !error, status, stdout: out, stderr: err, message: jjMessage(args, status, err, error) });
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish(null, new Error(`jj ${args[0]} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    try {
      child = spawn("jj", args, { cwd, env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      finish(null, e);
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { if (out.length < GIT_MAX_BUFFER) out += c; });
    child.stderr.on("data", (c) => { err = (err + c).slice(-16384); });
    child.on("error", (e) => finish(null, e));
    child.on("close", (code) => finish(code, null));
  });
}

export function isJjRepo(cwd) {
  const r = jjSync(["root"], { cwd, timeoutMs: 30_000 });
  return r.ok && r.stdout.trim().length > 0;
}

export function resolveJjCommitSync(cwd, ref) {
  if (typeof ref !== "string" || ref === "" || ref.startsWith("-")) return null;
  const r = jjSync(["log", "-r", ref, "--no-graph", "-T", 'commit_id ++ "\\n"'], { cwd, timeoutMs: 30_000 });
  const lines = r.stdout.trim().split("\n").filter(Boolean);
  const sha = lines.length === 1 ? lines[0].trim() : "";
  return r.ok && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

export function jjWorkspaceNameFor(jobId, runId) {
  return `tick-${jobId}-${runId}`;
}

export function listTickJjBookmarks(cwd, jobId) {
  const prefix = `tick/${jobId}/`;
  const r = jjSync(["bookmark", "list", "--no-pager", "-T", 'name ++ "\\n"'], { cwd, timeoutMs: 30_000 });
  if (!r.ok) return [];
  return [...new Set(r.stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith(prefix)))];
}

// ─── checks (add, doctor, show) ─────────────────────────────────────────
export function isGitWorkTree(cwd) {
  const r = gitSync(["rev-parse", "--is-inside-work-tree"], { cwd, timeoutMs: 30_000 });
  return r.ok && r.stdout.trim() === "true";
}

// The commit sha `ref` resolves to in `cwd`, or null.
export function resolveCommitSync(cwd, ref) {
  if (typeof ref !== "string" || ref === "" || ref.startsWith("-")) return null;
  const r = gitSync(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, timeoutMs: 30_000 });
  const sha = r.stdout.trim();
  return r.ok && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

export function branchNameFor(jobId, runId) {
  return `tick/${jobId}/${runId}`;
}

// True when `tick/<jobId>/<runId>` is a legal ref name (ids such as `a..b` or
// `x.lock` are legal job ids but not legal branch components).
export function branchNameIsValid(jobId) {
  const r = gitSync(["check-ref-format", `refs/heads/${branchNameFor(jobId, "00000000")}`], { timeoutMs: 30_000 });
  return r.ok;
}

// `tick/<jobId>/*` branches present in `cwd`'s repository.
export function listTickBranches(cwd, jobId) {
  const r = gitSync(["for-each-ref", "--format=%(refname:short)", `refs/heads/tick/${jobId}/`], { cwd, timeoutMs: 30_000 });
  return r.ok ? r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
}

// ─── roots ──────────────────────────────────────────────────────────────
export function defaultWorktreeRoot() {
  return join(dataDir(), "worktrees");
}

// job --worktree-dir > config worktree-dir > <dataDir>/worktrees
export function worktreeRoot(job, configRoot) {
  return job.worktreeDir || configRoot || defaultWorktreeRoot();
}

// Every root a job's runs may have used (the config may have changed since).
export function worktreeRootCandidates(job, configRoot) {
  return [...new Set([job.worktreeDir, configRoot, defaultWorktreeRoot()].filter(Boolean))];
}

export function setupTimeoutSeconds(job) {
  return Number.isInteger(job.setupTimeout) && job.setupTimeout > 0 ? job.setupTimeout : SETUP_DEFAULT_TIMEOUT_S;
}

// ─── create / finalize / remove ─────────────────────────────────────────
async function createJjWorkspace(job, { runId, root }) {
  const base = String(job.base ?? "");
  if (base === "" || base.startsWith("-")) return { ok: false, error: `invalid base '${base}'`, baseSha: null };
  const resolved = await jjAsync(["log", "-r", base, "--no-graph", "-T", 'commit_id ++ "\\n"'], { cwd: job.cwd });
  const lines = resolved.stdout.trim().split("\n").filter(Boolean);
  const baseSha = lines.length === 1 ? lines[0].trim() : "";
  if (!resolved.ok || !/^[0-9a-f]{40,64}$/.test(baseSha)) {
    return { ok: false, error: `cannot resolve --base '${base}' in ${job.cwd} (${resolved.message})`, baseSha: null };
  }
  const rootRes = await jjAsync(["root"], { cwd: job.cwd });
  if (!rootRes.ok) return { ok: false, error: `${job.cwd} is not inside a jj repository (${rootRes.message})`, baseSha };
  const repoRoot = realpathSync(rootRes.stdout.trim());
  const relPrefix = relative(repoRoot, realpathSync(job.cwd));

  const dir = join(root, job.id, runId);
  const workspaceName = jjWorkspaceNameFor(job.id, runId);
  if (existsSync(dir)) {
    return { ok: false, error: `jj workspace directory already exists: ${dir}`, baseSha };
  }
  try {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  } catch (err) {
    return { ok: false, error: `cannot create worktree root ${dirname(dir)}: ${err.message}`.slice(0, 300), baseSha };
  }
  const add = await jjAsync(["workspace", "add", dir, "--name", workspaceName, "-r", baseSha], { cwd: job.cwd });
  if (!add.ok) {
    // Only remove partial directory if this attempt created it; never forget an existing workspace.
    if (existsSync(dir)) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    return { ok: false, error: `jj workspace add failed: ${lastMeaningfulLine(add.stderr) || add.message}`.slice(0, 300), baseSha };
  }
  const cwd = relPrefix ? join(dir, relPrefix) : dir;
  if (!existsSync(cwd)) {
    await removeWorktree(job.cwd, dir, { isolate: ISOLATE_JJ_WORKSPACE, workspaceName });
    return { ok: false, error: `${job.cwd} does not exist at ${base} (${baseSha.slice(0, 12)})`, baseSha };
  }
  return { ok: true, dir, cwd, baseSha, workspaceName };
}

// → { ok: true, dir, cwd, baseSha } | { ok: false, error, baseSha }
// `dir` is the worktree root; `cwd` is where the agent runs: the same
// subdirectory of it as the job's cwd has within the repository.
export async function createWorktree(job, { runId, root }) {
  if (job.isolate === ISOLATE_JJ_WORKSPACE) {
    return createJjWorkspace(job, { runId, root });
  }
  const base = String(job.base ?? "");
  if (base === "" || base.startsWith("-")) return { ok: false, error: `invalid base '${base}'`, baseSha: null };
  const sha = await gitAsync(["rev-parse", "--verify", "--quiet", `${base}^{commit}`], { cwd: job.cwd });
  const baseSha = sha.stdout.trim();
  if (!sha.ok || !/^[0-9a-f]{40,64}$/.test(baseSha)) {
    const why = sha.status === 1 || sha.status === 128 ? "" : ` (${sha.message})`;
    return { ok: false, error: `cannot resolve --base '${base}' in ${job.cwd}${why}`, baseSha: null };
  }
  const prefix = await gitAsync(["rev-parse", "--show-prefix"], { cwd: job.cwd });
  if (!prefix.ok) return { ok: false, error: `${job.cwd} is not inside a git work tree (${prefix.message})`, baseSha };

  const dir = join(root, job.id, runId);
  try {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  } catch (err) {
    return { ok: false, error: `cannot create worktree root ${dirname(dir)}: ${err.message}`.slice(0, 300), baseSha };
  }
  const add = await gitAsync([...NO_HOOKS, "worktree", "add", "--detach", dir, baseSha], { cwd: job.cwd });
  if (!add.ok) {
    await removeWorktree(job.cwd, dir);
    return { ok: false, error: `git worktree add failed: ${lastMeaningfulLine(add.stderr) || add.message}`.slice(0, 300), baseSha };
  }
  const cwd = join(dir, prefix.stdout.trim());
  if (!existsSync(cwd)) {
    await removeWorktree(job.cwd, dir);
    return { ok: false, error: `${job.cwd} does not exist at ${base} (${baseSha.slice(0, 12)})`, baseSha };
  }
  return { ok: true, dir, cwd, baseSha };
}

// Untracked, non-ignored files that exist right now: what the setup step
// produced (node_modules, a copied .env). They are kept out of the run's
// commit. Files, not collapsed directories: the agent's own new files inside a
// directory setup created are its work.
export async function snapshotUntracked(dir, isolate = ISOLATE_WORKTREE) {
  if (isolate === ISOLATE_JJ_WORKSPACE) {
    const r = await jjAsync(["diff", "-r", "@", "--name-only"], { cwd: dir });
    return r.ok ? r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  }
  const r = await gitAsync(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: dir });
  return r.ok ? r.stdout.split("\0").filter(Boolean) : [];
}

function parseShortstat(text) {
  const num = (re) => Number(re.exec(text)?.[1] ?? 0);
  return {
    filesChanged: num(/(\d+) files? changed/),
    insertions: num(/(\d+) insertions?\(\+\)/),
    deletions: num(/(\d+) deletions?\(-\)/),
  };
}

async function finalizeJjWorkspace(job, { dir, baseSha, runId, reason, excludes = [] }) {
  const result = { branch: null, diffstat: null, error: null, keep: false };
  const fail = (what, r) => {
    result.error = `${what}: ${lastMeaningfulLine(r.stderr) || r.message}`.slice(0, 300);
    result.keep = result.branch === null;
  };
  try {
    // Snapshot working copy first so all workspace edits are materialized in @.
    const status = await jjAsync(["status"], { cwd: dir });
    if (!status.ok) return (fail("jj status failed", status), result);

    // Exclude setup-created files (e.g. copied .env secrets) from EVERY commit in
    // (baseSha::@) ~ baseSha (not only @), so secrets cannot survive in saved ancestor commits.
    if (excludes.length > 0) {
      const filesets = excludes.map((p) => `root-file:${p}`);
      const revsRes = await jjAsync(
        ["log", "-r", `(${baseSha}::@) ~ ${baseSha}`, "--reversed", "--no-graph", "-T", 'change_id ++ "\\n"'],
        { cwd: dir },
      );
      if (!revsRes.ok) return (fail("jj log excludes range failed", revsRes), result);
      const changeIds = revsRes.stdout.trim().split("\n").filter(Boolean);
      for (const changeId of changeIds) {
        const restored = await jjAsync(
          ["restore", "--from", baseSha, "--to", changeId, "--", ...filesets],
          { cwd: dir },
        );
        if (!restored.ok) return (fail("jj restore setup excludes failed", restored), result);
      }
    }

    const isEmptyAt = await jjAsync(["log", "-r", "@ & empty()", "--no-graph", "-T", 'commit_id ++ "\\n"'], { cwd: dir });
    if (!isEmptyAt.ok) return (fail("jj log failed", isEmptyAt), result);
    const atEmpty = isEmptyAt.stdout.trim().length > 0;

    const nonEmptyRes = await jjAsync(
      ["log", "-r", `((${baseSha}::@) ~ ${baseSha}) & ~empty()`, "--no-graph", "-T", 'commit_id ++ "\\n"'],
      { cwd: dir },
    );
    if (!nonEmptyRes.ok) return (fail("jj log non-empty range failed", nonEmptyRes), result);
    const nonEmptyCommits = nonEmptyRes.stdout.trim().split("\n").filter(Boolean);

    // No non-empty commits on top of baseSha -> no changes to save.
    if (nonEmptyCommits.length === 0) {
      return result;
    }

    const targetRev = atEmpty ? nonEmptyCommits[0] : "@";
    if (!atEmpty) {
      const desc = await jjAsync(["log", "-r", "@", "--no-graph", "-T", "description"], { cwd: dir });
      if (desc.ok && desc.stdout.trim() === "") {
        const setDesc = await jjAsync(["describe", "-m", `pi-tick: ${job.id} run ${runId} (${reason})`], { cwd: dir });
        if (!setDesc.ok) return (fail("jj describe failed", setDesc), result);
      }
    }

    const name = branchNameFor(job.id, runId);
    const bm = await jjAsync(["bookmark", "create", name, "-r", targetRev], { cwd: dir });
    if (!bm.ok) return (fail(`cannot create jj bookmark ${name}`, bm), result);
    result.branch = name;

    const stat = await jjAsync(["diff", "--from", baseSha, "--to", targetRev, "--stat"], { cwd: dir });
    if (stat.ok) result.diffstat = parseShortstat(stat.stdout);
    else fail("jj diff --stat failed", stat);
  } catch (err) {
    result.error = `finalize failed: ${err && err.message ? err.message : err}`.slice(0, 300);
    result.keep = result.branch === null;
  }
  return result;
}

// Commits what the run left in the worktree and names it a branch.
// → { branch, diffstat, error, keep }. Never throws. `keep` means the work
// could not be saved to a branch, so the worktree must not be removed.
export async function finalizeWorktree(job, { dir, baseSha, runId, reason, excludes = [] }) {
  if (job.isolate === ISOLATE_JJ_WORKSPACE) {
    return finalizeJjWorkspace(job, { dir, baseSha, runId, reason, excludes });
  }
  const result = { branch: null, diffstat: null, error: null, keep: false };
  const fail = (what, r) => {
    result.error = `${what}: ${lastMeaningfulLine(r.stderr) || r.message}`.slice(0, 300);
    result.keep = result.branch === null;
  };
  try {
    // Runs a git index command; retries once after clearing a stale index.lock.
    const indexGit = async (args, input) => {
      let r = await gitAsync([...NO_HOOKS, ...args], { cwd: dir, input });
      if (!r.ok && /index\.lock/.test(r.stderr)) {
        // The agent was killed mid-git: its lock is stale (its process group is gone).
        const gd = await gitAsync(["rev-parse", "--absolute-git-dir"], { cwd: dir });
        if (gd.ok) {
          try { rmSync(join(gd.stdout.trim(), "index.lock"), { force: true }); } catch { /* best effort */ }
          r = await gitAsync([...NO_HOOKS, ...args], { cwd: dir, input });
        }
      }
      return r;
    };
    const add = await indexGit(["add", "-A"]);
    if (!add.ok) return (fail("git add failed", add), result);
    if (excludes.length > 0) {
      // Unstage setup-created files (also when the agent staged them itself).
      // They are untracked at the base, so dropping their index entries leaves
      // them untracked. update-index reads paths one by one: a long list (a
      // non-ignored node_modules) costs no pathspec matching.
      const un = await indexGit(["update-index", "--force-remove", "-z", "--stdin"], excludes.join("\0") + "\0");
      if (!un.ok) return (fail("git update-index failed", un), result);
    }

    const staged = await gitAsync(["diff", "--cached", "--quiet"], { cwd: dir });
    if (staged.status !== 0 && staged.status !== 1) return (fail("git diff --cached failed", staged), result);
    if (staged.status === 1) {
      const commit = await gitAsync([
        ...NO_HOOKS, "-c", "user.name=pi-tick", "-c", "user.email=pi-tick@localhost", "-c", "commit.gpgsign=false",
        "commit", "--no-verify", "-q", "-m", `pi-tick: ${job.id} run ${runId} (${reason})`,
      ], { cwd: dir });
      if (!commit.ok) return (fail("git commit failed", commit), result);
    }

    const head = await gitAsync(["rev-parse", "HEAD"], { cwd: dir });
    if (!head.ok) return (fail("git rev-parse HEAD failed", head), result);
    if (head.stdout.trim() === baseSha) return result; // no changes, no new commits: no branch

    const name = branchNameFor(job.id, runId);
    const br = await gitAsync(["branch", name, head.stdout.trim()], { cwd: dir });
    if (!br.ok) return (fail(`cannot create branch ${name}`, br), result);
    result.branch = name;

    const stat = await gitAsync(["diff", "--shortstat", `${baseSha}..${name}`], { cwd: dir });
    if (stat.ok) result.diffstat = parseShortstat(stat.stdout);
    else fail("git diff --shortstat failed", stat);
  } catch (err) {
    result.error = `finalize failed: ${err && err.message ? err.message : err}`.slice(0, 300);
    result.keep = result.branch === null;
  }
  return result;
}

// The repository's `<common-dir>/worktrees/<id>` admin directory a worktree's
// `.git` file points at, or null. Read before the worktree directory is gone.
// The agent can rewrite `.git`, so the admin dir must point back at this
// worktree (its `gitdir` file, written by git) before it is ever deleted.
function adminDirOf(dir) {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(dir, ".git"), "utf8"));
    const admin = m ? resolve(dir, m[1].trim()) : null;
    if (!admin || basename(dirname(admin)) !== "worktrees") return null;
    const back = resolve(admin, readFileSync(join(admin, "gitdir"), "utf8").trim());
    return realpathSync(back) === realpathSync(join(dir, ".git")) ? admin : null;
  } catch {
    return null;
  }
}

// Drops the registration of a worktree whose directory was just removed. Only
// its own admin dir goes: `git worktree prune` is repo-wide and would also
// unregister the user's linked worktrees that are merely unmounted right now.
function forgetWorktree(admin) {
  if (!admin) return;
  try { rmSync(admin, { recursive: true, force: true }); } catch { /* best effort */ }
}

// Removes a worktree (or jj workspace) and its registration. Never throws.
export async function removeWorktree(repoCwd, dir, { isolate = ISOLATE_WORKTREE, workspaceName = null } = {}) {
  const isJj = isolate === ISOLATE_JJ_WORKSPACE || existsSync(join(dir, ".jj"));
  if (isJj) {
    const wsName = workspaceName || jjWorkspaceNameFor(basename(dirname(dir)), basename(dir));
    const forgot = await jjAsync(["workspace", "forget", wsName], { cwd: repoCwd });
    const unregistered = forgot.ok || /No such workspace/i.test(forgot.stderr);
    if (!unregistered) return false;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    try { rmdirSync(dirname(dir)); } catch { /* not empty or gone */ }
    return !existsSync(dir);
  }
  const admin = adminDirOf(dir);
  const r = await gitAsync(["worktree", "remove", "--force", dir], { cwd: repoCwd });
  if (!r.ok || existsSync(dir)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  forgetWorktree(admin);
  try { rmdirSync(dirname(dir)); } catch { /* not empty or gone */ }
  return !existsSync(dir);
}

// A worktree kept because its work could not be saved to a branch holds the
// only copy of that work, so the retention sweep must not mistake it for a
// crash leftover. The marker is a sibling file: inside the worktree it would
// show up in the run's own `git add -A`.
const keptMarker = (dir) => `${dir}.kept`;

export function markWorktreeKept(dir) {
  try { writeFileSync(keptMarker(dir), "work not saved to a branch\n"); } catch { /* best effort */ }
}

// ─── leftovers (crashed runs) ───────────────────────────────────────────
// Only `<root>/<jobId>/<8 hex>` directories that hold a git worktree link are
// touched: a configured root may be an ordinary directory holding other
// things, even one named like the job.
function isWorktreeLeftover(path) {
  try {
    if (!statSync(path).isDirectory()) return false;
    const jj = join(path, ".jj");
    if (existsSync(jj)) return lstatSync(jj).isDirectory();
    const git = join(path, ".git");
    if (existsSync(git)) return lstatSync(git).isFile();
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

// `olderThanMs: null` removes every leftover (delete); a number only those
// not touched for that long (retention). Returns how many directories were removed.
// `skipRunId` is a run that is live right now: its worktree is not a leftover.
export function cleanupWorktreeLeftovers(job, roots, { olderThanMs = null, now = Date.now(), stderr, skipRunId = null } = {}) {
  let removed = 0;
  for (const root of roots) {
    const jobDir = join(root, job.id);
    let entries;
    try { entries = readdirSync(jobDir); } catch { continue; }
    for (const name of entries) {
      if (!RUN_ID_DIR_RE.test(name) || name === skipRunId) continue;
      const p = join(jobDir, name);
      if (!isWorktreeLeftover(p)) continue;
      // `delete` (olderThanMs null) still removes kept worktrees: the job is gone.
      if (olderThanMs !== null && existsSync(keptMarker(p))) continue;
      try {
        if (olderThanMs !== null && statSync(p).mtimeMs > now - olderThanMs) continue;
        const isJj = job.isolate === ISOLATE_JJ_WORKSPACE || existsSync(join(p, ".jj"));
        if (isJj && job.cwd && existsSync(job.cwd)) {
          jjSync(["workspace", "forget", jjWorkspaceNameFor(job.id, name)], { cwd: job.cwd, timeoutMs: 30_000 });
        }
        const admin = isJj ? null : adminDirOf(p);
        rmSync(p, { recursive: true, force: true });
        forgetWorktree(admin);
        rmSync(keptMarker(p), { force: true });
        removed++;
      } catch (err) {
        stderr?.write(`pi-tick: worktree cleanup: ${err.message}\n`);
      }
    }
    try { rmdirSync(jobDir); } catch { /* not empty: not ours alone */ }
  }
  return removed;
}
