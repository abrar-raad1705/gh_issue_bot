export interface CachedRepo {
	repo_id: number;
	full_name: string;
	installation_id: number;
	is_private: number;
	html_url: string;
	updated_at: string;
}

export interface SubscriptionRow {
	chat_id: string;
	repo_id: number;
	repo_full_name: string;
	created_at: string;
}

export interface RepoInput {
	repoId: number;
	fullName: string;
	installationId: number;
	isPrivate: boolean;
	htmlUrl: string;
}

/**
 * Replaces the cached repository list with the latest snapshot from GitHub
 * and refreshes `repo_full_name` on existing subscriptions in case of renames.
 */
export async function syncCachedRepos(db: D1Database, repos: Array<RepoInput>): Promise<void> {
	const now = new Date().toISOString();
	const statements: Array<D1PreparedStatement> = [db.prepare("DELETE FROM repo_cache")];

	for (const repo of repos) {
		statements.push(
			db
				.prepare(
					`INSERT INTO repo_cache (repo_id, full_name, installation_id, is_private, html_url, updated_at)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
				)
				.bind(
					repo.repoId,
					repo.fullName,
					repo.installationId,
					repo.isPrivate ? 1 : 0,
					repo.htmlUrl,
					now,
				),
			db
				.prepare(
					`UPDATE subscriptions SET repo_full_name = ?1 WHERE repo_id = ?2 AND repo_full_name != ?1`,
				)
				.bind(repo.fullName, repo.repoId),
		);
	}

	await db.batch(statements);
}

export async function listCachedRepos(db: D1Database): Promise<Array<CachedRepo>> {
	const result = await db
		.prepare(
			`SELECT repo_id, full_name, installation_id, is_private, html_url, updated_at
			 FROM repo_cache
			 ORDER BY lower(full_name) ASC`,
		)
		.all<CachedRepo>();
	return result.results;
}

export async function getCachedRepoById(
	db: D1Database,
	repoId: number,
): Promise<CachedRepo | null> {
	return db
		.prepare(
			`SELECT repo_id, full_name, installation_id, is_private, html_url, updated_at
			 FROM repo_cache
			 WHERE repo_id = ?1`,
		)
		.bind(repoId)
		.first<CachedRepo>();
}

export async function listSubscriptionsForChat(
	db: D1Database,
	chatId: string,
): Promise<Array<SubscriptionRow>> {
	const result = await db
		.prepare(
			`SELECT chat_id, repo_id, repo_full_name, created_at
			 FROM subscriptions
			 WHERE chat_id = ?1
			 ORDER BY lower(repo_full_name) ASC`,
		)
		.bind(chatId)
		.all<SubscriptionRow>();
	return result.results;
}

export async function listSubscriberChatIdsForRepo(
	db: D1Database,
	repoId: number,
): Promise<Array<string>> {
	const result = await db
		.prepare(`SELECT chat_id FROM subscriptions WHERE repo_id = ?1`)
		.bind(repoId)
		.all<{ chat_id: string }>();
	return result.results.map((row) => row.chat_id);
}

export async function toggleSubscription(
	db: D1Database,
	chatId: string,
	repoId: number,
	repoFullName: string,
): Promise<boolean> {
	const deleted = await db
		.prepare(`DELETE FROM subscriptions WHERE chat_id = ?1 AND repo_id = ?2`)
		.bind(chatId, repoId)
		.run();
	if ((deleted.meta.changes ?? 0) > 0) {
		return false;
	}
	await db
		.prepare(
			`INSERT OR REPLACE INTO subscriptions (chat_id, repo_id, repo_full_name, created_at)
			 VALUES (?1, ?2, ?3, ?4)`,
		)
		.bind(chatId, repoId, repoFullName, new Date().toISOString())
		.run();
	return true;
}

export async function removeSubscription(
	db: D1Database,
	chatId: string,
	repoId: number,
): Promise<boolean> {
	const result = await db
		.prepare(`DELETE FROM subscriptions WHERE chat_id = ?1 AND repo_id = ?2`)
		.bind(chatId, repoId)
		.run();
	return (result.meta.changes ?? 0) > 0;
}

export async function updateSubscriptionRepoName(
	db: D1Database,
	repoId: number,
	repoFullName: string,
): Promise<void> {
	await db
		.prepare(
			`UPDATE subscriptions SET repo_full_name = ?1 WHERE repo_id = ?2 AND repo_full_name != ?1`,
		)
		.bind(repoFullName, repoId)
		.run();
}

export async function hasNotifiedCommitChecks(
	db: D1Database,
	repoId: number,
	targetKey: string,
	headSha: string,
	resultKey: string,
): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT 1 AS found
			 FROM commit_checks_notified
			 WHERE repo_id = ?1 AND target_key = ?2 AND head_sha = ?3 AND result_key = ?4`,
		)
		.bind(repoId, targetKey, headSha.toLowerCase(), resultKey)
		.first<{ found: number }>();
	return row !== null;
}

/**
 * Atomically records a check-completion notification for `(repoId, targetKey, headSha, resultKey)`.
 * Returns `true` if this caller claimed the notification, or `false` if already sent.
 */
export async function claimCommitChecksNotification(
	db: D1Database,
	repoId: number,
	targetKey: string,
	headSha: string,
	resultKey: string,
): Promise<boolean> {
	const result = await db
		.prepare(
			`INSERT OR IGNORE INTO commit_checks_notified (repo_id, target_key, head_sha, result_key, notified_at)
			 VALUES (?1, ?2, ?3, ?4, ?5)`,
		)
		.bind(repoId, targetKey, headSha.toLowerCase(), resultKey, new Date().toISOString())
		.run();
	return (result.meta.changes ?? 0) > 0;
}

export async function releaseCommitChecksNotification(
	db: D1Database,
	repoId: number,
	targetKey: string,
	headSha: string,
	resultKey: string,
): Promise<void> {
	await db
		.prepare(
			`DELETE FROM commit_checks_notified
			 WHERE repo_id = ?1 AND target_key = ?2 AND head_sha = ?3 AND result_key = ?4`,
		)
		.bind(repoId, targetKey, headSha.toLowerCase(), resultKey)
		.run();
}
