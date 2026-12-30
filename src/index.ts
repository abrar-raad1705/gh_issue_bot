import { env } from "cloudflare:workers";
import { timingSafeEqualStrings, verifyGitHubSignature } from "./crypto.ts";
import {
	claimPrChecksNotification,
	getCachedRepoById,
	hasNotifiedPrChecks,
	listSubscriberChatIdsForRepo,
	releasePrChecksNotification,
	updateSubscriptionRepoName,
} from "./db.ts";
import type { GitHubCheckTriggerEvent } from "./github.ts";
import {
	evaluateCommitChecks,
	getInstallationAccessToken,
	isGitHubCheckRunPayload,
	isGitHubCheckSuitePayload,
	isGitHubIssuePayload,
	isGitHubPullRequestPayload,
	isGitHubStatusPayload,
	isPassingCheckConclusion,
	isValidCommitSha,
	isValidRepoFullName,
	listOpenPullRequestsForCommit,
	parseAllowedGitHubAccounts,
	parseNotifyActions,
} from "./github.ts";
import { logError, logInfo, logWarn } from "./logger.ts";
import type { InlineKeyboardMarkup, TelegramUpdate } from "./telegram.ts";
import {
	formatIssueNotification,
	formatPullRequestChecksPassedNotification,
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

function isGitHubCheckTriggerEvent(event: string): event is GitHubCheckTriggerEvent {
	return event === "check_run" || event === "check_suite" || event === "status";
}

async function handleGitHubCheckEvent(
	event: GitHubCheckTriggerEvent,
	parsed: unknown,
	deliveryId: string,
): Promise<Response> {
	let repoId: number | undefined;
	let repoFullName: string | undefined;
	let ownerLogin: string;
	let headSha: string | undefined;
	let installationId: number | undefined;

	if (event === "check_run") {
		if (!isGitHubCheckRunPayload(parsed)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		const action = (parsed.action ?? "").toLowerCase();
		if (action !== "completed") {
			return Response.json({ ok: true, ignored: true, event, action });
		}
		if (!isPassingCheckConclusion(parsed.check_run?.conclusion)) {
			return Response.json({
				ok: true,
				ignored: true,
				event,
				conclusion: parsed.check_run?.conclusion ?? null,
			});
		}
		repoId = parsed.repository?.id;
		repoFullName = parsed.repository?.full_name;
		ownerLogin = (
			parsed.repository?.owner?.login ??
			repoFullName?.split("/")[0] ??
			""
		).toLowerCase();
		headSha = parsed.check_run?.head_sha ?? parsed.check_run?.check_suite?.head_sha;
		installationId = parsed.installation?.id;
	} else if (event === "check_suite") {
		if (!isGitHubCheckSuitePayload(parsed)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		const action = (parsed.action ?? "").toLowerCase();
		if (action !== "completed") {
			return Response.json({ ok: true, ignored: true, event, action });
		}
		if (!isPassingCheckConclusion(parsed.check_suite?.conclusion)) {
			return Response.json({
				ok: true,
				ignored: true,
				event,
				conclusion: parsed.check_suite?.conclusion ?? null,
			});
		}
		repoId = parsed.repository?.id;
		repoFullName = parsed.repository?.full_name;
		ownerLogin = (
			parsed.repository?.owner?.login ??
			repoFullName?.split("/")[0] ??
			""
		).toLowerCase();
		headSha = parsed.check_suite?.head_sha;
		installationId = parsed.installation?.id;
	} else {
		if (!isGitHubStatusPayload(parsed)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		const state = (parsed.state ?? "").toLowerCase();
		if (state !== "success") {
			return Response.json({ ok: true, ignored: true, event, state });
		}
		repoId = parsed.repository?.id;
		repoFullName = parsed.repository?.full_name;
		ownerLogin = (
			parsed.repository?.owner?.login ??
			repoFullName?.split("/")[0] ??
			""
		).toLowerCase();
		headSha = parsed.sha;
		installationId = parsed.installation?.id;
	}

	if (repoId === undefined) {
		return Response.json({ error: "Missing repository.id" }, { status: 400 });
	}
	if (!isValidRepoFullName(repoFullName)) {
		return Response.json({ error: "Missing or invalid repository.full_name" }, { status: 400 });
	}
	if (!isValidCommitSha(headSha)) {
		return Response.json({ error: "Missing or invalid commit sha" }, { status: 400 });
	}

	const allowedAccounts = parseAllowedGitHubAccounts(env.ALLOWED_GITHUB_ACCOUNTS);
	if (allowedAccounts.size === 0 || !ownerLogin || !allowedAccounts.has(ownerLogin)) {
		logWarn("ignored webhook from non-allowlisted GitHub account", {
			deliveryId,
			event,
			repoId,
			account: ownerLogin || null,
		});
		return Response.json({ ok: true, ignored: true, reason: "account_not_allowed" });
	}

	await updateSubscriptionRepoName(env.DB, repoId, repoFullName);

	const chatIds = await listSubscriberChatIdsForRepo(env.DB, repoId);
	if (chatIds.length === 0) {
		logInfo("no subscribers for GitHub check event", {
			deliveryId,
			event,
			repoId,
			repoFullName,
			headSha,
		});
		return Response.json({ ok: true, notified: 0 });
	}

	if (installationId === undefined) {
		const cachedRepo = await getCachedRepoById(env.DB, repoId);
		installationId = cachedRepo?.installation_id;
	}
	if (installationId === undefined) {
		logWarn("missing installation id for GitHub check event", {
			deliveryId,
			event,
			repoId,
			repoFullName,
			headSha,
		});
		return Response.json({ ok: true, ignored: true, reason: "missing_installation_id" });
	}

	const installationToken = await getInstallationAccessToken(
		env.GITHUB_APP_ID,
		env.GITHUB_APP_PRIVATE_KEY,
		installationId,
	);

	const openPrs = await listOpenPullRequestsForCommit(installationToken, repoFullName, headSha);
	if (openPrs.length === 0) {
		logInfo("no open pull requests match commit for check event", {
			deliveryId,
			event,
			repoId,
			repoFullName,
			headSha,
		});
		return Response.json({ ok: true, ignored: true, reason: "no_open_pr_for_commit" });
	}

	const pendingPrs = [];
	for (const pr of openPrs) {
		if (!(await hasNotifiedPrChecks(env.DB, repoId, pr.number, headSha))) {
			pendingPrs.push(pr);
		}
	}
	if (pendingPrs.length === 0) {
		return Response.json({ ok: true, ignored: true, reason: "already_notified" });
	}

	const evaluation = await evaluateCommitChecks(installationToken, repoFullName, headSha, event);
	if (!evaluation.allPassed) {
		logInfo("PR checks not all passed yet", {
			deliveryId,
			event,
			repoId,
			repoFullName,
			headSha,
			reason: evaluation.reason,
		});
		return Response.json({
			ok: true,
			ignored: true,
			reason: evaluation.reason ?? "checks_not_all_passed",
		});
	}

	let totalSent = 0;
	let attemptedPrs = 0;
	let failedPrs = 0;

	for (const pr of pendingPrs) {
		const claimed = await claimPrChecksNotification(env.DB, repoId, pr.number, headSha);
		if (!claimed) {
			continue;
		}
		attemptedPrs++;

		const notification = formatPullRequestChecksPassedNotification(repoFullName, pr, evaluation);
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

		let sentForPr = 0;
		for (const result of results) {
			if (result.status === "fulfilled") {
				sentForPr++;
			} else {
				logError("failed to deliver Telegram notification", {
					deliveryId,
					event,
					repoId,
					prNumber: pr.number,
					error: result.reason instanceof Error ? result.reason.message : String(result.reason),
				});
			}
		}

		if (sentForPr === 0 && chatIds.length > 0) {
			failedPrs++;
			await releasePrChecksNotification(env.DB, repoId, pr.number, headSha);
		} else {
			totalSent += sentForPr;
			logInfo("processed PR checks passed notification", {
				deliveryId,
				event,
				repoId,
				repoFullName,
				prNumber: pr.number,
				headSha,
				subscribers: chatIds.length,
				notified: sentForPr,
			});
		}
	}

	if (attemptedPrs === 0) {
		return Response.json({ ok: true, ignored: true, reason: "already_notified" });
	}
	if (failedPrs === attemptedPrs) {
		return Response.json({ ok: false, error: "Failed to deliver notifications" }, { status: 502 });
	}

	return Response.json({ ok: true, notified: totalSent });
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

	if (event !== "issues" && event !== "pull_request" && !isGitHubCheckTriggerEvent(event)) {
		return Response.json({ ok: true, ignored: true, event });
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	if (isGitHubCheckTriggerEvent(event)) {
		return await handleGitHubCheckEvent(event, parsed, deliveryId);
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
