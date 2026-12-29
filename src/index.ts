import { env } from "cloudflare:workers";
import { timingSafeEqualStrings, verifyGitHubSignature } from "./crypto.ts";
import { listSubscriberChatIdsForRepo, updateSubscriptionRepoName } from "./db.ts";
import {
	isGitHubIssuePayload,
	isGitHubPullRequestPayload,
	parseAllowedGitHubAccounts,
	parseNotifyActions,
} from "./github.ts";
import { logError, logInfo, logWarn } from "./logger.ts";
import type { InlineKeyboardMarkup, TelegramUpdate } from "./telegram.ts";
import {
	formatIssueNotification,
	formatPullRequestNotification,
	handleTelegramUpdate,
	sendTelegramMessage,
} from "./telegram.ts";

const MAX_WEBHOOK_BYTES = 5 * 1024 * 1024;

function isPayloadTooLarge(request: Request): boolean {
	const contentLength = request.headers.get("Content-Length");
	if (!contentLength) {
		return false;
	}
	const parsed = Number.parseInt(contentLength, 10);
	return Number.isFinite(parsed) && parsed > MAX_WEBHOOK_BYTES;
}

async function handleTelegramWebhook(request: Request): Promise<Response> {
	const providedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
	if (
		!providedSecret ||
		!(await timingSafeEqualStrings(providedSecret, env.TELEGRAM_WEBHOOK_SECRET))
	) {
		logWarn("rejected Telegram webhook with invalid secret token");
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	if (isPayloadTooLarge(request)) {
		return Response.json({ error: "Payload too large" }, { status: 413 });
	}

	let update: TelegramUpdate;
	try {
		update = await request.json<TelegramUpdate>();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	await handleTelegramUpdate(update, env);
	return Response.json({ ok: true });
}

async function handleGitHubWebhook(request: Request): Promise<Response> {
	if (isPayloadTooLarge(request)) {
		return Response.json({ error: "Payload too large" }, { status: 413 });
	}

	const rawBody = await request.text();
	const signature = request.headers.get("X-Hub-Signature-256");
	const valid = await verifyGitHubSignature(rawBody, signature, env.GITHUB_WEBHOOK_SECRET);
	if (!valid) {
		logWarn("rejected GitHub webhook with invalid signature");
		return Response.json({ error: "Invalid signature" }, { status: 401 });
	}

	const event = request.headers.get("X-GitHub-Event") ?? "";
	const deliveryId = request.headers.get("X-GitHub-Delivery") ?? "";

	if (event === "ping") {
		logInfo("received GitHub ping event", { deliveryId });
		return Response.json({ ok: true, event: "ping" });
	}

	if (event !== "issues" && event !== "pull_request") {
		return Response.json({ ok: true, ignored: true, event });
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	let action: string;
	let repoId: number | undefined;
	let repoFullName: string | undefined;
	let ownerLogin: string;
	let notification: { html: string; replyMarkup?: InlineKeyboardMarkup };

	if (event === "issues") {
		if (!isGitHubIssuePayload(parsed)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		action = (parsed.action ?? "").toLowerCase();
		repoId = parsed.repository?.id;
		repoFullName = parsed.repository?.full_name;
		ownerLogin = (
			parsed.repository?.owner?.login ??
			repoFullName?.split("/")[0] ??
			""
		).toLowerCase();
		notification = formatIssueNotification(parsed);
	} else {
		if (!isGitHubPullRequestPayload(parsed)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		action = (parsed.action ?? "").toLowerCase();
		repoId = parsed.repository?.id;
		repoFullName = parsed.repository?.full_name;
		ownerLogin = (
			parsed.repository?.owner?.login ??
			repoFullName?.split("/")[0] ??
			""
		).toLowerCase();
		notification = formatPullRequestNotification(parsed);
	}

	const notifyActions = parseNotifyActions(env.NOTIFY_ACTIONS);
	if (!notifyActions.has(action)) {
		return Response.json({ ok: true, ignored: true, action });
	}

	if (repoId === undefined) {
		return Response.json({ error: "Missing repository.id" }, { status: 400 });
	}

	const allowedAccounts = parseAllowedGitHubAccounts(env.ALLOWED_GITHUB_ACCOUNTS);
	if (allowedAccounts.size === 0 || !ownerLogin || !allowedAccounts.has(ownerLogin)) {
		logWarn("ignored webhook from non-allowlisted GitHub account", {
			deliveryId,
			repoId,
			account: ownerLogin || null,
		});
		return Response.json({ ok: true, ignored: true, reason: "account_not_allowed" });
	}

	if (repoFullName) {
		await updateSubscriptionRepoName(env.DB, repoId, repoFullName);
	}

	const chatIds = await listSubscriberChatIdsForRepo(env.DB, repoId);
	if (chatIds.length === 0) {
		logInfo("no subscribers for GitHub event", {
			deliveryId,
			repoId,
			repoFullName: repoFullName ?? null,
			action,
		});
		return Response.json({ ok: true, notified: 0 });
	}

	const results = await Promise.allSettled(
		chatIds.map((chatId) =>
			sendTelegramMessage(
				env.TELEGRAM_BOT_TOKEN,
				chatId,
				notification.html,
				notification.replyMarkup,
			),
		),
	);

	let sent = 0;
	for (const result of results) {
		if (result.status === "fulfilled") {
			sent++;
		} else {
			logError("failed to deliver Telegram notification", {
				deliveryId,
				repoId,
				error: result.reason instanceof Error ? result.reason.message : String(result.reason),
			});
		}
	}

	logInfo("processed GitHub webhook", {
		deliveryId,
		repoId,
		repoFullName: repoFullName ?? null,
		action,
		subscribers: chatIds.length,
		notified: sent,
	});

	if (sent === 0 && chatIds.length > 0) {
		return Response.json({ ok: false, error: "Failed to deliver notifications" }, { status: 502 });
	}

	return Response.json({ ok: true, notified: sent });
}

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		try {
			if (request.method === "GET" && url.pathname === "/health") {
				return Response.json({ ok: true });
			}
			if (request.method === "POST" && url.pathname === "/telegram/webhook") {
				return await handleTelegramWebhook(request);
			}
			if (request.method === "POST" && url.pathname === "/github/webhook") {
				return await handleGitHubWebhook(request);
			}
			return Response.json({ error: "Not found" }, { status: 404 });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logError("unhandled Worker error", {
				method: request.method,
				path: url.pathname,
				error: message,
			});
			return Response.json({ error: "Internal server error" }, { status: 500 });
		}
	},
} satisfies ExportedHandler;
