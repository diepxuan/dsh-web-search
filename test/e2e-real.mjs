// End-to-end test against the LIVE 9router gateway.
//
// Proves the whole promise end to end: a default search provider that fails
// exactly the way the shipped DeepSeek provider does today, a real WebRuntime,
// real credentials parsed by DSH's own parser, and a real HTTP call to the
// gateway — all through the ordinary `ctx.web.search()` path the model uses.
//
// Requires the live gateway and a stored NINEROUTER_API_KEY.
// Run: `node --import ./test/resolve.mjs test/e2e-real.mjs`
import { readFileSync } from "node:fs";
import { Context } from "@deepseek-ai/cordis";
import { WebRuntime, WebError } from "@deepseek-ai/dsh-web";
import { parseCredentialsDocument } from "@deepseek-ai/dsh-credentials-local";
import { apply } from "../lib/index.js";

const STORE = process.env.DSH_CREDENTIALS_FILE ?? "/root/.dsh/.credentials.yaml";

const values = {
	baseURL: "http://9router.diepxuan.corp:3000/v1",
	searchPath: "/search",
	apiKeyEnv: "NINEROUTER_API_KEY",
	apiKey: void 0,
	upstreamProvider: "brave-search",
	model: "deepseek-v4-flash",
	searchType: "web",
	maxResults: 5,
	timeoutMs: 30000,
	minIntervalMs: 1500,
	maxRetries: 1,
	maxRetryWaitMs: 5000,
	retryBudgetMs: 55000,
	fallbackEnabled: true,
	breakerThreshold: 3,
	breakerCooldownMs: 60000
};
const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]));

// Credentials exactly as DSH parses them from disk.
const document = parseCredentialsDocument(readFileSync(STORE, "utf8"));
const storedKey = document.refs instanceof Map ? document.refs.get("NINEROUTER_API_KEY") : document.refs?.NINEROUTER_API_KEY;
if (typeof storedKey !== "string" || storedKey.length === 0) throw new Error(`no NINEROUTER_API_KEY in ${STORE}`);

const ctx = new Context();
// Stand in for the credentials service with the same shape the provider calls.
ctx.provide("credentials", {
	resolve: async (ref) => (ref === "NINEROUTER_API_KEY" ? { value: storedKey, source: "file" } : void 0)
});

const web = new WebRuntime(ctx, { searchProvider: "deepseek-official" });
web.registerSearchProvider({
	id: "deepseek-official",
	available: () => true,
	async search() {
		// The exact failure the shipped provider produces against 9router today.
		throw new WebError(
			"DeepSeek returned no web_search_tool_result blocks; the request may not have triggered native web search",
			"WEB_PROVIDER_ERROR"
		);
	}
});

apply(ctx, config);

console.log("default provider (deepseek-official) is broken; calling ctx.web.search() — the model's own path");
const started = Date.now();
const result = await web.search({ query: "DeepSeek Harness plugin architecture", maxResults: 3 });
console.log(`elapsed ${Date.now() - started}ms`);
console.log(`sources: ${result.sources.length}  truncated: ${result.truncated}`);
for (const source of result.sources) {
	console.log(` - ${source.url}`);
	console.log(`   title:       ${source.title ?? "(none)"}`);
	console.log(`   snippet:     ${(source.snippet ?? "(none)").slice(0, 100)}`);
	console.log(`   publishedAt: ${source.publishedAt ?? "(none)"}`);
}
if (result.sources.length === 0) {
	console.error("FAIL: fallback returned no sources");
	process.exitCode = 1;
} else {
	console.log("PASS: fallback delivered live gateway sources with no agent involvement");
}
