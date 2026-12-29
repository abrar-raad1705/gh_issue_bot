import { describe, expect, it } from "vite-plus/test";
import {
	createGitHubAppJwt,
	timingSafeEqualStrings,
	verifyGitHubSignature,
} from "../src/crypto.ts";

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary);
}

function toPem(label: string, der: Uint8Array): string {
	const b64 = bytesToBase64(der);
	const lines = b64.match(/.{1,64}/g) ?? [b64];
	return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

function base64UrlToBytes(input: string): Uint8Array {
	const padded = input
		.replaceAll("-", "+")
		.replaceAll("_", "/")
		.padEnd(Math.ceil(input.length / 4) * 4, "=");
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

/**
 * Strips the PKCS#8 PrivateKeyInfo outer SEQUENCE to extract the raw PKCS#1
 * RSAPrivateKey OCTET STRING (the format GitHub Apps download).
 */
function extractPkcs1FromPkcs8(pkcs8: Uint8Array): Uint8Array {
	let offset = 1;
	if ((pkcs8[offset] & 0x80) !== 0) {
		offset += 1 + (pkcs8[offset] & 0x7f);
	} else {
		offset += 1;
	}
	// Version INTEGER (02 01 00)
	offset += 3;
	// AlgorithmIdentifier SEQUENCE
	const algLen = pkcs8[offset + 1];
	offset += 2 + algLen;
	// PrivateKey OCTET STRING
	offset += 1;
	let pkcs1Len = pkcs8[offset];
	if ((pkcs1Len & 0x80) !== 0) {
		const numBytes = pkcs1Len & 0x7f;
		pkcs1Len = 0;
		for (let i = 0; i < numBytes; i++) {
			pkcs1Len = (pkcs1Len << 8) | pkcs8[offset + 1 + i];
		}
		offset += 1 + numBytes;
	} else {
		offset += 1;
	}
	return pkcs8.slice(offset, offset + pkcs1Len);
}

function isCryptoKeyPair(value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair {
	return "privateKey" in value && "publicKey" in value;
}

function isJwtPayload(value: unknown): value is { iss: string; iat: number; exp: number } {
	return (
		typeof value === "object" &&
		value !== null &&
		"iss" in value &&
		"iat" in value &&
		"exp" in value
	);
}

describe("crypto helpers", () => {
	it("compares strings in constant time", async () => {
		expect(await timingSafeEqualStrings("secret-1", "secret-1")).toBe(true);
		expect(await timingSafeEqualStrings("secret-1", "secret-2")).toBe(false);
		expect(await timingSafeEqualStrings("short", "much-longer-secret")).toBe(false);
	});

	it("verifies GitHub HMAC-SHA256 webhook signatures", async () => {
		const body = JSON.stringify({ action: "opened" });
		const secret = "test-webhook-secret";
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const mac = new Uint8Array(
			await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
		);
		const hex = Array.from(mac)
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");
		const header = `sha256=${hex}`;

		expect(await verifyGitHubSignature(body, header, secret)).toBe(true);
		expect(await verifyGitHubSignature(body, header, "wrong")).toBe(false);
		expect(await verifyGitHubSignature(`${body} `, header, secret)).toBe(false);
		expect(await verifyGitHubSignature(body, null, secret)).toBe(false);
	});

	it("creates verifiable RS256 GitHub App JWTs from PKCS#8 and PKCS#1 PEMs", async () => {
		const generated = await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-256",
			},
			true,
			["sign", "verify"],
		);
		if (!isCryptoKeyPair(generated)) {
			throw new Error("Expected RSA key pair");
		}

		const exported = await crypto.subtle.exportKey("pkcs8", generated.privateKey);
		if (!("byteLength" in exported)) {
			throw new Error("Expected ArrayBuffer from PKCS#8 export");
		}

		const pkcs8 = new Uint8Array(exported);
		const pkcs1 = extractPkcs1FromPkcs8(pkcs8);
		const pkcs8Pem = toPem("PRIVATE KEY", pkcs8);
		const pkcs1SingleLine = toPem("RSA PRIVATE KEY", pkcs1).replaceAll("\n", String.raw`\n`);

		for (const pem of [pkcs8Pem, pkcs1SingleLine]) {
			const jwt = await createGitHubAppJwt("42", pem, 1_700_000_000);
			const [headerB64, payloadB64, sigB64] = jwt.split(".");
			const decoded: unknown = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadB64)));
			if (!isJwtPayload(decoded)) {
				throw new Error("Invalid JWT payload");
			}

			expect(decoded.iss).toBe("42");
			expect(decoded.iat).toBe(1_700_000_000 - 60);
			expect(decoded.exp).toBe(1_700_000_000 + 540);

			const ok = await crypto.subtle.verify(
				"RSASSA-PKCS1-v1_5",
				generated.publicKey,
				base64UrlToBytes(sigB64),
				new TextEncoder().encode(`${headerB64}.${payloadB64}`),
			);
			expect(ok).toBe(true);
		}
	});
});
