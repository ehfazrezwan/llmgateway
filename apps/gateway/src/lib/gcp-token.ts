import * as crypto from "node:crypto";

import { GoogleAuth } from "google-auth-library";

import { redisClient } from "@llmgateway/cache";
import { logger } from "@llmgateway/logger";

interface ServiceAccountKey {
	client_email: string;
	private_key: string;
	token_uri: string;
	project_id: string;
}

const REDIS_KEY = "gcp:vertex-anthropic:access_token";
const TTL_SECONDS = 50 * 60;
const TTL_MS = TTL_SECONDS * 1000;

let memoryCache: { token: string; expiresAt: number } | null = null;

let serviceAccountKey: ServiceAccountKey | null = null;

function getServiceAccountKey(): ServiceAccountKey | null {
	if (serviceAccountKey) {
		return serviceAccountKey;
	}

	const inlineJson = process.env.LLM_VERTEX_ANTHROPIC_SERVICE_ACCOUNT_JSON;
	if (!inlineJson) {
		return null;
	}

	try {
		serviceAccountKey = JSON.parse(inlineJson) as ServiceAccountKey;
		return serviceAccountKey;
	} catch (err) {
		logger.error(
			"Failed to parse LLM_VERTEX_ANTHROPIC_SERVICE_ACCOUNT_JSON",
			err,
		);
		return null;
	}
}

export function getVertexAnthropicProjectId(): string | null {
	const sa = getServiceAccountKey();
	return sa?.project_id ?? null;
}

function base64url(data: Buffer | string): string {
	const buf = typeof data === "string" ? Buffer.from(data) : data;
	return buf.toString("base64url");
}

function createSignedJwt(sa: ServiceAccountKey, scope: string): string {
	const now = Math.floor(Date.now() / 1000);
	const header = { alg: "RS256", typ: "JWT" };
	const payload = {
		iss: sa.client_email,
		scope,
		aud: sa.token_uri,
		iat: now,
		exp: now + 3600,
	};

	const segments = [
		base64url(JSON.stringify(header)),
		base64url(JSON.stringify(payload)),
	];
	const signingInput = segments.join(".");

	const sign = crypto.createSign("RSA-SHA256");
	sign.update(signingInput);
	const signature = sign.sign(sa.private_key);

	return `${signingInput}.${base64url(signature)}`;
}

async function fetchNewToken(sa: ServiceAccountKey): Promise<string> {
	const scope = "https://www.googleapis.com/auth/cloud-platform";
	const jwt = createSignedJwt(sa, scope);

	const body = new URLSearchParams({
		grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
		assertion: jwt,
	});

	const res = await fetch(sa.token_uri, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: body.toString(),
	});

	if (!res.ok) {
		const text = await res.text();
		throw new Error(`GCP token exchange failed (${res.status}): ${text}`);
	}

	const data = (await res.json()) as { access_token: string };
	return data.access_token;
}

// ─────────────────────────────────────────────────────────────
// Application Default Credentials (ADC) fallback.
//
// When no inline service-account JSON key is configured, fall back to
// Google Application Default Credentials. This lets the gateway authenticate
// to Vertex via GKE Workload Identity (or a local `gcloud auth
// application-default login`) without a pasted SA key. ADC failures degrade
// gracefully to `null` so the normal "no token" handling applies.
// ─────────────────────────────────────────────────────────────
const ADC_FRESHNESS_BUFFER_MS = 5 * 60 * 1000;
const ADC_DEFAULT_TTL_MS = 55 * 60 * 1000;

let adcAuth: GoogleAuth | null = null;
let adcMemoryCache: { token: string; expiresAt: number } | null = null;

async function getAdcAccessToken(): Promise<string | null> {
	const now = Date.now();
	// 5-minute freshness buffer before expiry
	if (
		adcMemoryCache &&
		adcMemoryCache.expiresAt > now + ADC_FRESHNESS_BUFFER_MS
	) {
		return adcMemoryCache.token;
	}

	try {
		if (!adcAuth) {
			adcAuth = new GoogleAuth({
				scopes: ["https://www.googleapis.com/auth/cloud-platform"],
			});
		}
		const client = await adcAuth.getClient();
		const accessTokenResponse = await client.getAccessToken();
		if (!accessTokenResponse.token) {
			return null;
		}
		const credentials = client.credentials;
		const expiresAt = credentials.expiry_date || now + ADC_DEFAULT_TTL_MS;
		adcMemoryCache = { token: accessTokenResponse.token, expiresAt };
		logger.debug("Obtained Google Vertex access token via ADC", {
			expiresAt: new Date(expiresAt).toISOString(),
		});
		return accessTokenResponse.token;
	} catch (err) {
		logger.error(
			"Failed to get Google Vertex access token via ADC. Ensure Workload Identity is configured or run 'gcloud auth application-default login'.",
			err instanceof Error ? err : new Error(String(err)),
		);
		return null;
	}
}

export async function getGcpAccessToken(): Promise<string | null> {
	const sa = getServiceAccountKey();
	if (!sa) {
		// No inline SA key — fall back to Application Default Credentials.
		return await getAdcAccessToken();
	}

	if (memoryCache && memoryCache.expiresAt > Date.now()) {
		return memoryCache.token;
	}

	try {
		const cached = await redisClient.get(REDIS_KEY);
		if (cached) {
			memoryCache = { token: cached, expiresAt: Date.now() + 60_000 };
			return cached;
		}
	} catch (err) {
		logger.debug(
			"Redis unavailable for token cache read",
			err instanceof Error ? err : new Error(String(err)),
		);
	}

	const token = await fetchNewToken(sa);

	try {
		await redisClient.set(REDIS_KEY, token, "EX", TTL_SECONDS);
	} catch (err) {
		logger.debug(
			"Redis unavailable for token cache write",
			err instanceof Error ? err : new Error(String(err)),
		);
	}

	memoryCache = { token, expiresAt: Date.now() + TTL_MS };
	return token;
}
