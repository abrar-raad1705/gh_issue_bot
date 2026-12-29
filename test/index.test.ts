import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	buildRepoPickerView,
	formatIssueNotification,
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

function mockExternalFetch(calls: Array<RecordedFetchCall>): () => void {
	const originalFetch = globalThis.fetch;
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = getRequestUrl(input);
		if (url.startsWith("https://api.telegram.org/")) {
			const parsed: unknown = init?.body ? JSON.parse(String(init.body)) : {};
			calls.push({ url, body: parseTelegramBody(parsed) });
			return Response.json({ ok: true, result: {} });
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
});
