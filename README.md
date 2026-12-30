# GitHub Issue & PR Telegram Bot

Get instant Telegram notifications whenever **issues** or **pull requests** are opened, reopened, closed, or merged — and when **push or PR checks finish** (with pass/fail/cancelled results) — in any GitHub repository you pick directly inside Telegram.

Runs on **Cloudflare Workers + D1** (always-free tier, zero cold starts, no inactivity pause) and uses a **GitHub App** so you only ever configure **one webhook URL** for all your personal and organization repositories.

## Features

- **In-chat repository picker (`/repos`):** Paginated inline buttons (`✅` / `⬜`) showing every repository accessible to your GitHub App, with a **Refresh from GitHub** button.
- **Manage subscriptions (`/list`):** View active repositories and unmute with one tap.
- **On-demand open lists (`/issues`, `/prs`):** Fetch all currently open issues or pull requests across your subscribed repositories with pagination, refresh, and one-tap switching.
- **Issues, Pull Requests & Check Results (Pushes + PRs):**
  - `🟢 New GitHub Issue` / `🔁 GitHub Issue Reopened` / `🔴 GitHub Issue Closed`
  - `🟢 New Pull Request` / `📝 New Draft Pull Request` / `🔁 Pull Request Reopened` / `🟣 Pull Request Merged` / `🔴 Pull Request Closed`
  - `✅ Push Checks Passed` / `❌ Push Checks Failed` / `⚠️ Push Checks Cancelled` and `✅ All Checks Passed` / `❌ PR Checks Failed` / `⚠️ PR Checks Cancelled` — waits until **every** latest check run and commit status on the commit finishes, skips repos with no checks configured, links failed checks directly to their logs, and deduplicates per result snapshot in D1 (while still notifying if you re-run failed checks).
  - Shows branch info (`head → base` on PRs, branch + commit subject on direct pushes), labels, author, truncated description preview, check summary, and a direct **Open on GitHub** button.
- **Single webhook URL:** Uses a GitHub App instead of per-repo webhooks.
- **Organization & team ready:** Works across multiple personal/org installations and supports multiple Telegram users and group chats.
- **Rename-safe:** Matches events by numeric `repo_id` and updates stored repo names automatically.
- **Built-in security:**
  - Constant-time verification for Telegram `X-Telegram-Bot-Api-Secret-Token`.
  - HMAC-SHA256 verification for GitHub `X-Hub-Signature-256`.
  - Fail-closed user allowlist (`ALLOWED_TELEGRAM_USER_IDS`).
  - Fail-closed GitHub account/org allowlist (`ALLOWED_GITHUB_ACCOUNTS`).
  - Strict HTML escaping on all user-generated GitHub fields.
- **Zero-dependency crypto:** Pure Web Crypto RS256 JWT signing that supports both PKCS#1 (`BEGIN RSA PRIVATE KEY`, GitHub's default) and PKCS#8 (`BEGIN PRIVATE KEY`) PEM keys.

## Architecture

```mermaid
flowchart LR
    GH[GitHub App] -- "POST /github/webhook\n(issues, pull_request, check_run, check_suite, status)" --> W[Cloudflare Worker]
    TG[Telegram Bot API] -- "POST /telegram/webhook\n(/repos, /list, buttons)" --> W
    W <--> D1[(Cloudflare D1\nrepo_cache, subscriptions & commit_checks_notified)]
    W -- "JWT + Installation API" --> GHAPI[GitHub REST API]
    W -- "sendMessage / editMessageText" --> TG
```

### Routes

| Route                    | Purpose                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `POST /telegram/webhook` | Handles `/start`, `/help`, `/repos`, `/list`, `/issues`, `/prs`, and inline button callbacks |
| `POST /github/webhook`   | Handles `ping`, `issues`, `pull_request`, `check_run`, `check_suite`, and `status` events    |
| `GET /health`            | Health check returning `{"ok": true}`                                                        |

### Example Alerts

> **🟢 New GitHub Issue**
>
> [#42 Fix login redirect loop](https://github.com/octocat/hello-world/issues/42)
>
> **Repo:** `octocat/hello-world`
> **Author:** [alice](https://github.com/alice)
> **Labels:** `bug`
>
> Redirect happens when session cookie expires during OAuth callback.

> **🟣 Pull Request Merged**
>
> [#43 Handle expired session cookies](https://github.com/octocat/hello-world/pull/43)
>
> **Repo:** `octocat/hello-world`
> **Author:** [bob](https://github.com/bob)
> **Branch:** `fix/oauth-redirect` → `main`

> **❌ Push Checks Failed**
>
> [a1b2c3d Fix auth redirect](https://github.com/octocat/hello-world/commit/a1b2c3d)
>
> **Repo:** `octocat/hello-world`
> **Branch:** `main`
> **Author:** `bob`
> **Checks:** 1 failed, 2 passed
> • ✗ [Workers Builds: upatto-web](https://github.com/octocat/hello-world/runs/3)
> • ✓ Workers Builds: upatto-admin
> • ✓ Workers Builds: upatto-root

> **✅ All Checks Passed**
>
> [#43 Handle expired session cookies](https://github.com/octocat/hello-world/pull/43)
>
> **Repo:** `octocat/hello-world`
> **Author:** [bob](https://github.com/bob)
> **Branch:** `fix/oauth-redirect` → `main`
> **Checks:** 3 passed
> • ✓ Workers Builds: upatto-admin
> • ✓ Workers Builds: upatto-root
> • ✓ Workers Builds: upatto-web

---

## Quick Start (Deploy Your Own in ~5 Minutes)

### Prerequisites

- Node.js `>= 22.19.0` (or `>= 24.11.0` / `>= 26.0.0`)
- A free [Cloudflare](https://dash.cloudflare.com/) account
- A [Telegram](https://telegram.org/) account
- A [GitHub](https://github.com/) account

### 1. Clone and install

```bash
git clone https://github.com/abrar-raad1705/gh_issue_bot.git
cd gh_issue_bot
npm install
cp .dev.vars.example .dev.vars
```

_(Or click **Use this template** on GitHub if template mode is enabled.)_

### 2. Create a Telegram bot & gather IDs

1. Message **@BotFather** on Telegram, send `/newbot`, and copy the **Bot Token**.
2. Message **@userinfobot** to get your numeric **Telegram User ID**.
3. Generate two random webhook secrets:
   ```bash
   openssl rand -hex 32   # TELEGRAM_WEBHOOK_SECRET
   openssl rand -hex 32   # GITHUB_WEBHOOK_SECRET
   ```
4. Save these values in `.dev.vars` (git-ignored).

### 3. Provision Cloudflare D1 & deploy

1. Sign in to Cloudflare (leave optional API Token sensitive scopes **off**):
   ```bash
   npx cf auth login
   ```
2. Create a D1 database and note its returned `uuid`:
   ```bash
   npx cf d1 create --name gh-issue-bot-db
   ```
3. Apply the database migration:
   ```bash
   npx cf d1 migrations apply <YOUR_D1_DATABASE_ID> --dir migrations
   ```
4. Deploy the Worker once to get your `https://gh-issue-bot.<subdomain>.workers.dev` URL (Cloudflare will prompt you to pick a `workers.dev` subdomain on your first deploy):
   ```bash
   D1_DATABASE_ID=<YOUR_D1_DATABASE_ID> npm run deploy
   ```

### 4. Create & install your GitHub App

1. Open **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Fill in:
   - **GitHub App name:** any globally unique name (e.g. `my-tg-issue-bot`)
   - **Homepage URL:** `https://gh-issue-bot.<subdomain>.workers.dev/health`
   - **Webhook:** keep **Active** checked
   - **Webhook URL:** `https://gh-issue-bot.<subdomain>.workers.dev/github/webhook`
   - **Webhook secret:** your `GITHUB_WEBHOOK_SECRET` from `.dev.vars`
3. **Permissions → Repository permissions:**
   - **Issues:** `Read-only`
   - **Pull requests:** `Read-only`
   - **Checks:** `Read-only` _(required for "All checks passed" alerts)_
   - **Commit statuses:** `Read-only` _(recommended if any CI uses legacy commit statuses)_
   - **Metadata:** `Read-only` (enabled automatically)
4. **Subscribe to events:**
   - Check **Issues**, **Pull requests**, **Check run**, **Check suite**, and **Status**
5. **Where can this GitHub App be installed?**
   - Choose **Only on this account** for personal repos only.
   - Choose **Any account** if you also want to install it on an **organization** (keep `ALLOWED_GITHUB_ACCOUNTS` configured so unexpected accounts are ignored).
6. Click **Create GitHub App**.
7. Copy the **App ID**, then click **Private keys → Generate a private key** to download the `.pem` file.
8. Open **Install App** in the left sidebar and install it on your account (and organization, if applicable).

### 5. Upload secrets & register Telegram webhook + menu

1. Fill in `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (paste the PEM as a `\n`-escaped single line or multiline quoted value), and `ALLOWED_GITHUB_ACCOUNTS` in `.dev.vars`.
2. Deploy with all secrets uploaded:
   ```bash
   D1_DATABASE_ID=<YOUR_D1_DATABASE_ID> npx cf deploy --secrets-file .dev.vars
   ```
   _(Once uploaded, you can safely delete the downloaded `.pem` file from your computer.)_
3. Register the Telegram webhook and `/` command menu:
   ```bash
   TELEGRAM_BOT_TOKEN="$(grep '^TELEGRAM_BOT_TOKEN=' .dev.vars | cut -d= -f2-)" \
   TELEGRAM_WEBHOOK_SECRET="$(grep '^TELEGRAM_WEBHOOK_SECRET=' .dev.vars | cut -d= -f2-)" \
   WORKER_URL=https://gh-issue-bot.<subdomain>.workers.dev \
   node scripts/set-webhook.mjs set

   TELEGRAM_BOT_TOKEN="$(grep '^TELEGRAM_BOT_TOKEN=' .dev.vars | cut -d= -f2-)" \
   node scripts/set-webhook.mjs commands
   ```
4. Open your bot in Telegram, send `/repos`, tap a repository to toggle `✅`, and open a test issue or PR!

---

## Using With a Team or Organization

You have two options:

- **Shared bot in a Telegram group:** Add everyone's numeric Telegram user IDs to `ALLOWED_TELEGRAM_USER_IDS` (`111111,222222,333333`), re-upload secrets, invite the bot to your team group, and run `/repos` there. Subscriptions are stored per `chat_id`, so a group chat and your DM track separate repo lists independently.
- **Individual bots:** Each teammate deploys their own Worker from this repo using their own bot token, D1 database, and GitHub App—completely isolated on their own Cloudflare free tier.

## Configuration

| Name                        | Where                  | Description                                                                                 |
| --------------------------- | ---------------------- | ------------------------------------------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN`        | Secret (`.dev.vars`)   | Bot token from @BotFather                                                                   |
| `TELEGRAM_WEBHOOK_SECRET`   | Secret (`.dev.vars`)   | Validates `X-Telegram-Bot-Api-Secret-Token`                                                 |
| `GITHUB_APP_ID`             | Secret (`.dev.vars`)   | Numeric GitHub App ID                                                                       |
| `GITHUB_APP_PRIVATE_KEY`    | Secret (`.dev.vars`)   | GitHub App `.pem` private key (PKCS#1 or PKCS#8)                                            |
| `GITHUB_WEBHOOK_SECRET`     | Secret (`.dev.vars`)   | Validates GitHub `X-Hub-Signature-256`                                                      |
| `ALLOWED_TELEGRAM_USER_IDS` | Secret (`.dev.vars`)   | Comma-separated numeric Telegram user IDs allowed to control the bot                        |
| `ALLOWED_GITHUB_ACCOUNTS`   | Secret (`.dev.vars`)   | Comma-separated GitHub usernames/org logins allowed to sync repos and trigger alerts        |
| `NOTIFY_ACTIONS`            | `cloudflare.config.ts` | Comma-separated actions to notify on (default: `opened,reopened,closed`; covers merged PRs) |
| `D1_DATABASE_ID`            | Deploy env var         | Your D1 database UUID (keeps personal IDs out of git)                                       |

## Commands

| Command   | Action                                                                   |
| --------- | ------------------------------------------------------------------------ |
| `/repos`  | Browse and toggle repositories (`✅` / `⬜`) with pagination and refresh |
| `/list`   | View currently subscribed repositories and unmute with one tap           |
| `/issues` | Fetch all open issues across your subscribed repositories                |
| `/prs`    | Fetch all open pull requests across your subscribed repositories         |
| `/help`   | Show usage instructions                                                  |
| `/start`  | Welcome message with quick button to browse repos                        |

## Security Notes

- **Never commit** `.dev.vars`, `.env`, or `*.pem` / `*.key` files (all are listed in `.gitignore`).
- If you ever accidentally paste your bot token somewhere public, rotate it immediately via **@BotFather → `/revoke`**, update `.dev.vars`, and redeploy with `--secrets-file .dev.vars`.
- Both `ALLOWED_TELEGRAM_USER_IDS` and `ALLOWED_GITHUB_ACCOUNTS` **fail closed**: if left empty, all bot commands and GitHub syncs/webhooks are denied.

## Troubleshooting

- **Organization repos don't show up in `/repos`:**
  1. Your GitHub App must be set to allow installation on **Any account** (**App Settings → Advanced → Make public**).
  2. Install the app on your org (if you're not an org owner, wait for an owner to approve the request).
  3. Include the org's exact URL slug (the `<org>` part of `github.com/<org>`) in `ALLOWED_GITHUB_ACCOUNTS` and redeploy secrets.
  4. Tap **🔄 Refresh from GitHub** inside `/repos`.
- **No PR or PR check notifications after adding permissions:**
  When adding `Pull requests: Read-only`, `Checks: Read-only`, or `Commit statuses: Read-only` to an existing app, GitHub requires accepting the updated permissions: **GitHub → Settings → Applications → Installed GitHub Apps → Configure → Review request → Accept new permissions** (same for org owners). Also remember to apply D1 migrations (`npx cf d1 migrations apply <YOUR_D1_DATABASE_ID> --dir migrations`) after pulling updates.
- **`/` command menu didn't update in Telegram:**
  Close and reopen the chat to clear Telegram's client cache after running `node scripts/set-webhook.mjs commands`.
- **Check live logs:**
  ```bash
  npx wrangler tail gh-issue-bot
  ```
- **Inspect Telegram webhook status:**
  ```bash
  TELEGRAM_BOT_TOKEN=... node scripts/set-webhook.mjs info
  ```

## Local Development

```bash
npm run dev      # Start local Worker server
npm test         # Run unit + workerd D1 integration tests
npm run check    # Generate types, format check, lint, and typecheck
npm run build    # Build production bundle
```

## License

[MIT](LICENSE)
