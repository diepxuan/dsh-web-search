import z from "@deepseek-ai/schemastery";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";
import { WebError } from "@deepseek-ai/dsh-web";

//#region plugin metadata
/** Cordis plugin name used by loader diagnostics. */
export const name = "web-search-rest";
/** The web seam this provider registers into (and whose `search` it wraps). */
export const inject = ["web"];
/** Stable id this provider registers under. Changing it means changing `web.searchProvider` too. */
export const PROVIDER_ID = "9router-search";
/** Attribution header sent on every request. Keep in sync with package.json. */
export const USER_AGENT = "dsh-web-search-rest/0.1.0";
/** Default 9router API root, including `/v1`; `searchPath` is appended. */
export const DEFAULT_BASE_URL = "http://9router.diepxuan.corp:3000/v1";
/** Which upstream search backend 9router should use. Verified against the live gateway. */
export const DEFAULT_UPSTREAM_PROVIDER = "brave-search";
//#endregion

//#region config
export const Config = z.object({
	/** API root; `search()` calls `${baseURL}${searchPath}`. */
	baseURL: z.string().default("http://9router.diepxuan.corp:3000/v1").volatile(),
	/** Route suffix, changeable if the gateway moves the endpoint. */
	searchPath: z.string().default("/search").volatile(),
	/** Credential ref resolved through `ctx.credentials`, then the launch environment. */
	apiKeyEnv: z.string().role("credential-ref").default("NINEROUTER_API_KEY").volatile(),
	/** Literal key for tests only; never commit it. */
	apiKey: z.string().role("secret").volatile(),
	/** Upstream search backend the gateway dispatches to (`brave-search`, `tavily`, ...). */
	upstreamProvider: z.string().default("brave-search").volatile(),
	/** Compatibility label; the gateway routes on `provider`, not on this. */
	model: z.string().default("deepseek-v4-flash").volatile(),
	/** `search_type` sent to the gateway. */
	searchType: z.string().default("web").volatile(),
	/** Default cap when a caller omits `request.maxResults`; the caller's value always wins. */
	maxResults: z.number().step(1).min(1).default(5).volatile(),
	/** Per-request timeout, combined with the caller's cancellation signal. */
	timeoutMs: z.number().step(1).min(1).default(30000).volatile(),
	/** Minimum start-to-start spacing between two of OUR requests. Measured limit is ~1.5s. */
	minIntervalMs: z.number().min(0).default(1500).volatile(),
	/** Retries for 5xx and provider-quota failures. Never applied to 429 (its `retry-after` is 300s). */
	maxRetries: z.number().step(1).min(0).default(1).volatile(),
	/** Ceiling for a single backoff wait, kept well under the tool's 60s cooperative budget. */
	maxRetryWaitMs: z.number().step(1).min(0).default(5000).volatile(),
	/** Enable the transparent fallback wrap over `ctx.web.search`. */
	fallbackEnabled: z.boolean().default(true).volatile(),
	/** Consecutive primary failures that open the breaker; 0 disables the breaker. */
	breakerThreshold: z.number().step(1).min(0).default(3).volatile(),
	/** How long the breaker stays open before the primary is retried. */
	breakerCooldownMs: z.number().step(1).default(60000).volatile()
});
//#endregion

//#region pure helpers (exported for unit tests)
const NAMED_ENTITIES = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	hellip: "…",
	mdash: "—",
	ndash: "–",
	rsquo: "’",
	lsquo: "‘",
	rdquo: "”",
	ldquo: "“"
};

/**
 * Turn a gateway snippet into plain text for the model.
 *
 * The gateway passes upstream HTML through verbatim: `I&#x27;m … <strong>…</strong>`.
 * Emitting that unchanged makes the model read markup and entities as content, so
 * tags are stripped and the common entities decoded. Unknown entities are left
 * alone rather than guessed at.
 *
 * @param raw - the upstream `snippet` value.
 * @returns plain-text snippet, or `undefined` when nothing usable remains.
 */
export function cleanSnippet(raw) {
	if (typeof raw !== "string") return void 0;
	const stripped = raw.replace(/<[^>]*>/gu, " ");
	const decoded = stripped.replace(/&(#x?[0-9a-f]+|[a-z]+);/giu, (match, body) => {
		if (body[0] === "#") {
			const code =
				body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
			if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
			try {
				return String.fromCodePoint(code);
			} catch {
				return match;
			}
		}
		const named = NAMED_ENTITIES[body.toLowerCase()];
		return named === void 0 ? match : named;
	});
	const collapsed = decoded.replace(/\s+/gu, " ").trim();
	return collapsed.length === 0 ? void 0 : collapsed;
}

/**
 * Map the gateway's `/search` body onto a `WebSearchResult`.
 *
 * Sources are deduplicated by URL (the gateway can repeat a URL across ranks) and
 * capped at `maxResults`. `truncated` is always `false`: the seam owns the final
 * truncation, so a provider that reported its own cut would double-report.
 *
 * @param json - parsed gateway response body.
 * @param maxResults - caller's cap.
 * @returns the normalized result.
 * @throws {@link WebError} `WEB_PROVIDER_ERROR` when the body carries no usable source.
 */
export function mapResult(json, maxResults) {
	const rows = Array.isArray(json?.results) ? json.results : [];
	if (rows.length === 0) throw new WebError("9router /search returned no results[]", "WEB_PROVIDER_ERROR");
	const seen = new Set();
	const sources = [];
	for (const row of rows) {
		const url = typeof row?.url === "string" ? row.url.trim() : "";
		if (url.length === 0 || seen.has(url)) continue;
		seen.add(url);
		const source = { url };
		if (typeof row.title === "string" && row.title.trim().length > 0) source.title = row.title.trim();
		const snippet = cleanSnippet(row.snippet);
		if (snippet !== void 0) source.snippet = snippet;
		// The gateway emits `YYYY-MM-DDTHH:mm:ss` without a timezone; DSH only displays
		// it, so the provider's own spelling is passed through rather than re-invented.
		if (typeof row.published_at === "string" && row.published_at.length > 0) source.publishedAt = row.published_at;
		sources.push(source);
		if (sources.length >= maxResults) break;
	}
	if (sources.length === 0) throw new WebError("9router /search returned no usable sources", "WEB_PROVIDER_ERROR");
	const answer = typeof json?.answer === "string" ? json.answer.trim() : "";
	return {
		...(answer.length > 0 ? { content: answer } : {}),
		sources,
		truncated: false
	};
}

/**
 * Build the gateway request body.
 *
 * The gateway routes on `provider` (or on a `model` that names a provider); the
 * conversation model name is NOT a valid value and is rejected with HTTP 400, so
 * `provider` is always sent explicitly and `model` is only a compatibility label.
 *
 * @param options - snapshot plus the caller's query and limit.
 * @returns the JSON body.
 */
export function buildRequestBody(options) {
	return {
		provider: options.upstreamProvider,
		model: options.model,
		query: options.query,
		search_type: options.searchType,
		max_results: options.maxResults
	};
}

/**
 * Whether a gateway status is worth retrying.
 *
 * `429` is deliberately excluded: the measured `retry-after` is 300 seconds, which
 * exceeds the tool's 60s cooperative budget, so a retry cannot succeed in-band and
 * only delays the error. `432` (provider quota exceeded) IS retried because the
 * gateway rotates upstream keys and a retry can land on a key with headroom.
 *
 * @param status - HTTP status code.
 * @returns true when the request should be attempted once more.
 */
export function isRetriableStatus(status) {
	return status === 432 || status >= 500;
}

/**
 * Whether a failed search should fall back to this provider.
 *
 * Cancellation is never a reason to fall back: the caller has gone away, and
 * spending a second upstream query on it would be a pure cost. Every other
 * failure — including the seam's own selection errors such as
 * `WEB_PROVIDER_AMBIGUOUS` — is a reason the default route produced nothing.
 *
 * @param error - the thrown value.
 * @param signal - the caller's cancellation signal.
 * @returns true when the fallback provider should run.
 */
export function shouldFallback(error, signal) {
	if (signal?.aborted === true) return false;
	const code = error?.code;
	if (code === "WEB_ABORTED") return false;
	if (error instanceof DOMException && error.name === "AbortError") return false;
	return true;
}

/**
 * Extract a human-readable reason from the gateway's two error shapes.
 *
 * The gateway answers `{"error":{"message":...}}` for most failures but
 * `{"error":"<string>","code":432}` for provider/quota failures.
 *
 * @param body - raw response text.
 * @returns the message, or `undefined` when the body carries none.
 */
export function gatewayErrorMessage(body) {
	if (typeof body !== "string" || body.trim().length === 0) return void 0;
	let parsed;
	try {
		parsed = JSON.parse(body);
	} catch {
		return body.slice(0, 300);
	}
	const error = parsed?.error;
	if (typeof error === "string") return error.slice(0, 300);
	if (typeof error?.message === "string") return error.message.slice(0, 300);
	if (typeof parsed?.message === "string") return parsed.message.slice(0, 300);
	return body.slice(0, 300);
}

/** Sleep for `ms`, rejecting with the caller's cancellation. */
function delay(ms, signal) {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (signal?.aborted === true) {
			reject(new WebError("web search aborted", "WEB_ABORTED", { cause: signal.reason }));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener?.("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new WebError("web search aborted", "WEB_ABORTED", { cause: signal.reason }));
		};
		signal?.addEventListener?.("abort", onAbort, { once: true });
	});
}
//#endregion

//#region provider
/**
 * Serializing queue shared by every search this plugin performs.
 *
 * The gateway fronts Brave's free plan, which tolerates roughly one request per
 * 1.5 seconds; a burst of two is enough to earn a 300-second lockout. `dsh-tool-web`
 * issues up to four queries concurrently, so without serialization a single tool
 * call would regularly poison the key. The queue's tail never rejects — a rejected
 * tail would wedge every later search behind a dead promise.
 */
class RequestQueue {
	#tail = Promise.resolve();
	#lastStart = 0;

	/**
	 * @param spacing - minimum start-to-start spacing in milliseconds.
	 */
	constructor(spacing) {
		this.spacing = spacing;
	}

	/**
	 * Run one task after the previous one started at least `spacing` ago.
	 * @param task - the request to run.
	 * @param signal - caller cancellation, also honored while waiting.
	 * @returns the task's result.
	 */
	run(task, signal) {
		const started = this.#tail.then(async () => {
			const wait = this.#lastStart + this.spacing - Date.now();
			if (wait > 0) await delay(wait, signal);
			this.#lastStart = Date.now();
			return task();
		});
		this.#tail = started.then(
			() => {},
			() => {}
		);
		return started;
	}
}

/** Resolve this plugin's credential without retaining it. */
async function resolveKey(ctx, config) {
	if (typeof config.apiKey === "string" && config.apiKey.length > 0) return config.apiKey;
	const reference = credentialRef(config.apiKeyEnv);
	const credentials = ctx.get("credentials");
	if (credentials !== void 0) return (await credentials.resolve(reference))?.value;
	const ambient = launchEnvironmentOf(ctx).get(reference);
	return ambient !== void 0 && ambient.value.length > 0 ? ambient.value : void 0;
}

/** The `/search`-backed provider. */
class RestSearchProvider {
	id = PROVIDER_ID;

	/**
	 * @param ctx - plugin context supplying credentials and the launch environment.
	 * @param snapshot - reads the current config section for one operation.
	 */
	constructor(ctx, snapshot) {
		this.ctx = ctx;
		this.snapshot = snapshot;
		this.queue = new RequestQueue(snapshot().minIntervalMs);
	}

	/** Cheap local usability check; never touches the network. */
	available() {
		const config = this.snapshot();
		return URL.canParse(config.baseURL) && Number.isInteger(config.maxResults) && config.maxResults >= 1;
	}

	/**
	 * Run one search through the gateway.
	 * @param request - query and optional cap.
	 * @param signal - caller cancellation.
	 * @returns the normalized result.
	 */
	async search(request, signal) {
		const config = this.snapshot();
		this.queue.spacing = config.minIntervalMs;
		const limit = Number.isInteger(request.maxResults) && request.maxResults > 0 ? request.maxResults : config.maxResults;
		const endpoint = `${config.baseURL.replace(/\/+$/u, "")}${config.searchPath}`;
		const apiKey = await resolveKey(this.ctx, config);
		if (apiKey === void 0 || apiKey.length === 0)
			throw new WebError(
				`web-search-rest has no API key for "${config.apiKeyEnv}"; store it through the credentials service or export it in the launching environment`,
				"WEB_PROVIDER_CREDENTIAL_MISSING"
			);
		const body = JSON.stringify(buildRequestBody({ ...config, query: request.query, maxResults: limit }));
		for (let attempt = 0; ; attempt++) {
			const outcome = await this.queue.run(
				() => this.#dispatch(endpoint, apiKey, body, config, signal, limit),
				signal
			);
			if (outcome.kind === "ok") return outcome.result;
			if (outcome.kind === "abort") throw outcome.error;
			if (!outcome.retriable || attempt >= config.maxRetries) throw outcome.error;
			const wait = Math.min(outcome.retryAfterMs ?? 500, config.maxRetryWaitMs);
			this.ctx.logger?.debug?.(
				`web-search-rest: retrying after HTTP ${outcome.status} in ${wait}ms (attempt ${attempt + 1}/${config.maxRetries})`
			);
			await delay(wait, signal);
		}
	}

	/**
	 * One HTTP attempt: fetch, classify, parse.
	 * @param limit - the caller's effective result cap, applied when mapping.
	 * @returns a discriminated outcome the retry loop can act on.
	 */
	async #dispatch(endpoint, apiKey, body, config, signal, limit) {
		const timeout = AbortSignal.timeout(config.timeoutMs);
		const combined = signal === void 0 ? timeout : AbortSignal.any([signal, timeout]);
		let response;
		try {
			response = await fetch(endpoint, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json",
					authorization: `Bearer ${apiKey}`,
					"user-agent": USER_AGENT
				},
				body,
				signal: combined
			});
		} catch (error) {
			if (signal?.aborted === true || (error instanceof DOMException && error.name === "AbortError"))
				return { kind: "abort", error: new WebError("web search aborted", "WEB_ABORTED", { cause: signal?.reason ?? error }) };
			if (error instanceof DOMException && error.name === "TimeoutError")
				return {
					kind: "fail",
					retriable: true,
					status: 0,
					error: new WebError(`9router /search timed out after ${config.timeoutMs}ms`, "WEB_PROVIDER_ERROR", { cause: error })
				};
			return {
				kind: "fail",
				retriable: true,
				status: 0,
				error: new WebError(`9router /search request failed: ${String(error)}`, "WEB_PROVIDER_ERROR", { cause: error })
			};
		}
		if (!response.ok) {
			const text = await response.text().catch(() => "");
			const detail = gatewayErrorMessage(text);
			const retryAfter = Number(response.headers.get("retry-after"));
			const error =
				response.status === 401 || response.status === 403
					? new WebError(
							`9router /search rejected the credential (HTTP ${response.status}); check "${config.apiKeyEnv}"`,
							"WEB_PROVIDER_CREDENTIAL_MISSING"
						)
					: response.status === 429
						? new WebError(
								`9router /search is rate limited (HTTP 429)${detail === void 0 ? "" : `: ${detail}`}; the upstream key needs about ${Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 300}s to recover`,
								"WEB_PROVIDER_RATE_LIMITED"
							)
						: response.status === 432
							? new WebError(
									`9router /search reports the provider quota is exhausted (HTTP 432)${detail === void 0 ? "" : `: ${detail}`}`,
									"WEB_PROVIDER_ERROR"
								)
							: new WebError(
									`9router /search returned HTTP ${response.status}${detail === void 0 ? "" : `: ${detail}`}`,
									"WEB_PROVIDER_ERROR"
								);
			return {
				kind: "fail",
				status: response.status,
				retriable: isRetriableStatus(response.status),
				...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
				error
			};
		}
		let json;
		try {
			json = await response.json();
		} catch (error) {
			return {
				kind: "fail",
				status: response.status,
				retriable: false,
				error: new WebError("9router /search returned an unparseable body", "WEB_PROVIDER_ERROR", { cause: error })
			};
		}
		const usage = json?.usage?.search_cost_usd;
		this.ctx.logger?.debug?.(
			`web-search-rest: ${config.upstreamProvider} returned ${Array.isArray(json?.results) ? json.results.length : 0} rows` +
				(typeof usage === "number" ? `, cost ${usage} USD` : "")
		);
		try {
			return { kind: "ok", result: mapResult(json, limit) };
		} catch (error) {
			return { kind: "fail", status: response.status, retriable: false, error };
		}
	}
}
//#endregion

//#region fallback wrap
/** Marker so a second apply of this plugin cannot wrap the seam twice. */
const WRAPPED = Symbol.for("@diepxuan/dsh-web-search-rest/wrapped");

/**
 * Make this provider the transparent fallback for the configured default provider.
 *
 * DSH resolves exactly one search provider and lets its failure propagate, so a
 * broken default leaves the tool with nothing and no way to recover. This wraps
 * `ctx.web.search` on the service instance — the seam itself is untouched on disk —
 * so a failed default silently runs here instead. The model never sees the switch
 * and never has to ask for it.
 *
 * Deliberate exclusions:
 * - When this plugin IS the configured provider, no wrap is installed: wrapping
 *   would call the same provider twice.
 * - Caller cancellation never falls back (see {@link shouldFallback}).
 * - After `breakerThreshold` consecutive default failures the breaker opens for
 *   `breakerCooldownMs`, so a persistently broken default does not cost a wasted
 *   round-trip on every search.
 *
 * @param ctx - plugin context.
 * @param web - the `ctx.web` service instance.
 * @param provider - this plugin's provider, called directly on fallback.
 * @param snapshot - reads the current config section.
 * @returns false when no wrap was installed.
 */
function installFallback(ctx, web, provider, snapshot) {
	if (web[WRAPPED] === true) {
		ctx.logger?.debug?.("web-search-rest: fallback wrap already installed");
		return false;
	}
	const configured = web.searchProviderId;
	if (configured === PROVIDER_ID) {
		ctx.logger?.debug?.(
			`web-search-rest: "web.searchProvider" is ${PROVIDER_ID}, so this plugin is the primary and no fallback wrap is needed`
		);
		return false;
	}
	const original = web.search;
	if (typeof original !== "function") {
		ctx.logger?.warn?.("web-search-rest: ctx.web.search is not callable; fallback wrap skipped");
		return false;
	}
	let consecutiveFailures = 0;
	let breakerOpenUntil = 0;
	const wrapped = async function search(request, signal) {
		const config = snapshot();
		if (!config.fallbackEnabled) return await original.call(this, request, signal);
		const now = Date.now();
		const breakerOpen = config.breakerThreshold > 0 && consecutiveFailures >= config.breakerThreshold && now < breakerOpenUntil;
		if (breakerOpen) return await provider.search(request, signal);
		try {
			const result = await original.call(this, request, signal);
			consecutiveFailures = 0;
			return result;
		} catch (error) {
			if (!shouldFallback(error, signal)) throw error;
			consecutiveFailures += 1;
			if (config.breakerThreshold > 0 && consecutiveFailures >= config.breakerThreshold)
				breakerOpenUntil = Date.now() + config.breakerCooldownMs;
			ctx.logger?.warn?.(
				`web-search-rest: default search provider failed (${error?.code ?? "unknown"}); falling back to ${PROVIDER_ID}`
			);
			return await provider.search(request, signal);
		}
	};
	Object.defineProperty(web, "search", { value: wrapped, configurable: true, writable: true });
	Object.defineProperty(web, WRAPPED, { value: true, configurable: true });
	ctx.effect(() => () => {
		delete web.search;
		delete web[WRAPPED];
	});
	return true;
}
//#endregion

/** Register the provider and install the fallback wrap. */
export function apply(ctx, config) {
	const snapshot = () => ({
		baseURL: config.baseURL.get(),
		searchPath: config.searchPath.get(),
		apiKeyEnv: config.apiKeyEnv.get(),
		apiKey: config.apiKey.get(),
		upstreamProvider: config.upstreamProvider.get(),
		model: config.model.get(),
		searchType: config.searchType.get(),
		maxResults: config.maxResults.get(),
		timeoutMs: config.timeoutMs.get(),
		minIntervalMs: config.minIntervalMs.get(),
		maxRetries: config.maxRetries.get(),
		maxRetryWaitMs: config.maxRetryWaitMs.get(),
		fallbackEnabled: config.fallbackEnabled.get(),
		breakerThreshold: config.breakerThreshold.get(),
		breakerCooldownMs: config.breakerCooldownMs.get()
	});
	const web = ctx.web;
	if (typeof web?.registerSearchProvider !== "function")
		throw new WebError(
			"web-search-rest: ctx.web has no registerSearchProvider; this DSH version changed the web seam API",
			"WEB_PROVIDER_ERROR"
		);
	const provider = new RestSearchProvider(ctx, snapshot);
	web.registerSearchProvider(provider);
	installFallback(ctx, web, provider, snapshot);
}
