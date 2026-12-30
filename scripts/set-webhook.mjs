#!/usr/bin/env node
/**
 * Registers, inspects, or deletes the Telegram bot webhook.
 *
 * Usage:
 *   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... WORKER_URL=https://... node scripts/set-webhook.mjs set
 *   TELEGRAM_BOT_TOKEN=... node scripts/set-webhook.mjs commands
 *   TELEGRAM_BOT_TOKEN=... node scripts/set-webhook.mjs info
 *   TELEGRAM_BOT_TOKEN=... node scripts/set-webhook.mjs delete
 */

const BOT_COMMANDS = [
	{ command: "repos", description: "Browse and toggle GitHub repositories" },
	{ command: "list", description: "View or unmute subscribed repositories" },
	{ command: "issues", description: "List open issues across subscribed repos" },
	{ command: "prs", description: "List open pull requests across subscribed repos" },
	{ command: "help", description: "Show help and available commands" },
	{ command: "start", description: "Start the bot" },
];

const action = process.argv[2] ?? "info";
const token = process.env.TELEGRAM_BOT_TOKEN;

if (!token) {
	console.error("Missing TELEGRAM_BOT_TOKEN environment variable.");
	process.exit(1);
}

const apiBase = `https://api.telegram.org/bot${token}`;

async function post(method, body = {}) {
	const response = await fetch(`${apiBase}/${method}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const data = await response.json();
	console.log(JSON.stringify(data, null, 2));
	if (!response.ok || !data.ok) {
		process.exit(1);
	}
}

if (action === "set") {
	const workerUrl = process.env.WORKER_URL?.replace(/\/+$/, "");
	const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
	if (!workerUrl || !secret) {
		console.error("Missing WORKER_URL or TELEGRAM_WEBHOOK_SECRET environment variables.");
		process.exit(1);
	}
	await post("setWebhook", {
		url: `${workerUrl}/telegram/webhook`,
		secret_token: secret,
		allowed_updates: ["message", "callback_query"],
	});
} else if (action === "commands") {
	await post("setMyCommands", { commands: BOT_COMMANDS });
} else if (action === "info") {
	await post("getWebhookInfo");
} else if (action === "delete") {
	await post("deleteWebhook");
} else {
	console.error(`Unknown action "${action}". Use: set | commands | info | delete`);
	process.exit(1);
}
