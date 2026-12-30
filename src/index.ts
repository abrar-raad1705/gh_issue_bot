import { env } from "cloudflare:workers";
import { timingSafeEqualStrings, verifyGitHubSignature } from "./crypto.ts";
import {
	claimCommitChecksNotification,
	getCachedRepoById,
	hasNotifiedCommitChecks,
	listSubscriberChatIdsForRepo,
	releaseCommitChecksNotification,
	updateSubscriptionRepoName,
} from "./db.ts";
import type { CommitCheckContext, GitHubCheckTriggerEvent } from "./github.ts";
import {
	evaluateCommitChecks,
	fetchCommitContextFromCheckSuites,
	getInstallationAccessToken,
	isGitHubCheckRunPayload,
	isGitHubCheckSuitePayload,
	isGitHubIssuePayload,
	isGitHubPullRequestPayload,
	isGitHubStatusPayload,
	isValidCommitSha,
	isValidRepoFullName,
	listOpenPullRequestsForCommit,
	parseAllowedGitHubAccounts,
	parseNotifyActions,
} from "./github.ts";
import type { LogFields } from "./logger.ts";
import { logError, logInfo, logWarn } from "./logger.ts";
import type { InlineKeyboardMarkup, TelegramUpdate } from "./telegram.ts";
import {
	formatCommitChecksNotification,
	formatIssueNotification,
	formatPullRequestChecksNotification,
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
	let branch: string | undefined;
	let commitMessage: string | undefined;
	let commitAuthor: CommitCheckContext["author"];
	let commitHtmlUrl: string | undefined;

	if (event === "check_run") {
		if (!isGitHubCheckRunPayload(parsed)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		const action = (parsed.action ?? "").toLowerCase();
		if (action !== "completed") {
			return Response.json({ ok: true, ignored: true, event, action });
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
		branch = parsed.check_run?.check_suite?.head_branch ?? undefined;
	} else if (event === "check_suite") {
		if (!isGitHubCheckSuitePayload(parsed)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		const action = (parsed.action ?? "").toLowerCase();
		if (action !== "completed") {
			return Response.json({ ok: true, ignored: true, event, action });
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
		branch = parsed.check_suite?.head_branch ?? undefined;
		commitMessage = parsed.check_suite?.head_commit?.message;
		const authorName =
			parsed.check_suite?.head_commit?.author?.name ??
			parsed.check_suite?.head_commit?.committer?.name;
		if (authorName) {
			commitAuthor = { name: authorName };
		}
	} else {
		if (!isGitHubStatusPayload(parsed)) {
			return Response.json({ error: "Invalid payload" }, { status: 400 });
		}
		const state = (parsed.state ?? "").toLowerCase();
		if (state === "pending" || state.length === 0) {
			return Response.json({ ok: true, ignored: true, event, state: state || null });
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
		const normalizedSha = headSha?.toLowerCase();
		const matchingBranch = parsed.branches?.find(
			(item) => item.commit?.sha?.toLowerCase() === normalizedSha && item.name,
		);
		branch = matchingBranch?.name ?? parsed.branches?.[0]?.name;
		commitMessage = parsed.commit?.commit?.message;
		commitHtmlUrl = parsed.commit?.html_url;
		const authorLogin = parsed.commit?.author?.login;
		const authorUrl = parsed.commit?.author?.html_url;
		const authorName = parsed.commit?.commit?.author?.name;
		if (authorLogin || authorName) {
			commitAuthor = {
				...(authorLogin ? { login: authorLogin } : null),
				...(authorUrl ? { htmlUrl: authorUrl } : null),
				...(authorName ? { name: authorName } : null),
			};
		}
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

	const evaluation = await evaluateCommitChecks(installationToken, repoFullName, headSha, event);
	if (!evaluation.completed) {
		logInfo("commit checks not completed yet", {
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
			reason: evaluation.reason ?? "checks_not_completed",
		});
	}

	const openPrs = await listOpenPullRequestsForCommit(installationToken, repoFullName, headSha);

	let totalSent = 0;
	let attemptedTargets = 0;
	let failedTargets = 0;

	const deliverTargetNotification = async (
		targetKey: string,
		notification: { html: string; replyMarkup?: InlineKeyboardMarkup },
		logFields: LogFields,
	): Promise<void> => {
		const claimed = await claimCommitChecksNotification(
			env.DB,
			repoId,
			targetKey,
			headSha,
			evaluation.resultKey,
		);
		if (!claimed) {
			return;
		}
		attemptedTargets++;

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

		let sentForTarget = 0;
		for (const result of results) {
			if (result.status === "fulfilled") {
				sentForTarget++;
			} else {
				logError("failed to deliver Telegram notification", {
					deliveryId,
					event,
					repoId,
					targetKey,
					error: result.reason instanceof Error ? result.reason.message : String(result.reason),
				});
			}
		}

		if (sentForTarget === 0 && chatIds.length > 0) {
			failedTargets++;
			await releaseCommitChecksNotification(
				env.DB,
				repoId,
				targetKey,
				headSha,
				evaluation.resultKey,
			);
		} else {
			totalSent += sentForTarget;
			logInfo("processed commit checks notification", {
				deliveryId,
				event,
				repoId,
				repoFullName,
				targetKey,
				headSha,
				outcome: evaluation.outcome ?? null,
				subscribers: chatIds.length,
				notified: sentForTarget,
				...logFields,
			});
		}
	};

	if (openPrs.length > 0) {
		for (const pr of openPrs) {
			const targetKey = `pr:${pr.number}`;
			if (await hasNotifiedCommitChecks(env.DB, repoId, targetKey, headSha, evaluation.resultKey)) {
				continue;
			}
			const notification = formatPullRequestChecksNotification(repoFullName, pr, evaluation);
			await deliverTargetNotification(targetKey, notification, { prNumber: pr.number });
		}
	} else {
		const targetKey = "commit";
		if (
			!(await hasNotifiedCommitChecks(env.DB, repoId, targetKey, headSha, evaluation.resultKey))
		) {
			if (!branch || !commitMessage || !commitAuthor) {
				const suiteContext = await fetchCommitContextFromCheckSuites(
					installationToken,
					repoFullName,
					headSha,
				);
				branch ??= suiteContext.branch;
				commitMessage ??= suiteContext.commitMessage;
				commitAuthor ??= suiteContext.author;
			}

			const commitContext: CommitCheckContext = {
				sha: headSha,
				...(branch ? { branch } : null),
				...(commitMessage ? { commitMessage } : null),
				...(commitAuthor ? { author: commitAuthor } : null),
				...(commitHtmlUrl ? { htmlUrl: commitHtmlUrl } : null),
			};
			const notification = formatCommitChecksNotification(repoFullName, commitContext, evaluation);
			await deliverTargetNotification(targetKey, notification, { branch: branch ?? null });
		}
	}

	if (attemptedTargets === 0) {
		return Response.json({ ok: true, ignored: true, reason: "already_notified" });
	}
	if (failedTargets === attemptedTargets) {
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
