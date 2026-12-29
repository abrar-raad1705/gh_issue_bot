import { createGitHubAppJwt } from "./crypto.ts";
import type { RepoInput } from "./db.ts";
import { logWarn } from "./logger.ts";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_USER_AGENT = "gh-issue-bot-worker";
const MAX_PAGES = 20;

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

export interface GitHubIssueWebhookPayload {
	action?: string;
	repository?: {
		id?: number;
		full_name?: string;
		html_url?: string;
		private?: boolean;
		owner?: {
			login?: string;
		};
	};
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
	repository?: {
		id?: number;
		full_name?: string;
		html_url?: string;
		private?: boolean;
		owner?: {
			login?: string;
		};
	};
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
		throw new Error(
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
