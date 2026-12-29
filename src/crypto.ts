const encoder = new TextEncoder();

// DER prefix that wraps a PKCS#1 RSAPrivateKey inside a PKCS#8 PrivateKeyInfo envelope:
// SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING <pkcs1> }
const RSA_ALGORITHM_IDENTIFIER = new Uint8Array([
	0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
]);

function encodeDerLength(length: number): Uint8Array {
	if (length < 0x80) {
		return new Uint8Array([length]);
	}
	const bytes: Array<number> = [];
	let remaining = length;
	while (remaining > 0) {
		bytes.unshift(remaining & 0xff);
		remaining >>>= 8;
	}
	return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag: number, content: Uint8Array): Uint8Array {
	const len = encodeDerLength(content.length);
	const out = new Uint8Array(1 + len.length + content.length);
	out[0] = tag;
	out.set(len, 1);
	out.set(content, 1 + len.length);
	return out;
}

function concatBytes(parts: Array<Uint8Array>): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

function wrapPkcs1InPkcs8(pkcs1Der: Uint8Array): Uint8Array {
	const version = new Uint8Array([0x02, 0x01, 0x00]);
	const privateKey = derWrap(0x04, pkcs1Der);
	return derWrap(0x30, concatBytes([version, RSA_ALGORITHM_IDENTIFIER, privateKey]));
}

function base64ToBytes(b64: string): Uint8Array {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function stringToBase64Url(value: string): string {
	return bytesToBase64Url(encoder.encode(value));
}

function bytesToHex(bytes: Uint8Array): string {
	let hex = "";
	for (let i = 0; i < bytes.length; i++) {
		hex += bytes[i].toString(16).padStart(2, "0");
	}
	return hex;
}

/**
 * Constant-time string comparison. Hashes both inputs to a fixed SHA-256 size first
 * so secret length is not leaked through timing or early returns.
 */
export async function timingSafeEqualStrings(provided: string, expected: string): Promise<boolean> {
	const [providedDigest, expectedDigest] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(provided)),
		crypto.subtle.digest("SHA-256", encoder.encode(expected)),
	]);
	return crypto.subtle.timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Verifies GitHub's `X-Hub-Signature-256` HMAC-SHA256 webhook signature.
 */
export async function verifyGitHubSignature(
	rawBody: string,
	signatureHeader: string | null,
	secret: string,
): Promise<boolean> {
	if (!signatureHeader || !signatureHeader.startsWith("sha256=") || !secret) {
		return false;
	}
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody)));
	const expectedHeader = `sha256=${bytesToHex(mac)}`;
	return timingSafeEqualStrings(signatureHeader, expectedHeader);
}

/**
 * Parses a PEM-encoded RSA private key in either PKCS#1 (`BEGIN RSA PRIVATE KEY`,
 * the format GitHub Apps download) or PKCS#8 (`BEGIN PRIVATE KEY`) format.
 */
export async function importRsaPrivateKey(pemInput: string): Promise<CryptoKey> {
	const normalized = pemInput.replaceAll(String.raw`\n`, "\n").trim();
	const isPkcs1 = normalized.includes("BEGIN RSA PRIVATE KEY");
	const isPkcs8 = normalized.includes("BEGIN PRIVATE KEY");
	if (!isPkcs1 && !isPkcs8) {
		throw new Error(
			"GITHUB_APP_PRIVATE_KEY must be a PKCS#1 (BEGIN RSA PRIVATE KEY) or PKCS#8 (BEGIN PRIVATE KEY) PEM string",
		);
	}

	const base64Body = normalized
		.replace(/-----BEGIN [A-Z0-9 ]+-----/, "")
		.replace(/-----END [A-Z0-9 ]+-----/, "")
		.replaceAll(/\s+/g, "");

	const der = base64ToBytes(base64Body);
	const pkcs8Bytes = isPkcs1 ? wrapPkcs1InPkcs8(der) : der;
	const pkcs8Buffer = pkcs8Bytes.slice().buffer;

	return crypto.subtle.importKey(
		"pkcs8",
		pkcs8Buffer,
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
}

/**
 * Creates an RS256 JWT for authenticating as a GitHub App.
 * GitHub allows iat up to 60s in the past and exp up to 10 minutes in the future.
 */
export async function createGitHubAppJwt(
	appId: string,
	privateKeyPem: string,
	nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
	const header = stringToBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const payload = stringToBase64Url(
		JSON.stringify({
			iat: nowSeconds - 60,
			exp: nowSeconds + 9 * 60,
			iss: appId,
		}),
	);
	const signingInput = `${header}.${payload}`;
	const key = await importRsaPrivateKey(privateKeyPem);
	const signature = new Uint8Array(
		await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signingInput)),
	);
	return `${signingInput}.${bytesToBase64Url(signature)}`;
}
