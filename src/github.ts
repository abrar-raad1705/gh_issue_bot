import { createGitHubAppJwt } from "./crypto.ts";
import type { RepoInput } from "./db.ts";
import { logError, logWarn } from "./logger.ts";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_USER_AGENT = "gh-issue-bot-worker";
const MAX_PAGES = 20;
const MAX_OPEN_ITEMS_PAGES = 3;
const REPO_FULL_NAME_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

export type GitHubCheckTriggerEvent = "check_run" | "check_suite" | "status";

export class GitHubApiError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "GitHubApiError";
		this.status = status;
	}
}

interface GitHubInstallation {
	id: number;
	account?: {
		login?: string;
	};
}

interface GitHubInstallationTokenResponse {
	token: string;
}

interface GitHubRepo {
	id: number;
	full_name: string;
	private: boolean;
	html_url: string;
}

interface GitHubInstallationReposResponse {
	total_count: number;
	repositories: Array<GitHubRepo>;
}

export interface GitHubIssueLabel {
	name?: string;
}

export interface GitHubWebhookRepository {
	id?: number;
	full_name?: string;
	html_url?: string;
	private?: boolean;
	owner?: {
		login?: string;
	};
}

export interface GitHubIssueWebhookPayload {
	action?: string;
	repository?: GitHubWebhookRepository;
	issue?: {
		number?: number;
		title?: string;
		html_url?: string;
		body?: string | null;
		user?: {
			login?: string;
			html_url?: string;
		};
		labels?: Array<GitHubIssueLabel>;
	};
}

export interface GitHubPullRequestWebhookPayload {
	action?: string;
	repository?: GitHubWebhookRepository;
	pull_request?: {
		number?: number;
		title?: string;
		html_url?: string;
		body?: string | null;
		draft?: boolean;
		merged?: boolean;
		user?: {
			login?: string;
			html_url?: string;
		};
		labels?: Array<GitHubIssueLabel>;
		head?: {
			ref?: string;
		};
		base?: {
			ref?: string;
		};
	};
}

export interface GitHubCheckRunWebhookPayload {
	action?: string;
	repository?: GitHubWebhookRepository;
	installation?: {
		id?: number;
	};
	check_run?: {
		id?: number;
		name?: string;
		head_sha?: string;
		status?: string;
		conclusion?: string | null;
		html_url?: string;
		details_url?: string;
		check_suite?: {
			id?: number;
			head_branch?: string | null;
			head_sha?: string;
		};
	};
}

export interface GitHubCheckSuiteHeadCommit {
	id?: string;
	message?: string;
	author?: {
		name?: string;
		email?: string;
	};
	committer?: {
		name?: string;
		email?: string;
	};
}

export interface GitHubCheckSuiteWebhookPayload {
	action?: string;
	repository?: GitHubWebhookRepository;
	installation?: {
		id?: number;
	};
	check_suite?: {
		id?: number;
		head_branch?: string | null;
		head_sha?: string;
		status?: string;
		conclusion?: string | null;
		head_commit?: GitHubCheckSuiteHeadCommit | null;
	};
}

export interface GitHubStatusWebhookPayload {
	sha?: string;
	state?: string;
	context?: string;
	target_url?: string | null;
	repository?: GitHubWebhookRepository;
	installation?: {
		id?: number;
	};
	branches?: Array<{
		name?: string;
		commit?: {
			sha?: string;
		};
	}>;
	commit?: {
		sha?: string;
		html_url?: string;
		commit?: {
			message?: string;
			author?: {
				name?: string;
			};
		};
		author?: {
			login?: string;
			html_url?: string;
		} | null;
	};
}

export interface CommitCheckContext {
	sha: string;
	branch?: string;
	commitMessage?: string;
	author?: {
		login?: string;
		htmlUrl?: string;
		name?: string;
	};
	htmlUrl?: string;
}

export interface GitHubPullRequestSummary {
	number: number;
	title?: string;
	state?: string;
	html_url?: string;
	draft?: boolean;
	user?: {
		login?: string;
		html_url?: string;
	};
	head?: {
		ref?: string;
		sha?: string;
	};
	base?: {
		ref?: string;
	};
}

interface GitHubCheckRunItem {
	id: number;
	name?: string;
	status?: string;
	conclusion?: string | null;
	html_url?: string;
	details_url?: string;
	app?: {
		name?: string;
	};
}

interface GitHubCheckRunsResponse {
	total_count: number;
	check_runs: Array<GitHubCheckRunItem>;
}

interface GitHubCheckSuiteItem {
	id: number;
	head_branch?: string | null;
	head_sha?: string;
	status?: string;
	conclusion?: string | null;
	latest_check_runs_count?: number;
	head_commit?: GitHubCheckSuiteHeadCommit | null;
}

interface GitHubCheckSuitesResponse {
	total_count: number;
	check_suites: Array<GitHubCheckSuiteItem>;
}

interface GitHubCommitStatusItem {
	context?: string;
	state?: string;
	target_url?: string | null;
}

interface GitHubCombinedStatusResponse {
	state: string;
	total_count: number;
	statuses: Array<GitHubCommitStatusItem>;
}

export type CheckItemStatus =
	| "success"
	| "failure"
	| "timed_out"
	| "startup_failure"
	| "error"
	| "cancelled"
	| "action_required"
	| "stale"
	| "neutral"
	| "skipped";

export type CommitChecksOutcome = "passed" | "failed" | "cancelled";

export interface CheckSummaryItem {
	name: string;
	status: CheckItemStatus;
	url?: string;
}

export interface CommitChecksEvaluation {
	completed: boolean;
	outcome?: CommitChecksOutcome;
	allPassed: boolean;
	passedCount: number;
	failedCount: number;
	cancelledOrActionCount: number;
	skippedOrNeutralCount: number;
	checks: Array<CheckSummaryItem>;
	resultKey: string;
	reason?: string;
}

export interface RepoFetchTarget {
	repoId: number;
	fullName: string;
	installationId: number;
}

export interface GitHubOpenIssueItem {
	repoFullName: string;
	number: number;
	title: string;
	htmlUrl: string;
	authorLogin: string;
	labels: Array<string>;
}

export interface GitHubOpenPullRequestItem {
	repoFullName: string;
	number: number;
	title: string;
	htmlUrl: string;
	authorLogin: string;
	draft: boolean;
	headRef?: string;
	baseRef?: string;
	labels: Array<string>;
}

export interface OpenItemsFetchResult<T> {
	items: Array<T>;
	failedRepos: Array<string>;
}

interface GitHubRestIssueItem {
	number: number;
	title?: string;
	html_url?: string;
	user?: {
		login?: string;
	};
	labels?: Array<GitHubIssueLabel>;
	pull_request?: unknown;
}

interface GitHubRestPullRequestItem {
	number: number;
	title?: string;
	html_url?: string;
	draft?: boolean;
	user?: {
		login?: string;
	};
	labels?: Array<GitHubIssueLabel>;
	head?: {
		ref?: string;
	};
	base?: {
		ref?: string;
	};
}

function githubHeaders(token: string): HeadersInit {
	return {
		Accept: "application/vnd.github+json",
		Authorization: `Bearer ${token}`,
		"X-GitHub-Api-Version": GITHUB_API_VERSION,
		"User-Agent": GITHUB_USER_AGENT,
	};
}

async function githubFetchJson<T>(url: string, init: RequestInit): Promise<T> {
	const response = await fetch(url, init);
	if (!response.ok) {
		const errorText = await response.text();
		throw new GitHubApiError(
			response.status,
			`GitHub API ${init.method ?? "GET"} ${new URL(url).pathname} failed (${response.status}): ${errorText.slice(0, 300)}`,
		);
	}
	return await response.json<T>();
}

async function listInstallations(jwt: string): Promise<Array<GitHubInstallation>> {
	const all: Array<GitHubInstallation> = [];
	for (let page = 1; page <= MAX_PAGES; page++) {
		const batch = await githubFetchJson<Array<GitHubInstallation>>(
			`${GITHUB_API_BASE}/app/installations?per_page=100&page=${page}`,
			{ method: "GET", headers: githubHeaders(jwt) },
		);
		all.push(...batch);
		if (batch.length < 100) {
			break;
		}
	}
	return all;
}

async function createInstallationToken(jwt: string, installationId: number): Promise<string> {
	const data = await githubFetchJson<GitHubInstallationTokenResponse>(
		`${GITHUB_API_BASE}/app/installations/${installationId}/access_tokens`,
		{ method: "POST", headers: githubHeaders(jwt) },
	);
	return data.token;
}

async function listReposForInstallation(
	installationToken: string,
	installationId: number,
): Promise<Array<RepoInput>> {
	const repos: Array<RepoInput> = [];
	for (let page = 1; page <= MAX_PAGES; page++) {
		const data = await githubFetchJson<GitHubInstallationReposResponse>(
			`${GITHUB_API_BASE}/installation/repositories?per_page=100&page=${page}`,
			{ method: "GET", headers: githubHeaders(installationToken) },
		);
		for (const repo of data.repositories) {
			repos.push({
				repoId: repo.id,
				fullName: repo.full_name,
				installationId,
				isPrivate: repo.private,
				htmlUrl: repo.html_url,
			});
		}
		if (repos.length >= data.total_count || data.repositories.length < 100) {
			break;
		}
	}
	return repos;
}

export function parseAllowedGitHubAccounts(raw: string | undefined): Set<string> {
	if (!raw) {
		return new Set();
	}
	return new Set(
		raw
			.split(",")
			.map((account) => account.trim().toLowerCase())
			.filter((account) => account.length > 0),
	);
}

/**
 * Fetches every repository accessible to this GitHub App across allowlisted installations.
 * Fails closed when `allowedAccountsRaw` is empty.
 */
export async function fetchAllInstallationRepos(
	appId: string,
	privateKeyPem: string,
	allowedAccountsRaw: string | undefined,
): Promise<Array<RepoInput>> {
	const allowedAccounts = parseAllowedGitHubAccounts(allowedAccountsRaw);
	if (allowedAccounts.size === 0) {
		logWarn("ALLOWED_GITHUB_ACCOUNTS is empty; refusing to sync any installations");
		return [];
	}

	const jwt = await createGitHubAppJwt(appId, privateKeyPem);
	const installations = await listInstallations(jwt);

	const byRepoId = new Map<number, RepoInput>();
	for (const installation of installations) {
		const login = installation.account?.login?.toLowerCase();
		if (!login || !allowedAccounts.has(login)) {
			logWarn("skipped non-allowlisted GitHub App installation", {
				installationId: installation.id,
				account: installation.account?.login ?? null,
			});
			continue;
		}
		const token = await createInstallationToken(jwt, installation.id);
		const repos = await listReposForInstallation(token, installation.id);
		for (const repo of repos) {
			byRepoId.set(repo.repoId, repo);
		}
	}

	return Array.from(byRepoId.values()).sort((a, b) =>
		a.fullName.toLowerCase().localeCompare(b.fullName.toLowerCase()),
	);
}

export function parseNotifyActions(raw: string | undefined): Set<string> {
	const entries = (raw ?? "opened")
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter((item) => item.length > 0);
	return new Set(entries.length > 0 ? entries : ["opened"]);
}

export function isGitHubIssuePayload(value: unknown): value is GitHubIssueWebhookPayload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isGitHubPullRequestPayload(
	value: unknown,
): value is GitHubPullRequestWebhookPayload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isGitHubCheckRunPayload(value: unknown): value is GitHubCheckRunWebhookPayload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isGitHubCheckSuitePayload(value: unknown): value is GitHubCheckSuiteWebhookPayload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isGitHubStatusPayload(value: unknown): value is GitHubStatusWebhookPayload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidRepoFullName(repoFullName: string | undefined): repoFullName is string {
	return typeof repoFullName === "string" && REPO_FULL_NAME_PATTERN.test(repoFullName);
}

export function isValidCommitSha(sha: string | undefined): sha is string {
	return typeof sha === "string" && COMMIT_SHA_PATTERN.test(sha);
}

function encodeRepoPath(repoFullName: string): string {
	const [owner, repo] = repoFullName.split("/");
	return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export async function getInstallationAccessToken(
	appId: string,
	privateKeyPem: string,
	installationId: number,
): Promise<string> {
	const jwt = await createGitHubAppJwt(appId, privateKeyPem);
	return createInstallationToken(jwt, installationId);
}

/**
 * Lists open pull requests in `repoFullName` whose current HEAD commit matches `headSha`.
 */
export async function listOpenPullRequestsForCommit(
	installationToken: string,
	repoFullName: string,
	headSha: string,
): Promise<Array<GitHubPullRequestSummary>> {
	const repoPath = encodeRepoPath(repoFullName);
	const normalizedSha = headSha.toLowerCase();
	const matches: Array<GitHubPullRequestSummary> = [];

	for (let page = 1; page <= MAX_PAGES; page++) {
		const batch = await githubFetchJson<Array<GitHubPullRequestSummary>>(
			`${GITHUB_API_BASE}/repos/${repoPath}/commits/${encodeURIComponent(headSha)}/pulls?per_page=100&page=${page}`,
			{ method: "GET", headers: githubHeaders(installationToken) },
		);
		for (const pr of batch) {
			if (
				typeof pr.number === "number" &&
				pr.state?.toLowerCase() === "open" &&
				pr.head?.sha?.toLowerCase() === normalizedSha
			) {
				matches.push(pr);
			}
		}
		if (batch.length < 100) {
			break;
		}
	}

	return matches;
}

async function listLatestCheckRunsForRef(
	installationToken: string,
	repoFullName: string,
	headSha: string,
): Promise<Array<GitHubCheckRunItem>> {
	const repoPath = encodeRepoPath(repoFullName);
	const runs: Array<GitHubCheckRunItem> = [];

	for (let page = 1; page <= MAX_PAGES; page++) {
		const data = await githubFetchJson<GitHubCheckRunsResponse>(
			`${GITHUB_API_BASE}/repos/${repoPath}/commits/${encodeURIComponent(headSha)}/check-runs?filter=latest&per_page=100&page=${page}`,
			{ method: "GET", headers: githubHeaders(installationToken) },
		);
		runs.push(...data.check_runs);
		if (runs.length >= data.total_count || data.check_runs.length < 100) {
			break;
		}
	}

	return runs;
}

async function getCombinedStatusForRef(
	installationToken: string,
	repoFullName: string,
	headSha: string,
): Promise<GitHubCombinedStatusResponse> {
	const repoPath = encodeRepoPath(repoFullName);
	return githubFetchJson<GitHubCombinedStatusResponse>(
		`${GITHUB_API_BASE}/repos/${repoPath}/commits/${encodeURIComponent(headSha)}/status`,
		{ method: "GET", headers: githubHeaders(installationToken) },
	);
}

function sanitizeHttpUrl(url: string | null | undefined): string | undefined {
	const trimmed = url?.trim();
	if (!trimmed) {
		return undefined;
	}
	if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
		return trimmed;
	}
	return undefined;
}

function checkStatusPriority(status: CheckItemStatus): number {
	switch (status) {
		case "failure":
		case "timed_out":
		case "startup_failure":
		case "error": {
			return 0;
		}
		case "action_required":
		case "cancelled":
		case "stale": {
			return 1;
		}
		case "success": {
			return 2;
		}
		case "neutral":
		case "skipped": {
			return 3;
		}
	}
}

async function computeResultKey(tokens: Array<string>): Promise<string> {
	const canonical = [...tokens].sort().join("|");
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * Best-effort lookup of branch, commit message, and author name from a commit's check suites
 * using the existing `Checks: Read-only` permission. Returns partial metadata or empty object on error.
 */
export async function fetchCommitContextFromCheckSuites(
	installationToken: string,
	repoFullName: string,
	headSha: string,
): Promise<Partial<CommitCheckContext>> {
	const repoPath = encodeRepoPath(repoFullName);
	let data: GitHubCheckSuitesResponse;
	try {
		data = await githubFetchJson<GitHubCheckSuitesResponse>(
			`${GITHUB_API_BASE}/repos/${repoPath}/commits/${encodeURIComponent(headSha)}/check-suites?per_page=100`,
			{ method: "GET", headers: githubHeaders(installationToken) },
		);
	} catch (error: unknown) {
		if (error instanceof GitHubApiError && (error.status === 403 || error.status === 404)) {
			return {};
		}
		logWarn("failed to fetch check suites for commit metadata", {
			repoFullName,
			headSha,
			error: error instanceof Error ? error.message : String(error),
		});
		return {};
	}

	let branch: string | undefined;
	let commitMessage: string | undefined;
	let authorName: string | undefined;

	for (const suite of data.check_suites ?? []) {
		if (!branch && suite.head_branch?.trim()) {
			branch = suite.head_branch.trim();
		}
		if (!commitMessage && suite.head_commit?.message?.trim()) {
			commitMessage = suite.head_commit.message.trim();
		}
		if (!authorName) {
			const candidate =
				suite.head_commit?.author?.name?.trim() || suite.head_commit?.committer?.name?.trim();
			if (candidate) {
				authorName = candidate;
			}
		}
		if (branch && commitMessage && authorName) {
			break;
		}
	}

	return {
		...(branch ? { branch } : null),
		...(commitMessage ? { commitMessage } : null),
		...(authorName ? { author: { name: authorName } } : null),
	};
}

function incompleteCommitChecksEvaluation(reason: string): CommitChecksEvaluation {
	return {
		completed: false,
		allPassed: false,
		passedCount: 0,
		failedCount: 0,
		cancelledOrActionCount: 0,
		skippedOrNeutralCount: 0,
		checks: [],
		resultKey: "",
		reason,
	};
}

/**
 * Evaluates both GitHub Check Runs (`filter=latest`) and Commit Statuses for `headSha`.
 * Returns `completed: true` once every check run and commit status has finished (whether passed,
 * failed, or cancelled) and at least one actionable check ran.
 */
export async function evaluateCommitChecks(
	installationToken: string,
	repoFullName: string,
	headSha: string,
	triggerEvent: GitHubCheckTriggerEvent,
): Promise<CommitChecksEvaluation> {
	const [checkRuns, combinedStatus] = await Promise.all([
		listLatestCheckRunsForRef(installationToken, repoFullName, headSha).catch((error: unknown) => {
			if (triggerEvent === "status" && error instanceof GitHubApiError && error.status === 403) {
				logWarn("GitHub App lacks Checks: Read-only permission; evaluating commit statuses only", {
					repoFullName,
					headSha,
				});
				return null;
			}
			throw error;
		}),
		getCombinedStatusForRef(installationToken, repoFullName, headSha).catch((error: unknown) => {
			if (triggerEvent !== "status" && error instanceof GitHubApiError && error.status === 403) {
				logWarn(
					"GitHub App lacks Commit statuses: Read-only permission; evaluating check runs only",
					{
						repoFullName,
						headSha,
					},
				);
				return null;
			}
			throw error;
		}),
	]);

	for (const run of checkRuns ?? []) {
		if (run.status?.toLowerCase() !== "completed") {
			return incompleteCommitChecksEvaluation("check_run_pending");
		}
	}

	if (combinedStatus && combinedStatus.total_count > 0) {
		if (combinedStatus.statuses.length > 0) {
			for (const status of combinedStatus.statuses) {
				if ((status.state ?? "").toLowerCase() === "pending") {
					return incompleteCommitChecksEvaluation("status_pending");
				}
			}
		} else if (combinedStatus.state.toLowerCase() === "pending") {
			return incompleteCommitChecksEvaluation("status_pending");
		}
	}

	let passedCount = 0;
	let failedCount = 0;
	let cancelledOrActionCount = 0;
	let skippedOrNeutralCount = 0;
	const checks: Array<CheckSummaryItem> = [];
	const fingerprintTokens: Array<string> = [];

	for (const run of checkRuns ?? []) {
		const conclusion = (run.conclusion ?? "").toLowerCase();
		const name = run.name?.trim() || run.app?.name?.trim() || "Check";
		const url = sanitizeHttpUrl(run.html_url) ?? sanitizeHttpUrl(run.details_url);
		let status: CheckItemStatus;

		if (conclusion === "success") {
			passedCount++;
			status = "success";
		} else if (conclusion === "neutral" || conclusion === "skipped") {
			skippedOrNeutralCount++;
			status = conclusion;
		} else if (
			conclusion === "failure" ||
			conclusion === "timed_out" ||
			conclusion === "startup_failure"
		) {
			failedCount++;
			status = conclusion;
		} else if (
			conclusion === "cancelled" ||
			conclusion === "action_required" ||
			conclusion === "stale"
		) {
			cancelledOrActionCount++;
			status = conclusion;
		} else {
			failedCount++;
			status = "failure";
		}

		checks.push({ name, status, ...(url ? { url } : null) });
		fingerprintTokens.push(`run:${run.id}:${conclusion || "unknown"}`);
	}

	if (combinedStatus && combinedStatus.total_count > 0) {
		if (combinedStatus.statuses.length > 0) {
			for (const item of combinedStatus.statuses) {
				const state = (item.state ?? "").toLowerCase();
				const name = item.context?.trim() || "Commit status";
				const url = sanitizeHttpUrl(item.target_url);
				let status: CheckItemStatus;

				if (state === "success") {
					passedCount++;
					status = "success";
				} else if (state === "error") {
					failedCount++;
					status = "error";
				} else {
					failedCount++;
					status = "failure";
				}

				checks.push({ name, status, ...(url ? { url } : null) });
				fingerprintTokens.push(`status:${name}:${state || "unknown"}`);
			}
		} else {
			const state = combinedStatus.state.toLowerCase();
			if (state === "success") {
				passedCount += combinedStatus.total_count;
			} else {
				failedCount += combinedStatus.total_count;
			}
			fingerprintTokens.push(`combined:${state}:${combinedStatus.total_count}`);
		}
	}

	const totalChecks = passedCount + failedCount + cancelledOrActionCount + skippedOrNeutralCount;
	if (totalChecks === 0) {
		return incompleteCommitChecksEvaluation("no_checks");
	}
	if (passedCount === 0 && failedCount === 0 && cancelledOrActionCount === 0) {
		return incompleteCommitChecksEvaluation("no_actionable_checks");
	}

	checks.sort((a, b) => checkStatusPriority(a.status) - checkStatusPriority(b.status));

	let outcome: CommitChecksOutcome;
	if (failedCount > 0) {
		outcome = "failed";
	} else if (cancelledOrActionCount > 0) {
		outcome = "cancelled";
	} else {
		outcome = "passed";
	}

	const resultKey = await computeResultKey(fingerprintTokens);

	return {
		completed: true,
		outcome,
		allPassed: outcome === "passed",
		passedCount,
		failedCount,
		cancelledOrActionCount,
		skippedOrNeutralCount,
		checks,
		resultKey,
	};
}

function extractLabelNames(labels: Array<GitHubIssueLabel> | undefined): Array<string> {
	return (labels ?? [])
		.map((label) => label.name?.trim())
		.filter((name): name is string => Boolean(name));
}

async function listOpenIssuesForRepo(
	installationToken: string,
	repoFullName: string,
): Promise<Array<GitHubOpenIssueItem>> {
	const repoPath = encodeRepoPath(repoFullName);
	const items: Array<GitHubOpenIssueItem> = [];

	for (let page = 1; page <= MAX_OPEN_ITEMS_PAGES; page++) {
		const batch = await githubFetchJson<Array<GitHubRestIssueItem>>(
			`${GITHUB_API_BASE}/repos/${repoPath}/issues?state=open&per_page=100&page=${page}`,
			{ method: "GET", headers: githubHeaders(installationToken) },
		);
		for (const issue of batch) {
			// GitHub's /issues endpoint also returns pull requests; skip them here.
			if (issue.pull_request !== undefined) {
				continue;
			}
			items.push({
				repoFullName,
				number: issue.number,
				title: issue.title ?? "(untitled issue)",
				htmlUrl: issue.html_url ?? "",
				authorLogin: issue.user?.login?.trim() || "unknown",
				labels: extractLabelNames(issue.labels),
			});
		}
		if (batch.length < 100) {
			break;
		}
	}

	return items;
}

async function listOpenPullRequestsForRepo(
	installationToken: string,
	repoFullName: string,
): Promise<Array<GitHubOpenPullRequestItem>> {
	const repoPath = encodeRepoPath(repoFullName);
	const items: Array<GitHubOpenPullRequestItem> = [];

	for (let page = 1; page <= MAX_OPEN_ITEMS_PAGES; page++) {
		const batch = await githubFetchJson<Array<GitHubRestPullRequestItem>>(
			`${GITHUB_API_BASE}/repos/${repoPath}/pulls?state=open&per_page=100&page=${page}`,
			{ method: "GET", headers: githubHeaders(installationToken) },
		);
		for (const pr of batch) {
			items.push({
				repoFullName,
				number: pr.number,
				title: pr.title ?? "(untitled pull request)",
				htmlUrl: pr.html_url ?? "",
				authorLogin: pr.user?.login?.trim() || "unknown",
				draft: Boolean(pr.draft),
				headRef: pr.head?.ref,
				baseRef: pr.base?.ref,
				labels: extractLabelNames(pr.labels),
			});
		}
		if (batch.length < 100) {
			break;
		}
	}

	return items;
}

async function fetchOpenItemsAcrossRepos<T extends { repoFullName: string; number: number }>(
	appId: string,
	privateKeyPem: string,
	repos: Array<RepoFetchTarget>,
	allowedAccountsRaw: string | undefined,
	fetcher: (installationToken: string, repoFullName: string) => Promise<Array<T>>,
): Promise<OpenItemsFetchResult<T>> {
	const allowedAccounts = parseAllowedGitHubAccounts(allowedAccountsRaw);
	if (allowedAccounts.size === 0) {
		logWarn("ALLOWED_GITHUB_ACCOUNTS is empty; refusing to fetch open items");
		return { items: [], failedRepos: [] };
	}

	const byInstallation = new Map<number, Array<RepoFetchTarget>>();
	for (const repo of repos) {
		if (!isValidRepoFullName(repo.fullName)) {
			continue;
		}
		const owner = repo.fullName.split("/")[0]?.toLowerCase() ?? "";
		if (!owner || !allowedAccounts.has(owner)) {
			logWarn("skipped non-allowlisted repo when fetching open items", {
				repoId: repo.repoId,
				repoFullName: repo.fullName,
				account: owner || null,
			});
			continue;
		}
		const group = byInstallation.get(repo.installationId) ?? [];
		group.push(repo);
		byInstallation.set(repo.installationId, group);
	}

	if (byInstallation.size === 0) {
		return { items: [], failedRepos: [] };
	}

	const jwt = await createGitHubAppJwt(appId, privateKeyPem);
	const allItems: Array<T> = [];
	const failedRepos: Array<string> = [];

	await Promise.all(
		Array.from(byInstallation.entries()).map(async ([installationId, groupRepos]) => {
			let token: string;
			try {
				token = await createInstallationToken(jwt, installationId);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				logError("failed to mint installation token for open items fetch", {
					installationId,
					error: reason,
				});
				for (const repo of groupRepos) {
					failedRepos.push(repo.fullName);
				}
				return;
			}

			const results = await Promise.allSettled(
				groupRepos.map(async (repo) => ({
					repoFullName: repo.fullName,
					items: await fetcher(token, repo.fullName),
				})),
			);

			for (let idx = 0; idx < results.length; idx++) {
				const result = results[idx];
				const repo = groupRepos[idx];
				if (result.status === "fulfilled") {
					allItems.push(...result.value.items);
				} else {
					logError("failed to fetch open items for repo", {
						repoId: repo.repoId,
						repoFullName: repo.fullName,
						error: result.reason instanceof Error ? result.reason.message : String(result.reason),
					});
					failedRepos.push(repo.fullName);
				}
			}
		}),
	);

	allItems.sort((a, b) => {
		const repoCmp = a.repoFullName.toLowerCase().localeCompare(b.repoFullName.toLowerCase());
		if (repoCmp !== 0) {
			return repoCmp;
		}
		return b.number - a.number;
	});
	failedRepos.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

	return { items: allItems, failedRepos };
}

export async function fetchOpenIssuesForRepos(
	appId: string,
	privateKeyPem: string,
	repos: Array<RepoFetchTarget>,
	allowedAccountsRaw: string | undefined,
): Promise<OpenItemsFetchResult<GitHubOpenIssueItem>> {
	return fetchOpenItemsAcrossRepos(
		appId,
		privateKeyPem,
		repos,
		allowedAccountsRaw,
		listOpenIssuesForRepo,
	);
}

export async function fetchOpenPullRequestsForRepos(
	appId: string,
	privateKeyPem: string,
	repos: Array<RepoFetchTarget>,
	allowedAccountsRaw: string | undefined,
): Promise<OpenItemsFetchResult<GitHubOpenPullRequestItem>> {
	return fetchOpenItemsAcrossRepos(
		appId,
		privateKeyPem,
		repos,
		allowedAccountsRaw,
		listOpenPullRequestsForRepo,
	);
}
