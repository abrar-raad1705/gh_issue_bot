import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

declare const process: { readonly env: { readonly D1_DATABASE_ID?: string } };

const d1DatabaseId = process.env.D1_DATABASE_ID?.trim();

export default defineConfig({
	worker: {
		name: "gh-issue-bot",
		compatibilityDate: "2026-12-17",
		entrypoint,
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
		env: {
			DB: bindings.d1({
				name: "gh-issue-bot-db",
				...(d1DatabaseId ? { id: d1DatabaseId } : null),
			}),
			TELEGRAM_BOT_TOKEN: bindings.secret(),
			TELEGRAM_WEBHOOK_SECRET: bindings.secret(),
			GITHUB_APP_ID: bindings.secret(),
			GITHUB_APP_PRIVATE_KEY: bindings.secret(),
			GITHUB_WEBHOOK_SECRET: bindings.secret(),
			ALLOWED_TELEGRAM_USER_IDS: bindings.secret(),
			ALLOWED_GITHUB_ACCOUNTS: bindings.secret(),
			// Comma-separated GitHub issue/PR actions that trigger alerts.
			NOTIFY_ACTIONS: bindings.text("opened,reopened,closed"),
		},
	},
});
