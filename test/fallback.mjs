// Integration tests: the transparent fallback actually runs when the default
// search provider fails, using a real cordis Context and a real WebRuntime.
// No network: global fetch is stubbed. Run via:
//   node --import ./test/resolve.mjs test/fallback.mjs
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { WebRuntime, WebError } from "@deepseek-ai/dsh-web";
import { apply, PROVIDER_ID, restoreWrappedSearch } from "../lib/index.js";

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
		retryBudgetMs: 55000,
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

// ── the wrap must not destroy other plugins' layers

/** Apply the plugin on its own context so it can be disposed in isolation. */
async function applyThenDispose(web, config) {
	const plugin = { name: "web-search-rest", apply: (inner, cfg) => apply(inner, cfg) };
	const fork = web.ctx.plugin(plugin, makeConfig(config));
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(Object.hasOwn(web, "search"), true, "wrap installed");
	await fork.dispose();
}

await test("dispose restores a wrapper another plugin installed BEFORE this one", async () => {
	const ctx = new Context();
	const web = new WebRuntime(ctx, { searchProvider: "deepseek-official" });
	const earlier = async () => ({ sources: [{ url: "https://earlier.test/x" }], truncated: false });
	Object.defineProperty(web, "search", { value: earlier, configurable: true, writable: true });
	await applyThenDispose(web, { fallbackEnabled: true });
	assert.equal(web.search, earlier, "the earlier wrapper must be restored, not deleted");
});

await test("dispose does NOT clobber a wrapper another plugin installed AFTER this one", async () => {
	const ctx = new Context();
	const web = new WebRuntime(ctx, { searchProvider: "deepseek-official" });
	const plugin = { name: "web-search-rest", apply: (inner, cfg) => apply(inner, cfg) };
	const fork = web.ctx.plugin(plugin, makeConfig({ fallbackEnabled: true }));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const later = async () => ({ sources: [{ url: "https://later.test/x" }], truncated: false });
	Object.defineProperty(web, "search", { value: later, configurable: true, writable: true });
	await fork.dispose();
	assert.equal(web.search, later, "the later wrapper owns the seam now and must survive");
	assert.equal(web[Symbol.for("@diepxuan/dsh-web-search-rest/wrapped")], true, "marker stays: our wrap is still underneath");
});

await test("dispose with no earlier wrapper falls back to the prototype method", async () => {
	const ctx = new Context();
	const web = new WebRuntime(ctx, { searchProvider: "deepseek-official" });
	await applyThenDispose(web, { fallbackEnabled: true });
	assert.equal(web.search, WebRuntime.prototype.search);
	assert.equal(web[Symbol.for("@diepxuan/dsh-web-search-rest/wrapped")], void 0, "marker cleared");
});

// ── the queue spacings requests, and its failures never wedge the next one

await test("the queue serializes concurrent searches instead of bursting them", async () => {
	const ctx = new Context();
	const web = new WebRuntime(ctx, { searchProvider: PROVIDER_ID });
	const starts = [];
	globalThis.fetch = async () => {
		starts.push(Date.now());
		return jsonResponse(GOOD_BODY);
	};
	try {
		apply(ctx, makeConfig({ apiKey: "test-key", minIntervalMs: 120 }));
		await Promise.all([1, 2, 3].map((n) => web.search({ query: `q${n}` })));
		assert.equal(starts.length, 3);
		for (let index = 1; index < starts.length; index++) {
			const gap = starts[index] - starts[index - 1];
			assert.ok(gap >= 100, `gap ${gap}ms between request ${index} and ${index + 1} must be near minIntervalMs`);
		}
	} finally {
		delete globalThis.fetch;
	}
});

await test("a failed search does not wedge the queue behind it", async () => {
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) throw new TypeError("network down");
		return jsonResponse(GOOD_BODY);
	};
	try {
		const ctx = new Context();
		const web = new WebRuntime(ctx, { searchProvider: PROVIDER_ID });
		apply(ctx, makeConfig({ apiKey: "test-key", maxRetries: 0 }));
		await assert.rejects(() => web.search({ query: "first" }));
		const result = await web.search({ query: "second" });
		assert.equal(result.sources.length, 1, "the next search still runs after a rejection");
	} finally {
		delete globalThis.fetch;
	}
});

// ── retry budget: a retry must fit the budget, not just the per-attempt timeout

await test("a timeout is NOT retried when a second attempt cannot fit retryBudgetMs", async () => {
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		await new Promise((resolve) => setTimeout(resolve, 60));
		throw new DOMException("timed out", "TimeoutError");
	};
	try {
		const ctx = new Context();
		const web = new WebRuntime(ctx, { searchProvider: PROVIDER_ID });
		apply(ctx, makeConfig({ apiKey: "test-key", timeoutMs: 50, maxRetries: 1, retryBudgetMs: 80 }));
		await assert.rejects(() => web.search({ query: "q" }), (error) => error.code === "WEB_PROVIDER_ERROR");
		assert.equal(calls, 1, "the projected second attempt would exceed the budget");
	} finally {
		delete globalThis.fetch;
	}
});

await test("a fast failure is still retried when the budget allows it", async () => {
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) throw new TypeError("network down");
		return jsonResponse(GOOD_BODY);
	};
	try {
		const ctx = new Context();
		const web = new WebRuntime(ctx, { searchProvider: PROVIDER_ID });
		apply(ctx, makeConfig({ apiKey: "test-key", maxRetries: 1, retryBudgetMs: 55000 }));
		const result = await web.search({ query: "q" });
		assert.equal(calls, 2, "retried once");
		assert.equal(result.sources.length, 1);
	} finally {
		delete globalThis.fetch;
	}
});

await test("a malformed apiKeyEnv surfaces a routable WebError, not a raw TypeError", async () => {
	const ctx = new Context();
	const web = new WebRuntime(ctx, { searchProvider: PROVIDER_ID });
	apply(ctx, makeConfig({ apiKey: void 0, apiKeyEnv: "bad ref!" }));
	await assert.rejects(
		() => web.search({ query: "q" }),
		(error) =>
			error.code === "WEB_PROVIDER_CREDENTIAL_MISSING" &&
			error.name !== "TypeError" &&
			/must look like an environment variable name/u.test(error.message)
	);
});


// ── the wrap teardown contract (previously untested: ctx.effect only fires on unload)

/** Reproduce the exact state installFallback leaves behind, without a fiber. */
function wrapState() {
	const ctx = new Context();
	const web = new WebRuntime(ctx, { searchProvider: "primary" });
	web.registerSearchProvider({
		id: "primary",
		available: () => true,
		async search() {
			throw new WebError("boom", "WEB_PROVIDER_ERROR");
		}
	});
	const marker = Symbol.for("@diepxuan/dsh-web-search-rest/wrapped");
	const previous = Object.getOwnPropertyDescriptor(web, "search");
	apply(ctx, makeConfig());
	const wrapped = web.search;
	return { web, marker, previous, wrapped };
}

await test("teardown restores an own descriptor installed by an earlier plugin", async () => {
	// The realistic stack: some earlier plugin already owns `search` as an OWN
	// property. Our wrap must put that exact function back rather than delete the
	// property, which would drop the seam to the prototype and lose that layer.
	const ctx = new Context();
	const web = new WebRuntime(ctx, { searchProvider: "primary" });
	web.registerSearchProvider({
		id: "primary",
		available: () => true,
		async search() {
			return { sources: [{ url: "https://earlier.test" }], truncated: false };
		}
	});
	const earlier = async function search() {
		return { sources: [{ url: "https://earlier.test" }], truncated: false };
	};
	Object.defineProperty(web, "search", { value: earlier, configurable: true, writable: true });
	const marker = Symbol.for("@diepxuan/dsh-web-search-rest/wrapped");

	const previous = Object.getOwnPropertyDescriptor(web, "search");
	const wrapped = async function search() {
		return { sources: [], truncated: false };
	};
	Object.defineProperty(web, "search", { value: wrapped, configurable: true, writable: true });
	Object.defineProperty(web, marker, { value: true, configurable: true });

	const removed = restoreWrappedSearch(web, wrapped, previous);
	assert.equal(removed, true);
	assert.equal(Object.getOwnPropertyDescriptor(web, "search")?.value, earlier, "the earlier plugin's function is back");
	assert.equal(web[marker], void 0, "marker cleared when this wrap is undone");
});

await test("teardown leaves the seam on the prototype when nothing owned it before", async () => {
	const { web, marker, previous, wrapped } = wrapState();
	// No earlier plugin: `search` came from the prototype, so there is no own descriptor.
	assert.equal(previous, void 0, "precondition: the seam was inherited");
	assert.notEqual(wrapped, WebRuntime.prototype.search, "precondition: our wrap is installed");
	const removed = restoreWrappedSearch(web, wrapped, previous);
	assert.equal(removed, true);
	assert.equal(Object.getOwnPropertyDescriptor(web, "search"), void 0, "own property removed, prototype reachable again");
	assert.equal(web.search, WebRuntime.prototype.search, "the original seam is effective again");
	assert.equal(web[marker], void 0, "marker cleared");
});

await test("teardown is a no-op when a later plugin wrapped on top", async () => {
	const { web, marker, previous, wrapped } = wrapState();
	// A later plugin wraps the seam, keeping our wrap as its inner layer.
	const later = async function search(...args) {
		return await wrapped.apply(this, args);
	};
	Object.defineProperty(web, "search", { value: later, configurable: true, writable: true });
	const removed = restoreWrappedSearch(web, wrapped, previous);
	assert.equal(removed, false, "a wrapper owned by someone else must not be clobbered");
	assert.equal(Object.getOwnPropertyDescriptor(web, "search")?.value, later, "the later wrapper is still installed");
	assert.equal(web[marker], true, "marker stays: our wrap is still reachable in the chain");
});

await test("teardown deletes the property when the wrap was the only owner", async () => {
	const web = { search: async () => ({ sources: [], truncated: false }) };
	const marker = Symbol.for("@diepxuan/dsh-web-search-rest/wrapped");
	const wrapped = async function search() {
		return { sources: [], truncated: false };
	};
	Object.defineProperty(web, "search", { value: wrapped, configurable: true, writable: true });
	Object.defineProperty(web, marker, { value: true, configurable: true });
	// previousSearch === undefined models an inherited (prototype) member.
	const removed = restoreWrappedSearch(web, wrapped, void 0);
	assert.equal(removed, true);
	assert.equal(web.search, void 0, "no own property left behind");
	assert.equal(web[marker], void 0);
});

await test("teardown called twice is idempotent", async () => {
	const { web, previous, wrapped } = wrapState();
	assert.equal(restoreWrappedSearch(web, wrapped, previous), true);
	assert.equal(restoreWrappedSearch(web, wrapped, previous), false, "second call finds nothing of ours to undo");
});

if (failures.length > 0) {
	console.error(`FAIL ${failures.length} test(s):`);
	for (const failure of failures) console.error(`  - ${failure}`);
	process.exitCode = 1;
} else {
	console.log(`ok ${passed} tests passed`);
}
