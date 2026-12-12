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
	/**
	 * Upstream search backend the gateway dispatches to (`brave-search`, `tavily`, ...).
	 *
	 * Empty by default: the gateway then chooses its own backend. A non-empty value
	 * is sent as `provider` and the gateway obeys it — but only if that provider has
	 * credentials there. `brave-search` was the old default and is the reason this is
	 * now empty: once its credential disappeared from the gateway, every search
	 * failed with `400 No credentials for provider: brave-search`.
	 */
	upstreamProvider: z.string().default("").volatile(),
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
	/**
	 * Total time a search may spend on attempts plus backoff. A retry that cannot fit
	 * is not attempted. Kept below `dsh-tool-web`'s 60s cooperative budget so this
	 * plugin never blows it alone.
	 *
	 * What this means for timeouts, precisely: the check is
	 * `elapsed + backoff + timeoutMs > retryBudgetMs`, so it depends on WHEN the
	 * attempt failed, not on which error it raised. A timeout that fires almost
	 * immediately still retries under the defaults (30 150ms projected, under 55s);
	 * a timeout that consumes its full 30s does not (60 500ms projected, over 55s).
	 */
	retryBudgetMs: z.number().step(1).min(0).default(55000).volatile(),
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
 * Decode HTML entities, once per call.
 *
 * Not idempotent across repeated calls, and deliberately so: `&amp;lt;` is the
 * escaped form of the literal text `&lt;`, so one pass must yield `&lt;`. A second
 * pass would decode again to `<`. True idempotency would require re-escaping the
 * ampersands this pass produced, which would hand the model `&amp;lt;` as its
 * plain text — the opposite of the goal.
 *
 * Callers therefore clean exactly once. {@link mapResult} cleans each field from
 * the raw gateway value, never its own output, so the double-decode cannot occur
 * in practice.
 *
 * @param text - raw upstream text.
 * @returns text with the known entities decoded, unknown entities untouched.
 */
function decodeEntities(text) {
	return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/giu, (match, body) => {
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
}

/**
 * A tag, not any two angle brackets: `name`, optional attributes, closing `/`.
 * Matching bare `<...>` pairs would eat ordinary prose such as `5 < 10 and 20 > 3`,
 * which appears in search snippets far more often than stray markup.
 */
const TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/giu;

/**
 * Turn a gateway snippet into plain text for the model.
 *
 * The gateway passes upstream HTML through verbatim: `I&#x27;m … <strong>…</strong>`.
 * Emitting that unchanged makes the model read markup and entities as content.
 *
 * Entities are decoded BEFORE tags are stripped, so markup that was escaped
 * upstream is removed rather than resurrected as literal `<script>` text. Only
 * tag-shaped runs are stripped: a bare `<` in prose is content, not markup.
 * Unknown entities are left alone rather than guessed at.
 *
 * Clean a raw gateway value, never this function's own output: entity decoding
 * is one-way, so a second pass on cleaned text decodes a level too far (see
 * {@link decodeEntities}).
 *
 * @param raw - the upstream `snippet` or `title` value.
 * @returns plain-text value, or `undefined` when nothing usable remains.
 */
export function cleanSnippet(raw) {
	if (typeof raw !== "string") return void 0;
	const decoded = decodeEntities(raw);
	const stripped = decoded.replace(TAG, " ");
	const collapsed = stripped.replace(/\s+/gu, " ").trim();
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
		// Titles can carry the same upstream markup and entities as snippets.
		const title = cleanSnippet(row.title);
		if (title !== void 0) source.title = title;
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
	const provider = typeof options.upstreamProvider === "string" ? options.upstreamProvider.trim() : "";
	return {
		// Omitted entirely when empty, NOT sent as "". The gateway treats the two
		// differently: a missing field makes it derive the backend from `model`, while
		// an explicit empty string is rejected with
		// `400 Missing required field: provider (or model)`.
		...(provider.length > 0 ? { provider } : {}),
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
 * call would regularly poison the key.
 *
 * Tasks run strictly one at a time: the tail chains the whole task, not just its
 * start, so a slow request also delays the next one by its own duration. On top of
 * that, `spacing` is enforced between the START of one task and the START of the
 * next, which is the interval the Brave Free limit is measured over. The queue's
 * tail never rejects — a rejected tail would wedge every later search behind a
 * dead promise.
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
	 * Run one task to completion, starting it at least `spacing` after the previous start.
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
	let reference;
	try {
		reference = credentialRef(config.apiKeyEnv);
	} catch (error) {
		// A misconfigured `apiKeyEnv` is a credential problem, not a provider crash:
		// the caller must see the same routable code as a missing value.
		throw new WebError(
			`web-search-rest has an invalid "apiKeyEnv" (${JSON.stringify(config.apiKeyEnv)}); it must look like an environment variable name, e.g. NINEROUTER_API_KEY`,
			"WEB_PROVIDER_CREDENTIAL_MISSING",
			{ cause: error }
		);
	}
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
		const startedAt = Date.now();
		for (let attempt = 0; ; attempt++) {
			const outcome = await this.queue.run(
				() => this.#dispatch(endpoint, apiKey, body, config, signal, limit),
				signal
			);
			if (outcome.kind === "ok") return outcome.result;
			if (outcome.kind === "abort") throw outcome.error;
			if (!outcome.retriable || attempt >= config.maxRetries) throw outcome.error;
			const wait = Math.min(outcome.retryAfterMs ?? 500, config.maxRetryWaitMs);
			// A retry must fit the RETRY budget, not just the per-attempt timeout: a fresh
			// attempt can consume `timeoutMs` again, and `dsh-tool-web` enforces its own
			// 60s cooperative budget around the whole call.
			const projected = Date.now() - startedAt + wait + config.timeoutMs;
			if (projected > config.retryBudgetMs) {
				this.ctx.logger?.debug?.(
					`web-search-rest: not retrying HTTP ${outcome.status}; another attempt would need ~${projected}ms, over the ${config.retryBudgetMs}ms retry budget`
				);
				throw outcome.error;
			}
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
				// Retriable in principle. Whether it actually retries depends on the budget
				// check in search(): a timeout that consumed its full `timeoutMs` cannot fit
				// a second attempt under the defaults, but an early timeout can.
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
	// Whatever `search` was before this wrap must come back on unload. Deleting the
	// property instead would drop it to the prototype and silently discard a wrapper
	// another plugin installed underneath us.
	const previousSearch = Object.getOwnPropertyDescriptor(web, "search");
	Object.defineProperty(web, "search", { value: wrapped, configurable: true, writable: true });
	Object.defineProperty(web, WRAPPED, { value: true, configurable: true });
	const undo = () => restoreWrappedSearch(web, wrapped, previousSearch);
	ctx.effect(() => undo);
	return true;
}

/**
 * Undo one {@link installFallback} wrap on unload.
 *
 * Kept as an exported function rather than a closure so the teardown contract is
 * reachable from a test: `ctx.effect` only fires when the owning fiber unloads, so
 * the rules below are otherwise unverifiable outside a live DSH boot.
 *
 * Two rules, both deliberate:
 * - The property is RESTORED, not deleted. Deleting it would drop `search` to the
 *   prototype and silently discard whatever layer sat underneath this wrap.
 * - When a later plugin has wrapped on top, this function does NOTHING: clobbering
 *   that wrapper would remove a still-active layer. The marker stays set for the
 *   same reason — our wrap is still in the chain, so a reload must not stack a
 *   second fallback layer on it.
 *
 * @param web - the service instance this plugin wrapped.
 * @param wrapped - the wrapper installed by this plugin; only this exact value is undone.
 * @param previousSearch - descriptor captured before wrapping, or undefined when the property was inherited.
 * @returns true when the wrap was removed, false when it was left in place.
 */
export function restoreWrappedSearch(web, wrapped, previousSearch) {
	const current = Object.getOwnPropertyDescriptor(web, "search");
	if (current?.value !== wrapped) return false;
	if (previousSearch === void 0) delete web.search;
	else Object.defineProperty(web, "search", previousSearch);
	delete web[WRAPPED];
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
		retryBudgetMs: config.retryBudgetMs.get(),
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
