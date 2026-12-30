export interface LogFields {
	updateId?: number;
	fromId?: number | null;
	chatId?: string;
	deliveryId?: string;
	event?: string;
	repoId?: number;
	repoFullName?: string | null;
	action?: string;
	prNumber?: number;
	targetKey?: string;
	outcome?: string | null;
	branch?: string | null;
	headSha?: string;
	reason?: string;
	subscribed?: boolean;
	subscribers?: number;
	notified?: number;
	method?: string;
	path?: string;
	error?: string;
	account?: string | null;
	installationId?: number;
}

export function logInfo(message: string, fields: LogFields = {}): void {
	console.log(JSON.stringify({ level: "info", message, ...fields }));
}

export function logWarn(message: string, fields: LogFields = {}): void {
	console.warn(JSON.stringify({ level: "warn", message, ...fields }));
}

export function logError(message: string, fields: LogFields = {}): void {
	console.error(JSON.stringify({ level: "error", message, ...fields }));
}
