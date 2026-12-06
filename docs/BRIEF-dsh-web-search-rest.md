# BRIEF — Plugin `@diepxuan/dsh-web-search-rest` (search qua `/v1/search`)

> **TÀI LIỆU LỊCH SỬ — KHÔNG LÀM THEO MÙ QUÁNG.**
>
> Đây là brief ban đầu, viết TRƯỚC khi plugin được cài và đo thật. Một số kết luận
> trong đây đã bị thay thế bởi `README.md` (nguồn sự thật hiện hành). Đặc biệt:
>
> - **§4 và §7 khuyên `web.searchProvider: 9router-search` là SAI cho kiến trúc
>   hiện tại.** Plugin chạy như **fallback** phía sau `deepseek-official`; đặt nó
>   làm primary sẽ khiến `installFallback()` bỏ wrap và **vô hiệu hoá fallback**.
>   Giữ nguyên `web.searchProvider: deepseek-official`.
> - **Không có `provider` trong request body là SAI.** Gateway route theo `provider`;
>   chỉ gửi `model` trả HTTP 400 `Unknown provider`. Xem `buildRequestBody()`.
> - **"Không cần `dsh.bundle`" là SAI.** Package khai `dsh.bundle.patch`, và
>   `dsh plugin add` reconcile profile qua đường đó.
>
> Đọc `README.md` trước khi làm bất cứ điều gì với repo này.

Tài liệu bàn giao cho session mới. Mục tiêu: viết một **DSH search provider plugin** độc lập,
sạch, upgrade-proof, gọi `POST /v1/search` của 9router thay vì `/v1/messages`.

---

## 1. Mục tiêu

DSH hiện chỉ có provider `@deepseek-ai/dsh-web-search-deepseek`, nói giao thức **Anthropic Messages**
(`/v1/messages` + server tool `web_search_20250305`) và chờ `web_search_tool_result` do server trả.
Trên 9router hiện tại, **không model nào** thực thi search phía server — tất cả chỉ trả `tool_use`
(client tự search). Vì vậy provider cũ không dùng được.

9router có endpoint search riêng:

```
POST {baseURL}/search   →  Brave-backed results, ~1s, trả JSON trực tiếp
```

Plugin mới bọc endpoint này thành một `WebSearchProvider` của DSH. Khi bật, mọi lệnh `web_search`
của agent sẽ đi đường này; không cần model, không cần native tool, không phụ thuộc bản DSH.

**Nguyên tắc:** KHÔNG sửa file nào trong `/root/.npm-global/...` hay module `dsh-web-search-deepseek`.
Chỉ thêm package mới + một row config.

---

## 2. Bối cảnh môi trường (đã xác minh)

| Thành phần | Giá trị |
|------------|---------|
| DSH version | `0.2.0-rc.2` |
| Bản cài | `/root/.npm-global/lib/node_modules/@deepseek-ai/dsh/` |
| Profile web | `/root/.dsh/profiles/web/` (`DSH_HOME=/root/.dsh`) |
| Bundle list | `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, `@diepxuan/dsh-zero-trust` |
| User patch layer | `/root/.dsh/profiles/web/cordis.patch.yml` |
| Service | `dsh-web` (systemd), `ExecStart=... dsh web --no-open --trusted-host dsh.diepxuan.io.vn` |
| 9router base | `http://9router.diepxuan.corp:3000/v1` |
| Credential ref | `NINEROUTER_API_KEY` (credentials store `/root/.dsh/.credentials.yaml`) |
| Repo mẫu | `@diepxuan/dsh-zero-trust` tại `/data/dsh-zero-trust` (tham khảo style, bundle wiring) |

**Quan trọng:** plugin mới phải là **package riêng** (ví dụ `/data/dsh-web-search-rest`),
cài vào profile web bằng `dsh plugin --profile web add <dir>` (pnpm `link:`), rồi mount bằng
một row `insert` trong `cordis.patch.yml`. Không cần `dsh.bundle` — chỉ cần Cordis plugin.

---

## 3. Hợp đồng API `/v1/search` (9router)

### Request

```http
POST http://9router.diepxuan.corp:3000/v1/search
Content-Type: application/json
Authorization: Bearer <NINEROUTER_API_KEY>
```

```json
{
  "model": "deepseek-v4-flash",
  "query": "What is the latest news about AI?",
  "search_type": "web",
  "max_results": 5
}
```

### Response (200) — rút gọn

```json
{
  "provider": "brave-search",
  "query": "...",
  "results": [
    {
      "title": "AI News | TechCrunch",
      "url": "https://techcrunch.com/category/artificial-intelligence/",
      "display_url": "techcrunch.com/...",
      "snippet": "...",
      "position": 1,
      "score": null,
      "published_at": "2026-11-17T23:17:37",
      "favicon_url": "https://...",
      "content": null,
      "metadata": { "author": null, "language": null, "source_type": null, "image_url": null },
      "citation": { "provider": "brave-search", "retrieved_at": "...", "rank": 1 },
      "provider_raw": null
    }
  ],
  "answer": null,
  "usage": { "queries_used": 1, "search_cost_usd": 0.005 },
  "metrics": { "response_time_ms": 1082, "upstream_latency_ms": 1082, "total_results_available": null },
  "errors": []
}
```

Ghi chú:

- `model` hiện không ảnh hưởng kết quả search (chỉ là nhãn route), nhưng vẫn gửi để tương thích.
- Chi phí: `usage.search_cost_usd` ≈ **0.005 USD/query** — nêu rõ trong log/report, không bịa "free".
- `published_at` là `YYYY-MM-DDTHH:mm:ss` không có timezone → truyền nguyên chuỗi vào `publishedAt`
  (hoặc chuẩn hoá sang ISO nếu muốn; DSH chỉ hiển thị).
- Một số field có thể `null` → bỏ qua, không đẩy `undefined` vào source.

---

## 4. Interface DSH cần implement

Từ `@deepseek-ai/dsh-web/lib/types/types.d.ts`:

```ts
export interface WebSearchProvider {
  readonly id: string;                     // id ổn định, duy nhất trong capability search
  available(): boolean;                    // rẻ, KHÔNG gọi mạng
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>;
}

export interface WebSearchRequest {
  readonly query: string;
  readonly maxResults?: number;            // seam tự truncate; provider có thể dùng để tối ưu
}

export interface WebSearchResult {
  readonly content?: string;               // answer/summary nếu có
  readonly sources: readonly WebSearchSource[];
  readonly truncated: boolean;             // provider luôn trả false; seam tự cắt
}

export interface WebSearchSource {
  readonly url: string;
  readonly title?: string;
  readonly snippet?: string;
  readonly publishedAt?: string;
}
```

Đăng ký trong `apply(ctx, config)`:

```js
ctx.web.registerSearchProvider({
  id: "9router-search",
  available() { ... },
  async search(request, signal) { ... }
});
```

Chọn provider: config `web.searchProvider` (row `web` trong `dsh-base`) hoặc env
`DSH_WEB_SEARCH_PROVIDER`. Nếu không set mà có **2 provider usable** → lỗi
`WEB_PROVIDER_AMBIGUOUS`; vì `deepseek-official` vẫn đăng ký và available, **bắt buộc**
set `web.searchProvider: 9router-search`.

---

## 5. Thiết kế plugin

- **Tên:** `@diepxuan/dsh-web-search-rest` (hoặc `dsh-web-search-9router`), version `0.1.0`, private, ESM, 0 dependency.
- **File:** `lib/index.js` (toàn bộ logic), `lib/patch.js` không cần.
- **inject:** `["web"]` để đảm bảo service web có trước khi apply.
- **Config (schemastery `z.object`):**

| field | default | ý nghĩa |
|-------|---------|---------|
| `baseURL` | `http://9router.diepxuan.corp:3000/v1` | gốc API; `search()` gọi `${baseURL}${searchPath}` |
| `searchPath` | `/search` | đổi được nếu gateway đổi route |
| `apiKeyEnv` | `NINEROUTER_API_KEY` | credential ref (ưu tiên) |
| `apiKey` | — | literal key (chỉ dùng test; cảnh báo không commit) |
| `model` | `deepseek-v4-flash` | nhãn route gửi kèm |
| `searchType` | `web` | tham số `search_type` |
| `maxResults` | `5` | trần kết quả mặc định (request.maxResults ưu tiên hơn) |
| `timeoutMs` | `30000` | AbortSignal.timeout + ghép signal caller |

- **available():** `URL.canParse(baseURL)` && `maxResults` là số nguyên dương && có key
  (literal hoặc resolve được credential ref — nhưng resolve là async; nếu credentials service
  tồn tại thì coi như khả dụng, lỗi key thật sẽ ra ở `search()`).

- **Credential resolution** (bắt chước provider deepseek):
  ```js
  const credentials = ctx.get("credentials");
  if (credentials) return (await credentials.resolve(credentialRef(config.apiKeyEnv)))?.value;
  const ambient = launchEnvironmentOf(ctx).get(config.apiKeyEnv);
  return ambient?.value;
  ```
  Dùng `credentialRef` từ `@deepseek-ai/dsh-credentials`, `launchEnvironmentOf` từ
  `@deepseek-ai/dsh-launch-environment` (cả hai là peer của DSH, có sẵn trong node_modules của bản cài).

- **search():**
  1. snapshot config (đọc `.get()` một lần cho mỗi lần search).
  2. resolve key; thiếu → `new WebError("...", "WEB_PROVIDER_CREDENTIAL_MISSING")`.
  3. `fetch(baseURL + searchPath, { method:"POST", headers:{ authorization: Bearer, "content-type": application/json, "user-agent": "dsh-web-search-rest/0.1.0" }, body: JSON.stringify({model, query, search_type, max_results}), signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]) })`.
  4. `!res.ok` → `WebError` kèm `code: "WEB_PROVIDER_ERROR"`, message nêu endpoint + status + đoạn body (KHÔNG kèm key).
  5. parse JSON; `results` không phải array hoặc rỗng → `WebError("...", "WEB_PROVIDER_ERROR")`.
  6. map, dedupe theo `url`, cắt theo `maxResults` nếu cần; `truncated: false`.
  7. `content: typeof answer === "string" && answer.length > 0 ? answer : undefined`.
  8. Log nhẹ (không log key): chỉ log khi lỗi, hoặc `ctx.logger?.debug` với model + số kết quả.

- **Lỗi:** dùng `WebError` từ `@deepseek-ai/dsh-web`:
  `WEB_PROVIDER_ERROR`, `WEB_PROVIDER_CREDENTIAL_MISSING`. Không nuốt lỗi.

---

## 6. Reference implementation (`lib/index.js`)

```js
import z from "@deepseek-ai/schemastery";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";
import { WebError } from "@deepseek-ai/dsh-web";

export const name = "web-search-rest";
export const inject = ["web"];

const PROVIDER_ID = "9router-search";
const DEFAULT_BASE_URL = "http://9router.diepxuan.corp:3000/v1";

export const Config = z.object({
	baseURL: z.string().default(DEFAULT_BASE_URL).volatile(),
	searchPath: z.string().default("/search").volatile(),
	apiKeyEnv: z.string().role("credential-ref").default("NINEROUTER_API_KEY").volatile(),
	apiKey: z.string().role("secret").volatile(),
	model: z.string().default("deepseek-v4-flash").volatile(),
	searchType: z.string().default("web").volatile(),
	maxResults: z.number().step(1).min(1).default(5).volatile(),
	timeoutMs: z.number().step(1).min(1).default(30000).volatile()
});

function resolveKey(ctx, config) {
	if (typeof config.apiKey === "string" && config.apiKey.length > 0) return Promise.resolve(config.apiKey);
	const credentials = ctx.get("credentials");
	if (credentials !== void 0) return credentials.resolve(credentialRef(config.apiKeyEnv)).then((r) => r?.value);
	const ambient = launchEnvironmentOf(ctx).get(config.apiKeyEnv)?.value;
	return Promise.resolve(ambient);
}

function mapResult(json, maxResults) {
	const rows = Array.isArray(json?.results) ? json.results : [];
	if (rows.length === 0) throw new WebError("search endpoint returned no results[]", "WEB_PROVIDER_ERROR");
	const seen = new Set();
	const sources = [];
	for (const row of rows) {
		const url = typeof row?.url === "string" ? row.url : void 0;
		if (url === void 0 || seen.has(url)) continue;
		seen.add(url);
		const source = { url };
		if (typeof row.title === "string" && row.title.length > 0) source.title = row.title;
		if (typeof row.snippet === "string" && row.snippet.length > 0) source.snippet = row.snippet;
		if (typeof row.published_at === "string" && row.published_at.length > 0) source.publishedAt = row.published_at;
		sources.push(source);
		if (sources.length >= maxResults) break;
	}
	if (sources.length === 0) throw new WebError("search endpoint returned no usable sources", "WEB_PROVIDER_ERROR");
	return {
		...(typeof json.answer === "string" && json.answer.length > 0 ? { content: json.answer } : {}),
		sources,
		truncated: false
	};
}

export function apply(ctx, config) {
	const snapshot = () => ({
		baseURL: config.baseURL.get(),
		searchPath: config.searchPath.get(),
		apiKeyEnv: config.apiKeyEnv.get(),
		apiKey: config.apiKey.get(),
		model: config.model.get(),
		searchType: config.searchType.get(),
		maxResults: config.maxResults.get(),
		timeoutMs: config.timeoutMs.get()
	});
	ctx.web.registerSearchProvider({
		id: PROVIDER_ID,
		available() {
			const c = snapshot();
			return URL.canParse(c.baseURL) && Number.isInteger(c.maxResults) && c.maxResults >= 1;
		},
		async search(request, signal) {
			const c = snapshot();
			const endpoint = `${c.baseURL.replace(/\/+$/, "")}${c.searchPath}`;
			const apiKey = await resolveKey(ctx, c);
			if (apiKey === void 0 || apiKey.length === 0)
				throw new WebError(`web-search-rest has no API key for "${c.apiKeyEnv}"`, "WEB_PROVIDER_CREDENTIAL_MISSING");
			const limit = request.maxResults ?? c.maxResults;
			const timeout = AbortSignal.timeout(c.timeoutMs);
			let response;
			try {
				response = await fetch(endpoint, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${apiKey}`,
						"user-agent": "dsh-web-search-rest/0.1.0"
					},
					body: JSON.stringify({
						model: c.model,
						query: request.query,
						search_type: c.searchType,
						max_results: limit
					}),
					signal: signal === void 0 ? timeout : AbortSignal.any([signal, timeout])
				});
			} catch (error) {
				if (error?.name === "AbortError") throw error;
				throw new WebError(`search request to ${endpoint} failed: ${String(error)}`, "WEB_PROVIDER_ERROR", { cause: error });
			}
			if (!response.ok) {
				const body = await response.text().catch(() => "");
				throw new WebError(`search endpoint ${endpoint} returned HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`, "WEB_PROVIDER_ERROR");
			}
			return mapResult(await response.json(), limit);
		}
	});
}
```

`package.json`:

```json
{
  "name": "@diepxuan/dsh-web-search-rest",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "lib/index.js",
  "exports": { ".": "./lib/index.js" },
  "peerDependencies": {
    "@deepseek-ai/cordis": "~4.0.4",
    "@deepseek-ai/schemastery": "~3.18.4",
    "@deepseek-ai/dsh-credentials": "0.2.0-rc.2",
    "@deepseek-ai/dsh-launch-environment": "0.2.0-rc.2",
    "@deepseek-ai/dsh-web": "0.2.0-rc.2"
  },
  "license": "MIT"
}
```

> `peerDependencies` chỉ để khai báo; loader resolve từ node_modules của bản cài DSH nên không cần install.

---

## 7. Wiring vào profile web

**7.1. Thêm dependency (link):**

```sh
dsh plugin --profile web add /data/dsh-web-search-rest
```

**7.2. Profile patch** `/root/.dsh/profiles/web/cordis.patch.yml` — thêm 2 mục:

```yaml
# 1) chọn provider mới cho search
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: 9router-search

# 2) mount plugin (insert row mới)
- insert:
    - id: web-search-rest
      name: '@diepxuan/dsh-web-search-rest'
      config:
        baseURL: http://9router.diepxuan.corp:3000/v1
        apiKeyEnv: NINEROUTER_API_KEY
        model: deepseek-v4-flash
        maxResults: 5
```

Giữ nguyên row `web-search-deepseek` (không xoá, không sửa) — chỉ đổi `web.searchProvider`.

**7.3. Restart** (cần duyệt):

```sh
systemctl restart dsh-web
journalctl -u dsh-web -n 30 --no-pager
```

---

## 8. Kiểm thử & Definition of Done

1. `node --check lib/index.js` pass.
2. **Unit (không cần DSH):** gọi thử `mapResult()` với JSON mẫu ở mục 3 → 5 sources, có
   `title/snippet/publishedAt`, dedupe URL trùng.
3. **Curl độc lập:**
   ```sh
   curl -s -X POST http://9router.diepxuan.corp:3000/v1/search \
     -H "Content-Type: application/json" -H "Authorization: Bearer $KEY" \
     -d '{"model":"deepseek-v4-flash","query":"DeepSeek Harness","search_type":"web","max_results":3}'
   ```
   Kỳ vọng: `results` có ≥1 phần tử, `errors: []`.
4. **Tích hợp DSH:** sau restart, gọi tool `web_search` từ một session (hoặc hỏi agent
   "search DeepSeek Harness") → phải trả về sources, không còn lỗi
   `no web_search_tool_result blocks`.
5. **Không ambiguous:** nếu log báo `multiple usable web providers`, kiểm tra lại
   `web.searchProvider` đã đặt đúng `9router-search`.
6. **Không đụng file DSH:** `git -C /root/.npm-global/... status` không áp dụng; thay vào đó
   xác nhận checksum `dsh-web-search-deepseek/lib/index.js` không đổi.
7. Đo chi phí: log `usage.search_cost_usd` nếu cần; không tuyên bố "miễn phí".

---

## 9. Guard rails

- Không sửa `/root/.npm-global/**` và không patch `dsh-web-search-deepseek`.
- Không log API key; không đưa key vào message lỗi.
- Không tự restart `dsh-web` — xin Sếp duyệt.
- `available()` không được gọi mạng.
- `truncated` luôn `false` ở provider (seam cắt sau).
- Một provider id ổn định: `9router-search`; đổi id phải sửa cả `web.searchProvider`.
- Nếu sau này 9router hỗ trợ native `/v1/messages` search, có thể quay lại provider cũ bằng
  cách đổi `web.searchProvider: deepseek-official`.

---

## 10. Biến thể cần cân nhắc (không bắt buộc)

- **Fetch provider** gọi `/v1/search` không liên quan — không cần.
- **Cache:** cache theo `query+maxResults` TTL ngắn (30-60s) để giảm chi phí nếu agent lặp query.
- **Retry:** 1 lần retry cho 5xx/timeout, không retry 4xx.
- **`display_url`:** DSH tự render `title ?? hostname`; không cần field riêng.
