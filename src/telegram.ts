import type { CachedRepo, SubscriptionRow } from "./db.ts";
import {
	getCachedRepoById,
	listCachedRepos,
	listSubscriptionsForChat,
	removeSubscription,
	syncCachedRepos,
	toggleSubscription,
} from "./db.ts";
import type {
	CheckSummaryItem,
	CommitCheckContext,
	CommitChecksEvaluation,
	GitHubIssueWebhookPayload,
	GitHubOpenIssueItem,
	GitHubOpenPullRequestItem,
	GitHubPullRequestSummary,
	GitHubPullRequestWebhookPayload,
	RepoFetchTarget,
} from "./github.ts";
import {
	fetchAllInstallationRepos,
	fetchOpenIssuesForRepos,
	fetchOpenPullRequestsForRepos,
} from "./github.ts";
import { logError, logInfo, logWarn } from "./logger.ts";

const PAGE_SIZE = 8;
const ITEMS_PAGE_SIZE = 10;
const MAX_BODY_PREVIEW = 280;
const MAX_CHECKS_DISPLAYED = 8;
const MAX_ITEM_TITLE_LENGTH = 90;
const MAX_INLINE_LABELS = 3;

export interface InlineKeyboardButton {
	text: string;
	callback_data?: string;
	url?: string;
}

export interface InlineKeyboardMarkup {
	inline_keyboard: Array<Array<InlineKeyboardButton>>;
}

export interface TelegramUser {
	id: number;
	username?: string;
	first_name?: string;
}

export interface TelegramChat {
	id: number;
	type: string;
}

export interface TelegramMessage {
	message_id: number;
	chat: TelegramChat;
	from?: TelegramUser;
	text?: string;
}

export interface TelegramCallbackQuery {
	id: string;
	from: TelegramUser;
	message?: TelegramMessage;
	data?: string;
}

export interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
	callback_query?: TelegramCallbackQuery;
}

interface TelegramApiResponse {
	ok: boolean;
	description?: string;
}

interface SendMessagePayload {
	chat_id: string | number;
	text: string;
	parse_mode: "HTML";
	disable_web_page_preview: boolean;
	reply_markup?: InlineKeyboardMarkup;
}

interface EditMessagePayload {
	chat_id: number;
	message_id: number;
	text: string;
	parse_mode: "HTML";
	disable_web_page_preview: boolean;
	reply_markup?: InlineKeyboardMarkup;
}

interface AnswerCallbackPayload {
	callback_query_id: string;
	text?: string;
}

type TelegramMethodPayload = SendMessagePayload | EditMessagePayload | AnswerCallbackPayload;

export function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function formatAuthor(user: { login?: string; html_url?: string } | undefined): string {
	const login = user?.login?.trim() || "unknown";
	const url = user?.html_url?.trim();
	if (url && (url.startsWith("https://") || url.startsWith("http://"))) {
		return `<a href="${escapeHtml(url)}">${escapeHtml(login)}</a>`;
	}
	return `<code>${escapeHtml(login)}</code>`;
}

function truncateText(text: string, maxLength: number): string {
	const cleaned = text.replaceAll("\r\n", "\n").trim();
	if (cleaned.length <= maxLength) {
		return cleaned;
	}
	return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function parseAllowedUserIds(raw: string | undefined): Set<string> {
	if (!raw) {
		return new Set();
	}
	return new Set(
		raw
			.split(",")
			.map((id) => id.trim())
			.filter((id) => /^\d+$/.test(id)),
	);
}

function isAuthorizedUser(userId: number | undefined, allowlistRaw: string | undefined): boolean {
	if (userId === undefined) {
		return false;
	}
	const allowlist = parseAllowedUserIds(allowlistRaw);
	if (allowlist.size === 0) {
		logWarn("ALLOWED_TELEGRAM_USER_IDS is empty; denying all bot commands");
		return false;
	}
	return allowlist.has(String(userId));
}

async function callTelegramApi(
	botToken: string,
	method: string,
	payload: TelegramMethodPayload,
	allowNotModified = false,
): Promise<void> {
	const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});

	const body = await response.json<TelegramApiResponse>();
	if (!response.ok || !body.ok) {
		if (
			allowNotModified &&
			typeof body.description === "string" &&
			body.description.toLowerCase().includes("message is not modified")
		) {
			return;
		}
		throw new Error(
			`Telegram API ${method} failed (${response.status}): ${body.description ?? "unknown error"}`,
		);
	}
}

export async function sendTelegramMessage(
	botToken: string,
	chatId: string | number,
	html: string,
	replyMarkup?: InlineKeyboardMarkup,
): Promise<void> {
	await callTelegramApi(botToken, "sendMessage", {
		chat_id: chatId,
		text: html,
		parse_mode: "HTML",
		disable_web_page_preview: true,
		...(replyMarkup ? { reply_markup: replyMarkup } : null),
	});
}

async function editTelegramMessage(
	botToken: string,
	chatId: number,
	messageId: number,
	html: string,
	replyMarkup?: InlineKeyboardMarkup,
): Promise<void> {
	await callTelegramApi(
		botToken,
		"editMessageText",
		{
			chat_id: chatId,
			message_id: messageId,
			text: html,
			parse_mode: "HTML",
			disable_web_page_preview: true,
			...(replyMarkup ? { reply_markup: replyMarkup } : null),
		},
		true,
	);
}

async function answerCallbackQuery(
	botToken: string,
	callbackQueryId: string,
	text?: string,
): Promise<void> {
	await callTelegramApi(botToken, "answerCallbackQuery", {
		callback_query_id: callbackQueryId,
		...(text ? { text } : null),
	});
}

export function buildRepoPickerView(
	repos: Array<CachedRepo>,
	subscribedIds: Set<number>,
	requestedPage: number,
): { text: string; replyMarkup: InlineKeyboardMarkup } {
	if (repos.length === 0) {
		return {
			text: [
				"<b>No repositories found</b>",
				"",
				"Install your GitHub App on at least one repository, then tap <b>Refresh</b>.",
			].join("\n"),
			replyMarkup: {
				inline_keyboard: [[{ text: "🔄 Refresh from GitHub", callback_data: "r:0" }]],
			},
		};
	}

	const totalPages = Math.max(1, Math.ceil(repos.length / PAGE_SIZE));
	const page = Math.min(Math.max(0, requestedPage), totalPages - 1);
	const slice = repos.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

	const rows: Array<Array<InlineKeyboardButton>> = slice.map((repo) => {
		const isSub = subscribedIds.has(repo.repo_id);
		const icon = isSub ? "✅" : "⬜";
		const visibility = repo.is_private === 1 ? " 🔒" : "";
		return [
			{
				text: `${icon} ${repo.full_name}${visibility}`,
				callback_data: `t:${repo.repo_id}:${page}`,
			},
		];
	});

	const navRow: Array<InlineKeyboardButton> = [];
	if (page > 0) {
		navRow.push({ text: "⬅️ Prev", callback_data: `p:${page - 1}` });
	}
	navRow.push({ text: `Page ${page + 1}/${totalPages}`, callback_data: `p:${page}` });
	if (page < totalPages - 1) {
		navRow.push({ text: "Next ➡️", callback_data: `p:${page + 1}` });
	}
	rows.push(navRow, [{ text: "🔄 Refresh from GitHub", callback_data: `r:${page}` }]);

	const text = [
		"<b>GitHub Repositories</b>",
		"",
		`Tracking <b>${subscribedIds.size}</b> of <b>${repos.length}</b> repos.`,
		"Tap a repo to toggle alerts:",
	].join("\n");

	return { text, replyMarkup: { inline_keyboard: rows } };
}

export function buildSubscriptionsView(subscriptions: Array<SubscriptionRow>): {
	text: string;
	replyMarkup: InlineKeyboardMarkup;
} {
	if (subscriptions.length === 0) {
		return {
			text: [
				"<b>Subscribed Repositories</b>",
				"",
				"You are not tracking any repositories yet.",
			].join("\n"),
			replyMarkup: {
				inline_keyboard: [[{ text: "Browse Repositories", callback_data: "p:0" }]],
			},
		};
	}

	const rows: Array<Array<InlineKeyboardButton>> = subscriptions.map((sub) => [
		{
			text: `🔕 Unmute ${sub.repo_full_name}`,
			callback_data: `u:${sub.repo_id}`,
		},
	]);
	rows.push(
		[
			{ text: "🟢 Open Issues", callback_data: "i:0" },
			{ text: "🟣 Open PRs", callback_data: "pr:0" },
		],
		[{ text: "➕ Add / Manage Repos", callback_data: "p:0" }],
	);

	const lines = [
		`<b>Subscribed Repositories (${subscriptions.length})</b>`,
		"",
		...subscriptions.map((sub) => `• <code>${escapeHtml(sub.repo_full_name)}</code>`),
	];
	return { text: lines.join("\n"), replyMarkup: { inline_keyboard: rows } };
}

function formatHttpLink(url: string, label: string): string {
	const trimmed = url.trim();
	if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
		return `<a href="${escapeHtml(trimmed)}">${escapeHtml(label)}</a>`;
	}
	return `<b>${escapeHtml(label)}</b>`;
}

function buildOpenItemsView<T extends { repoFullName: string }>(options: {
	heading: string;
	emptyLabel: string;
	callbackPrefix: "i" | "pr";
	switchButton: InlineKeyboardButton;
	items: Array<T>;
	subscribedRepoCount: number;
	failedRepos: Array<string>;
	requestedPage: number;
	formatLine: (item: T) => string;
}): { text: string; replyMarkup: InlineKeyboardMarkup } {
	const {
		heading,
		emptyLabel,
		callbackPrefix,
		switchButton,
		items,
		subscribedRepoCount,
		failedRepos,
		requestedPage,
		formatLine,
	} = options;
	const repoWord = subscribedRepoCount === 1 ? "repo" : "repos";

	if (subscribedRepoCount === 0) {
		return {
			text: [
				`<b>${heading}</b>`,
				"",
				"You are not tracking any repositories yet. Use /repos to pick repositories first.",
			].join("\n"),
			replyMarkup: {
				inline_keyboard: [[{ text: "Browse Repositories", callback_data: "p:0" }]],
			},
		};
	}

	if (items.length === 0) {
		const lines = [
			`<b>${heading}</b>`,
			"",
			`No open ${emptyLabel} across your <b>${subscribedRepoCount}</b> subscribed ${repoWord}.`,
		];
		if (failedRepos.length > 0) {
			lines.push(
				"",
				`⚠️ Could not fetch: ${failedRepos.map((repo) => `<code>${escapeHtml(repo)}</code>`).join(", ")}`,
			);
		}
		return {
			text: lines.join("\n"),
			replyMarkup: {
				inline_keyboard: [
					[{ text: "🔄 Refresh", callback_data: `${callbackPrefix}:0` }, switchButton],
				],
			},
		};
	}

	const totalPages = Math.max(1, Math.ceil(items.length / ITEMS_PAGE_SIZE));
	const page = Math.min(Math.max(0, requestedPage), totalPages - 1);
	const slice = items.slice(page * ITEMS_PAGE_SIZE, (page + 1) * ITEMS_PAGE_SIZE);

	const repoCounts = new Map<string, number>();
	for (const item of items) {
		repoCounts.set(item.repoFullName, (repoCounts.get(item.repoFullName) ?? 0) + 1);
	}

	const pageSuffix = totalPages > 1 ? ` — Page ${page + 1}/${totalPages}` : "";
	const lines = [
		`<b>${heading} (${items.length} across ${subscribedRepoCount} ${repoWord})${pageSuffix}</b>`,
	];

	let currentRepo = "";
	for (const item of slice) {
		if (item.repoFullName !== currentRepo) {
			currentRepo = item.repoFullName;
			const count = repoCounts.get(currentRepo) ?? 0;
			lines.push("", `<b><code>${escapeHtml(currentRepo)}</code> (${count})</b>`);
		}
		lines.push(formatLine(item));
	}

	if (failedRepos.length > 0) {
		lines.push(
			"",
			`⚠️ Could not fetch: ${failedRepos.map((repo) => `<code>${escapeHtml(repo)}</code>`).join(", ")}`,
		);
	}

	const rows: Array<Array<InlineKeyboardButton>> = [];
	if (totalPages > 1) {
		const navRow: Array<InlineKeyboardButton> = [];
		if (page > 0) {
			navRow.push({ text: "⬅️ Prev", callback_data: `${callbackPrefix}:${page - 1}` });
		}
		navRow.push({
			text: `Page ${page + 1}/${totalPages}`,
			callback_data: `${callbackPrefix}:${page}`,
		});
		if (page < totalPages - 1) {
			navRow.push({ text: "Next ➡️", callback_data: `${callbackPrefix}:${page + 1}` });
		}
		rows.push(navRow);
	}
	rows.push([{ text: "🔄 Refresh", callback_data: `${callbackPrefix}:${page}` }, switchButton]);

	return { text: lines.join("\n"), replyMarkup: { inline_keyboard: rows } };
}

export function buildOpenIssuesView(
	items: Array<GitHubOpenIssueItem>,
	subscribedRepoCount: number,
	failedRepos: Array<string>,
	requestedPage: number,
): { text: string; replyMarkup: InlineKeyboardMarkup } {
	return buildOpenItemsView({
		heading: "🟢 Open Issues",
		emptyLabel: "issues",
		callbackPrefix: "i",
		switchButton: { text: "🟣 Open PRs", callback_data: "pr:0" },
		items,
		subscribedRepoCount,
		failedRepos,
		requestedPage,
		formatLine: (issue) => {
			const title = truncateText(issue.title, MAX_ITEM_TITLE_LENGTH);
			const link = formatHttpLink(issue.htmlUrl, `#${issue.number} ${title}`);
			const labels = issue.labels
				.slice(0, MAX_INLINE_LABELS)
				.map((label) => `<code>${escapeHtml(truncateText(label, 24))}</code>`)
				.join(" ");
			const labelSuffix = labels ? ` ${labels}` : "";
			return `• ${link} — ${escapeHtml(issue.authorLogin)}${labelSuffix}`;
		},
	});
}

export function buildOpenPullRequestsView(
	items: Array<GitHubOpenPullRequestItem>,
	subscribedRepoCount: number,
	failedRepos: Array<string>,
	requestedPage: number,
): { text: string; replyMarkup: InlineKeyboardMarkup } {
	return buildOpenItemsView({
		heading: "🟣 Open Pull Requests",
		emptyLabel: "pull requests",
		callbackPrefix: "pr",
		switchButton: { text: "🟢 Open Issues", callback_data: "i:0" },
		items,
		subscribedRepoCount,
		failedRepos,
		requestedPage,
		formatLine: (pr) => {
			const draftPrefix = pr.draft ? "📝 " : "";
			const title = truncateText(pr.title, MAX_ITEM_TITLE_LENGTH);
			const link = formatHttpLink(pr.htmlUrl, `#${pr.number} ${title}`);
			const branchInfo =
				pr.headRef && pr.baseRef
					? ` (<code>${escapeHtml(truncateText(pr.headRef, 30))}</code> → <code>${escapeHtml(truncateText(pr.baseRef, 30))}</code>)`
					: "";
			return `• ${draftPrefix}${link}${branchInfo} — ${escapeHtml(pr.authorLogin)}`;
		},
	});
}

export function formatIssueNotification(payload: GitHubIssueWebhookPayload): {
	html: string;
	replyMarkup?: InlineKeyboardMarkup;
} {
	const action = payload.action ?? "opened";
	const repoName = payload.repository?.full_name ?? "unknown/repo";
	const issueNumber = payload.issue?.number;
	const issueTitle = payload.issue?.title ?? "(untitled issue)";
	const issueUrl = payload.issue?.html_url;
	const labels = (payload.issue?.labels ?? [])
		.map((label) => label.name?.trim())
		.filter((name): name is string => Boolean(name));

	const numberPrefix = issueNumber !== undefined ? `#${issueNumber} ` : "";
	let heading: string;
	switch (action.toLowerCase()) {
		case "opened": {
			heading = "🟢 New GitHub Issue";
			break;
		}
		case "reopened": {
			heading = "🔁 GitHub Issue Reopened";
			break;
		}
		case "closed": {
			heading = "🔴 GitHub Issue Closed";
			break;
		}
		default: {
			heading = `GitHub Issue ${escapeHtml(action)}`;
		}
	}

	const titleHtml = issueUrl
		? `<a href="${escapeHtml(issueUrl)}">${escapeHtml(`${numberPrefix}${issueTitle}`)}</a>`
		: `<b>${escapeHtml(`${numberPrefix}${issueTitle}`)}</b>`;

	const lines = [
		`<b>${heading}</b>`,
		"",
		titleHtml,
		"",
		`<b>Repo:</b> <code>${escapeHtml(repoName)}</code>`,
		`<b>Author:</b> ${formatAuthor(payload.issue?.user)}`,
	];

	if (labels.length > 0) {
		lines.push(
			`<b>Labels:</b> ${labels.map((label) => `<code>${escapeHtml(label)}</code>`).join(", ")}`,
		);
	}

	const rawBody = payload.issue?.body;
	if (typeof rawBody === "string" && rawBody.trim().length > 0) {
		const preview = truncateText(rawBody, MAX_BODY_PREVIEW);
		lines.push("", `<blockquote>${escapeHtml(preview)}</blockquote>`);
	}

	const replyMarkup: InlineKeyboardMarkup | undefined = issueUrl
		? {
				inline_keyboard: [[{ text: "Open Issue on GitHub", url: issueUrl }]],
			}
		: undefined;

	return { html: lines.join("\n"), replyMarkup };
}

export function formatPullRequestNotification(payload: GitHubPullRequestWebhookPayload): {
	html: string;
	replyMarkup?: InlineKeyboardMarkup;
} {
	const action = (payload.action ?? "opened").toLowerCase();
	const repoName = payload.repository?.full_name ?? "unknown/repo";
	const pr = payload.pull_request;
	const prNumber = pr?.number;
	const prTitle = pr?.title ?? "(untitled pull request)";
	const prUrl = pr?.html_url;
	const labels = (pr?.labels ?? [])
		.map((label) => label.name?.trim())
		.filter((name): name is string => Boolean(name));

	let heading: string;
	if (action === "opened") {
		heading = pr?.draft ? "📝 New Draft Pull Request" : "🟢 New Pull Request";
	} else if (action === "reopened") {
		heading = "🔁 Pull Request Reopened";
	} else if (action === "closed") {
		heading = pr?.merged ? "🟣 Pull Request Merged" : "🔴 Pull Request Closed";
	} else {
		heading = `Pull Request ${escapeHtml(action)}`;
	}

	const numberPrefix = prNumber !== undefined ? `#${prNumber} ` : "";
	const titleHtml = prUrl
		? `<a href="${escapeHtml(prUrl)}">${escapeHtml(`${numberPrefix}${prTitle}`)}</a>`
		: `<b>${escapeHtml(`${numberPrefix}${prTitle}`)}</b>`;

	const lines = [
		`<b>${heading}</b>`,
		"",
		titleHtml,
		"",
		`<b>Repo:</b> <code>${escapeHtml(repoName)}</code>`,
		`<b>Author:</b> ${formatAuthor(pr?.user)}`,
	];

	const headRef = pr?.head?.ref;
	const baseRef = pr?.base?.ref;
	if (headRef && baseRef) {
		lines.push(
			`<b>Branch:</b> <code>${escapeHtml(headRef)}</code> → <code>${escapeHtml(baseRef)}</code>`,
		);
	}

	if (labels.length > 0) {
		lines.push(
			`<b>Labels:</b> ${labels.map((label) => `<code>${escapeHtml(label)}</code>`).join(", ")}`,
		);
	}

	const rawBody = pr?.body;
	if (typeof rawBody === "string" && rawBody.trim().length > 0) {
		const preview = truncateText(rawBody, MAX_BODY_PREVIEW);
		lines.push("", `<blockquote>${escapeHtml(preview)}</blockquote>`);
	}

	const replyMarkup: InlineKeyboardMarkup | undefined = prUrl
		? {
				inline_keyboard: [[{ text: "Open PR on GitHub", url: prUrl }]],
			}
		: undefined;

	return { html: lines.join("\n"), replyMarkup };
}

function formatCheckItemLine(check: CheckSummaryItem): string {
	const isFailed =
		check.status === "failure" ||
		check.status === "timed_out" ||
		check.status === "startup_failure" ||
		check.status === "error";
	const isWarning =
		check.status === "cancelled" || check.status === "action_required" || check.status === "stale";

	let marker: string;
	if (check.status === "success") {
		marker = "✓";
	} else if (isFailed) {
		marker = "✗";
	} else if (isWarning) {
		marker = "⚠";
	} else {
		marker = "⊘";
	}

	let suffix = "";
	switch (check.status) {
		case "timed_out": {
			suffix = " (timed out)";
			break;
		}
		case "startup_failure": {
			suffix = " (startup failure)";
			break;
		}
		case "error": {
			suffix = " (error)";
			break;
		}
		case "action_required": {
			suffix = " (action required)";
			break;
		}
		case "cancelled":
		case "stale":
		case "skipped":
		case "neutral": {
			suffix = ` (${check.status})`;
			break;
		}
		case "success":
		case "failure": {
			break;
		}
	}

	const labelHtml =
		(isFailed || isWarning) &&
		check.url &&
		(check.url.startsWith("https://") || check.url.startsWith("http://"))
			? `<a href="${escapeHtml(check.url)}">${escapeHtml(check.name)}</a>`
			: escapeHtml(check.name);

	return `• ${marker} ${labelHtml}${suffix}`;
}

function formatChecksSummaryLines(evaluation: CommitChecksEvaluation): Array<string> {
	const summaryParts: Array<string> = [];
	if (evaluation.failedCount > 0) {
		summaryParts.push(`${evaluation.failedCount} failed`);
	}
	if (evaluation.cancelledOrActionCount > 0) {
		const nonCancelledWarning = evaluation.checks.some(
			(check) => check.status === "action_required" || check.status === "stale",
		);
		summaryParts.push(
			nonCancelledWarning
				? `${evaluation.cancelledOrActionCount} stopped`
				: `${evaluation.cancelledOrActionCount} cancelled`,
		);
	}
	if (evaluation.passedCount > 0) {
		summaryParts.push(`${evaluation.passedCount} passed`);
	}
	if (evaluation.skippedOrNeutralCount > 0) {
		summaryParts.push(`${evaluation.skippedOrNeutralCount} skipped/neutral`);
	}

	const lines = [`<b>Checks:</b> ${summaryParts.join(", ")}`];

	if (evaluation.checks.length > 0) {
		const displayed = evaluation.checks.slice(0, MAX_CHECKS_DISPLAYED);
		for (const check of displayed) {
			lines.push(formatCheckItemLine(check));
		}
		const remaining = evaluation.checks.length - displayed.length;
		if (remaining > 0) {
			lines.push(`• …and ${remaining} more`);
		}
	}

	return lines;
}

function resolveChecksOutcome(
	evaluation: CommitChecksEvaluation,
): "passed" | "failed" | "cancelled" {
	if (evaluation.outcome) {
		return evaluation.outcome;
	}
	if (evaluation.failedCount > 0) {
		return "failed";
	}
	if (evaluation.cancelledOrActionCount > 0) {
		return "cancelled";
	}
	return "passed";
}

function formatCommitAuthor(author: CommitCheckContext["author"]): string | undefined {
	if (!author) {
		return undefined;
	}
	const login = author.login?.trim();
	const url = author.htmlUrl?.trim();
	if (login && url && (url.startsWith("https://") || url.startsWith("http://"))) {
		return `<a href="${escapeHtml(url)}">${escapeHtml(login)}</a>`;
	}
	if (login) {
		return `<code>${escapeHtml(login)}</code>`;
	}
	const name = author.name?.trim();
	if (name) {
		return `<code>${escapeHtml(name)}</code>`;
	}
	return undefined;
}

function extractCommitSubject(message: string | undefined): string | undefined {
	if (!message) {
		return undefined;
	}
	const firstLine = message
		.replaceAll("\r\n", "\n")
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	return firstLine ? truncateText(firstLine, MAX_ITEM_TITLE_LENGTH) : undefined;
}

export function formatPullRequestChecksNotification(
	repoFullName: string,
	pr: GitHubPullRequestSummary,
	evaluation: CommitChecksEvaluation,
): {
	html: string;
	replyMarkup?: InlineKeyboardMarkup;
} {
	const prTitle = pr.title ?? "(untitled pull request)";
	const prUrl = pr.html_url;
	const outcome = resolveChecksOutcome(evaluation);
	const draftSuffix = pr.draft ? " (Draft)" : "";

	let heading: string;
	if (outcome === "failed") {
		heading = `❌ PR Checks Failed${draftSuffix}`;
	} else if (outcome === "cancelled") {
		heading = `⚠️ PR Checks Cancelled${draftSuffix}`;
	} else {
		heading = `✅ All Checks Passed${draftSuffix}`;
	}

	const numberPrefix = `#${pr.number} `;
	const titleHtml = prUrl
		? `<a href="${escapeHtml(prUrl)}">${escapeHtml(`${numberPrefix}${prTitle}`)}</a>`
		: `<b>${escapeHtml(`${numberPrefix}${prTitle}`)}</b>`;

	const lines = [
		`<b>${heading}</b>`,
		"",
		titleHtml,
		"",
		`<b>Repo:</b> <code>${escapeHtml(repoFullName)}</code>`,
		`<b>Author:</b> ${formatAuthor(pr.user)}`,
	];

	const headRef = pr.head?.ref;
	const baseRef = pr.base?.ref;
	if (headRef && baseRef) {
		lines.push(
			`<b>Branch:</b> <code>${escapeHtml(headRef)}</code> → <code>${escapeHtml(baseRef)}</code>`,
		);
	}

	lines.push(...formatChecksSummaryLines(evaluation));

	const replyMarkup: InlineKeyboardMarkup | undefined = prUrl
		? {
				inline_keyboard: [[{ text: "Open PR on GitHub", url: prUrl }]],
			}
		: undefined;

	return { html: lines.join("\n"), replyMarkup };
}

export function formatCommitChecksNotification(
	repoFullName: string,
	commit: CommitCheckContext,
	evaluation: CommitChecksEvaluation,
): {
	html: string;
	replyMarkup?: InlineKeyboardMarkup;
} {
	const outcome = resolveChecksOutcome(evaluation);
	let heading: string;
	if (outcome === "failed") {
		heading = "❌ Push Checks Failed";
	} else if (outcome === "cancelled") {
		heading = "⚠️ Push Checks Cancelled";
	} else {
		heading = "✅ Push Checks Passed";
	}

	const shortSha = commit.sha.slice(0, 7);
	const subject = extractCommitSubject(commit.commitMessage);
	const label = subject ? `${shortSha} ${subject}` : `Commit ${shortSha}`;
	const defaultCommitUrl = `https://github.com/${repoFullName}/commit/${commit.sha}`;
	const commitUrl =
		commit.htmlUrl &&
		(commit.htmlUrl.startsWith("https://") || commit.htmlUrl.startsWith("http://"))
			? commit.htmlUrl
			: defaultCommitUrl;

	const lines = [
		`<b>${heading}</b>`,
		"",
		`<a href="${escapeHtml(commitUrl)}">${escapeHtml(label)}</a>`,
		"",
		`<b>Repo:</b> <code>${escapeHtml(repoFullName)}</code>`,
	];

	const branch = commit.branch?.trim();
	if (branch) {
		lines.push(`<b>Branch:</b> <code>${escapeHtml(branch)}</code>`);
	}

	const authorHtml = formatCommitAuthor(commit.author);
	if (authorHtml) {
		lines.push(`<b>Author:</b> ${authorHtml}`);
	}

	lines.push(...formatChecksSummaryLines(evaluation));

	const replyMarkup: InlineKeyboardMarkup = {
		inline_keyboard: [[{ text: "Open Commit on GitHub", url: commitUrl }]],
	};

	return { html: lines.join("\n"), replyMarkup };
}

export const formatPullRequestChecksPassedNotification = formatPullRequestChecksNotification;

function extractCommand(text: string): string {
	const firstToken = text.trim().split(/\s+/)[0] ?? "";
	const withoutMention = firstToken.split("@")[0] ?? "";
	return withoutMention.toLowerCase();
}

async function getReposEnsuringCache(env: Env, forceRefresh: boolean): Promise<Array<CachedRepo>> {
	if (!forceRefresh) {
		const cached = await listCachedRepos(env.DB);
		if (cached.length > 0) {
			return cached;
		}
	}
	const freshRepos = await fetchAllInstallationRepos(
		env.GITHUB_APP_ID,
		env.GITHUB_APP_PRIVATE_KEY,
		env.ALLOWED_GITHUB_ACCOUNTS,
	);
	await syncCachedRepos(env.DB, freshRepos);
	return listCachedRepos(env.DB);
}

async function renderRepoPicker(
	env: Env,
	chatId: number,
	page: number,
	forceRefresh: boolean,
	editMessageId?: number,
): Promise<void> {
	const [repos, subs] = await Promise.all([
		getReposEnsuringCache(env, forceRefresh),
		listSubscriptionsForChat(env.DB, String(chatId)),
	]);
	const subscribedIds = new Set(subs.map((sub) => sub.repo_id));
	const view = buildRepoPickerView(repos, subscribedIds, page);

	if (editMessageId !== undefined) {
		await editTelegramMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			editMessageId,
			view.text,
			view.replyMarkup,
		);
	} else {
		await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.replyMarkup);
	}
}

async function resolveSubscribedRepoTargets(
	env: Env,
	subscriptions: Array<SubscriptionRow>,
): Promise<{ targets: Array<RepoFetchTarget>; missingRepos: Array<string> }> {
	if (subscriptions.length === 0) {
		return { targets: [], missingRepos: [] };
	}

	let cached = await listCachedRepos(env.DB);
	let byId = new Map(cached.map((repo) => [repo.repo_id, repo]));
	const needsRefresh = subscriptions.some((sub) => !byId.has(sub.repo_id));
	if (needsRefresh) {
		cached = await getReposEnsuringCache(env, true);
		byId = new Map(cached.map((repo) => [repo.repo_id, repo]));
	}

	const targets: Array<RepoFetchTarget> = [];
	const missingRepos: Array<string> = [];
	for (const sub of subscriptions) {
		const repo = byId.get(sub.repo_id);
		if (repo) {
			targets.push({
				repoId: repo.repo_id,
				fullName: repo.full_name,
				installationId: repo.installation_id,
			});
		} else {
			missingRepos.push(sub.repo_full_name);
		}
	}

	return { targets, missingRepos };
}

async function renderOpenIssues(
	env: Env,
	chatId: number,
	page: number,
	editMessageId?: number,
): Promise<void> {
	const subs = await listSubscriptionsForChat(env.DB, String(chatId));
	let view: { text: string; replyMarkup: InlineKeyboardMarkup };

	if (subs.length === 0) {
		view = buildOpenIssuesView([], 0, [], page);
	} else {
		const { targets, missingRepos } = await resolveSubscribedRepoTargets(env, subs);
		const result = await fetchOpenIssuesForRepos(
			env.GITHUB_APP_ID,
			env.GITHUB_APP_PRIVATE_KEY,
			targets,
			env.ALLOWED_GITHUB_ACCOUNTS,
		);
		const failedRepos = Array.from(new Set([...missingRepos, ...result.failedRepos])).sort((a, b) =>
			a.toLowerCase().localeCompare(b.toLowerCase()),
		);
		view = buildOpenIssuesView(result.items, subs.length, failedRepos, page);
	}

	if (editMessageId !== undefined) {
		await editTelegramMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			editMessageId,
			view.text,
			view.replyMarkup,
		);
	} else {
		await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.replyMarkup);
	}
}

async function renderOpenPullRequests(
	env: Env,
	chatId: number,
	page: number,
	editMessageId?: number,
): Promise<void> {
	const subs = await listSubscriptionsForChat(env.DB, String(chatId));
	let view: { text: string; replyMarkup: InlineKeyboardMarkup };

	if (subs.length === 0) {
		view = buildOpenPullRequestsView([], 0, [], page);
	} else {
		const { targets, missingRepos } = await resolveSubscribedRepoTargets(env, subs);
		const result = await fetchOpenPullRequestsForRepos(
			env.GITHUB_APP_ID,
			env.GITHUB_APP_PRIVATE_KEY,
			targets,
			env.ALLOWED_GITHUB_ACCOUNTS,
		);
		const failedRepos = Array.from(new Set([...missingRepos, ...result.failedRepos])).sort((a, b) =>
			a.toLowerCase().localeCompare(b.toLowerCase()),
		);
		view = buildOpenPullRequestsView(result.items, subs.length, failedRepos, page);
	}

	if (editMessageId !== undefined) {
		await editTelegramMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			editMessageId,
			view.text,
			view.replyMarkup,
		);
	} else {
		await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.replyMarkup);
	}
}

async function handleCommand(message: TelegramMessage, env: Env): Promise<void> {
	const command = extractCommand(message.text ?? "");
	const chatId = message.chat.id;

	switch (command) {
		case "/start":
		case "/help": {
			const html = [
				"<b>GitHub Issue Notifier</b>",
				"",
				"Pick repositories accessible to your GitHub App and get alerted here for issues, pull requests, and check results on pushes and PRs.",
				"",
				"<b>Commands</b>",
				"/repos — Browse and toggle repositories",
				"/list — View or unmute subscribed repositories",
				"/issues — List open issues in subscribed repositories",
				"/prs — List open pull requests in subscribed repositories",
				"/help — Show this message",
			].join("\n");
			await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, html, {
				inline_keyboard: [
					[{ text: "Browse Repositories", callback_data: "p:0" }],
					[
						{ text: "🟢 Open Issues", callback_data: "i:0" },
						{ text: "🟣 Open PRs", callback_data: "pr:0" },
					],
				],
			});
			break;
		}
		case "/repos": {
			try {
				await renderRepoPicker(env, chatId, 0, false);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				logError("failed to list GitHub repos", { error: reason });
				await sendTelegramMessage(
					env.TELEGRAM_BOT_TOKEN,
					chatId,
					`Could not load repositories from GitHub:\n<code>${escapeHtml(truncateText(reason, 300))}</code>`,
				);
			}
			break;
		}
		case "/list": {
			const subs = await listSubscriptionsForChat(env.DB, String(chatId));
			const view = buildSubscriptionsView(subs);
			await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.replyMarkup);
			break;
		}
		case "/issues": {
			try {
				await renderOpenIssues(env, chatId, 0);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				logError("failed to fetch open GitHub issues", { error: reason });
				await sendTelegramMessage(
					env.TELEGRAM_BOT_TOKEN,
					chatId,
					`Could not load open issues from GitHub:\n<code>${escapeHtml(truncateText(reason, 300))}</code>`,
				);
			}
			break;
		}
		case "/prs": {
			try {
				await renderOpenPullRequests(env, chatId, 0);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				logError("failed to fetch open GitHub pull requests", { error: reason });
				await sendTelegramMessage(
					env.TELEGRAM_BOT_TOKEN,
					chatId,
					`Could not load open pull requests from GitHub:\n<code>${escapeHtml(truncateText(reason, 300))}</code>`,
				);
			}
			break;
		}
		default: {
			await sendTelegramMessage(
				env.TELEGRAM_BOT_TOKEN,
				chatId,
				"Unknown command. Use /repos, /list, /issues, or /prs.",
			);
		}
	}
}

async function handleCallbackQuery(query: TelegramCallbackQuery, env: Env): Promise<void> {
	const chatId = query.message?.chat.id;
	const messageId = query.message?.message_id;
	const data = query.data ?? "";

	if (chatId === undefined || messageId === undefined) {
		await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, query.id);
		return;
	}

	const parts = data.split(":");
	const action = parts[0];

	if (action === "p") {
		const page = Number.parseInt(parts[1] ?? "0", 10);
		await renderRepoPicker(env, chatId, Number.isFinite(page) ? page : 0, false, messageId);
		await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, query.id);
		return;
	}

	if (action === "r") {
		const page = Number.parseInt(parts[1] ?? "0", 10);
		try {
			await renderRepoPicker(env, chatId, Number.isFinite(page) ? page : 0, true, messageId);
			await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, query.id, "Repositories refreshed");
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			logError("failed to refresh GitHub repos", { error: reason });
			await answerCallbackQuery(
				env.TELEGRAM_BOT_TOKEN,
				query.id,
				"Refresh failed — check Worker logs",
			);
		}
		return;
	}

	if (action === "t") {
		const repoId = Number.parseInt(parts[1] ?? "", 10);
		const page = Number.parseInt(parts[2] ?? "0", 10);
		if (!Number.isFinite(repoId)) {
			await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, query.id, "Invalid repo selection");
			return;
		}
		const repo = await getCachedRepoById(env.DB, repoId);
		if (!repo) {
			await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, query.id, "Repo not found — tap Refresh");
			return;
		}
		const nowSubscribed = await toggleSubscription(
			env.DB,
			String(chatId),
			repo.repo_id,
			repo.full_name,
		);
		logInfo("subscription toggled", {
			chatId: String(chatId),
			repoId: repo.repo_id,
			repoFullName: repo.full_name,
			subscribed: nowSubscribed,
		});
		await renderRepoPicker(env, chatId, Number.isFinite(page) ? page : 0, false, messageId);
		await answerCallbackQuery(
			env.TELEGRAM_BOT_TOKEN,
			query.id,
			nowSubscribed ? `Subscribed: ${repo.full_name}` : `Muted: ${repo.full_name}`,
		);
		return;
	}

	if (action === "u") {
		const repoId = Number.parseInt(parts[1] ?? "", 10);
		if (Number.isFinite(repoId)) {
			await removeSubscription(env.DB, String(chatId), repoId);
		}
		const subs = await listSubscriptionsForChat(env.DB, String(chatId));
		const view = buildSubscriptionsView(subs);
		await editTelegramMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			messageId,
			view.text,
			view.replyMarkup,
		);
		await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, query.id, "Repository unmuted");
		return;
	}

	if (action === "i") {
		const page = Number.parseInt(parts[1] ?? "0", 10);
		try {
			await renderOpenIssues(env, chatId, Number.isFinite(page) ? page : 0, messageId);
			await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, query.id);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			logError("failed to refresh open GitHub issues", { error: reason });
			await answerCallbackQuery(
				env.TELEGRAM_BOT_TOKEN,
				query.id,
				"Failed to load issues — check Worker logs",
			);
		}
		return;
	}

	if (action === "pr") {
		const page = Number.parseInt(parts[1] ?? "0", 10);
		try {
			await renderOpenPullRequests(env, chatId, Number.isFinite(page) ? page : 0, messageId);
			await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, query.id);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			logError("failed to refresh open GitHub pull requests", { error: reason });
			await answerCallbackQuery(
				env.TELEGRAM_BOT_TOKEN,
				query.id,
				"Failed to load PRs — check Worker logs",
			);
		}
		return;
	}

	await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, query.id);
}

export async function handleTelegramUpdate(update: TelegramUpdate, env: Env): Promise<void> {
	const fromId = update.message?.from?.id ?? update.callback_query?.from.id;
	if (!isAuthorizedUser(fromId, env.ALLOWED_TELEGRAM_USER_IDS)) {
		logWarn("ignored unauthorized Telegram update", {
			updateId: update.update_id,
			fromId: fromId ?? null,
		});
		if (update.callback_query) {
			await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, update.callback_query.id, "Unauthorized");
		}
		return;
	}

	if (update.message?.text?.startsWith("/")) {
		await handleCommand(update.message, env);
		return;
	}

	if (update.callback_query) {
		await handleCallbackQuery(update.callback_query, env);
	}
}
