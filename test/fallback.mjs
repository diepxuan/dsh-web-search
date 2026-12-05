// Integration tests: the transparent fallback actually runs when the default
// search provider fails, using a real cordis Context and a real WebRuntime.
// No network: global fetch is stubbed. Run via:
//   node --import ./test/resolve.mjs test/fallback.mjs
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { WebRuntime, WebError } from "@deepseek-ai/dsh-web";
import { apply, PROVIDER_ID } from "../lib/index.js";

let passed = 0;
const failures = [];
async function test(label, body) {
	try {
		await body();
		passed += 1;
	} catch (error) {
		failures.push(`${label}: ${error.message}`);
	}
}

/** Build the config facade apply() expects (schemastery `.get()` accessors). */
function makeConfig(overrides = {}) {
	const values = {
		baseURL: "http://gateway.test/v1",
		searchPath: "/search",
		apiKeyEnv: "NINEROUTER_API_KEY",
		apiKey: "test-key",
		upstreamProvider: "brave-search",
		model: "deepseek-v4-flash",
		searchType: "web",
		maxResults: 5,
		timeoutMs: 5000,
		minIntervalMs: 0,
		maxRetries: 0,
		maxRetryWaitMs: 100,
		fallbackEnabled: true,
		breakerThreshold: 3,
		breakerCooldownMs: 60000,
		...overrides
	};
	return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]));
}

const GOOD_BODY = {
	provider: "brave-search",
	results: [{ title: "Fallback hit", url: "https://fallback.test/a", snippet: "from the fallback", published_at: null }],
	answer: null,
	usage: { queries_used: 1, search_cost_usd: 0.005 },
	errors: []
};

/** Stub fetch and record how many times the gateway was actually called. */
function stubFetch(handler) {
	const original = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), body: init?.body });
		return handler(url, init, calls.length);
	};
	return { calls, restore: () => void (globalThis.fetch = original) };
}

const jsonResponse = (body, status = 200, headers = {}) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Wire a real WebRuntime whose default provider fails, then apply the plugin. */
function buildHarness({ primaryBehaviour, config = {} }) {
	const ctx = new Context();
	const web = new WebRuntime(ctx, { searchProvider: "deepseek-official" });
	const primaryCalls = [];
	web.registerSearchProvider({
		id: "deepseek-official",
		available: () => true,
		async search() {
			primaryCalls.push(1);
			return await primaryBehaviour(primaryCalls.length);
		}
	});
	apply(ctx, makeConfig(config));
	return { ctx, web, primaryCalls };
}

const throwingPrimary = async () => {
	throw new WebError("no web_search_tool_result blocks", "WEB_PROVIDER_ERROR");
};

// ── the core promise

await test("fallback runs immediately when the default provider throws", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		const { web, primaryCalls } = buildHarness({ primaryBehaviour: throwingPrimary });
		const result = await web.search({ query: "q", maxResults: 5 });
		assert.equal(primaryCalls.length, 1, "primary attempted once");
		assert.equal(stub.calls.length, 1, "gateway called once");
		assert.equal(result.sources.length, 1);
		assert.equal(result.sources[0].url, "https://fallback.test/a");
	} finally {
		stub.restore();
	}
});

await test("the model never sees the failure (nothing throws)", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		const { web } = buildHarness({ primaryBehaviour: throwingPrimary });
		const result = await web.search({ query: "q" });
		assert.ok(result.sources.length > 0);
	} finally {
		stub.restore();
	}
});

await test("a healthy default provider is NOT called twice and gateway untouched", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		const { web, primaryCalls } = buildHarness({
			primaryBehaviour: async () => ({ sources: [{ url: "https://primary.test/x" }], truncated: false })
		});
		const result = await web.search({ query: "q" });
		assert.equal(primaryCalls.length, 1);
		assert.equal(stub.calls.length, 0, "gateway must not be touched");
		assert.equal(result.sources[0].url, "https://primary.test/x");
	} finally {
		stub.restore();
	}
});

await test("seam selection errors (WEB_PROVIDER_AMBIGUOUS) also fall back", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		const ctx = new Context();
		const web = new WebRuntime(ctx, {});
		web.registerSearchProvider({ id: "one", available: () => true, async search() { throw new Error("x"); } });
		web.registerSearchProvider({ id: "two", available: () => true, async search() { throw new Error("x"); } });
		apply(ctx, makeConfig());
		const result = await web.search({ query: "q" });
		assert.equal(result.sources[0].url, "https://fallback.test/a");
	} finally {
		stub.restore();
	}
});

await test("cancellation does NOT fall back (no wasted upstream query)", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		const controller = new AbortController();
		const { web } = buildHarness({
			primaryBehaviour: async () => {
				controller.abort();
				throw new WebError("aborted", "WEB_ABORTED");
			}
		});
		await assert.rejects(() => web.search({ query: "q" }, controller.signal), (error) => error.code === "WEB_ABORTED");
		assert.equal(stub.calls.length, 0, "gateway must not be called for a cancelled search");
	} finally {
		stub.restore();
	}
});

// ── no self-wrap, no double-wrap

await test("when this plugin IS the configured provider, no wrap is installed", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		const ctx = new Context();
		const web = new WebRuntime(ctx, { searchProvider: PROVIDER_ID });
		apply(ctx, makeConfig());
		assert.equal(web.search, WebRuntime.prototype.search, "web.search untouched");
		const result = await web.search({ query: "q" });
		assert.equal(stub.calls.length, 1, "exactly one gateway call, not two");
		assert.equal(result.sources.length, 1);
	} finally {
		stub.restore();
	}
});

await test("the wrap marker is set exactly once", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		const ctx = new Context();
		const web = new WebRuntime(ctx, { searchProvider: "primary" });
		web.registerSearchProvider({ id: "primary", available: () => true, async search() { throw new WebError("boom", "WEB_PROVIDER_ERROR"); } });
		apply(ctx, makeConfig());
		assert.notEqual(web.search, WebRuntime.prototype.search, "wrap installed");
		assert.equal(web[Symbol.for("@diepxuan/dsh-web-search-rest/wrapped")], true, "marker set");
	} finally {
		stub.restore();
	}
});

// ── the breaker

await test("breaker opens after breakerThreshold and then skips the default", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		let primaryCalls = 0;
		const { web } = buildHarness({
			primaryBehaviour: async () => {
				primaryCalls += 1;
				throw new WebError("always broken", "WEB_PROVIDER_ERROR");
			},
			config: { breakerThreshold: 2, breakerCooldownMs: 60000 }
		});
		await web.search({ query: "1" });
		await web.search({ query: "2" });
		await web.search({ query: "3" });
		assert.equal(primaryCalls, 2, "the third search must not retry the broken default");
		assert.equal(stub.calls.length, 3, "all three searches still return results");
	} finally {
		stub.restore();
	}
});

// ── request shaping, retry classification, error codes

await test("gateway receives provider + request.maxResults (not the config default)", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		const { web } = buildHarness({ primaryBehaviour: throwingPrimary });
		await web.search({ query: "shaped query", maxResults: 8 });
		const sent = JSON.parse(stub.calls[0].body);
		assert.equal(sent.provider, "brave-search");
		assert.equal(sent.query, "shaped query");
		assert.equal(sent.max_results, 8, "request.maxResults wins");
		assert.equal(stub.calls[0].url, "http://gateway.test/v1/search");
	} finally {
		stub.restore();
	}
});

await test("a 432 quota error is retried when maxRetries allows it", async () => {
	const stub = stubFetch((_url, _init, n) =>
		n === 1 ? jsonResponse({ error: { message: "quota" }, code: 432 }, 432) : jsonResponse(GOOD_BODY)
	);
	try {
		const { web } = buildHarness({ primaryBehaviour: throwingPrimary, config: { maxRetries: 1, minIntervalMs: 0 } });
		const result = await web.search({ query: "q" });
		assert.equal(stub.calls.length, 2, "one retry after the 432");
		assert.equal(result.sources.length, 1);
	} finally {
		stub.restore();
	}
});

await test("a 429 is NOT retried and surfaces WEB_PROVIDER_RATE_LIMITED", async () => {
	const stub = stubFetch(() => jsonResponse({ error: { message: "rate limited" } }, 429, { "retry-after": "300" }));
	try {
		const { web } = buildHarness({ primaryBehaviour: throwingPrimary, config: { maxRetries: 1, minIntervalMs: 0 } });
		await assert.rejects(
			() => web.search({ query: "q" }),
			(error) => error.code === "WEB_PROVIDER_RATE_LIMITED" && /300s/.test(error.message)
		);
		assert.equal(stub.calls.length, 1, "429 must not be retried");
	} finally {
		stub.restore();
	}
});

await test("401 surfaces WEB_PROVIDER_CREDENTIAL_MISSING without leaking the key", async () => {
	const stub = stubFetch(() => jsonResponse({ error: "API key required for remote API access" }, 401));
	try {
		const { web } = buildHarness({ primaryBehaviour: throwingPrimary });
		await assert.rejects(
			() => web.search({ query: "q" }),
			(error) => error.code === "WEB_PROVIDER_CREDENTIAL_MISSING" && !error.message.includes("test-key")
		);
	} finally {
		stub.restore();
	}
});

await test("a missing key fails with WEB_PROVIDER_CREDENTIAL_MISSING before any request", async () => {
	const stub = stubFetch(() => jsonResponse(GOOD_BODY));
	try {
		const ctx = new Context();
		const web = new WebRuntime(ctx, { searchProvider: "primary" });
		web.registerSearchProvider({ id: "primary", available: () => true, async search() { throw new WebError("boom", "WEB_PROVIDER_ERROR"); } });
		apply(ctx, makeConfig({ apiKey: void 0 }));
		await assert.rejects(
			() => web.search({ query: "q" }),
			(error) => error.code === "WEB_PROVIDER_CREDENTIAL_MISSING"
		);
		assert.equal(stub.calls.length, 0);
	} finally {
		stub.restore();
	}
});

await test("available() is false when baseURL is unparseable", async () => {
	const ctx = new Context();
	new WebRuntime(ctx, {});
	apply(ctx, makeConfig({ baseURL: "not a url" }));
	const registered = [...ctx.web.searchProviders.values()].find((p) => p.id === PROVIDER_ID);
	assert.ok(registered, "provider registered");
	assert.equal(registered.available(), false);
});

if (failures.length > 0) {
	console.error(`FAIL ${failures.length} test(s):`);
	for (const failure of failures) console.error(`  - ${failure}`);
	process.exitCode = 1;
} else {
	console.log(`ok ${passed} tests passed`);
}
