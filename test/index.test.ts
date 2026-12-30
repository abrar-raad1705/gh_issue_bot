import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	buildOpenIssuesView,
	buildOpenPullRequestsView,
	buildRepoPickerView,
	formatCommitChecksNotification,
	formatIssueNotification,
	formatPullRequestChecksNotification,
	formatPullRequestChecksPassedNotification,
	formatPullRequestNotification,
} from "../src/telegram.ts";

const TEST_TG_SECRET = "tg-secret-token";
const TEST_GH_SECRET = "gh-webhook-secret";
const TEST_USER_ID = 123_456;

const INIT_SQL = [
	`CREATE TABLE IF NOT EXISTS repo_cache (
		repo_id INTEGER PRIMARY KEY,
		full_name TEXT NOT NULL,
		installation_id INTEGER NOT NULL,
		is_private INTEGER NOT NULL DEFAULT 0,
		html_url TEXT NOT NULL,
		updated_at TEXT NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS subscriptions (
		chat_id TEXT NOT NULL,
		repo_id INTEGER NOT NULL,
		repo_full_name TEXT NOT NULL,
		created_at TEXT NOT NULL,
		PRIMARY KEY (chat_id, repo_id)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_subscriptions_repo_id
		ON subscriptions (repo_id)`,
	`CREATE TABLE IF NOT EXISTS pr_checks_notified (
		repo_id INTEGER NOT NULL,
		pr_number INTEGER NOT NULL,
		head_sha TEXT NOT NULL,
		notified_at TEXT NOT NULL,
		PRIMARY KEY (repo_id, pr_number, head_sha)
	)`,
	`CREATE TABLE IF NOT EXISTS commit_checks_notified (
		repo_id INTEGER NOT NULL,
		target_key TEXT NOT NULL,
		head_sha TEXT NOT NULL,
		result_key TEXT NOT NULL,
		notified_at TEXT NOT NULL,
		PRIMARY KEY (repo_id, target_key, head_sha, result_key)
	)`,
];

async function signGitHubBody(body: string, secret: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
	const hex = Array.from(mac)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	return `sha256=${hex}`;
}

interface TelegramCallBody {
	text?: string;
	chat_id?: string | number;
}

interface RecordedFetchCall {
	url: string;
	body: TelegramCallBody;
}

function getRequestUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") {
		return input;
	}
	if ("href" in input) {
		return input.href;
	}
	return input.url;
}

function parseTelegramBody(raw: unknown): TelegramCallBody {
	if (typeof raw !== "object" || raw === null) {
		return {};
	}
	const result: TelegramCallBody = {};
	if ("text" in raw && typeof raw.text === "string") {
		result.text = raw.text;
	}
	if ("chat_id" in raw && (typeof raw.chat_id === "string" || typeof raw.chat_id === "number")) {
		result.chat_id = raw.chat_id;
	}
	return result;
}

type GitHubMockHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function mockExternalFetch(
	calls: Array<RecordedFetchCall>,
	githubHandler?: GitHubMockHandler,
): () => void {
	const originalFetch = globalThis.fetch;
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = getRequestUrl(input);
		if (url.startsWith("https://api.telegram.org/")) {
			const parsed: unknown = init?.body ? JSON.parse(String(init.body)) : {};
			calls.push({ url, body: parseTelegramBody(parsed) });
			return Response.json({ ok: true, result: {} });
		}
		if (url.startsWith("https://api.github.com/") && githubHandler) {
			return await githubHandler(url, init);
		}
		return originalFetch(input, init);
	});
	return () => {
		vi.unstubAllGlobals();
	};
}

describe("Worker endpoints", () => {
	beforeAll(async () => {
		for (const statement of INIT_SQL) {
			await env.DB.prepare(statement).run();
		}
	});

	beforeEach(async () => {
		await env.DB.batch([
			env.DB.prepare("DELETE FROM repo_cache"),
			env.DB.prepare("DELETE FROM subscriptions"),
			env.DB.prepare("DELETE FROM pr_checks_notified"),
			env.DB.prepare("DELETE FROM commit_checks_notified"),
		]);
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("responds ok on GET /health", async () => {
		const response = await exports.default.fetch("https://example.com/health");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
	});

	it("rejects Telegram webhook with invalid secret token", async () => {
		const response = await exports.default.fetch("https://example.com/telegram/webhook", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Telegram-Bot-Api-Secret-Token": "wrong",
			},
			body: JSON.stringify({ update_id: 1 }),
		});
		expect(response.status).toBe(401);
	});

	it("rejects GitHub webhook with invalid signature", async () => {
		const response = await exports.default.fetch("https://example.com/github/webhook", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-GitHub-Event": "issues",
				"X-Hub-Signature-256": "sha256=deadbeef",
			},
			body: JSON.stringify({ action: "opened" }),
		});
		expect(response.status).toBe(401);
	});

	it("handles Telegram repo toggle and delivers GitHub issue alert", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const restore = mockExternalFetch(calls);
		try {
			await env.DB.prepare(
				`INSERT INTO repo_cache (repo_id, full_name, installation_id, is_private, html_url, updated_at)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
			)
				.bind(
					987_654,
					"octocat/hello-world",
					111,
					0,
					"https://github.com/octocat/hello-world",
					new Date().toISOString(),
				)
				.run();

			// Toggle subscription ON via callback query
			const toggleRes = await exports.default.fetch("https://example.com/telegram/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Telegram-Bot-Api-Secret-Token": TEST_TG_SECRET,
				},
				body: JSON.stringify({
					update_id: 10,
					callback_query: {
						id: "cb-1",
						from: { id: TEST_USER_ID },
						message: {
							message_id: 50,
							chat: { id: TEST_USER_ID, type: "private" },
						},
						data: "t:987654:0",
					},
				}),
			});
			expect(toggleRes.status).toBe(200);
			expect(
				calls.some(
					(c) =>
						c.url.endsWith("/answerCallbackQuery") && String(c.body.text).includes("Subscribed"),
				),
			).toBe(true);

			// Send signed GitHub issue opened event
			calls.length = 0;
			const ghBody = JSON.stringify({
				action: "opened",
				repository: {
					id: 987_654,
					full_name: "octocat/hello-world",
				},
				issue: {
					number: 7,
					title: "Bug: <script> crashes",
					html_url: "https://github.com/octocat/hello-world/issues/7",
					body: "Steps to reproduce & fix.",
					user: { login: "alice" },
					labels: [{ name: "bug" }],
				},
			});
			const sig = await signGitHubBody(ghBody, TEST_GH_SECRET);
			const ghRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "issues",
					"X-GitHub-Delivery": "deliv-1",
					"X-Hub-Signature-256": sig,
				},
				body: ghBody,
			});
			expect(ghRes.status).toBe(200);
			expect(await ghRes.json()).toEqual({ ok: true, notified: 1 });

			const sendCall = calls.find((c) => c.url.endsWith("/sendMessage"));
			expect(sendCall).toBeDefined();
			expect(String(sendCall?.body.text)).toContain("Bug: &lt;script&gt; crashes");
			expect(String(sendCall?.body.text)).toContain("octocat/hello-world");

			// Notify on closed action (NOTIFY_ACTIONS includes "closed")
			calls.length = 0;
			const closedBody = JSON.stringify({
				action: "closed",
				repository: { id: 987_654, full_name: "octocat/hello-world" },
				issue: { number: 7, title: "Bug" },
			});
			const closedSig = await signGitHubBody(closedBody, TEST_GH_SECRET);
			const closedRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "issues",
					"X-Hub-Signature-256": closedSig,
				},
				body: closedBody,
			});
			expect(closedRes.status).toBe(200);
			expect(await closedRes.json()).toEqual({ ok: true, notified: 1 });
			expect(String(calls.find((c) => c.url.endsWith("/sendMessage"))?.body.text)).toContain(
				"GitHub Issue Closed",
			);

			// Notify on reopened action
			calls.length = 0;
			const reopenedBody = JSON.stringify({
				action: "reopened",
				repository: { id: 987_654, full_name: "octocat/hello-world" },
				issue: { number: 7, title: "Bug" },
			});
			const reopenedSig = await signGitHubBody(reopenedBody, TEST_GH_SECRET);
			const reopenedRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "issues",
					"X-Hub-Signature-256": reopenedSig,
				},
				body: reopenedBody,
			});
			expect(reopenedRes.status).toBe(200);
			expect(await reopenedRes.json()).toEqual({ ok: true, notified: 1 });
			expect(String(calls.find((c) => c.url.endsWith("/sendMessage"))?.body.text)).toContain(
				"GitHub Issue Reopened",
			);

			// Ignore unrelated actions (e.g. "labeled")
			calls.length = 0;
			const labeledBody = JSON.stringify({
				action: "labeled",
				repository: { id: 987_654, full_name: "octocat/hello-world" },
				issue: { number: 7, title: "Bug" },
			});
			const labeledSig = await signGitHubBody(labeledBody, TEST_GH_SECRET);
			const labeledRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "issues",
					"X-Hub-Signature-256": labeledSig,
				},
				body: labeledBody,
			});
			expect(labeledRes.status).toBe(200);
			expect(await labeledRes.json()).toEqual({
				ok: true,
				ignored: true,
				action: "labeled",
			});
			expect(calls).toHaveLength(0);
		} finally {
			restore();
		}
	});

	it("ignores GitHub webhooks from non-allowlisted accounts", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const restore = mockExternalFetch(calls);
		try {
			await env.DB.prepare(
				`INSERT INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
				 VALUES (?1, ?2, ?3, ?4)`,
			)
				.bind(String(TEST_USER_ID), 555_555, "stranger/evil-repo", new Date().toISOString())
				.run();

			const body = JSON.stringify({
				action: "opened",
				repository: {
					id: 555_555,
					full_name: "stranger/evil-repo",
					owner: { login: "stranger" },
				},
				issue: { number: 1, title: "Spam" },
			});
			const sig = await signGitHubBody(body, TEST_GH_SECRET);
			const res = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "issues",
					"X-Hub-Signature-256": sig,
				},
				body,
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({
				ok: true,
				ignored: true,
				reason: "account_not_allowed",
			});
			expect(calls).toHaveLength(0);
		} finally {
			restore();
		}
	});

	it("delivers pull_request notifications for opened, merged, and closed PRs", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const restore = mockExternalFetch(calls);
		try {
			await env.DB.prepare(
				`INSERT INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
				 VALUES (?1, ?2, ?3, ?4)`,
			)
				.bind(String(TEST_USER_ID), 777_777, "octocat/demo", new Date().toISOString())
				.run();

			// PR opened
			const openBody = JSON.stringify({
				action: "opened",
				repository: {
					id: 777_777,
					full_name: "octocat/demo",
					owner: { login: "octocat" },
				},
				pull_request: {
					number: 15,
					title: "Add dark mode",
					html_url: "https://github.com/octocat/demo/pull/15",
					body: "Switches theme colors.",
					draft: false,
					user: { login: "alice" },
					head: { ref: "feat/dark-mode" },
					base: { ref: "main" },
					labels: [{ name: "enhancement" }],
				},
			});
			const openRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "pull_request",
					"X-Hub-Signature-256": await signGitHubBody(openBody, TEST_GH_SECRET),
				},
				body: openBody,
			});
			expect(openRes.status).toBe(200);
			expect(await openRes.json()).toEqual({ ok: true, notified: 1 });
			const openText = String(calls[0]?.body.text);
			expect(openText).toContain("New Pull Request");
			expect(openText).toContain("feat/dark-mode");
			expect(openText).toContain("main");

			// PR merged (action: closed, merged: true)
			calls.length = 0;
			const mergedBody = JSON.stringify({
				action: "closed",
				repository: {
					id: 777_777,
					full_name: "octocat/demo",
					owner: { login: "octocat" },
				},
				pull_request: {
					number: 15,
					title: "Add dark mode",
					merged: true,
					user: { login: "alice" },
				},
			});
			const mergedRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "pull_request",
					"X-Hub-Signature-256": await signGitHubBody(mergedBody, TEST_GH_SECRET),
				},
				body: mergedBody,
			});
			expect(mergedRes.status).toBe(200);
			expect(String(calls[0]?.body.text)).toContain("Pull Request Merged");

			// Unrelated PR action ignored (synchronize)
			calls.length = 0;
			const syncBody = JSON.stringify({
				action: "synchronize",
				repository: {
					id: 777_777,
					full_name: "octocat/demo",
					owner: { login: "octocat" },
				},
				pull_request: { number: 15, title: "Add dark mode" },
			});
			const syncRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "pull_request",
					"X-Hub-Signature-256": await signGitHubBody(syncBody, TEST_GH_SECRET),
				},
				body: syncBody,
			});
			expect(syncRes.status).toBe(200);
			expect(await syncRes.json()).toEqual({
				ok: true,
				ignored: true,
				action: "synchronize",
			});
			expect(calls).toHaveLength(0);
		} finally {
			restore();
		}
	});

	it("silently ignores unauthorized Telegram users", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const restore = mockExternalFetch(calls);
		try {
			const res = await exports.default.fetch("https://example.com/telegram/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Telegram-Bot-Api-Secret-Token": TEST_TG_SECRET,
				},
				body: JSON.stringify({
					update_id: 99,
					message: {
						message_id: 1,
						chat: { id: 999_999, type: "private" },
						from: { id: 999_999 },
						text: "/repos",
					},
				}),
			});
			expect(res.status).toBe(200);
			expect(calls).toHaveLength(0);
		} finally {
			restore();
		}
	});

	it("notifies once when all PR check runs pass and deduplicates check_suite + notifies on new commit", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const sha1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const sha2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
		let currentSha = sha1;
		let checkRunsState: Array<{
			id: number;
			name: string;
			status: string;
			conclusion: string | null;
		}> = [
			{ id: 1, name: "Workers Builds: upatto-admin", status: "completed", conclusion: "success" },
			{ id: 2, name: "Workers Builds: upatto-root", status: "in_progress", conclusion: null },
			{ id: 3, name: "Workers Builds: upatto-web", status: "queued", conclusion: null },
		];

		const restore = mockExternalFetch(calls, (url) => {
			if (url.endsWith("/app/installations/321/access_tokens")) {
				return Response.json({ token: "ghs_test_token" });
			}
			if (url.includes(`/repos/octocat/demo/commits/${currentSha}/pulls`)) {
				return Response.json([
					{
						number: 27,
						title: "Merge dev into main",
						state: "open",
						html_url: "https://github.com/octocat/demo/pull/27",
						draft: false,
						user: { login: "alice", html_url: "https://github.com/alice" },
						head: { ref: "dev", sha: currentSha },
						base: { ref: "main" },
					},
				]);
			}
			if (url.includes(`/repos/octocat/demo/commits/${currentSha}/check-runs`)) {
				return Response.json({
					total_count: checkRunsState.length,
					check_runs: checkRunsState,
				});
			}
			if (url.endsWith(`/repos/octocat/demo/commits/${currentSha}/status`)) {
				// GitHub returns state: "pending" when total_count is 0
				return Response.json({ state: "pending", total_count: 0, statuses: [] });
			}
			return new Response("Not found", { status: 404 });
		});

		try {
			await env.DB.prepare(
				`INSERT INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
				 VALUES (?1, ?2, ?3, ?4)`,
			)
				.bind(String(TEST_USER_ID), 777_777, "octocat/demo", new Date().toISOString())
				.run();

			// 1. First check finishes while others are still running -> no alert
			const firstBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_run: {
					id: 1,
					name: "Workers Builds: upatto-admin",
					head_sha: sha1,
					status: "completed",
					conclusion: "success",
				},
			});
			const firstRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_run",
					"X-Hub-Signature-256": await signGitHubBody(firstBody, TEST_GH_SECRET),
				},
				body: firstBody,
			});
			expect(firstRes.status).toBe(200);
			expect(await firstRes.json()).toEqual({
				ok: true,
				ignored: true,
				reason: "check_run_pending",
			});
			expect(calls).toHaveLength(0);

			// 2. All 3 checks complete successfully -> sends one alert
			checkRunsState = [
				{ id: 1, name: "Workers Builds: upatto-admin", status: "completed", conclusion: "success" },
				{ id: 2, name: "Workers Builds: upatto-root", status: "completed", conclusion: "success" },
				{ id: 3, name: "Workers Builds: upatto-web", status: "completed", conclusion: "success" },
			];
			const thirdBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_run: {
					id: 3,
					name: "Workers Builds: upatto-web",
					head_sha: sha1,
					status: "completed",
					conclusion: "success",
				},
			});
			const thirdRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_run",
					"X-Hub-Signature-256": await signGitHubBody(thirdBody, TEST_GH_SECRET),
				},
				body: thirdBody,
			});
			expect(thirdRes.status).toBe(200);
			expect(await thirdRes.json()).toEqual({ ok: true, notified: 1 });
			expect(calls).toHaveLength(1);
			const alertText = String(calls[0]?.body.text);
			expect(alertText).toContain("All Checks Passed");
			expect(alertText).toContain("#27 Merge dev into main");
			expect(alertText).toContain("3 passed");
			expect(alertText).toContain("Workers Builds: upatto-admin");
			expect(alertText).toContain("Workers Builds: upatto-root");
			expect(alertText).toContain("Workers Builds: upatto-web");

			// 3. Follow-up check_suite completed for the same commit -> deduplicated
			calls.length = 0;
			const suiteBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_suite: {
					id: 99,
					head_sha: sha1,
					status: "completed",
					conclusion: "success",
				},
			});
			const suiteRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_suite",
					"X-Hub-Signature-256": await signGitHubBody(suiteBody, TEST_GH_SECRET),
				},
				body: suiteBody,
			});
			expect(suiteRes.status).toBe(200);
			expect(await suiteRes.json()).toEqual({
				ok: true,
				ignored: true,
				reason: "already_notified",
			});
			expect(calls).toHaveLength(0);

			// 4. New commit pushed to the same PR and all checks pass -> sends new alert
			currentSha = sha2;
			const newCommitBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_suite: {
					id: 100,
					head_sha: sha2,
					status: "completed",
					conclusion: "success",
				},
			});
			const newCommitRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_suite",
					"X-Hub-Signature-256": await signGitHubBody(newCommitBody, TEST_GH_SECRET),
				},
				body: newCommitBody,
			});
			expect(newCommitRes.status).toBe(200);
			expect(await newCommitRes.json()).toEqual({ ok: true, notified: 1 });
			expect(calls).toHaveLength(1);
		} finally {
			restore();
		}
	});

	it("waits for commit statuses as well as check runs and supports status webhooks", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const sha = "cccccccccccccccccccccccccccccccccccccccc";
		let statusState = "pending";

		const restore = mockExternalFetch(calls, (url) => {
			if (url.endsWith("/app/installations/321/access_tokens")) {
				return Response.json({ token: "ghs_test_token" });
			}
			if (url.includes(`/repos/octocat/demo/commits/${sha}/pulls`)) {
				return Response.json([
					{
						number: 18,
						title: "Add CI status check",
						state: "open",
						html_url: "https://github.com/octocat/demo/pull/18",
						user: { login: "bob" },
						head: { ref: "feat/ci", sha },
						base: { ref: "main" },
					},
				]);
			}
			if (url.includes(`/repos/octocat/demo/commits/${sha}/check-runs`)) {
				return Response.json({
					total_count: 1,
					check_runs: [{ id: 1, name: "Lint & Test", status: "completed", conclusion: "success" }],
				});
			}
			if (url.endsWith(`/repos/octocat/demo/commits/${sha}/status`)) {
				return Response.json({
					state: statusState,
					total_count: 1,
					statuses: [{ context: "ci/deploy-preview", state: statusState }],
				});
			}
			return new Response("Not found", { status: 404 });
		});

		try {
			await env.DB.prepare(
				`INSERT INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
				 VALUES (?1, ?2, ?3, ?4)`,
			)
				.bind(String(TEST_USER_ID), 777_777, "octocat/demo", new Date().toISOString())
				.run();

			// Check run passes, but commit status is still pending -> do not notify yet
			const checkRunBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_run: {
					id: 1,
					name: "Lint & Test",
					head_sha: sha,
					status: "completed",
					conclusion: "success",
				},
			});
			const checkRunRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_run",
					"X-Hub-Signature-256": await signGitHubBody(checkRunBody, TEST_GH_SECRET),
				},
				body: checkRunBody,
			});
			expect(checkRunRes.status).toBe(200);
			expect(await checkRunRes.json()).toEqual({
				ok: true,
				ignored: true,
				reason: "status_pending",
			});
			expect(calls).toHaveLength(0);

			// Commit status succeeds -> notify with both check run and commit status
			statusState = "success";
			const statusBody = JSON.stringify({
				sha,
				state: "success",
				context: "ci/deploy-preview",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
			});
			const statusRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "status",
					"X-Hub-Signature-256": await signGitHubBody(statusBody, TEST_GH_SECRET),
				},
				body: statusBody,
			});
			expect(statusRes.status).toBe(200);
			expect(await statusRes.json()).toEqual({ ok: true, notified: 1 });
			expect(calls).toHaveLength(1);
			const text = String(calls[0]?.body.text);
			expect(text).toContain("2 passed");
			expect(text).toContain("Lint &amp; Test");
			expect(text).toContain("ci/deploy-preview");
		} finally {
			restore();
		}
	});

	it("notifies on direct push checks (pass, fail, rerun) and ignores repos with no checks", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const mainSha = "1111111111111111111111111111111111111111";
		const emptySha = "2222222222222222222222222222222222222222";
		const skippedSha = "3333333333333333333333333333333333333333";

		let mainCheckRuns: Array<{
			id: number;
			name: string;
			status: string;
			conclusion: string | null;
			html_url?: string;
		}> = [
			{
				id: 10,
				name: "Workers Builds: upatto-web",
				status: "completed",
				conclusion: "failure",
				html_url: "https://github.com/octocat/demo/runs/10",
			},
			{ id: 11, name: "Workers Builds: upatto-admin", status: "in_progress", conclusion: null },
		];

		const restore = mockExternalFetch(calls, (url) => {
			if (url.endsWith("/app/installations/321/access_tokens")) {
				return Response.json({ token: "ghs_test_token" });
			}
			if (url.includes("/pulls")) {
				return Response.json([]);
			}
			if (url.includes(`/commits/${mainSha}/check-runs`)) {
				return Response.json({
					total_count: mainCheckRuns.length,
					check_runs: mainCheckRuns,
				});
			}
			if (url.includes(`/commits/${mainSha}/check-suites`)) {
				return Response.json({
					total_count: 1,
					check_suites: [
						{
							id: 500,
							head_branch: "main",
							head_sha: mainSha,
							status: "completed",
							head_commit: {
								id: mainSha,
								message: "Deploy hotfix for <auth>\n\nExtra details",
								author: { name: "Abrar" },
							},
						},
					],
				});
			}
			if (url.includes(`/commits/${emptySha}/check-runs`)) {
				return Response.json({ total_count: 0, check_runs: [] });
			}
			if (url.includes(`/commits/${skippedSha}/check-runs`)) {
				return Response.json({
					total_count: 1,
					check_runs: [{ id: 99, name: "Docs only", status: "completed", conclusion: "skipped" }],
				});
			}
			if (url.endsWith("/status")) {
				return Response.json({ state: "pending", total_count: 0, statuses: [] });
			}
			return new Response("Not found", { status: 404 });
		});

		try {
			await env.DB.prepare(
				`INSERT INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
				 VALUES (?1, ?2, ?3, ?4)`,
			)
				.bind(String(TEST_USER_ID), 777_777, "octocat/demo", new Date().toISOString())
				.run();

			// 1. Check 1 fails while check 2 is still running -> waits, no alert yet
			const failEarlyBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_run: {
					id: 10,
					name: "Workers Builds: upatto-web",
					head_sha: mainSha,
					status: "completed",
					conclusion: "failure",
					check_suite: { head_branch: "main", head_sha: mainSha },
				},
			});
			const failEarlyRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_run",
					"X-Hub-Signature-256": await signGitHubBody(failEarlyBody, TEST_GH_SECRET),
				},
				body: failEarlyBody,
			});
			expect(failEarlyRes.status).toBe(200);
			expect(await failEarlyRes.json()).toEqual({
				ok: true,
				ignored: true,
				reason: "check_run_pending",
			});
			expect(calls).toHaveLength(0);

			// 2. Check 2 finishes with success -> notifies once with Push Checks Failed
			mainCheckRuns = [
				{
					id: 10,
					name: "Workers Builds: upatto-web",
					status: "completed",
					conclusion: "failure",
					html_url: "https://github.com/octocat/demo/runs/10",
				},
				{
					id: 11,
					name: "Workers Builds: upatto-admin",
					status: "completed",
					conclusion: "success",
				},
			];
			const finishBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_run: {
					id: 11,
					name: "Workers Builds: upatto-admin",
					head_sha: mainSha,
					status: "completed",
					conclusion: "success",
					check_suite: { head_branch: "main", head_sha: mainSha },
				},
			});
			const finishRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_run",
					"X-Hub-Signature-256": await signGitHubBody(finishBody, TEST_GH_SECRET),
				},
				body: finishBody,
			});
			expect(finishRes.status).toBe(200);
			expect(await finishRes.json()).toEqual({ ok: true, notified: 1 });
			expect(calls).toHaveLength(1);
			const failText = String(calls[0]?.body.text);
			expect(failText).toContain("❌ Push Checks Failed");
			expect(failText).toContain("1111111 Deploy hotfix for &lt;auth&gt;");
			expect(failText).toContain("<b>Branch:</b> <code>main</code>");
			expect(failText).toContain("<b>Author:</b> <code>Abrar</code>");
			expect(failText).toContain("<b>Checks:</b> 1 failed, 1 passed");
			expect(failText).toContain(
				'• ✗ <a href="https://github.com/octocat/demo/runs/10">Workers Builds: upatto-web</a>',
			);
			expect(failText).toContain("• ✓ Workers Builds: upatto-admin");

			// 3. Follow-up check_suite completed for the exact same failure result -> deduplicated
			calls.length = 0;
			const dupSuiteBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_suite: {
					id: 500,
					head_branch: "main",
					head_sha: mainSha,
					status: "completed",
					conclusion: "failure",
				},
			});
			const dupSuiteRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_suite",
					"X-Hub-Signature-256": await signGitHubBody(dupSuiteBody, TEST_GH_SECRET),
				},
				body: dupSuiteBody,
			});
			expect(dupSuiteRes.status).toBe(200);
			expect(await dupSuiteRes.json()).toEqual({
				ok: true,
				ignored: true,
				reason: "already_notified",
			});
			expect(calls).toHaveLength(0);

			// 4. Failed check is re-run (new check_run id) and passes -> sends Push Checks Passed
			mainCheckRuns = [
				{
					id: 12,
					name: "Workers Builds: upatto-web",
					status: "completed",
					conclusion: "success",
				},
				{
					id: 11,
					name: "Workers Builds: upatto-admin",
					status: "completed",
					conclusion: "success",
				},
			];
			const rerunBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_run: {
					id: 12,
					name: "Workers Builds: upatto-web",
					head_sha: mainSha,
					status: "completed",
					conclusion: "success",
					check_suite: { head_branch: "main", head_sha: mainSha },
				},
			});
			const rerunRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_run",
					"X-Hub-Signature-256": await signGitHubBody(rerunBody, TEST_GH_SECRET),
				},
				body: rerunBody,
			});
			expect(rerunRes.status).toBe(200);
			expect(await rerunRes.json()).toEqual({ ok: true, notified: 1 });
			expect(calls).toHaveLength(1);
			expect(String(calls[0]?.body.text)).toContain("✅ Push Checks Passed");
			expect(String(calls[0]?.body.text)).toContain("<b>Checks:</b> 2 passed");

			// 5. Commit with no checks configured -> ignored
			calls.length = 0;
			const emptySuiteBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_suite: {
					id: 501,
					head_branch: "main",
					head_sha: emptySha,
					status: "completed",
					conclusion: "neutral",
				},
			});
			const emptySuiteRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_suite",
					"X-Hub-Signature-256": await signGitHubBody(emptySuiteBody, TEST_GH_SECRET),
				},
				body: emptySuiteBody,
			});
			expect(emptySuiteRes.status).toBe(200);
			expect(await emptySuiteRes.json()).toEqual({
				ok: true,
				ignored: true,
				reason: "no_checks",
			});
			expect(calls).toHaveLength(0);

			// 6. Commit with only skipped checks -> ignored
			const skippedBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_run: {
					id: 99,
					name: "Docs only",
					head_sha: skippedSha,
					status: "completed",
					conclusion: "skipped",
				},
			});
			const skippedRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_run",
					"X-Hub-Signature-256": await signGitHubBody(skippedBody, TEST_GH_SECRET),
				},
				body: skippedBody,
			});
			expect(skippedRes.status).toBe(200);
			expect(await skippedRes.json()).toEqual({
				ok: true,
				ignored: true,
				reason: "no_actionable_checks",
			});
			expect(calls).toHaveLength(0);
		} finally {
			restore();
		}
	});

	it("waits for pending commit statuses even when another status failed and notifies on PR failure", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const sha = "4444444444444444444444444444444444444444";
		let secondStatusState = "pending";

		const restore = mockExternalFetch(calls, (url) => {
			if (url.endsWith("/app/installations/321/access_tokens")) {
				return Response.json({ token: "ghs_test_token" });
			}
			if (url.includes(`/repos/octocat/demo/commits/${sha}/pulls`)) {
				return Response.json([
					{
						number: 41,
						title: "Refactor billing",
						state: "open",
						html_url: "https://github.com/octocat/demo/pull/41",
						user: { login: "bob" },
						head: { ref: "feat/billing", sha },
						base: { ref: "main" },
					},
				]);
			}
			if (url.includes(`/repos/octocat/demo/commits/${sha}/check-runs`)) {
				return Response.json({ total_count: 0, check_runs: [] });
			}
			if (url.endsWith(`/repos/octocat/demo/commits/${sha}/status`)) {
				return Response.json({
					state: "failure",
					total_count: 2,
					statuses: [
						{
							context: "ci/tests",
							state: "failure",
							target_url: "https://ci.example.com/builds/41",
						},
						{ context: "ci/lint", state: secondStatusState },
					],
				});
			}
			return new Response("Not found", { status: 404 });
		});

		try {
			await env.DB.prepare(
				`INSERT INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
				 VALUES (?1, ?2, ?3, ?4)`,
			)
				.bind(String(TEST_USER_ID), 777_777, "octocat/demo", new Date().toISOString())
				.run();

			// First status fails while second status is still pending -> waits
			const firstStatusBody = JSON.stringify({
				sha,
				state: "failure",
				context: "ci/tests",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
			});
			const firstRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "status",
					"X-Hub-Signature-256": await signGitHubBody(firstStatusBody, TEST_GH_SECRET),
				},
				body: firstStatusBody,
			});
			expect(firstRes.status).toBe(200);
			expect(await firstRes.json()).toEqual({
				ok: true,
				ignored: true,
				reason: "status_pending",
			});
			expect(calls).toHaveLength(0);

			// Second status succeeds -> now all statuses are done -> sends PR Checks Failed
			secondStatusState = "success";
			const secondStatusBody = JSON.stringify({
				sha,
				state: "success",
				context: "ci/lint",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
			});
			const secondRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "status",
					"X-Hub-Signature-256": await signGitHubBody(secondStatusBody, TEST_GH_SECRET),
				},
				body: secondStatusBody,
			});
			expect(secondRes.status).toBe(200);
			expect(await secondRes.json()).toEqual({ ok: true, notified: 1 });
			expect(calls).toHaveLength(1);
			const text = String(calls[0]?.body.text);
			expect(text).toContain("❌ PR Checks Failed");
			expect(text).toContain("#41 Refactor billing");
			expect(text).toContain("<b>Checks:</b> 1 failed, 1 passed");
			expect(text).toContain('• ✗ <a href="https://ci.example.com/builds/41">ci/tests</a>');
			expect(text).toContain("• ✓ ci/lint");
		} finally {
			restore();
		}
	});

	it("still notifies on check_run when Commit statuses permission returns 403 for both direct push and PR commits", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const prSha = "dddddddddddddddddddddddddddddddddddddddd";
		const mainSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

		const restore = mockExternalFetch(calls, (url) => {
			if (url.endsWith("/app/installations/321/access_tokens")) {
				return Response.json({ token: "ghs_test_token" });
			}
			if (url.includes(`/repos/octocat/demo/commits/${mainSha}/pulls`)) {
				return Response.json([]);
			}
			if (url.includes(`/repos/octocat/demo/commits/${prSha}/pulls`)) {
				return Response.json([
					{
						number: 30,
						title: "Release fix",
						state: "open",
						html_url: "https://github.com/octocat/demo/pull/30",
						user: { login: "alice" },
						head: { ref: "fix/release", sha: prSha },
						base: { ref: "main" },
					},
				]);
			}
			if (url.includes(`/repos/octocat/demo/commits/${mainSha}/check-runs`)) {
				return Response.json({
					total_count: 1,
					check_runs: [{ id: 1, name: "Build", status: "completed", conclusion: "success" }],
				});
			}
			if (url.includes(`/repos/octocat/demo/commits/${prSha}/check-runs`)) {
				return Response.json({
					total_count: 1,
					check_runs: [{ id: 2, name: "Build", status: "completed", conclusion: "success" }],
				});
			}
			if (url.endsWith("/status")) {
				return new Response("Resource not accessible by integration", { status: 403 });
			}
			return new Response("Not found", { status: 404 });
		});

		try {
			await env.DB.prepare(
				`INSERT INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
				 VALUES (?1, ?2, ?3, ?4)`,
			)
				.bind(String(TEST_USER_ID), 777_777, "octocat/demo", new Date().toISOString())
				.run();

			// Direct push to main (no open PR) with 403 on /status -> notifies with Push Checks Passed
			const mainBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_run: {
					id: 1,
					name: "Build",
					head_sha: mainSha,
					status: "completed",
					conclusion: "success",
					check_suite: { head_branch: "main", head_sha: mainSha },
				},
			});
			const mainRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_run",
					"X-Hub-Signature-256": await signGitHubBody(mainBody, TEST_GH_SECRET),
				},
				body: mainBody,
			});
			expect(mainRes.status).toBe(200);
			expect(await mainRes.json()).toEqual({ ok: true, notified: 1 });
			expect(calls).toHaveLength(1);
			expect(String(calls[0]?.body.text)).toContain("✅ Push Checks Passed");
			expect(String(calls[0]?.body.text)).toContain("Commit eeeeeee");
			expect(String(calls[0]?.body.text)).toContain("<b>Branch:</b> <code>main</code>");

			// PR commit with 403 on /status -> still notifies using check_runs
			calls.length = 0;
			const prBody = JSON.stringify({
				action: "completed",
				installation: { id: 321 },
				repository: { id: 777_777, full_name: "octocat/demo", owner: { login: "octocat" } },
				check_run: {
					id: 2,
					name: "Build",
					head_sha: prSha,
					status: "completed",
					conclusion: "success",
				},
			});
			const prRes = await exports.default.fetch("https://example.com/github/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "check_run",
					"X-Hub-Signature-256": await signGitHubBody(prBody, TEST_GH_SECRET),
				},
				body: prBody,
			});
			expect(prRes.status).toBe(200);
			expect(await prRes.json()).toEqual({ ok: true, notified: 1 });
			expect(calls).toHaveLength(1);
			expect(String(calls[0]?.body.text)).toContain("✅ All Checks Passed");
		} finally {
			restore();
		}
	});

	it("handles /issues and /prs commands across subscribed repos and excludes PRs from /issues", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const restore = mockExternalFetch(calls, (url) => {
			if (url.endsWith("/app/installations/321/access_tokens")) {
				return Response.json({ token: "ghs_test_token" });
			}
			if (url.includes("/repos/octocat/alpha/issues?state=open")) {
				return Response.json([
					{
						number: 12,
						title: "Crash on <startup>",
						html_url: "https://github.com/octocat/alpha/issues/12",
						user: { login: "alice" },
						labels: [{ name: "bug" }],
					},
					{
						number: 11,
						title: "PR returned by issues endpoint",
						html_url: "https://github.com/octocat/alpha/pull/11",
						user: { login: "bob" },
						pull_request: { url: "https://api.github.com/repos/octocat/alpha/pulls/11" },
					},
				]);
			}
			if (url.includes("/repos/octocat/beta/issues?state=open")) {
				return Response.json([
					{
						number: 3,
						title: "Add docs",
						html_url: "https://github.com/octocat/beta/issues/3",
						user: { login: "charlie" },
						labels: [],
					},
				]);
			}
			if (url.includes("/repos/octocat/alpha/pulls?state=open")) {
				return Response.json([
					{
						number: 11,
						title: "Fix startup crash",
						html_url: "https://github.com/octocat/alpha/pull/11",
						draft: false,
						user: { login: "bob" },
						head: { ref: "fix/startup" },
						base: { ref: "main" },
					},
				]);
			}
			if (url.includes("/repos/octocat/beta/pulls?state=open")) {
				return Response.json([
					{
						number: 5,
						title: "WIP: New theme",
						html_url: "https://github.com/octocat/beta/pull/5",
						draft: true,
						user: { login: "alice" },
						head: { ref: "feat/theme" },
						base: { ref: "dev" },
					},
				]);
			}
			return new Response("Not found", { status: 404 });
		});

		try {
			const now = new Date().toISOString();
			await env.DB.batch([
				env.DB.prepare(
					`INSERT INTO repo_cache (repo_id, full_name, installation_id, is_private, html_url, updated_at)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
				).bind(101, "octocat/alpha", 321, 0, "https://github.com/octocat/alpha", now),
				env.DB.prepare(
					`INSERT INTO repo_cache (repo_id, full_name, installation_id, is_private, html_url, updated_at)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
				).bind(102, "octocat/beta", 321, 1, "https://github.com/octocat/beta", now),
				env.DB.prepare(
					`INSERT INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
					 VALUES (?1, ?2, ?3, ?4)`,
				).bind(String(TEST_USER_ID), 101, "octocat/alpha", now),
				env.DB.prepare(
					`INSERT INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
					 VALUES (?1, ?2, ?3, ?4)`,
				).bind(String(TEST_USER_ID), 102, "octocat/beta", now),
			]);

			// /issues command
			const issuesRes = await exports.default.fetch("https://example.com/telegram/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Telegram-Bot-Api-Secret-Token": TEST_TG_SECRET,
				},
				body: JSON.stringify({
					update_id: 200,
					message: {
						message_id: 10,
						chat: { id: TEST_USER_ID, type: "private" },
						from: { id: TEST_USER_ID },
						text: "/issues",
					},
				}),
			});
			expect(issuesRes.status).toBe(200);
			const issuesMsg = calls.find((c) => c.url.endsWith("/sendMessage"));
			expect(issuesMsg).toBeDefined();
			const issuesText = String(issuesMsg?.body.text);
			expect(issuesText).toContain("Open Issues (2 across 2 repos)");
			expect(issuesText).toContain("#12 Crash on &lt;startup&gt;");
			expect(issuesText).toContain("#3 Add docs");
			expect(issuesText).not.toContain("PR returned by issues endpoint");

			// /prs command
			calls.length = 0;
			const prsRes = await exports.default.fetch("https://example.com/telegram/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Telegram-Bot-Api-Secret-Token": TEST_TG_SECRET,
				},
				body: JSON.stringify({
					update_id: 201,
					message: {
						message_id: 11,
						chat: { id: TEST_USER_ID, type: "private" },
						from: { id: TEST_USER_ID },
						text: "/prs",
					},
				}),
			});
			expect(prsRes.status).toBe(200);
			const prsMsg = calls.find((c) => c.url.endsWith("/sendMessage"));
			expect(prsMsg).toBeDefined();
			const prsText = String(prsMsg?.body.text);
			expect(prsText).toContain("Open Pull Requests (2 across 2 repos)");
			expect(prsText).toContain("#11 Fix startup crash");
			expect(prsText).toContain("<code>fix/startup</code> → <code>main</code>");
			expect(prsText).toContain("📝 ");
			expect(prsText).toContain("#5 WIP: New theme");

			// Inline button callback switching to open issues edits the message in place
			calls.length = 0;
			const cbRes = await exports.default.fetch("https://example.com/telegram/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Telegram-Bot-Api-Secret-Token": TEST_TG_SECRET,
				},
				body: JSON.stringify({
					update_id: 202,
					callback_query: {
						id: "cb-issues",
						from: { id: TEST_USER_ID },
						message: {
							message_id: 11,
							chat: { id: TEST_USER_ID, type: "private" },
						},
						data: "i:0",
					},
				}),
			});
			expect(cbRes.status).toBe(200);
			expect(calls.some((c) => c.url.endsWith("/editMessageText"))).toBe(true);
			expect(calls.some((c) => c.url.endsWith("/answerCallbackQuery"))).toBe(true);
		} finally {
			restore();
		}
	});

	it("returns helpful empty state for /issues and /prs when no repos are subscribed", async () => {
		const calls: Array<RecordedFetchCall> = [];
		const restore = mockExternalFetch(calls);
		try {
			const res = await exports.default.fetch("https://example.com/telegram/webhook", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Telegram-Bot-Api-Secret-Token": TEST_TG_SECRET,
				},
				body: JSON.stringify({
					update_id: 203,
					message: {
						message_id: 12,
						chat: { id: TEST_USER_ID, type: "private" },
						from: { id: TEST_USER_ID },
						text: "/prs",
					},
				}),
			});
			expect(res.status).toBe(200);
			expect(String(calls[0]?.body.text)).toContain("You are not tracking any repositories yet");
		} finally {
			restore();
		}
	});
});

describe("Telegram formatting helpers", () => {
	it("builds paginated inline keyboards keeping callback_data under 64 bytes", () => {
		const repos = Array.from({ length: 10 }, (_, idx) => ({
			repo_id: 1_000_000 + idx,
			full_name: `very-long-organization-name/very-long-repository-name-${idx}`,
			installation_id: 1,
			is_private: idx % 2,
			html_url: `https://github.com/org/repo-${idx}`,
			updated_at: "2026-12-29T00:00:00Z",
		}));
		const view = buildRepoPickerView(repos, new Set([1_000_001]), 0);
		expect(view.text).toContain("Tracking <b>1</b> of <b>10</b> repos");
		for (const row of view.replyMarkup.inline_keyboard) {
			for (const button of row) {
				if (button.callback_data) {
					expect(new TextEncoder().encode(button.callback_data).length).toBeLessThanOrEqual(64);
				}
			}
		}
	});

	it("escapes HTML in GitHub issue notifications", () => {
		const formatted = formatIssueNotification({
			action: "opened",
			repository: { id: 1, full_name: "me/app" },
			issue: {
				number: 12,
				title: "Error in <a & b>",
				html_url: "https://github.com/me/app/issues/12",
				body: "Expected 1 < 2 & 3 > 2",
				user: { login: "dev" },
				labels: [{ name: "urgent" }],
			},
		});
		expect(formatted.html).toContain("#12 Error in &lt;a &amp; b&gt;");
		expect(formatted.html).toContain("Expected 1 &lt; 2 &amp; 3 &gt; 2");
		expect(formatted.html).toContain("<b>Author:</b> <code>dev</code>");
		expect(formatted.html).not.toContain("@dev");
		expect(formatted.html).toContain("\n\n<a href=");
		expect(formatted.replyMarkup?.inline_keyboard[0][0].url).toBe(
			"https://github.com/me/app/issues/12",
		);
	});

	it("links PR author to GitHub without Telegram @ mention and adds spacing", () => {
		const formatted = formatPullRequestNotification({
			action: "opened",
			repository: { id: 1, full_name: "obvash/Upatto-frontend" },
			pull_request: {
				number: 27,
				title: "Merge dev into main",
				html_url: "https://github.com/obvash/Upatto-frontend/pull/27",
				user: {
					login: "abrar-raad1705",
					html_url: "https://github.com/abrar-raad1705",
				},
				head: { ref: "dev" },
				base: { ref: "main" },
			},
		});
		expect(formatted.html).toBe(
			[
				"<b>🟢 New Pull Request</b>",
				"",
				'<a href="https://github.com/obvash/Upatto-frontend/pull/27">#27 Merge dev into main</a>',
				"",
				"<b>Repo:</b> <code>obvash/Upatto-frontend</code>",
				'<b>Author:</b> <a href="https://github.com/abrar-raad1705">abrar-raad1705</a>',
				"<b>Branch:</b> <code>dev</code> → <code>main</code>",
			].join("\n"),
		);
		expect(formatted.html).not.toContain("@abrar");
	});

	it("formats PR all-checks-passed notifications with HTML escaping and check list capping", () => {
		const formatted = formatPullRequestChecksPassedNotification(
			"obvash/Upatto-frontend",
			{
				number: 27,
				title: "Merge <dev> into main",
				html_url: "https://github.com/obvash/Upatto-frontend/pull/27",
				draft: false,
				user: {
					login: "abrar-raad1705",
					html_url: "https://github.com/abrar-raad1705",
				},
				head: { ref: "dev" },
				base: { ref: "main" },
			},
			{
				completed: true,
				outcome: "passed",
				allPassed: true,
				passedCount: 9,
				failedCount: 0,
				cancelledOrActionCount: 0,
				skippedOrNeutralCount: 1,
				resultKey: "abc",
				checks: [
					{ name: "Workers Builds: upatto-admin", status: "success" },
					{ name: "Workers Builds: upatto-root", status: "success" },
					{ name: "Workers Builds: upatto-web", status: "success" },
					{ name: "Lint & Typecheck", status: "success" },
					{ name: "Unit <tests>", status: "success" },
					{ name: "E2E", status: "success" },
					{ name: "Security", status: "success" },
					{ name: "Optional Docs", status: "skipped" },
					{ name: "Extra Check 1", status: "success" },
					{ name: "Extra Check 2", status: "success" },
				],
			},
		);
		expect(formatted.html).toContain("<b>✅ All Checks Passed</b>");
		expect(formatted.html).toContain("#27 Merge &lt;dev&gt; into main");
		expect(formatted.html).toContain("<b>Checks:</b> 9 passed, 1 skipped/neutral");
		expect(formatted.html).toContain("• ✓ Lint &amp; Typecheck");
		expect(formatted.html).toContain("• ✓ Unit &lt;tests&gt;");
		expect(formatted.html).toContain("• ⊘ Optional Docs (skipped)");
		expect(formatted.html).toContain("• …and 2 more");
		expect(formatted.html).not.toContain("Extra Check 1");
		expect(formatted.replyMarkup?.inline_keyboard[0][0].url).toBe(
			"https://github.com/obvash/Upatto-frontend/pull/27",
		);
	});

	it("formats push commit check results for passed, failed, and cancelled outcomes", () => {
		const failed = formatCommitChecksNotification(
			"obvash/Upatto-frontend",
			{
				sha: "abcdef1234567890abcdef1234567890abcdef12",
				branch: "main",
				commitMessage: "Fix <redirect> loop\n\nDetailed body",
				author: {
					login: "abrar-raad1705",
					htmlUrl: "https://github.com/abrar-raad1705",
				},
			},
			{
				completed: true,
				outcome: "failed",
				allPassed: false,
				passedCount: 1,
				failedCount: 2,
				cancelledOrActionCount: 0,
				skippedOrNeutralCount: 0,
				resultKey: "def",
				checks: [
					{
						name: "Build & Deploy",
						status: "failure",
						url: "https://github.com/obvash/Upatto-frontend/runs/1",
					},
					{
						name: "E2E",
						status: "timed_out",
						url: "https://github.com/obvash/Upatto-frontend/runs/2",
					},
					{ name: "Lint", status: "success" },
				],
			},
		);
		expect(failed.html).toContain("<b>❌ Push Checks Failed</b>");
		expect(failed.html).toContain(
			'<a href="https://github.com/obvash/Upatto-frontend/commit/abcdef1234567890abcdef1234567890abcdef12">abcdef1 Fix &lt;redirect&gt; loop</a>',
		);
		expect(failed.html).toContain("<b>Branch:</b> <code>main</code>");
		expect(failed.html).toContain(
			'<b>Author:</b> <a href="https://github.com/abrar-raad1705">abrar-raad1705</a>',
		);
		expect(failed.html).toContain("<b>Checks:</b> 2 failed, 1 passed");
		expect(failed.html).toContain(
			'• ✗ <a href="https://github.com/obvash/Upatto-frontend/runs/1">Build &amp; Deploy</a>',
		);
		expect(failed.html).toContain(
			'• ✗ <a href="https://github.com/obvash/Upatto-frontend/runs/2">E2E</a> (timed out)',
		);
		expect(failed.replyMarkup?.inline_keyboard[0][0].url).toBe(
			"https://github.com/obvash/Upatto-frontend/commit/abcdef1234567890abcdef1234567890abcdef12",
		);

		const cancelled = formatPullRequestChecksNotification(
			"obvash/Upatto-frontend",
			{
				number: 12,
				title: "Update deps",
				html_url: "https://github.com/obvash/Upatto-frontend/pull/12",
				draft: true,
				user: { login: "alice" },
			},
			{
				completed: true,
				outcome: "cancelled",
				allPassed: false,
				passedCount: 1,
				failedCount: 0,
				cancelledOrActionCount: 1,
				skippedOrNeutralCount: 0,
				resultKey: "ghi",
				checks: [
					{ name: "CI", status: "cancelled" },
					{ name: "Lint", status: "success" },
				],
			},
		);
		expect(cancelled.html).toContain("<b>⚠️ PR Checks Cancelled (Draft)</b>");
		expect(cancelled.html).toContain("<b>Checks:</b> 1 cancelled, 1 passed");
		expect(cancelled.html).toContain("• ⚠ CI (cancelled)");
	});

	it("paginates open issues and PR views and renders failed repo warnings", () => {
		const issues = Array.from({ length: 12 }, (_, idx) => ({
			repoFullName: idx < 6 ? "octocat/alpha" : "octocat/beta",
			number: 100 - idx,
			title: `Issue #${idx} <tag>`,
			htmlUrl: `https://github.com/octocat/repo/issues/${100 - idx}`,
			authorLogin: "alice",
			labels: ["bug"],
		}));
		const page0 = buildOpenIssuesView(issues, 3, ["octocat/broken"], 0);
		expect(page0.text).toContain("Open Issues (12 across 3 repos) — Page 1/2");
		expect(page0.text).toContain("Issue #0 &lt;tag&gt;");
		expect(page0.text).not.toContain("Issue #10");
		expect(page0.text).toContain("Could not fetch: <code>octocat/broken</code>");
		expect(page0.replyMarkup.inline_keyboard[0].some((b) => b.callback_data === "i:1")).toBe(true);

		const page1 = buildOpenIssuesView(issues, 3, [], 1);
		expect(page1.text).toContain("Page 2/2");
		expect(page1.text).toContain("Issue #10");
		expect(page1.replyMarkup.inline_keyboard[0].some((b) => b.callback_data === "i:0")).toBe(true);

		const emptyPrs = buildOpenPullRequestsView([], 2, [], 0);
		expect(emptyPrs.text).toContain("No open pull requests across your <b>2</b> subscribed repos.");
	});
});
