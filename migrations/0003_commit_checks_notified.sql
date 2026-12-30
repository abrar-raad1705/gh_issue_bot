-- Tracks (repo_id, target_key, head_sha, result_key) tuples that have already triggered a
-- check-completion notification so concurrent check_run/check_suite/status webhooks only
-- send one alert per completed check snapshot, while re-runs with new results still notify.
-- target_key is "pr:<number>" for open PRs or "commit" for direct branch pushes.
CREATE TABLE IF NOT EXISTS commit_checks_notified (
	repo_id INTEGER NOT NULL,
	target_key TEXT NOT NULL,
	head_sha TEXT NOT NULL,
	result_key TEXT NOT NULL,
	notified_at TEXT NOT NULL,
	PRIMARY KEY (repo_id, target_key, head_sha, result_key)
);
