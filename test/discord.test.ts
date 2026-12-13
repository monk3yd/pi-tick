// test/discord.test.ts — the zero-dependency Discord integration.
//
// Everything here runs offline: the REST client takes an injectable fetchFn,
// the Gateway message handler takes an injectable api/runPi, and the systemd
// module only renders text. Nothing touches the network, a real user manager,
// or the developer's ~/.pi data dir.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	writeFileSync,
	readFileSync,
	mkdirSync,
	existsSync,
	statSync,
	utimesSync,
} from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";

import { withTempDir } from "./_helpers.ts";
import {
	chunkMessage,
	loadThreads,
	loadDaily,
	pruneDaily,
	upsertDailyEntry,
	resolveChannelId,
	DISCORD_THREADS_MAX,
	DISCORD_DAILY_KEEP_DAYS,
	DISCORD_CONFIG_TEMPLATE,
	discordConfigPath,
} from "../extensions/tick/bin/discord/config.mjs";
import {
	inferSeverity,
	severityColor,
	SEVERITY_COLORS,
	extractSummary,
	extractAssistantSummary,
	discoverArtifact,
	discoverReportFiles,
	buildReportLinks,
	threadName,
	buildEmbed,
	buildDailyEmbed,
	dailyLine,
} from "../extensions/tick/bin/discord/format.mjs";
import { createDiscordApi } from "../extensions/tick/bin/discord/api.mjs";
import { notifyRun } from "../extensions/tick/bin/discord/notify.mjs";
import {
	handleMessageCreate,
	buildFollowupPrompt,
	READ_ONLY_GUARDRAIL,
	DISCORD_INTENTS,
} from "../extensions/tick/bin/discord/bot.mjs";
import {
	renderDiscordService,
	discordServicePath,
} from "../extensions/tick/bin/discord/systemd.mjs";
import { cmdDiscord } from "../extensions/tick/bin/commands/discord.mjs";
import { installBundle } from "../extensions/tick/install-bundle.mjs";

const quiet = {
	write() {
		return true;
	},
};
const capture = () => {
	const out: string[] = [];
	return {
		stream: {
			write(s: string) {
				out.push(s);
				return true;
			},
		} as any,
		text: () => out.join(""),
	};
};

// ─── config / chunking ──────────────────────────────────────────────────

test("chunkMessage leaves short text alone and splits long text under the limit", () => {
	assert.deepEqual(chunkMessage("hello"), ["hello"]);
	assert.deepEqual(chunkMessage(""), [""]);
	const long = "a".repeat(5000);
	const chunks = chunkMessage(long);
	assert.ok(chunks.length >= 3);
	assert.equal(chunks.join(""), long);
	for (const c of chunks)
		assert.ok(c.length <= 1950, `chunk is ${c.length} chars`);
	assert.deepEqual(chunkMessage("x", 10), ["x"]);
});

test("chunkMessage splits on newlines and keeps fenced blocks self-contained", () => {
	const body = [
		"intro",
		"```js",
		...Array.from({ length: 400 }, (_, i) => `line ${i}`),
		"```",
		"outro",
	].join("\n");
	const chunks = chunkMessage(body);
	assert.ok(chunks.length > 1);
	for (const c of chunks) {
		assert.ok(c.length <= 1950);
		const fences = (c.match(/^```/gm) || []).length;
		assert.equal(
			fences % 2,
			0,
			`unbalanced fence in chunk:\n${c.slice(0, 40)}`,
		);
	}
	assert.match(chunks[0], /^intro\n```js/);
	assert.match(chunks[chunks.length - 1], /outro$/);
});

test("resolveChannelId prefers the per-job channel and falls back to the default", () => {
	const config = { defaultChannelId: "222", jobChannels: { nightly: "111" } };
	assert.equal(resolveChannelId(config, "nightly"), "111");
	assert.equal(resolveChannelId(config, "other"), "222");
	assert.equal(resolveChannelId({ jobChannels: {} }, "x"), null);
	assert.equal(resolveChannelId({ defaultChannelId: "  " }, "x"), null);
});

// ─── summary / severity / artifacts ─────────────────────────────────────

test("extractAssistantSummary returns the last assistant text from a pi JSONL transcript", async () => {
	await withTempDir(async (dir) => {
		const path = join(dir, "run.jsonl");
		writeFileSync(
			path,
			[
				JSON.stringify({
					type: "message_end",
					message: {
						role: "user",
						content: [{ type: "text", text: "prompt" }],
					},
				}),
				JSON.stringify({
					type: "message_end",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "hmm" },
							{ type: "text", text: "first answer" },
						],
					},
				}),
				JSON.stringify({
					type: "message_end",
					message: {
						role: "tool",
						content: [{ type: "text", text: "tool out" }],
					},
				}),
				JSON.stringify({
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "final answer" }],
					},
				}),
			].join("\n") + "\n",
		);
		assert.equal(extractAssistantSummary(path), "final answer");
		assert.equal(
			extractSummary({ transcriptPath: path, finalTextPreview: "preview" }),
			"final answer",
		);
		assert.equal(extractSummary({ finalTextPreview: "preview" }), "preview");
		assert.equal(extractAssistantSummary(join(dir, "missing.jsonl")), "");
	});
});

test("extractAssistantSummary falls back to streamed text when the turn never closed", async () => {
	await withTempDir(async (dir) => {
		const path = join(dir, "cut.jsonl");
		writeFileSync(
			path,
			[
				JSON.stringify({
					type: "message_start",
					message: { role: "assistant", content: [] },
				}),
				JSON.stringify({
					type: "content_block_delta",
					delta: { text: "half an " },
				}),
				JSON.stringify({
					type: "content_block_delta",
					delta: { text: "answer" },
				}),
			].join("\n") + "\n",
		);
		assert.equal(extractAssistantSummary(path), "half an answer");
	});
});

test("inferSeverity uses exit code, reason and summary markers", () => {
	assert.equal(
		inferSeverity({ exitCode: 0, reason: "exit_code" }, "all good"),
		"ok",
	);
	assert.equal(
		inferSeverity({ exitCode: 1, reason: "exit_code" }, "boom"),
		"error",
	);
	assert.equal(inferSeverity({ exitCode: 0, reason: "timeout" }, ""), "error");
	assert.equal(
		inferSeverity({ exitCode: 0, reason: "exit_code" }, "CRITICAL: disk full"),
		"error",
	);
	assert.equal(
		inferSeverity(
			{ exitCode: 0, reason: "exit_code" },
			"STOP-THE-LINE: deploy failed",
		),
		"error",
	);
	assert.equal(
		inferSeverity({ exitCode: 0, reason: "exit_code" }, "ERROR while fetching"),
		"error",
	);
	assert.equal(
		inferSeverity({ exitCode: 0, reason: "exit_code" }, "WARN: slow response"),
		"warn",
	);
	assert.equal(
		inferSeverity({ exitCode: 0, reason: "exit_code" }, "3 findings"),
		"warn",
	);
	assert.equal(
		inferSeverity({ exitCode: 0, reason: "exit_code" }, "0 findings"),
		"ok",
	);
	assert.equal(severityColor("error"), SEVERITY_COLORS.error);
	assert.equal(severityColor("warn"), SEVERITY_COLORS.warn);
	assert.equal(severityColor("ok"), SEVERITY_COLORS.ok);
});

test("buildEmbed caps the description and thread names at Discord limits", () => {
	const record = {
		jobId: "job1",
		runId: "r1",
		exitCode: 0,
		reason: "exit_code",
		startedAt: "2026-01-01T10:00:00.000Z",
		finishedAt: "2026-01-01T10:01:05.000Z",
		sessionPath: "/tmp/s.jsonl",
	};
	const embed = buildEmbed(record, {
		job: { schedule: { kind: "daily", value: { time: "09:00" } } },
		summary: "x".repeat(9000),
	});
	assert.equal(embed.color, SEVERITY_COLORS.ok);
	assert.ok(embed.description.length <= 3800);
	assert.equal(embed.fields.length, 5);
	assert.equal(embed.fields[0].name, "Status");
	assert.match(embed.fields[1].value, /1m 5s/);
	assert.match(embed.fields[4].value, /persisted/);
	assert.ok(threadName(record).length <= 100);
});

test("discoverArtifact finds <cwd>/<root>/<jobId>/*<runId>.html and skips oversized files", async () => {
	await withTempDir(async (dir) => {
		const jobDir = join(dir, "raw", "crons", "watchlist");
		mkdirSync(jobDir, { recursive: true });
		const html = join(jobDir, "dashboard-run9.html");
		writeFileSync(html, "<html>hi</html>");
		writeFileSync(join(jobDir, "dashboard-other.html"), "<html>nope</html>");
		const found = discoverArtifact({
			cwd: dir,
			jobId: "watchlist",
			runId: "run9",
			roots: ["raw/crons"],
		});
		assert.equal(found?.path, html);
		assert.equal(found?.name, "dashboard-run9.html");

		// An explicit tiny maxBytes skips it; the default (8 MiB) would not.
		assert.equal(
			discoverArtifact({
				cwd: dir,
				jobId: "watchlist",
				runId: "run9",
				roots: ["raw/crons"],
				maxBytes: 4,
			}),
			null,
		);
		// A missing root/job id is not an error.
		assert.equal(
			discoverArtifact({
				cwd: dir,
				jobId: "other",
				runId: "run9",
				roots: ["raw/crons"],
			}),
			null,
		);
		assert.equal(discoverArtifact({ cwd: dir, runId: "run9" }), null);
	});
});

test("discoverReportFiles finds the run's .md and .html and skips README/LOG", async () => {
	await withTempDir(async (dir) => {
		const jobDir = join(dir, "raw", "crons", "watchlist");
		mkdirSync(jobDir, { recursive: true });
		writeFileSync(join(jobDir, "2026-01-01T10-00-run9.md"), "# report");
		writeFileSync(
			join(jobDir, "2026-01-01T10-00-run9.html"),
			"<html>dash</html>",
		);
		writeFileSync(join(jobDir, "README.md"), "readme");
		writeFileSync(join(jobDir, "LOG.md"), "log");
		writeFileSync(join(jobDir, "other-run8.md"), "old");

		const found = discoverReportFiles({
			cwd: dir,
			jobId: "watchlist",
			runId: "run9",
			artifactRoots: ["raw/crons"],
		});
		assert.equal(found.mdName, "2026-01-01T10-00-run9.md");
		assert.equal(found.htmlName, "2026-01-01T10-00-run9.html");
		assert.equal(found.mdPath, join(jobDir, "2026-01-01T10-00-run9.md"));
		assert.equal(found.htmlPath, join(jobDir, "2026-01-01T10-00-run9.html"));

		// Missing run/job/root all yield nulls instead of throwing.
		const empty = {
			mdPath: null,
			mdName: null,
			htmlPath: null,
			htmlName: null,
		};
		assert.deepEqual(
			discoverReportFiles({
				cwd: dir,
				jobId: "watchlist",
				runId: "nope",
				artifactRoots: ["raw/crons"],
			}),
			empty,
		);
		assert.deepEqual(
			discoverReportFiles({
				cwd: dir,
				jobId: "other",
				runId: "run9",
				artifactRoots: ["raw/crons"],
			}),
			empty,
		);
		assert.deepEqual(discoverReportFiles({ cwd: dir, runId: "run9" }), empty);
	});
});

test("discoverReportFiles: exact runId match wins over a newer file", async () => {
	await withTempDir(async (dir) => {
		const jobDir = join(dir, "raw", "crons", "watchlist");
		mkdirSync(jobDir, { recursive: true });
		writeFileSync(
			join(jobDir, "2026-12-12T0945-run9.html"),
			"<html>mine</html>",
		);
		// A newer collector-hash report exists, but the exact runId must win.
		writeFileSync(
			join(jobDir, "2026-12-12T1000-0baf517055a8.html"),
			"<html>newer</html>",
		);
		const now = Date.now();
		utimesSync(
			join(jobDir, "2026-12-12T0945-run9.html"),
			now - 60_000,
			now - 60_000,
		);
		utimesSync(join(jobDir, "2026-12-12T1000-0baf517055a8.html"), now, now);

		const found = discoverReportFiles({
			cwd: dir,
			jobId: "watchlist",
			runId: "run9",
			startedAt: new Date(now - 120_000).toISOString(),
			finishedAt: new Date(now - 30_000).toISOString(),
			artifactRoots: ["raw/crons"],
		});
		assert.equal(found.htmlName, "2026-12-12T0945-run9.html");
		assert.equal(found.htmlPath, join(jobDir, "2026-12-12T0945-run9.html"));
	});
});

test("discoverReportFiles: collector-hash filename found via mtime window", async () => {
	await withTempDir(async (dir) => {
		const jobDir = join(dir, "raw", "crons", "tech-watchlist");
		mkdirSync(jobDir, { recursive: true });
		const startedAt = "2026-12-12T08:45:00.248Z";
		const finishedAt = "2026-12-12T08:46:47.480Z";
		const html = join(jobDir, "2026-12-12T0945-0baf517055a8.html");
		const md = join(jobDir, "2026-12-12T0945-0baf517055a8.md");
		writeFileSync(html, "<html>dash</html>");
		writeFileSync(md, "# report");
		// Written inside [startedAt, finishedAt], one second before the finish.
		const at = new Date("2026-12-12T08:46:46.000Z");
		utimesSync(html, at, at);
		utimesSync(md, at, at);

		const found = discoverReportFiles({
			cwd: dir,
			jobId: "tech-watchlist",
			runId: "7d967f20", // pi-tick's own run id does not appear in the name
			startedAt,
			finishedAt,
			artifactRoots: ["raw/crons"],
		});
		assert.equal(found.htmlName, "2026-12-12T0945-0baf517055a8.html");
		assert.equal(found.htmlPath, html);
		assert.equal(found.mdName, "2026-12-12T0945-0baf517055a8.md");
		assert.equal(found.mdPath, md);
	});
});

test("discoverReportFiles: stale file before startedAt is not picked", async () => {
	await withTempDir(async (dir) => {
		const jobDir = join(dir, "raw", "crons", "tech-watchlist");
		mkdirSync(jobDir, { recursive: true });
		const stale = join(jobDir, "2026-12-11T0945-1adbb0fc0031.html");
		writeFileSync(stale, "<html>yesterday</html>");
		// Well before this run's startedAt (minus the 5s slack).
		const old = new Date("2026-12-11T08:45:00.000Z");
		utimesSync(stale, old, old);

		const found = discoverReportFiles({
			cwd: dir,
			jobId: "tech-watchlist",
			runId: "7d967f20",
			startedAt: "2026-12-12T08:45:00.248Z",
			finishedAt: "2026-12-12T08:46:47.480Z",
			artifactRoots: ["raw/crons"],
		});
		assert.equal(found.htmlPath, null);
		assert.equal(found.htmlName, null);
		assert.equal(found.mdPath, null);
	});
});

test("discoverReportFiles: README/LOG touched during the run are never picked", async () => {
	await withTempDir(async (dir) => {
		const jobDir = join(dir, "raw", "crons", "tech-watchlist");
		mkdirSync(jobDir, { recursive: true });
		const startedAt = "2026-12-12T08:45:00.248Z";
		const finishedAt = "2026-12-12T08:46:47.480Z";
		const at = new Date("2026-12-12T08:46:00.000Z");
		for (const name of ["README.html", "LOG.html", "README.md", "LOG.md"]) {
			const p = join(jobDir, name);
			writeFileSync(p, "not the report");
			utimesSync(p, at, at);
		}

		// Only README/LOG in the window: nothing is picked.
		const empty = discoverReportFiles({
			cwd: dir,
			jobId: "tech-watchlist",
			runId: "7d967f20",
			startedAt,
			finishedAt,
			artifactRoots: ["raw/crons"],
		});
		assert.deepEqual(empty, {
			mdPath: null,
			mdName: null,
			htmlPath: null,
			htmlName: null,
		});

		// A real report in the window is picked, never README/LOG (even if newer).
		const report = join(jobDir, "2026-12-12T0945-0baf517055a8.html");
		writeFileSync(report, "<html>real</html>");
		utimesSync(
			report,
			new Date("2026-12-12T08:46:10.000Z"),
			new Date("2026-12-12T08:46:10.000Z"),
		);
		const later = new Date("2026-12-12T08:46:40.000Z");
		utimesSync(join(jobDir, "README.html"), later, later);
		utimesSync(join(jobDir, "LOG.html"), later, later);

		const found = discoverReportFiles({
			cwd: dir,
			jobId: "tech-watchlist",
			runId: "7d967f20",
			startedAt,
			finishedAt,
			artifactRoots: ["raw/crons"],
		});
		assert.equal(found.htmlName, "2026-12-12T0945-0baf517055a8.html");
	});
});

test("buildReportLinks builds encoded report URLs and strips a trailing slash", () => {
	const links = buildReportLinks("https://reports.example.com/", "aws watchlist", {
		mdName: "report run1.md",
		htmlName: "dash-run1.html",
	});
	assert.equal(
		links.mdUrl,
		"https://reports.example.com/aws%20watchlist/report%20run1.md",
	);
	assert.equal(
		links.htmlUrl,
		"https://reports.example.com/aws%20watchlist/dash-run1.html",
	);

	assert.deepEqual(buildReportLinks("", "job", { mdName: "a.md" }), {
		mdUrl: null,
		htmlUrl: null,
	});
	assert.deepEqual(buildReportLinks("https://x", "job", {}), {
		mdUrl: null,
		htmlUrl: null,
	});
	assert.deepEqual(buildReportLinks("https://x", null, { mdName: "a.md" }), {
		mdUrl: null,
		htmlUrl: null,
	});
});

// ─── notifyRun (mocked REST) ────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function mockDiscord() {
	const calls: { url: string; init: any }[] = [];
	const fetchFn = async (url: string, init: any) => {
		calls.push({ url, init });
		if (url.endsWith("/threads")) return jsonResponse({ id: "thread1" });
		if (/\/channels\/thread1\/messages$/.test(url))
			return jsonResponse({ id: "welcome1" });
		return jsonResponse({ id: "msg1" });
	};
	return { calls, fetchFn };
}

const REQ = {
	url: "https://discord.com/api/v10/channels/111/messages",
};

test("notifyRun (no artifact) posts JSON, creates a thread, persists state and welcomes", async () => {
	await withTempDir(async (dir) => {
		const transcript = join(dir, "run.jsonl");
		writeFileSync(
			transcript,
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "All good — nothing to report." }],
				},
			}) + "\n",
		);
		const sessionPath = join(dir, "session.jsonl");
		writeFileSync(sessionPath, "{}\n");
		const { calls, fetchFn } = mockDiscord();
		const stdout = capture();

		const record = {
			jobId: "job1",
			runId: "run1",
			exitCode: 0,
			reason: "exit_code",
			startedAt: "2026-01-01T10:00:00.000Z",
			finishedAt: "2026-01-01T10:00:09.000Z",
			transcriptPath: transcript,
			sessionPath,
			model: "gpt-test",
			cwd: dir,
		};
		const code = await notifyRun(record, {
			dataDir: dir,
			config: {
				...DISCORD_CONFIG_TEMPLATE,
				defaultChannelId: "111",
				artifactRoots: ["raw/crons"],
			},
			botToken: "secret-token",
			fetchFn,
			stdout: stdout.stream,
			stderr: quiet,
		});
		assert.equal(code, 0);
		assert.equal(calls.length, 3, calls.map((c) => c.url).join("\n"));

		// 1. channel message: plain JSON, no multipart, token in the header.
		assert.equal(calls[0].url, REQ.url);
		assert.equal(typeof calls[0].init.body, "string");
		const payload = JSON.parse(calls[0].init.body);
		assert.equal(payload.embeds.length, 1);
		assert.equal(payload.embeds[0].color, SEVERITY_COLORS.ok);
		assert.match(payload.embeds[0].description, /nothing to report/);
		assert.equal(calls[0].init.headers.Authorization, "Bot secret-token");
		assert.ok(!JSON.stringify(calls[0].init.body).includes("secret-token"));

		// 2. thread off that message, public + 24h archive.
		assert.match(calls[1].url, /\/channels\/111\/messages\/msg1\/threads$/);
		const threadBody = JSON.parse(calls[1].init.body);
		assert.match(
			threadBody.name,
			/^job1 · \d{4}-\d{2}-\d{2} \d{2}:\d{2} · run1$/,
		);
		assert.equal(threadBody.auto_archive_duration, 1440);

		// 3. welcome line in the thread says follow-ups are enabled.
		assert.match(calls[2].url, /\/channels\/thread1\/messages$/);
		assert.match(JSON.parse(calls[2].init.body).content, /enabled/);

		// Thread state persisted at 0600 with the session the bot will resume.
		const threads = loadThreads({ dataDir: dir });
		assert.deepEqual(Object.keys(threads), ["thread1"]);
		assert.equal(threads.thread1.jobId, "job1");
		assert.equal(threads.thread1.runId, "run1");
		assert.equal(threads.thread1.sessionPath, sessionPath);
		assert.equal(threads.thread1.model, "gpt-test");
		assert.equal(threads.thread1.cwd, dir);
		const mode = statSync(join(dir, "discord-threads.json")).mode & 0o777;
		assert.equal(mode, 0o600);
		assert.match(stdout.text(), /notified job1 run run1/);
	});
});

test("notifyRun reads the job's schedule from jobs.json for the embed", async () => {
	await withTempDir(async (dir) => {
		writeFileSync(
			join(dir, "jobs.json"),
			JSON.stringify({
				version: 1,
				jobs: [
					{
						id: "job1",
						cwd: dir,
						prompt: "p",
						schedule: { kind: "daily", value: { time: "09:00" } },
						thinking: "low",
					},
				],
			}),
		);
		const { calls, fetchFn } = mockDiscord();
		const code = await notifyRun(
			{
				jobId: "job1",
				runId: "run9",
				exitCode: 0,
				reason: "exit_code",
				startedAt: "2026-01-01T10:00:00Z",
				finishedAt: "2026-01-01T10:00:01Z",
			},
			{
				dataDir: dir,
				config: { ...DISCORD_CONFIG_TEMPLATE, defaultChannelId: "111" },
				botToken: "tok",
				fetchFn,
				stdout: quiet,
				stderr: quiet,
			},
		);
		assert.equal(code, 0);
		const embed = JSON.parse(calls[0].init.body).embeds[0];
		const schedule = embed.fields.find((f: any) => f.name === "Schedule");
		assert.equal(schedule.value, "daily @ 09:00");
	});
});

test("notifyRun uploads the .html dashboard as multipart and prunes old threads", async () => {
	await withTempDir(async (dir) => {
		const htmlDir = join(dir, "raw", "crons", "aws-watchlist");
		mkdirSync(htmlDir, { recursive: true });
		writeFileSync(join(htmlDir, "dash-run2.html"), "<html>dashboard</html>");

		// Pre-fill the thread map past the cap; the newest entry must win.
		const threads: Record<string, any> = {};
		for (let i = 0; i < DISCORD_THREADS_MAX; i++) {
			threads[`old${i}`] = {
				jobId: "old",
				runId: `r${i}`,
				sessionPath: null,
				createdAt: new Date(Date.UTC(2020, 0, 1) + i * 1000).toISOString(),
			};
		}
		writeFileSync(join(dir, "discord-threads.json"), JSON.stringify(threads));
		assert.equal(
			Object.keys(loadThreads({ dataDir: dir })).length,
			DISCORD_THREADS_MAX,
		);

		const { calls, fetchFn } = mockDiscord();
		const code = await notifyRun(
			{
				jobId: "aws-watchlist",
				runId: "run2",
				exitCode: 0,
				reason: "exit_code",
				startedAt: "2026-01-01T10:00:00.000Z",
				finishedAt: "2026-01-01T10:00:01.000Z",
				cwd: dir,
			},
			{
				dataDir: dir,
				config: {
					...DISCORD_CONFIG_TEMPLATE,
					defaultChannelId: "111",
					artifactRoots: ["raw/crons"],
				},
				botToken: "tok",
				fetchFn,
				stdout: quiet,
				stderr: quiet,
			},
		);
		assert.equal(code, 0);
		assert.ok(
			calls[0].init.body instanceof FormData,
			"dashboard upload is multipart",
		);
		const form = calls[0].init.body as FormData;
		const payload = JSON.parse(String(form.get("payload_json")));
		assert.equal(payload.embeds.length, 1);
		assert.match(payload.embeds[0].footer.text, /dashboard/);
		const file = form.get("files[0]") as File;
		assert.equal(file.name, "dash-run2.html");
		assert.equal(await file.text(), "<html>dashboard</html>");

		const persisted = loadThreads({ dataDir: dir });
		assert.equal(Object.keys(persisted).length, DISCORD_THREADS_MAX);
		assert.ok(persisted.thread1, "newest thread retained");
		assert.equal(persisted.old0, undefined, "oldest thread pruned");
	});
});

test("buildEmbed links the report, sets embed.url and keeps the description scannable", () => {
	const record = {
		jobId: "job1",
		runId: "r1",
		exitCode: 0,
		reason: "exit_code",
		startedAt: "2026-01-01T10:00:00.000Z",
		finishedAt: "2026-01-01T10:01:05.000Z",
	};
	const links = {
		mdUrl: "https://reports.example.com/job1/report-run1.md",
		htmlUrl: "https://reports.example.com/job1/dash-run1.html",
	};
	const raw = [
		"# Report",
		"```mermaid",
		"graph TD; A-->B",
		"```",
		"| a | b |",
		"|---|---|",
		"| 1 | 2 |",
		"| 3 | 4 |",
		"x".repeat(5000),
	].join("\n");
	const embed = buildEmbed(record, { summary: raw, links });

	assert.equal(embed.url, links.htmlUrl);
	// Both files exist -> the HTML dashboard is the ONLY report link shown.
	assert.match(
		embed.description,
		/\[Abrir reporte\]\(https:\/\/reports\.example\.com\/job1\/dash-run1\.html\)/,
	);
	assert.doesNotMatch(
		embed.description,
		/\.md/,
		"no second .md link next to the dashboard",
	);
	assert.doesNotMatch(embed.description, /report-run1/);
	assert.equal(
		embed.description.match(/https?:\/\//g)?.length,
		1,
		"exactly one URL",
	);
	assert.doesNotMatch(embed.description, /mermaid/);
	assert.doesNotMatch(embed.description, /^\s*\|/m);
	assert.doesNotMatch(embed.description, /xxxxx/);

	// With only an MD report (no HTML renderer / legacy run) the embed falls
	// back to the .md link instead of dropping the report entirely.
	const mdOnly = buildEmbed(record, {
		summary: "short",
		links: { mdUrl: links.mdUrl, htmlUrl: null },
	});
	assert.equal(mdOnly.url, links.mdUrl);
	assert.match(
		mdOnly.description,
		/\[Ver reporte\]\(https:\/\/reports\.example\.com\/job1\/report-run1\.md\)/,
	);
	assert.doesNotMatch(mdOnly.description, /HTML/);
	assert.equal(
		mdOnly.description.match(/https?:\/\//g)?.length,
		1,
		"exactly one URL",
	);

	// No links keeps the old shape (5 fields, no url).
	const plain = buildEmbed(record, { summary: "short" });
	assert.equal(plain.fields.length, 5);
	assert.equal(plain.url, undefined);
});

test("notifyRun with reportBaseUrl posts clickable links and zero .html attachment", async () => {
	await withTempDir(async (dir) => {
		const jobDir = join(dir, "raw", "crons", "aws-watchlist");
		mkdirSync(jobDir, { recursive: true });
		writeFileSync(join(jobDir, "report-run2.md"), "# report\n\nAll good");
		writeFileSync(join(jobDir, "dash-run2.html"), "<html>dashboard</html>");

		const { calls, fetchFn } = mockDiscord();
		const code = await notifyRun(
			{
				jobId: "aws-watchlist",
				runId: "run2",
				exitCode: 0,
				reason: "exit_code",
				startedAt: "2026-01-01T10:00:00.000Z",
				finishedAt: "2026-01-01T10:00:01.000Z",
				cwd: dir,
			},
			{
				dataDir: dir,
				config: {
					...DISCORD_CONFIG_TEMPLATE,
					defaultChannelId: "111",
					reportBaseUrl: "https://reports.example.com/",
					artifactRoots: ["raw/crons"],
				},
				botToken: "tok",
				fetchFn,
				stdout: quiet,
				stderr: quiet,
			},
		);
		assert.equal(code, 0);
		assert.equal(
			typeof calls[0].init.body,
			"string",
			"no multipart upload when reportBaseUrl is set",
		);
		const payload = JSON.parse(calls[0].init.body);
		const embed = payload.embeds[0];
		assert.equal(
			embed.url,
			"https://reports.example.com/aws-watchlist/dash-run2.html",
		);
		assert.match(embed.description, /dash-run2\.html/);
		assert.doesNotMatch(
			embed.description,
			/report-run2\.md/,
			"the .md URL is not shown when the HTML dashboard exists",
		);
	});
});

test("notifyRun with reportBaseUrl falls back to the .md link when no HTML exists", async () => {
	await withTempDir(async (dir) => {
		const jobDir = join(dir, "raw", "crons", "aws-watchlist");
		mkdirSync(jobDir, { recursive: true });
		writeFileSync(join(jobDir, "report-run3.md"), "# report\n\nAll good");

		const { calls, fetchFn } = mockDiscord();
		const code = await notifyRun(
			{
				jobId: "aws-watchlist",
				runId: "run3",
				exitCode: 0,
				reason: "exit_code",
				startedAt: "2026-01-01T10:00:00.000Z",
				finishedAt: "2026-01-01T10:00:01.000Z",
				cwd: dir,
			},
			{
				dataDir: dir,
				config: {
					...DISCORD_CONFIG_TEMPLATE,
					defaultChannelId: "111",
					reportBaseUrl: "https://reports.example.com",
					artifactRoots: ["raw/crons"],
				},
				botToken: "tok",
				fetchFn,
				stdout: quiet,
				stderr: quiet,
			},
		);
		assert.equal(code, 0);
		const payload = JSON.parse(calls[0].init.body);
		const embed = payload.embeds[0];
		assert.equal(
			embed.url,
			"https://reports.example.com/aws-watchlist/report-run3.md",
		);
		assert.match(embed.description, /report-run3\.md/);
		assert.doesNotMatch(embed.description, /Abrir reporte/);
	});
});

test("notifyRun attachHtml: true still uploads the .html dashboard with reportBaseUrl set", async () => {
	await withTempDir(async (dir) => {
		const jobDir = join(dir, "raw", "crons", "aws-watchlist");
		mkdirSync(jobDir, { recursive: true });
		writeFileSync(join(jobDir, "dash-run2.html"), "<html>dashboard</html>");

		const { calls, fetchFn } = mockDiscord();
		const code = await notifyRun(
			{
				jobId: "aws-watchlist",
				runId: "run2",
				exitCode: 0,
				reason: "exit_code",
				startedAt: "2026-01-01T10:00:00.000Z",
				finishedAt: "2026-01-01T10:00:01.000Z",
				cwd: dir,
			},
			{
				dataDir: dir,
				config: {
					...DISCORD_CONFIG_TEMPLATE,
					defaultChannelId: "111",
					reportBaseUrl: "https://reports.example.com",
					attachHtml: true,
					artifactRoots: ["raw/crons"],
				},
				botToken: "tok",
				fetchFn,
				stdout: quiet,
				stderr: quiet,
			},
		);
		assert.equal(code, 0);
		assert.ok(
			calls[0].init.body instanceof FormData,
			"explicit attachHtml: true uploads the dashboard",
		);
		const form = calls[0].init.body as FormData;
		const payload = JSON.parse(String(form.get("payload_json")));
		assert.equal(
			payload.embeds[0].url,
			"https://reports.example.com/aws-watchlist/dash-run2.html",
		);
		const file = form.get("files[0]") as File;
		assert.equal(file.name, "dash-run2.html");
		assert.equal(await file.text(), "<html>dashboard</html>");
	});
});

test("notifyRun runs syncCommand before posting and still posts when it fails", async () => {
	await withTempDir(async (dir) => {
		const marker = join(dir, "synced.txt");
		let markerAtPost: string | null = null;
		const calls: { url: string; init: any }[] = [];
		const fetchFn = async (url: string, init: any) => {
			calls.push({ url, init });
			if (markerAtPost === null && /\/channels\/111\/messages$/.test(url)) {
				markerAtPost = existsSync(marker) ? "present" : "missing";
			}
			if (url.endsWith("/threads")) return jsonResponse({ id: "thread1" });
			if (/\/channels\/thread1\/messages$/.test(url))
				return jsonResponse({ id: "welcome1" });
			return jsonResponse({ id: "msg1" });
		};

		const code = await notifyRun(
			{
				jobId: "aws-watchlist",
				runId: "run2",
				exitCode: 0,
				reason: "exit_code",
				startedAt: "2026-01-01T10:00:00.000Z",
				finishedAt: "2026-01-01T10:00:01.000Z",
				cwd: dir,
			},
			{
				dataDir: dir,
				config: {
					...DISCORD_CONFIG_TEMPLATE,
					defaultChannelId: "111",
					syncCommand: "printf '%s' \"$PI_TICK_RUN_ID\" > synced.txt",
				},
				botToken: "tok",
				fetchFn,
				stdout: quiet,
				stderr: quiet,
			},
		);
		assert.equal(code, 0);
		assert.equal(
			markerAtPost,
			"present",
			"syncCommand ran before the first post",
		);
		assert.equal(
			readFileSync(marker, "utf8"),
			"run2",
			"syncCommand saw PI_TICK_RUN_ID",
		);
		assert.equal(calls.length, 3);

		// A failing sync command is one warning line and never blocks the post.
		const stderr = capture();
		const failing = mockDiscord();
		const failCode = await notifyRun(
			{
				jobId: "aws-watchlist",
				runId: "run3",
				exitCode: 0,
				reason: "exit_code",
				startedAt: "2026-01-01T10:00:00.000Z",
				finishedAt: "2026-01-01T10:00:01.000Z",
				cwd: dir,
			},
			{
				dataDir: dir,
				config: {
					...DISCORD_CONFIG_TEMPLATE,
					defaultChannelId: "111",
					syncCommand: "exit 3",
				},
				botToken: "tok",
				fetchFn: failing.fetchFn,
				stdout: quiet,
				stderr: stderr.stream,
			},
		);
		assert.equal(failCode, 0);
		assert.equal(failing.calls.length, 3);
		assert.match(stderr.text(), /syncCommand failed/);
		assert.equal(stderr.text().trim().split("\n").length, 1);
	});
});

test("notifyRun reports missing configuration as one stderr line and does not call fetch", async () => {
	await withTempDir(async (dir) => {
		const { calls, fetchFn } = mockDiscord();
		const stderr = capture();
		const code = await notifyRun(
			{ jobId: "j", runId: "r", exitCode: 0, reason: "exit_code" },
			{ dataDir: dir, fetchFn, stdout: quiet, stderr: stderr.stream },
		);
		assert.equal(code, 1);
		assert.equal(calls.length, 0);
		assert.equal(stderr.text().trim().split("\n").length, 1);
		assert.match(stderr.text(), /not configured/);
	});
});

test("notifyRun honours PI_TICK_DISCORD_TOKEN over an empty file token", async () => {
	await withTempDir(async (dir) => {
		writeFileSync(
			join(dir, "discord.json"),
			JSON.stringify({ ...DISCORD_CONFIG_TEMPLATE, defaultChannelId: "111" }),
		);
		const saved = process.env.PI_TICK_DISCORD_TOKEN;
		process.env.PI_TICK_DISCORD_TOKEN = "from-env";
		try {
			const { calls, fetchFn } = mockDiscord();
			const code = await notifyRun(
				{
					jobId: "j",
					runId: "r",
					exitCode: 0,
					reason: "exit_code",
					startedAt: "2026-01-01T10:00:00Z",
					finishedAt: "2026-01-01T10:00:01Z",
				},
				{ dataDir: dir, fetchFn, stdout: quiet, stderr: quiet },
			);
			assert.equal(code, 0);
			assert.equal(calls[0].init.headers.Authorization, "Bot from-env");
		} finally {
			if (saved === undefined) delete process.env.PI_TICK_DISCORD_TOKEN;
			else process.env.PI_TICK_DISCORD_TOKEN = saved;
		}
	});
});

// ─── daily digest ──────────────────────────────────────────────────────

const dailyEntry = (over: Record<string, unknown> = {}) => ({
	runId: "run1",
	jobId: "tech-watchlist",
	time: "09:45",
	severity: "ok",
	reportUrl: "https://reports.example.com/tech-watchlist/report.html",
	...over,
});

test("buildDailyEmbed titles the day, counts the runs and links the HTML report", () => {
	const embed = buildDailyEmbed("2026-01-02", [dailyEntry()]);
	assert.equal(embed.title, "📅 2026-01-02");
	assert.equal(embed.color, SEVERITY_COLORS.ok);
	assert.equal(embed.footer.text, "1 corrida(s)");
	assert.equal(
		embed.description,
		"✅ 09:45 · **tech-watchlist** — [HTML](https://reports.example.com/tech-watchlist/report.html)",
	);

	// No report -> the line keeps its time and job but grows no dead link.
	const bare = buildDailyEmbed("2026-01-02", [
		dailyEntry({ reportUrl: null, jobId: "cleanup" }),
	]);
	assert.equal(bare.description, "✅ 09:45 · **cleanup**");
	assert.equal(bare.footer.text, "1 corrida(s)");

	// An empty day still renders a valid embed.
	const empty = buildDailyEmbed("2026-01-02", []);
	assert.equal(empty.color, SEVERITY_COLORS.ok);
	assert.equal(empty.footer.text, "0 corrida(s)");
	assert.ok(empty.description.length > 0);
});

test("buildDailyEmbed escalates the colour ok -> warn -> error", () => {
	const day = (severities: string[]) =>
		buildDailyEmbed(
			"2026-01-02",
			severities.map((severity, i) =>
				dailyEntry({ runId: `run${i}`, severity, time: `0${i}:00` }),
			),
		);
	assert.equal(day(["ok", "ok"]).color, SEVERITY_COLORS.ok);
	assert.equal(day(["ok", "warn"]).color, SEVERITY_COLORS.warn);
	assert.equal(day(["warn", "error"]).color, SEVERITY_COLORS.error);
	assert.equal(day(["ok", "error"]).color, SEVERITY_COLORS.error);
	// Icons follow the per-run severity, not the day colour.
	assert.match(
		day(["ok", "warn"]).description,
		/✅ 00:00 · \*\*tech-watchlist\*\*/,
	);
	assert.match(
		day(["ok", "warn"]).description,
		/⚠️ 01:00 · \*\*tech-watchlist\*\*/,
	);
	assert.match(
		day(["ok", "error"]).description,
		/❌ 01:00 · \*\*tech-watchlist\*\*/,
	);
});

test("buildDailyEmbed sorts the lines chronologically", () => {
	const embed = buildDailyEmbed("2026-01-02", [
		dailyEntry({ runId: "c", jobId: "late", time: "18:05" }),
		dailyEntry({ runId: "a", jobId: "early", time: "06:15" }),
		dailyEntry({ runId: "b", jobId: "noon", time: "12:00" }),
	]);
	assert.deepEqual(
		embed.description.split("\n").map((l: string) => l.split("**")[1]),
		["early", "noon", "late"],
	);
	assert.match(embed.description, /^✅ 06:15 · \*\*early\*\*/);
	assert.equal(embed.footer.text, "3 corrida(s)");
	// A full ISO stamp is reduced to HH:MM for the line.
	assert.equal(
		dailyLine({ jobId: "j", time: "2026-01-02 07:03:59", severity: "ok" }),
		"✅ 07:03 · **j**",
	);
});

test("upsertDailyEntry replaces a run in place and pruneDaily keeps 14 days", () => {
	let daily: any = {};
	daily = upsertDailyEntry(daily, "2026-01-02", dailyEntry(), {
		channelId: "900",
	});
	daily = upsertDailyEntry(
		daily,
		"2026-01-02",
		dailyEntry({ severity: "error" }),
		{ channelId: "900" },
	);
	assert.equal(daily["2026-01-02"].entries.length, 1, "same runId is one line");
	assert.equal(daily["2026-01-02"].entries[0].severity, "error");
	daily = upsertDailyEntry(
		daily,
		"2026-01-02",
		dailyEntry({ runId: "run2", time: "10:00" }),
		{ channelId: "900" },
	);
	assert.equal(daily["2026-01-02"].entries.length, 2);

	// A different channel starts a new message instead of editing a stranger's.
	daily = {
		...daily,
		"2026-01-02": { ...daily["2026-01-02"], messageId: "m1" },
	};
	const switched = upsertDailyEntry(daily, "2026-01-02", dailyEntry(), {
		channelId: "901",
	});
	assert.equal(switched["2026-01-02"].messageId, null);
	assert.equal(switched["2026-01-02"].channelId, "901");

	const many: any = {};
	for (let i = 0; i < DISCORD_DAILY_KEEP_DAYS + 5; i++) {
		const day = String(i + 1).padStart(2, "0");
		many[`2026-01-${day}`] = {
			channelId: "900",
			messageId: `m${i}`,
			entries: [],
		};
	}
	const pruned = pruneDaily(many);
	assert.equal(Object.keys(pruned).length, DISCORD_DAILY_KEEP_DAYS);
	assert.ok("2026-01-19" in pruned, "newest day kept");
	assert.ok(!("2026-01-01" in pruned), "oldest day dropped");
});

// Fake Discord that separates the per-run notification from the digest call
// and can fail a PATCH with 404 (message deleted by hand).
function mockDiscordWithDaily(failPatch404 = 0) {
	const calls: { method: string; url: string; init: any }[] = [];
	let patches = 0;
	const fetchFn = async (url: string, init: any) => {
		const method = String(init?.method ?? "GET");
		calls.push({ method, url, init });
		if (method === "PATCH") {
			patches++;
			if (patches <= failPatch404)
				return jsonResponse({ message: "Unknown Message", code: 10008 }, 404);
			return jsonResponse({ id: url.split("/").pop() });
		}
		if (url.endsWith("/threads")) return jsonResponse({ id: "thread1" });
		if (/\/channels\/thread1\/messages$/.test(url))
			return jsonResponse({ id: "welcome1" });
		return jsonResponse({ id: `msg${calls.length}` });
	};
	return { calls, fetchFn };
}

const dailyCalls = (calls: { method: string; url: string; init: any }[]) =>
	calls.filter((c) => {
		if (!c.url.startsWith("https://discord.com/api/v10/channels/900/messages"))
			return false;
		if (c.method === "PATCH") return true;
		try {
			return /^📅/.test(JSON.parse(c.init.body).embeds?.[0]?.title ?? "");
		} catch {
			return false;
		}
	});

function dailyRecord(over: Record<string, unknown> = {}) {
	return {
		jobId: "tech-watchlist",
		runId: "run1",
		exitCode: 0,
		reason: "exit_code",
		startedAt: "2026-01-02T12:45:00.000Z",
		finishedAt: "2026-01-02T12:45:30.000Z",
		...over,
	};
}

test("notifyRun POSTs the daily digest once and PATCHes the same message after", async () => {
	await withTempDir(async (dir) => {
		const { calls, fetchFn } = mockDiscordWithDaily();
		const config = {
			...DISCORD_CONFIG_TEMPLATE,
			defaultChannelId: "111",
			dailyChannelId: "900",
		};

		assert.equal(
			await notifyRun(dailyRecord(), {
				dataDir: dir,
				config,
				botToken: "tok",
				fetchFn,
				stdout: quiet,
				stderr: quiet,
			}),
			0,
		);
		let digest = dailyCalls(calls);
		assert.equal(digest.length, 1);
		assert.equal(digest[0].method, "POST");
		assert.equal(
			digest[0].url,
			"https://discord.com/api/v10/channels/900/messages",
		);
		let embed = JSON.parse(digest[0].init.body).embeds[0];
		assert.match(embed.title, /^📅 \d{4}-\d{2}-\d{2}$/);
		assert.match(embed.description, /✅ \d{2}:\d{2} · \*\*tech-watchlist\*\*/);
		assert.equal(embed.footer.text, "1 corrida(s)");

		const day = Object.keys(loadDaily({ dataDir: dir }))[0];
		let state = loadDaily({ dataDir: dir })[day];
		assert.equal(state.channelId, "900");
		assert.match(String(state.messageId), /^msg\d+$/);
		assert.equal(state.entries.length, 1);
		assert.equal(state.entries[0].runId, "run1");
		assert.equal(statSync(join(dir, "discord-daily.json")).mode & 0o777, 0o600);
		const firstMessageId = state.messageId;
		assert.ok(firstMessageId, "the POSTed message id is remembered");

		// Second run, same day: one new POST for the job channel, one PATCH for
		// the digest — never a second digest message.
		calls.length = 0;
		assert.equal(
			await notifyRun(dailyRecord({ jobId: "aws-watchlist", runId: "run2" }), {
				dataDir: dir,
				config,
				botToken: "tok",
				fetchFn,
				stdout: quiet,
				stderr: quiet,
			}),
			0,
		);
		digest = dailyCalls(calls);
		assert.equal(digest.length, 1);
		assert.equal(digest[0].method, "PATCH");
		assert.equal(
			digest[0].url,
			`https://discord.com/api/v10/channels/900/messages/${firstMessageId}`,
		);
		embed = JSON.parse(digest[0].init.body).embeds[0];
		assert.equal(embed.footer.text, "2 corrida(s)");
		assert.match(embed.description, /aws-watchlist/);
		assert.match(embed.description, /tech-watchlist/);

		// Re-notifying the SAME run updates in place: no duplicate line.
		calls.length = 0;
		await notifyRun(dailyRecord(), {
			dataDir: dir,
			config,
			botToken: "tok",
			fetchFn,
			stdout: quiet,
			stderr: quiet,
		});
		digest = dailyCalls(calls);
		assert.equal(digest.length, 1);
		assert.equal(digest[0].method, "PATCH");
		embed = JSON.parse(digest[0].init.body).embeds[0];
		assert.equal(embed.footer.text, "2 corrida(s)");
		assert.equal((embed.description.match(/tech-watchlist/g) || []).length, 1);
		state = loadDaily({ dataDir: dir })[day];
		assert.equal(state.messageId, firstMessageId);
	});
});

test("notifyRun re-POSTs the daily digest when the old message was deleted (404)", async () => {
	await withTempDir(async (dir) => {
		const config = {
			...DISCORD_CONFIG_TEMPLATE,
			defaultChannelId: "111",
			dailyChannelId: "900",
		};
		const first = mockDiscordWithDaily();
		const opts = (fetchFn: any) => ({
			dataDir: dir,
			config,
			botToken: "tok",
			fetchFn,
			stdout: quiet,
			stderr: quiet,
		});
		await notifyRun(dailyRecord(), opts(first.fetchFn));
		const day = Object.keys(loadDaily({ dataDir: dir }))[0];
		const staleId = loadDaily({ dataDir: dir })[day].messageId;
		assert.ok(staleId);

		const second = mockDiscordWithDaily(1); // first PATCH 404s
		const stderr = capture();
		assert.equal(
			await notifyRun(dailyRecord({ jobId: "aws-watchlist", runId: "run2" }), {
				...opts(second.fetchFn),
				stderr: stderr.stream,
			}),
			0,
		);
		const digest = dailyCalls(second.calls);
		assert.deepEqual(
			digest.map((c) => c.method),
			["PATCH", "POST"],
		);
		assert.match(digest[0].url, new RegExp(`/messages/${staleId}$`));
		assert.equal(
			digest[1].url,
			"https://discord.com/api/v10/channels/900/messages",
		);
		// The fallback message carries BOTH runs and its new id is stored.
		const embed = JSON.parse(digest[1].init.body).embeds[0];
		assert.match(embed.description, /tech-watchlist/);
		assert.match(embed.description, /aws-watchlist/);
		const fresh = loadDaily({ dataDir: dir })[day];
		assert.notEqual(fresh.messageId, staleId);
		assert.equal(fresh.entries.length, 2);
		assert.match(stderr.text(), /gone \(404\)/);
	});
});

test("notifyRun never fails the notification when the digest update errors", async () => {
	await withTempDir(async (dir) => {
		const { calls, fetchFn } = mockDiscord();
		const stderr = capture();
		const flaky = async (url: string, init: any) => {
			if (url.startsWith("https://discord.com/api/v10/channels/900/"))
				return jsonResponse({ message: "boom" }, 500);
			return fetchFn(url, init);
		};
		const code = await notifyRun(dailyRecord(), {
			dataDir: dir,
			config: {
				...DISCORD_CONFIG_TEMPLATE,
				defaultChannelId: "111",
				dailyChannelId: "900",
			},
			botToken: "tok",
			fetchFn: flaky,
			sleepFn: async () => {},
			stdout: quiet,
			stderr: stderr.stream,
		});
		assert.equal(code, 0, "the run notification still succeeded");
		assert.equal(calls.length, 3, "channel post + thread + welcome");
		assert.match(stderr.text(), /daily digest update failed/);
		// The entry is kept so the next run retries the whole digest.
		const day = Object.keys(loadDaily({ dataDir: dir }))[0];
		const state = loadDaily({ dataDir: dir })[day];
		assert.equal(state.entries.length, 1);
		assert.equal(state.messageId, null);
	});
});

test("discord notify CLI reads the run record from stdin", async () => {
	await withTempDir(async (dir) => {
		const saved = process.env.PI_TICK_DATA_DIR;
		process.env.PI_TICK_DATA_DIR = dir;
		try {
			writeFileSync(
				join(dir, "discord.json"),
				JSON.stringify({
					...DISCORD_CONFIG_TEMPLATE,
					botToken: "tok",
					defaultChannelId: "111",
				}),
			);
			const { calls, fetchFn } = mockDiscord();
			const stdin = Readable.from([
				JSON.stringify({
					jobId: "j",
					runId: "r",
					exitCode: 0,
					reason: "exit_code",
					startedAt: "2026-01-01T10:00:00Z",
					finishedAt: "2026-01-01T10:00:01Z",
				}) + "\n",
			]);
			const code = await cmdDiscord(["notify"], {
				stdin,
				stdout: quiet,
				stderr: quiet,
				fetchFn,
			});
			assert.equal(code, 0);
			assert.equal(calls.length, 3);
		} finally {
			if (saved === undefined) delete process.env.PI_TICK_DATA_DIR;
			else process.env.PI_TICK_DATA_DIR = saved;
		}
	});
});

test("the REST client retries a 429 with retry_after and gives up after 2 retries", async () => {
	let calls = 0;
	const sleeps: number[] = [];
	const fetchFn = async () => {
		calls++;
		return new Response(
			JSON.stringify({ retry_after: 0.25, message: "slow down" }),
			{ status: 429 },
		);
	};
	const api = createDiscordApi({
		token: "t",
		fetchFn,
		sleepFn: async (ms: number) => {
			sleeps.push(ms);
		},
	});
	await assert.rejects(
		() => api.postMessage("1", { content: "x" }),
		/rate limited/,
	);
	assert.equal(calls, 3, "one attempt plus two retries");
	assert.deepEqual(sleeps, [250, 250]);
});

test("the REST client succeeds on the retry after a 429 and never leaks the token", async () => {
	let calls = 0;
	const fetchFn = async (url: string, init: any) => {
		calls++;
		if (calls === 1)
			return new Response(JSON.stringify({ retry_after: 0 }), { status: 429 });
		return new Response(
			JSON.stringify({ id: "ok", auth: init.headers.Authorization }),
			{ status: 200 },
		);
	};
	const api = createDiscordApi({
		token: "sekrit",
		fetchFn,
		sleepFn: async () => {},
	});
	const body = await api.postMessage("1", { content: "x" });
	assert.equal(calls, 2);
	assert.equal(body.id, "ok");
	assert.equal(body.auth, "Bot sekrit");
	assert.ok(!JSON.stringify(body).includes("discord:"));
});

// ─── handleMessageCreate ───────────────────────────────────────────────

function fakeApi() {
	const messages: { channelId: string; payload: any }[] = [];
	const typing: string[] = [];
	return {
		messages,
		typing,
		api: {
			postMessage: async (channelId: string, payload: any) => {
				messages.push({ channelId, payload });
				return { id: `m${messages.length}` };
			},
			sendTyping: async (channelId: string) => {
				typing.push(channelId);
				return {};
			},
		},
	};
}

function threadSetup(dir: string, over: Record<string, unknown> = {}) {
	const sessionPath = join(dir, "session.jsonl");
	writeFileSync(sessionPath, "{}\n");
	return {
		t1: {
			jobId: "job1",
			runId: "run1",
			sessionPath,
			cwd: dir,
			model: null,
			thinking: null,
			createdAt: new Date().toISOString(),
			...over,
		},
	};
}

const msg = (content: string, over: Record<string, unknown> = {}) => ({
	channel_id: "t1",
	content,
	author: { id: "u1", bot: false },
	...over,
});

test("handleMessageCreate ignores bots, empty content and unknown threads", async () => {
	await withTempDir(async (dir) => {
		const { api, messages } = fakeApi();
		const deps = {
			api,
			config: { allowedUserIds: ["u1"] },
			threads: threadSetup(dir),
			stderr: quiet,
		};
		assert.deepEqual(
			await handleMessageCreate(
				msg("hi", { author: { id: "u1", bot: true } }),
				deps,
			),
			{ action: "ignored", reason: "bot" },
		);
		assert.deepEqual(await handleMessageCreate(msg("   "), deps), {
			action: "ignored",
			reason: "empty",
		});
		assert.deepEqual(
			await handleMessageCreate(msg("hi", { channel_id: "nope" }), deps),
			{ action: "ignored", reason: "unknown_thread" },
		);
		assert.equal(messages.length, 0);
	});
});

test("handleMessageCreate ignores an unauthorized user and logs only once", async () => {
	await withTempDir(async (dir) => {
		const { api, messages } = fakeApi();
		const stderr = capture();
		const deps = {
			api,
			config: { allowedUserIds: ["u1"] },
			threads: threadSetup(dir),
			stderr: stderr.stream,
		};
		const m = msg("hi", { author: { id: "intruder", bot: false } });
		assert.deepEqual(await handleMessageCreate(m, deps), {
			action: "ignored",
			reason: "unauthorized",
		});
		assert.deepEqual(await handleMessageCreate(m, deps), {
			action: "ignored",
			reason: "unauthorized",
		});
		assert.equal(messages.length, 0);
		assert.equal((stderr.text().match(/unauthorized user/g) || []).length, 1);
		assert.ok(!/token/i.test(stderr.text()), "never mentions the token");
	});
});

test("handleMessageCreate replies politely when the run has no persisted session", async () => {
	await withTempDir(async (dir) => {
		const { api, messages } = fakeApi();
		let ran = false;
		const deps = {
			api,
			config: { allowedUserIds: ["u1"] },
			threads: threadSetup(dir, { sessionPath: null }),
			stderr: quiet,
			runPi: async () => {
				ran = true;
				return { code: 0, stdout: "x" };
			},
		};
		const res = await handleMessageCreate(msg("hi"), deps);
		assert.deepEqual(res, { action: "replied", reason: "no_session" });
		assert.equal(ran, false);
		assert.match(messages[0].payload.content, /no persisted pi session/);

		const missing = threadSetup(dir, { sessionPath: join(dir, "gone.jsonl") });
		const res2 = await handleMessageCreate(msg("hi"), {
			...deps,
			threads: missing,
		});
		assert.deepEqual(res2, { action: "replied", reason: "no_session" });
	});
});

test("handleMessageCreate serializes two concurrent messages in the same thread", async () => {
	await withTempDir(async (dir) => {
		const { api } = fakeApi();
		const order: string[] = [];
		let active = 0;
		let maxActive = 0;
		const deps = {
			api,
			config: { allowedUserIds: ["u1"] },
			threads: threadSetup(dir),
			stderr: quiet,
			queues: new Map(),
			runPi: async ({ args }: any) => {
				const tag = args[args.length - 1].split("User follow-up:")[1].trim();
				active++;
				maxActive = Math.max(maxActive, active);
				order.push(`start:${tag}`);
				await new Promise((r) => setTimeout(r, 25));
				order.push(`end:${tag}`);
				active--;
				return { code: 0, stdout: "ok" };
			},
		};
		await Promise.all([
			handleMessageCreate(msg("first"), deps),
			handleMessageCreate(msg("second"), deps),
		]);
		assert.equal(maxActive, 1, "never two pi runs on one session");
		assert.deepEqual(order, [
			"start:first",
			"end:first",
			"start:second",
			"end:second",
		]);
	});
});

test("handleMessageCreate invokes pi with the session, read-only tools, no skills and a guardrail", async () => {
	await withTempDir(async (dir) => {
		const { api, messages, typing } = fakeApi();
		const threads = threadSetup(dir, { model: "pi-model" });
		let spec: any = null;
		const deps = {
			api,
			config: { allowedUserIds: ["u1"], replyTimeoutMs: 5000 },
			threads,
			stderr: quiet,
			piBin: "/opt/pi",
			runPi: async (s: any) => {
				spec = s;
				return { code: 0, stdout: "The answer." };
			},
		};
		const res = await handleMessageCreate(msg("what changed?"), deps);
		assert.equal((res as any).action, "replied");
		assert.equal(spec.bin, "/opt/pi");
		assert.equal(spec.cwd, dir);
		assert.equal(spec.timeoutMs, 5000);
		const args: string[] = spec.args;
		assert.equal(args[0], "--session");
		assert.equal(args[1], threads.t1.sessionPath);
		assert.ok(args.includes("--tools"));
		assert.equal(args[args.indexOf("--tools") + 1], "read,bash");
		assert.ok(args.includes("--no-skills"));
		assert.ok(args.includes("--model"));
		assert.equal(args[args.indexOf("--model") + 1], "pi-model");
		assert.equal(args[args.length - 2], "-p");
		assert.ok(args[args.length - 1].includes(READ_ONLY_GUARDRAIL));
		assert.match(args[args.length - 1], /never|NEVER/i);
		assert.match(args[args.length - 1], /what changed\?/);
		assert.equal(messages[0].payload.content, "The answer.");
		assert.ok(typing.includes("t1"), "typing indicator sent");
	});
});

test("handleMessageCreate chunks a long pi answer into several messages", async () => {
	await withTempDir(async (dir) => {
		const { api, messages } = fakeApi();
		const deps = {
			api,
			config: { allowedUserIds: ["u1"] },
			threads: threadSetup(dir),
			stderr: quiet,
			piBin: "/opt/pi",
			runPi: async () => ({
				code: 0,
				stdout: Array.from(
					{ length: 300 },
					(_, i) => `line ${i} ${"x".repeat(20)}`,
				).join("\n"),
			}),
		};
		const res: any = await handleMessageCreate(msg("long"), deps);
		assert.ok(res.chunks >= 4, `posted ${res.chunks} chunks`);
		assert.equal(messages.length, res.chunks);
		for (const m of messages) assert.ok(m.payload.content.length <= 1950);
		assert.match(messages[0].payload.content, /^line 0 /);
		assert.match(messages[messages.length - 1].payload.content, /line 299/);
	});
});

test("handleMessageCreate posts a concise error when pi fails or times out", async () => {
	await withTempDir(async (dir) => {
		const { api, messages } = fakeApi();
		const deps = {
			api,
			config: { allowedUserIds: ["u1"], replyTimeoutMs: 1234 },
			threads: threadSetup(dir),
			stderr: quiet,
			piBin: "/opt/pi",
			runPi: async () => ({
				code: 124,
				timedOut: true,
				stdout: "",
				stderr: "",
			}),
		};
		await handleMessageCreate(msg("hi"), deps);
		assert.match(messages[0].payload.content, /did not finish within 1s/);

		const failing = {
			...deps,
			runPi: async () => ({ code: 2, stdout: "", stderr: "boom" }),
		};
		await handleMessageCreate(msg("hi"), failing);
		assert.match(messages[1].payload.content, /exited with code 2/);
		assert.match(messages[1].payload.content, /boom/);
	});
});

test("buildFollowupPrompt wraps the message in the read-only guardrail", () => {
	const prompt = buildFollowupPrompt("  summarise please  ");
	assert.ok(prompt.startsWith(READ_ONLY_GUARDRAIL));
	assert.match(prompt, /User follow-up:\nsummarise please$/);
	assert.match(prompt, /NEVER modify/i);
	assert.equal(DISCORD_INTENTS, 33281);
});

// ─── CLI init + systemd ────────────────────────────────────────────────

test("discord init creates a 0600 template and never overwrites an existing config", async () => {
	await withTempDir(async (dir) => {
		const saved = process.env.PI_TICK_DATA_DIR;
		process.env.PI_TICK_DATA_DIR = dir;
		try {
			const out = capture();
			assert.equal(
				await cmdDiscord(["init"], { stdout: out.stream, stderr: quiet }),
				0,
			);
			const path = discordConfigPath(dir);
			assert.equal(statSync(path).mode & 0o777, 0o600);
			const created = JSON.parse(readFileSync(path, "utf8"));
			assert.deepEqual(created, DISCORD_CONFIG_TEMPLATE);

			// A user's edit survives a second init.
			writeFileSync(
				path,
				JSON.stringify({ botToken: "tok", defaultChannelId: "42" }, null, 2) +
					"\n",
			);
			assert.equal(
				await cmdDiscord(["init"], { stdout: quiet, stderr: quiet }),
				0,
			);
			assert.equal(
				JSON.parse(readFileSync(path, "utf8")).defaultChannelId,
				"42",
			);
			assert.match(readFileSync(path, "utf8"), /"tok"/);
			assert.equal(statSync(path).mode & 0o777, 0o600);
		} finally {
			if (saved === undefined) delete process.env.PI_TICK_DATA_DIR;
			else process.env.PI_TICK_DATA_DIR = saved;
		}
	});
});

test("discord init setup text points at the notifier hook and the token env var", async () => {
	await withTempDir(async (dir) => {
		const saved = process.env.PI_TICK_DATA_DIR;
		process.env.PI_TICK_DATA_DIR = dir;
		try {
			const out = capture();
			await cmdDiscord(["init"], { stdout: out.stream, stderr: quiet });
			assert.match(
				out.text(),
				/--on-complete ~\/\.pi\/agent\/tick\/pi-tick-discord-notify/,
			);
			assert.match(out.text(), /PI_TICK_DISCORD_TOKEN/);
			assert.match(out.text(), /MESSAGE CONTENT/);
		} finally {
			if (saved === undefined) delete process.env.PI_TICK_DATA_DIR;
			else process.env.PI_TICK_DATA_DIR = saved;
		}
	});
});

test("discord systemd unit runs the foreground bot with a restart policy", () => {
	const rendered = renderDiscordService({
		nodePath: "/usr/bin/node",
		cliPath: "/home/u/.pi/agent/tick/pi-tick.mjs",
		dataDir: "/home/u/.pi/agent/tick",
		envPath: "/usr/local/bin:/usr/bin:/bin",
	});
	assert.ok(rendered.service);
	const unit = rendered.service!;
	assert.match(unit, /^\[Unit\]/);
	assert.match(unit, /^\[Service\]/m);
	assert.match(unit, /^Type=simple$/m);
	assert.match(unit, /^Restart=on-failure$/m);
	assert.match(unit, /^RestartSec=5$/m);
	assert.match(
		unit,
		/^Environment="PATH=\/usr\/local\/bin:\/usr\/bin:\/bin"$/m,
	);
	assert.match(
		unit,
		/^Environment="PI_TICK_DATA_DIR=\/home\/u\/\.pi\/agent\/tick"$/m,
	);
	assert.match(
		unit,
		/^ExecStart="\/usr\/bin\/node" "\/home\/u\/\.pi\/agent\/tick\/pi-tick\.mjs" "discord" "bot"$/m,
	);
	assert.match(unit, /^WantedBy=default\.target$/m);
	assert.equal(rendered.path, discordServicePath());
});

test("discord systemd rendering refuses a value a unit file cannot hold", () => {
	const bad = renderDiscordService({
		nodePath: "/usr/bin/node",
		cliPath: "/opt/pi-tick.mjs",
		dataDir: "/home/u/.pi/agent/tick\nExecStart=/bin/evil",
	});
	assert.ok(bad.error);
	assert.match(bad.error!, /newline/);
});

test("installBundle installs an executable pi-tick-discord-notify hook", async () => {
	await withTempDir(async (dir) => {
		const data = join(dir, "data");
		const res = await installBundle({ dataDir: data, version: "1.2.3" });
		assert.ok(res.ok, JSON.stringify(res));
		const hook = join(data, "pi-tick-discord-notify");
		assert.ok(existsSync(hook), "hook installed next to the shim");
		assert.equal(statSync(hook).mode & 0o777, 0o755);
		const source = readFileSync(hook, "utf8");
		assert.match(source, /^#!\/usr\/bin\/env node\n/);
		assert.match(source, /"discord", "notify"/);
		// A re-sync leaves the hook byte-identical.
		const before = readFileSync(hook, "utf8");
		await installBundle({ dataDir: data, version: "1.2.3" });
		assert.equal(readFileSync(hook, "utf8"), before);
	});
});

test("discord notify records agentDir and follow-up injects PI_CODING_AGENT_DIR", async () => {
	await withTempDir(async (dir) => {
		const sessionPath = join(dir, "s.jsonl");
		writeFileSync(sessionPath, "{}\n", "utf8");
		writeFileSync(
			join(dir, "jobs.json"),
			JSON.stringify({
				version: 1,
				jobs: [
					{
						id: "tech-watchlist",
						cwd: dir,
						prompt: "p",
						schedule: { kind: "daily", value: { time: "09:45" } },
						thinking: "high",
						agentDir: "/home/u/.pi/profiles/custom-agent",
					},
				],
			}),
		);
		const { fetchFn } = mockDiscord();
		const code = await notifyRun(
			{
				jobId: "tech-watchlist",
				runId: "abcd1234",
				exitCode: 0,
				reason: "exit_code",
				startedAt: "2026-12-12T08:45:00.000Z",
				finishedAt: "2026-12-12T08:46:00.000Z",
				sessionPath,
				cwd: dir,
			},
			{
				dataDir: dir,
				config: {
					...DISCORD_CONFIG_TEMPLATE,
					defaultChannelId: "c1",
					allowedUserIds: ["u1"],
				},
				botToken: "secret-token",
				fetchFn,
				stderr: quiet,
				quiet: true,
			},
		);
		assert.equal(code, 0);

		const threads = loadThreads({ dataDir: dir });
		const threadId = Object.keys(threads)[0];
		assert.ok(threadId, "thread recorded");
		assert.equal(
			threads[threadId].agentDir,
			"/home/u/.pi/profiles/custom-agent",
		);

		const { api } = fakeApi();
		let capturedEnv: any = null;
		const res = await handleMessageCreate(
			{ ...msg("follow up?"), channel_id: threadId },
			{
				api,
				config: { allowedUserIds: ["u1"] },
				threads,
				stderr: quiet,
				piBin: "/opt/pi",
				env: { EXISTING: "1" },
				runPi: async (spec: any) => {
					capturedEnv = spec.env;
					return { code: 0, stdout: "ok" };
				},
			},
		);
		assert.equal((res as any).action, "replied");
		assert.equal(capturedEnv?.EXISTING, "1");
		assert.equal(
			capturedEnv?.PI_CODING_AGENT_DIR,
			"/home/u/.pi/profiles/custom-agent",
		);
	});
});
