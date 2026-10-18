import { GoogleAuth } from "google-auth-library";

import { logger } from "@llmgateway/logger";

// ─────────────────────────────────────────────────────────────
// Google Application Default Credentials (ADC) for Vertex providers.
//
// A deployment running on GKE with Workload Identity (or locally after
// `gcloud auth application-default login`) can authenticate to Vertex without
// a pasted service-account key. Setting a Vertex credential env var to the
// "adc" sentinel opts into this:
//
//   LLM_VERTEX_ANTHROPIC_SERVICE_ACCOUNT_JSON=adc  (and other *_SERVICE_ACCOUNT_JSON)
//     -> getGcpServiceAccountAccessToken / getGcpAccessToken mint via ADC.
//   LLM_GOOGLE_VERTEX_API_KEY=adc + LLM_GOOGLE_VERTEX_TOKEN_TYPE=oauth
//     -> startVertexAdcEnvRefresher() keeps the env var holding a fresh
//        OAuth access token, so every google-vertex code path (chat, tools,
//        embeddings, speech, videos, verification) sends it as a Bearer token.
// ─────────────────────────────────────────────────────────────

export const ADC_SENTINEL = "adc";

const ADC_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const ADC_FRESHNESS_BUFFER_MS = 5 * 60 * 1000;
const ADC_DEFAULT_TTL_MS = 55 * 60 * 1000;

let adcAuth: GoogleAuth | null = null;
let adcCache: { token: string; expiresAt: number } | null = null;
let adcInFlight: Promise<string> | null = null;

export function isAdcSentinel(value: string | undefined | null): boolean {
	return value?.trim().toLowerCase() === ADC_SENTINEL;
}

async function fetchAdcToken(): Promise<string> {
	adcAuth ??= new GoogleAuth({ scopes: [ADC_SCOPE] });
	const client = await adcAuth.getClient();
	const { token } = await client.getAccessToken();
	if (!token) {
		throw new Error("Application Default Credentials returned no token");
	}
	const expiresAt =
		client.credentials.expiry_date ?? Date.now() + ADC_DEFAULT_TTL_MS;
	adcCache = { token, expiresAt };
	logger.debug("Obtained Google Vertex access token via ADC", {
		expiresAt: new Date(expiresAt).toISOString(),
	});
	return token;
}

/**
 * Returns a cached ADC access token, minting a new one when it is within the
 * freshness buffer of expiry. Concurrent callers share one in-flight request.
 * Throws when ADC is unavailable (no Workload Identity / local credentials).
 */
export async function getAdcAccessToken(): Promise<string> {
	if (adcCache && adcCache.expiresAt > Date.now() + ADC_FRESHNESS_BUFFER_MS) {
		return adcCache.token;
	}
	adcInFlight ??= fetchAdcToken().finally(() => {
		adcInFlight = null;
	});
	try {
		return await adcInFlight;
	} catch (err) {
		logger.error(
			"Failed to get Google Vertex access token via ADC. Ensure Workload Identity is configured or run 'gcloud auth application-default login'.",
			err instanceof Error ? err : new Error(String(err)),
		);
		throw err;
	}
}

const VERTEX_API_KEY_ENV = "LLM_GOOGLE_VERTEX_API_KEY";
// Ticks are cheap (served from the in-memory cache); a new token is minted only
// once the cached one is within ADC_FRESHNESS_BUFFER_MS of expiry, so the env
// var always holds a token with several minutes of validity left.
const REFRESH_TICK_MS = 60 * 1000;

/**
 * When LLM_GOOGLE_VERTEX_API_KEY is the "adc" sentinel, replace it with a live
 * ADC access token and keep it refreshed (checked every 60s; failures keep the
 * previous token and retry on the next tick). Resolves once the first token is in
 * place (or the first attempt failed — requests then fail upstream the same
 * way a missing key would until a retry succeeds). Returns a stop function.
 * No-op when the env var is anything other than the sentinel.
 */
export async function startVertexAdcEnvRefresher(): Promise<() => void> {
	if (!isAdcSentinel(process.env[VERTEX_API_KEY_ENV])) {
		return () => {};
	}

	let timer: NodeJS.Timeout | null = null;
	let stopped = false;

	const refresh = async (): Promise<void> => {
		try {
			process.env[VERTEX_API_KEY_ENV] = await getAdcAccessToken();
		} catch {
			// Logged by getAdcAccessToken; retried on the next tick.
		}
		if (!stopped) {
			timer = setTimeout(() => void refresh(), REFRESH_TICK_MS);
			timer.unref();
		}
	};

	await refresh();
	logger.info("Google Vertex ADC token refresher started", {
		envVar: VERTEX_API_KEY_ENV,
	});

	return () => {
		stopped = true;
		if (timer) {
			clearTimeout(timer);
		}
	};
}
