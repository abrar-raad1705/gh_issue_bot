-- Cache of repositories visible to the GitHub App installation(s).
-- Also maps numeric repo_id -> full_name so Telegram callback_data stays under 64 bytes.
CREATE TABLE IF NOT EXISTS repo_cache (
	repo_id INTEGER PRIMARY KEY,
	full_name TEXT NOT NULL,
	installation_id INTEGER NOT NULL,
	is_private INTEGER NOT NULL DEFAULT 0,
	html_url TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

-- Subscribed repositories per Telegram chat.
CREATE TABLE IF NOT EXISTS subscriptions (
	chat_id TEXT NOT NULL,
	repo_id INTEGER NOT NULL,
	repo_full_name TEXT NOT NULL,
	created_at TEXT NOT NULL,
	PRIMARY KEY (chat_id, repo_id)
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_repo_id
	ON subscriptions (repo_id);
