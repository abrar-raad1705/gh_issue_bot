-- Tracks (repo_id, pr_number, head_sha) tuples that have already triggered an
-- "All checks passed" notification so concurrent check_run/check_suite/status
-- webhooks only send one alert per PR commit.
CREATE TABLE IF NOT EXISTS pr_checks_notified (
	repo_id INTEGER NOT NULL,
	pr_number INTEGER NOT NULL,
	head_sha TEXT NOT NULL,
	notified_at TEXT NOT NULL,
	PRIMARY KEY (repo_id, pr_number, head_sha)
);
