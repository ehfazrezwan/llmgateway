import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getAccessTokenMock = vi.hoisted(() => vi.fn());
const credentials = vi.hoisted(() => ({ expiry_date: 0 }));

vi.mock("google-auth-library", () => ({
	GoogleAuth: class {
		async getClient() {
			return { getAccessToken: getAccessTokenMock, credentials };
		}
	},
}));

vi.mock("@llmgateway/cache", () => ({
	redisClient: { get: vi.fn(), set: vi.fn() },
}));

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

async function load() {
	vi.resetModules();
	const adc = await import("./gcp-adc.js");
	const sa = await import("./gcp-access-token.js");
	return { ...adc, ...sa };
}

describe("gcp-adc", () => {
	const savedKey = process.env.LLM_GOOGLE_VERTEX_API_KEY;

	beforeEach(() => {
		getAccessTokenMock.mockReset();
		credentials.expiry_date = Date.now() + HOUR_MS;
	});

	afterEach(() => {
		process.env.LLM_GOOGLE_VERTEX_API_KEY = savedKey;
		vi.useRealTimers();
	});

	it("recognises the sentinel case-insensitively", async () => {
		const { isAdcSentinel } = await load();
		expect(isAdcSentinel("adc")).toBe(true);
		expect(isAdcSentinel(" ADC ")).toBe(true);
		expect(isAdcSentinel("AIza-real-key")).toBe(false);
		expect(isAdcSentinel(undefined)).toBe(false);
	});

	it("caches the ADC token until it nears expiry", async () => {
		const { getAdcAccessToken } = await load();
		getAccessTokenMock.mockResolvedValueOnce({ token: "tok-1" });
		expect(await getAdcAccessToken()).toBe("tok-1");
		expect(await getAdcAccessToken()).toBe("tok-1");
		expect(getAccessTokenMock).toHaveBeenCalledTimes(1);

		// Within the 5-minute freshness buffer: mint again.
		credentials.expiry_date = Date.now() + MINUTE_MS;
		getAccessTokenMock.mockResolvedValueOnce({ token: "tok-2" });
		const { getAdcAccessToken: fresh } = await load();
		expect(await fresh()).toBe("tok-2");
	});

	it("routes the sentinel through ADC in getGcpServiceAccountAccessToken", async () => {
		const { getGcpServiceAccountAccessToken, getGcpServiceAccountProjectId } =
			await load();
		getAccessTokenMock.mockResolvedValueOnce({ token: "wi-token" });
		await expect(getGcpServiceAccountAccessToken("adc")).resolves.toBe(
			"wi-token",
		);
		expect(getGcpServiceAccountProjectId("adc")).toBeNull();
	});

	it("rejects when ADC is unavailable", async () => {
		const { getAdcAccessToken } = await load();
		getAccessTokenMock.mockRejectedValueOnce(new Error("no metadata server"));
		await expect(getAdcAccessToken()).rejects.toThrow("no metadata server");
	});

	it("refresher swaps the sentinel env var for a live token", async () => {
		const { startVertexAdcEnvRefresher } = await load();
		process.env.LLM_GOOGLE_VERTEX_API_KEY = "adc";
		getAccessTokenMock.mockResolvedValue({ token: "env-token" });
		const stop = await startVertexAdcEnvRefresher();
		expect(process.env.LLM_GOOGLE_VERTEX_API_KEY).toBe("env-token");
		stop();
	});

	it("refresher is a no-op for a real API key", async () => {
		const { startVertexAdcEnvRefresher } = await load();
		process.env.LLM_GOOGLE_VERTEX_API_KEY = "AIza-real-key";
		const stop = await startVertexAdcEnvRefresher();
		expect(process.env.LLM_GOOGLE_VERTEX_API_KEY).toBe("AIza-real-key");
		expect(getAccessTokenMock).not.toHaveBeenCalled();
		stop();
	});
});
