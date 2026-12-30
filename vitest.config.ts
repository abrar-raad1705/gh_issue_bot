import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

const { privateKey: testGitHubAppPrivateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			miniflare: {
				bindings: {
					TELEGRAM_BOT_TOKEN: "test-bot-token",
					TELEGRAM_WEBHOOK_SECRET: "tg-secret-token",
					GITHUB_APP_ID: "42",
					GITHUB_APP_PRIVATE_KEY: testGitHubAppPrivateKey,
					GITHUB_WEBHOOK_SECRET: "gh-webhook-secret",
					ALLOWED_TELEGRAM_USER_IDS: "123456",
					ALLOWED_GITHUB_ACCOUNTS: "octocat",
				},
			},
		}),
	],
});
