import { createGitHubAppJwt } from "./crypto.ts";
import type { RepoInput } from "./db.ts";
import { logWarn } from "./logger.ts";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_USER_AGENT = "gh-issue-bot-worker";
const MAX_PAGES = 20;
const REPO_FULL_NAME_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const PASSING_CHECK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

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
		check_suite?: {
			head_sha?: string;
		};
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
		head_sha?: string;
		status?: string;
		conclusion?: string | null;
	};
}

export interface GitHubStatusWebhookPayload {
	sha?: string;
	state?: string;
	context?: string;
	repository?: GitHubWebhookRepository;
	installation?: {
		id?: number;
	};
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
	app?: {
		name?: string;
	};
}

interface GitHubCheckRunsResponse {
	total_count: number;
	check_runs: Array<GitHubCheckRunItem>;
}

interface GitHubCommitStatusItem {
	context?: string;
	state?: string;
}

interface GitHubCombinedStatusResponse {
	state: string;
	total_count: number;
	statuses: Array<GitHubCommitStatusItem>;
}

export interface CheckSummaryItem {
	name: string;
	status: "success" | "neutral" | "skipped";
}

export interface CommitChecksEvaluation {
	allPassed: boolean;
	passedCount: number;
	skippedOrNeutralCount: number;
	checks: Array<CheckSummaryItem>;
	reason?: string;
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

export function isPassingCheckConclusion(conclusion: string | null | undefined): boolean {
	return typeof conclusion === "string" && PASSING_CHECK_CONCLUSIONS.has(conclusion.toLowerCase());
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

/**
 * Evaluates both GitHub Check Runs (`filter=latest`) and Commit Statuses for `headSha`.
 * Returns `allPassed: true` only when every check run and commit status has completed
 * with a passing result and at least one check succeeded.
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

	let passedCount = 0;
	let skippedOrNeutralCount = 0;
	const checks: Array<CheckSummaryItem> = [];

	for (const run of checkRuns ?? []) {
		if (run.status?.toLowerCase() !== "completed") {
			return {
				allPassed: false,
				passedCount,
				skippedOrNeutralCount,
				checks,
				reason: "check_run_pending",
			};
		}
		const conclusion = (run.conclusion ?? "").toLowerCase();
		const name = run.name?.trim() || run.app?.name?.trim() || "Check";
		if (conclusion === "success") {
			passedCount++;
			checks.push({ name, status: "success" });
		} else if (conclusion === "neutral" || conclusion === "skipped") {
			skippedOrNeutralCount++;
			checks.push({ name, status: conclusion });
		} else {
			return {
				allPassed: false,
				passedCount,
				skippedOrNeutralCount,
				checks,
				reason: "check_run_failed",
			};
		}
	}

	if (combinedStatus && combinedStatus.total_count > 0) {
		const state = combinedStatus.state.toLowerCase();
		if (state !== "success") {
			return {
				allPassed: false,
				passedCount,
				skippedOrNeutralCount,
				checks,
				reason: state === "pending" ? "status_pending" : "status_failed",
			};
		}
		if (combinedStatus.statuses.length > 0) {
			for (const status of combinedStatus.statuses) {
				passedCount++;
				checks.push({
					name: status.context?.trim() || "Commit status",
					status: "success",
				});
			}
		} else {
			passedCount += combinedStatus.total_count;
		}
	}

	if (passedCount === 0) {
		return {
			allPassed: false,
			passedCount,
			skippedOrNeutralCount,
			checks,
			reason: "no_successful_checks",
		};
	}

	return {
		allPassed: true,
		passedCount,
		skippedOrNeutralCount,
		checks,
	};
}
