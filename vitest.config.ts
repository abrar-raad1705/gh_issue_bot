import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			miniflare: {
				bindings: {
					TELEGRAM_BOT_TOKEN: "test-bot-token",
					TELEGRAM_WEBHOOK_SECRET: "tg-secret-token",
					GITHUB_APP_ID: "42",
					GITHUB_APP_PRIVATE_KEY: "unused-in-mock-tests",
					GITHUB_WEBHOOK_SECRET: "gh-webhook-secret",
					ALLOWED_TELEGRAM_USER_IDS: "123456",
					ALLOWED_GITHUB_ACCOUNTS: "octocat",
				},
			},
		}),
	],
});
