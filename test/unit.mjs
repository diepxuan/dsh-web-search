// Unit tests for the pure helpers of @diepxuan/dsh-web-search-rest.
// No DSH runtime and no network. Run via:
//   node --import ./test/resolve.mjs test/unit.mjs
// `--import` registers the peer resolver BEFORE the import graph is linked; a
// plain `node test/unit.mjs` fails with ERR_MODULE_NOT_FOUND by design.
import assert from "node:assert/strict";
import {
	buildRequestBody,
	Config,
	cleanSnippet,
	gatewayErrorMessage,
	isRetriableStatus,
	mapResult,
	shouldFallback
} from "../lib/index.js";

let passed = 0;
const failures = [];
function test(label, body) {
	try {
		body();
		passed += 1;
	} catch (error) {
		failures.push(`${label}: ${error.message}`);
	}
}

// A real 9router /v1/search body, captured from the live gateway (brave-search).
const LIVE_BODY = {
	provider: "brave-search",
	query: "DeepSeek Harness",
	results: [
		{
			title: "DeepSeek Harness | Explore the limits of intelligence",
			url: "https://deepseek.com/en/harness/",
			display_url: "deepseek.com/en/harness/",
			snippet: "I&#x27;m DeepSeek Harness, <strong>an open-source harness</strong> built on Cordis.",
			position: 1,
			score: null,
			published_at: null,
			favicon_url: "https://imgs.search.brave.com/x",
			content: null,
			metadata: { author: null },
			citation: { provider: "brave-search", rank: 1 },
			provider_raw: null
		},
		{
			title: "GitHub - deepseek-ai/deepseek-harness",
			url: "https://github.com/deepseek-ai/deepseek-harness",
			snippet: "DeepSeek Harness (dsh) is <strong>an open-source agent harness</strong>.",
			position: 2,
			published_at: "2026-11-13T20:28:55"
		},
		{
			title: "Duplicate row, same URL, must be deduped",
			url: "https://deepseek.com/en/harness/",
			snippet: "second appearance",
			position: 3
		}
	],
	answer: null,
	usage: { queries_used: 1, search_cost_usd: 0.005 },
	metrics: { response_time_ms: 634 },
	errors: []
};

test("mapResult keeps sources, drops the duplicate URL", () => {
	const result = mapResult(LIVE_BODY, 5);
	assert.equal(result.sources.length, 2);
	assert.deepEqual(
		result.sources.map((source) => source.url),
		["https://deepseek.com/en/harness/", "https://github.com/deepseek-ai/deepseek-harness"]
	);
});

test("mapResult always reports truncated:false (the seam owns truncation)", () => {
	assert.equal(mapResult(LIVE_BODY, 5).truncated, false);
});

test("mapResult omits content when answer is null", () => {
	assert.equal("content" in mapResult(LIVE_BODY, 5), false);
});

test("mapResult uses answer as content when present", () => {
	const result = mapResult({ ...LIVE_BODY, answer: "  a summary  " }, 5);
	assert.equal(result.content, "a summary");
});

test("mapResult omits publishedAt when null and keeps it when present", () => {
	const [first, second] = mapResult(LIVE_BODY, 5).sources;
	assert.equal("publishedAt" in first, false);
	assert.equal(second.publishedAt, "2026-11-13T20:28:55");
});

test("mapResult cleans HTML entities and tags out of snippets", () => {
	const [first] = mapResult(LIVE_BODY, 5).sources;
	assert.equal(first.snippet, "I'm DeepSeek Harness, an open-source harness built on Cordis.");
});

test("mapResult cleans markup out of titles too, not just snippets", () => {
	const result = mapResult(
		{ results: [{ url: "https://x.test/a", title: "Rock &amp; <strong>Roll</strong>", snippet: "s" }] },
		5
	);
	assert.equal(result.sources[0].title, "Rock & Roll");
});

test("mapResult caps at maxResults", () => {
	assert.equal(mapResult(LIVE_BODY, 1).sources.length, 1);
});

test("mapResult throws WEB_PROVIDER_ERROR on an empty results array", () => {
	assert.throws(() => mapResult({ results: [] }, 5), (error) => error.code === "WEB_PROVIDER_ERROR");
});

test("mapResult throws when results is not an array", () => {
	assert.throws(() => mapResult({ results: null }, 5), (error) => error.code === "WEB_PROVIDER_ERROR");
});

test("mapResult throws when every row lacks a url", () => {
	assert.throws(() => mapResult({ results: [{ title: "no url" }] }, 5), (error) => error.code === "WEB_PROVIDER_ERROR");
});

test("cleanSnippet decodes named and numeric entities", () => {
	assert.equal(cleanSnippet("a &amp; b &#39;c&#39; &quot;d&quot;"), "a & b 'c' \"d\"");
	assert.equal(cleanSnippet("x &#x27; y"), "x ' y");
});

test("cleanSnippet collapses whitespace and strips tags", () => {
	assert.equal(cleanSnippet("<b>hello</b>\n\n   world  "), "hello world");
});

test("cleanSnippet returns undefined for empty or non-string input", () => {
	assert.equal(cleanSnippet(""), void 0);
	assert.equal(cleanSnippet("   "), void 0);
	assert.equal(cleanSnippet(null), void 0);
	assert.equal(cleanSnippet(123), void 0);
});

test("cleanSnippet leaves unknown entities alone instead of guessing", () => {
	assert.equal(cleanSnippet("&notreal; stays"), "&notreal; stays");
});

test("cleanSnippet keeps a bare comparison operator (prose, not markup)", () => {
	// Regression: matching every `<...>` pair turned "5 < 10 and 20 > 3" into "5 3".
	assert.equal(cleanSnippet("5 < 10 and 20 > 3"), "5 < 10 and 20 > 3");
	assert.equal(cleanSnippet("the gap < 2 points widened"), "the gap < 2 points widened");
});

test("cleanSnippet only strips tag-shaped runs, so prose survives around markup", () => {
	assert.equal(
		cleanSnippet("Rates rose from <strong>5%</strong> to 7% &amp; the gap < 2 points widened"),
		"Rates rose from 5% to 7% & the gap < 2 points widened"
	);
});

test("cleanSnippet decodes before stripping, so escaped markup does not resurface", () => {
	// Regression: decoding AFTER stripping turned escaped script tags back into live text.
	assert.equal(cleanSnippet("&lt;script&gt;alert(1)&lt;/script&gt;"), "alert(1)");
	assert.equal(cleanSnippet("<p>&lt;img src=x onerror=alert(1)&gt;</p>"), void 0);
});

test("cleanSnippet decodes exactly one level per call", () => {
	// `&amp;lt;` is the ESCAPED form of the literal text `&lt;`, so one pass must
	// yield `&lt;`. This is NOT idempotent, by design: a second pass decodes again
	// to `<`. Claiming otherwise would mean handing the model `&amp;lt;` as its
	// plain text, so callers clean a raw gateway value exactly once (mapResult does).
	assert.equal(cleanSnippet("x &amp;lt; y"), "x &lt; y");
	assert.equal(cleanSnippet("AT&amp;T &#38; T"), "AT&T & T");
});

test("cleanSnippet documents its own one-way contract", () => {
	// Pin the second-pass behaviour so nobody "fixes" it into false idempotency
	// based on the old commit message. One way, one level, every call.
	assert.equal(cleanSnippet(cleanSnippet("&amp;lt;")), "<");
	assert.equal(cleanSnippet(cleanSnippet("&#38;lt;")), "<");
	// A plain ampersand is stable, because it is not an entity.
	assert.equal(cleanSnippet(cleanSnippet("AT&T")), "AT&T");
});

test("mapResult cleans each field once, never its own output", () => {
	// The practical guarantee: a double-escaped entity in the gateway payload
	// reaches the model as `&lt;`, not as `<`.
	const result = mapResult(
		{ results: [{ url: "https://a.test", title: "a &amp;lt; b", snippet: "c &amp;lt; d" }] },
		5
	);
	assert.equal(result.sources[0].title, "a &lt; b");
	assert.equal(result.sources[0].snippet, "c &lt; d");
});

test("buildRequestBody sends provider when one is named", () => {
	const body = buildRequestBody({
		upstreamProvider: "brave-search",
		model: "deepseek-v4-flash",
		query: "q",
		searchType: "web",
		maxResults: 8
	});
	assert.deepEqual(body, {
		provider: "brave-search",
		model: "deepseek-v4-flash",
		query: "q",
		search_type: "web",
		max_results: 8
	});
});

test("buildRequestBody OMITS provider when it is empty, rather than sending an empty string", () => {
	// The regression behind a real outage: an empty string is rejected by the
	// gateway with `400 Missing required field: provider (or model)`, while an
	// absent field makes it derive the backend from `model`. Same "no choice",
	// two different requests.
	const body = buildRequestBody({
		upstreamProvider: "",
		model: "deepseek-v4-flash",
		query: "q",
		searchType: "web",
		maxResults: 5
	});
	assert.equal(Object.hasOwn(body, "provider"), false, "no provider key at all");
	assert.deepEqual(body, { model: "deepseek-v4-flash", query: "q", search_type: "web", max_results: 5 });
});

test("buildRequestBody treats a whitespace-only provider as no choice", () => {
	const body = buildRequestBody({
		upstreamProvider: "   ",
		model: "deepseek-v4-flash",
		query: "q",
		searchType: "web",
		maxResults: 1
	});
	assert.equal(Object.hasOwn(body, "provider"), false);
});

test("Config defaults upstreamProvider to empty, so the gateway chooses the backend", () => {
	// Pinned because the old default was `brave-search`: once that provider lost its
	// credential on the gateway, every search failed with
	// `400 No credentials for provider: brave-search`. A default here must not name
	// a backend the gateway may not have.
	assert.equal(Config({}).upstreamProvider.get(), "");
});

test("isRetriableStatus retries 432 and 5xx but never 429 (retry-after is 300s)", () => {
	assert.equal(isRetriableStatus(432), true);
	assert.equal(isRetriableStatus(500), true);
	assert.equal(isRetriableStatus(503), true);
	assert.equal(isRetriableStatus(429), false);
	assert.equal(isRetriableStatus(400), false);
	assert.equal(isRetriableStatus(401), false);
	assert.equal(isRetriableStatus(404), false);
});

test("gatewayErrorMessage reads both gateway error shapes", () => {
	assert.equal(gatewayErrorMessage('{"error":{"message":"Unknown provider: x"}}'), "Unknown provider: x");
	assert.equal(gatewayErrorMessage('{"error":"quota exceeded","code":432}'), "quota exceeded");
	assert.equal(gatewayErrorMessage('{"message":"direct"}'), "direct");
	assert.equal(gatewayErrorMessage("plain text"), "plain text");
	assert.equal(gatewayErrorMessage(""), void 0);
});

test("shouldFallback is false for cancellation and true for real failures", () => {
	const controller = new AbortController();
	controller.abort();
	assert.equal(shouldFallback(new Error("boom"), controller.signal), false);
	assert.equal(shouldFallback({ code: "WEB_ABORTED" }, void 0), false);
	assert.equal(shouldFallback(new DOMException("x", "AbortError"), void 0), false);
	assert.equal(shouldFallback({ code: "WEB_PROVIDER_ERROR" }, void 0), true);
	assert.equal(shouldFallback({ code: "WEB_PROVIDER_AMBIGUOUS" }, void 0), true);
	assert.equal(shouldFallback({ code: "WEB_PROVIDER_RATE_LIMITED" }, void 0), true);
	assert.equal(shouldFallback(new Error("no code"), void 0), true);
});

test("shouldFallback still works when the signal is not aborted", () => {
	assert.equal(shouldFallback({ code: "WEB_PROVIDER_ERROR" }, new AbortController().signal), true);
});

if (failures.length > 0) {
	console.error(`FAIL ${failures.length} test(s):`);
	for (const failure of failures) console.error(`  - ${failure}`);
	process.exitCode = 1;
} else {
	console.log(`ok ${passed} tests passed`);
}
