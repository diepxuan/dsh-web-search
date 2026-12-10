# @diepxuan/dsh-web-search-rest

Search provider cho DeepSeek Harness gọi thẳng `POST /v1/search` của 9router, và
tự động làm **fallback** cho provider search mặc định khi provider đó lỗi.

Mục tiêu: agent `web_search` luôn có kết quả. Khi `deepseek-official` không trả
`web_search_tool_result` (tình trạng thật của 9router hiện nay), request tự rơi
sang 9router `/v1/search` ngay trong cùng lần gọi — model không thấy lỗi, không
cần quyết định gì.

## Vì sao cần plugin này

Provider mặc định `@deepseek-ai/dsh-web-search-deepseek` nói giao thức Anthropic
Messages với server tool `web_search_20250305`, và chờ server trả
`web_search_tool_result`. Trên 9router hiện tại **không model nào** thực thi
search phía server — mọi request trả `tool_use` hoặc 404, nên provider đó luôn
throw:

```
DeepSeek returned no web_search_tool_result blocks
```

9router có endpoint search riêng, trả JSON trực tiếp, không cần model:

```
POST {baseURL}/search
```

## Kiến trúc

| Thành phần | Vai trò |
|---|---|
| `lib/index.js` | `RestSearchProvider` (gọi gateway) + `installFallback()` (bọc `ctx.web.search`) |
| `cordis.patch.yml` | Insert row mount plugin — **không** chọn provider cho row `web` |
| `package.json` | `dsh.bundle.patch` → loader tự áp patch khi boot |

### Hai nhiệm vụ độc lập

**1. Provider.** Đăng ký `9router-search` với `ctx.web.registerSearchProvider`.
Khi được chọn làm primary (`web.searchProvider: 9router-search`), mọi search đi
đường này.

**2. Fallback.** DSH chỉ chọn **một** provider và để lỗi propagate — không có cơ
chế dự phòng. `installFallback()` bọc `ctx.web.search` **trên service instance**
(không sửa file DSH): gọi provider mặc định trước, nếu throw thì gọi
`RestSearchProvider` ngay, trả kết quả như thể chưa có lỗi.

Fallback chỉ cài khi `web.searchProvider` **không phải** plugin này — nếu không sẽ
tự gọi mình hai lần. Có marker `Symbol.for(...)` chống bọc kép.

### Ba quyết định thiết kế có chủ ý

- **Không fallback khi bị cancel.** Caller đã đi rồi, query thứ hai là tiền vứt đi.
- **Circuit breaker.** Sau `breakerThreshold` lần provider mặc định fail liên tiếp,
  breaker mở `breakerCooldownMs` và search đi thẳng vào fallback — không trả giá
  một round-trip vô ích cho mỗi lần search.
- **Serialize request.** Brave Free qua 9router chỉ chịu ~1 request/1.5s; hai
  request đồng thời là đủ để ăn `429` kèm `retry-after: 300`. `dsh-tool-web` chạy
  tới 4 query song song, nên hàng đợi là bắt buộc, không phải tối ưu.

## Hợp đồng gateway (đã kiểm chứng trực tiếp)

Request — **`provider` là bắt buộc**, `model` chỉ là nhãn tương thích:

```json
{
  "provider": "<tuỳ chọn>",
  "model": "deepseek-v4-flash",
  "query": "...",
  "search_type": "web",
  "max_results": 5
}
```

Đây là điểm brief ban đầu ghi sai: gửi `model: "deepseek-v4-flash"` mà không có
`provider` trả `400 {"error":{"message":"Unknown provider: deepseek-v4-flash"}}`.

Response: `results[]` với `title`/`url`/`snippet`/`published_at`; `snippet` còn
HTML entity và thẻ nên plugin làm sạch trước khi đưa cho model. `usage.search_cost_usd`
= **0.005 USD/query** (brave-search), **0.008** (tavily), hoặc **0** (searxng) — không
phải lúc nào cũng miễn phí.

### Bỏ trống `upstreamProvider` = gateway xoay backend

Đo thực tế, 6 request liên tiếp cùng payload:

| | | |
|---|---|---|
| req1 searxng (0) | req2 brave-search (0.005) | req3 tavily (0.008) |
| req4 searxng (0) | req5 brave-search (0.005) | req6 tavily (0.008) |

Đây là **round-robin**, không phải một mặc định cố định. Hệ quả: chi phí mỗi query
không dự đoán được (trung bình ~0.0043 trên ba backend này), và chất lượng kết quả
dao động giữa các lần gọi. Bù lại không thấy 429 — burst 4 request trả 4/4 HTTP 200.

Mã lỗi gateway và cách xử lý:

| HTTP | Ý nghĩa | Retry? |
|---|---|---|
| 401/403 | Key sai/thiếu | Không → `WEB_PROVIDER_CREDENTIAL_MISSING` |
| 429 | Rate limit, `retry-after: 300` | **Không** (vượt budget 60s của tool) → `WEB_PROVIDER_RATE_LIMITED` |
| 432 | Provider hết quota (xoay key) | Có, 1 lần |
| 5xx | Lỗi tạm | Có, 1 lần |

## Cấu hình

| Field | Default | Ý nghĩa |
|---|---|---|
| `baseURL` | `http://9router.diepxuan.corp:3000/v1` | gốc API |
| `searchPath` | `/search` | route suffix |
| `apiKeyEnv` | `NINEROUTER_API_KEY` | credential ref |
| `apiKey` | — | literal key, chỉ dùng test |
| `upstreamProvider` | *(bỏ trống)* | để gateway tự xoay backend (`searxng`/`brave-search`/`tavily`). Đặt tường minh để cố định một backend |
| `model` | `deepseek-v4-flash` | nhãn tương thích; gateway route bằng `provider`. Không đặt tên model chat ở đây nếu bỏ `provider` — sẽ 400 |
| `searchType` | `web` | `search_type` |
| `maxResults` | `5` | chỉ dùng khi caller không set `request.maxResults` |
| `timeoutMs` | `30000` | timeout mỗi request |
| `minIntervalMs` | `1500` trong code, `0` trong bundle patch | giãn cách start-to-start. Đo được 1500ms là ngưỡng của brave-search; backend xoay hiện tại không chặn nên patch đặt 0 |
| `maxRetries` | `1` | 0 = tắt |
| `maxRetryWaitMs` | `5000` | trần backoff |
| `retryBudgetMs` | `55000` | tổng thời gian tối đa cho attempt + backoff; retry không lọt vào budget thì không thử |
| `fallbackEnabled` | `true` | tắt để plugin chỉ là provider thường |
| `breakerThreshold` | `3` | số fail liên tiếp mở breaker; 0 = tắt |
| `breakerCooldownMs` | `60000` | thời gian breaker mở |

**`request.maxResults` thắng tuyệt đối.** Tool xin 8 thì gọi `max_results: 8`.
Vì `dsh-tool-web` luôn set giá trị này, `maxResults` trong config gần như không
bao giờ được dùng — muốn chặn chi phí thật thì sửa `tool-web.searchMaxResults`.

Muốn về hành vi passthrough thuần: `minIntervalMs: 0`, `maxRetries: 0`.

## Cài đặt

```sh
/root/.npm-global/bin/dsh plugin --profile web add /data/dsh-web-search
systemctl restart dsh-web   # cần Sếp duyệt: kết thúc session agent đang chạy
```

Dùng đúng `/root/.npm-global/bin/dsh` — đó là bản service chạy (0.2.0-rc.2), khác
với `dsh` trên PATH (0.2.2-rc.1).

`dsh.bundle` khiến `dsh plugin add` tự thêm vào `dsh.profile.bundles`, và patch
của bundle chỉ **insert row `web-search-rest`**. Nó KHÔNG đụng row `web`.

Lý do rất quan trọng: `web.searchProvider` phải giữ `deepseek-official` để plugin
làm **fallback**. Đặt `9router-search` vào đó sẽ biến plugin thành primary, khiến
`installFallback()` bỏ qua wrap và **vô hiệu hoá fallback**.

Config thật của plugin nằm ở profile patch (`/root/.dsh/profiles/web/cordis.patch.yml`),
nơi khai đủ 14 field. Lưu ý loader **thay nguyên khối `config`**, nên patch profile
phải restate toàn bộ field, không chỉ field muốn đổi.

### Trạng thái profile tham chiếu

`web-search-deepseek` (primary) đã bị bỏ override `baseURL` → chạy default
`https://api.deepseek.com/anthropic/v1`. Nếu có key DeepSeek chính thức, primary
chạy server-side search thật và plugin **không bao giờ được gọi**. Nếu key vẫn là
key 9router, primary fail nhanh rồi plugin tiếp quản.

## Kiểm thử

```sh
npm test                                             # check + unit + fallback
npm run test:e2e                                     # gọi gateway SỐNG
```

Chạy tay từng bước:

```sh
node --check lib/index.js
node --import ./test/resolve.mjs test/unit.mjs       # 23 test: pure helpers
node --import ./test/resolve.mjs test/fallback.mjs   # 22 test: WebRuntime thật
node --import ./test/resolve.mjs test/e2e-real.mjs   # gọi gateway SỐNG
```

Repo **không có `node_modules`** và không cần symlink. Lúc chạy thật, DSH
profile resolver tự cấp các package `@deepseek-ai/*` cho plugin từ installation
scope — plugin `import` được mà không cần `node_modules` local.

Chạy trực tiếp `node test/unit.mjs` thì không có resolver đó, nên
`test/resolve.mjs` đăng ký một module hook trỏ cùng bare specifier về đúng các
package mà bản service đang dùng. **Phải dùng `--import`**: hook phải được đăng
ký trước khi import graph được link. Nếu chỉ `import "./resolve.mjs"` ở đầu
file test thì static import trong `lib/index.js` đã resolve xong và fail với
`ERR_MODULE_NOT_FOUND`.

`test/fallback.mjs` phủ: fallback chạy ngay khi primary throw, primary không bị
gọi hai lần, cancellation không fallback, breaker mở đúng, `max_results` từ
request, 432 retry, 429 không retry, 401 không lộ key, queue giãn cách và không
treo sau lỗi, disposer trả lại đúng layer `web.search` cho plugin khác, và
timeout không retry khi vượt `retryBudgetMs`.

`test/e2e-real.mjs` dựng `WebRuntime` thật với primary luôn throw, rồi gọi
`ctx.web.search()` — đúng đường model đi — và nhận về 3 nguồn sống từ gateway.

## Ba điểm dễ hiểu sai

Ba điều dưới đây từng được mô tả sai trong chính commit message của repo này. Ghi
lại đúng sự thật để session sau không "sửa" code theo mô tả cũ.

**1. `cleanSnippet` KHÔNG idempotent — và không nên cố làm cho nó idempotent.**
`&amp;lt;` là dạng escape của text `&lt;`, nên một lần gọi phải trả `&lt;`;
gọi lần hai decode tiếp thành `<`. Muốn idempotent thật thì phải re-escape `&`
vừa tạo — tức trả cho model `&amp;lt;` làm plain text, ngược mục đích. Hợp đồng
đúng: **clean một giá trị raw từ gateway đúng một lần**. `mapResult` làm vậy
(mỗi field clean từ raw, không clean output của chính nó), nên model thấy `&lt;`.

**2. Retry timeout phụ thuộc thời điểm, không phụ thuộc loại lỗi.**
Điều kiện là `elapsed + backoff + timeoutMs > retryBudgetMs`:

| Trường hợp | projected | Retry? |
|---|---|---|
| timeout ngay (mạng chập sớm) | 30 150ms | **có** |
| timeout tiêu hết 30s | 60 500ms | không |
| timeout 30s + retry-after 5s | 70 000ms | không |

**3. Teardown restore descriptor, không delete.** Khi unload: nếu `search` hiện
là wrapper của chính plugin này thì restore đúng descriptor đã capture (hoặc
delete nếu trước đó là prototype member). Nếu một plugin khác đã wrap đè lên thì
**không làm gì** — không clobber layer còn sống, và giữ marker để reload không
stack layer thứ hai. Logic nằm ở `restoreWrappedSearch`, export riêng để test
được (`ctx.effect` chỉ chạy khi fiber unload).

## Peer dependencies

```json
"@deepseek-ai/dsh-web": ">=0.2.0-rc.2"
```

Không dùng exact hay `^0.2.0-rc.2`: DSH có version gate cho peer `dsh-*`, exact
range làm plugin bị **huỷ cài đặt** ngay khi DSH lên bản mới, còn `^` chặn ở
0.3.0. `>=` chỉ chặn cận dưới 0.2.0-rc.2 (bản chưa có `ctx.web`).

Peer **không thể bỏ**: `routeLinked` trong dsh-app-boot chỉ route import của
package linked về bản trong installation khi package **khai peer** — không khai
thì `import ... from "@deepseek-ai/dsh-web"` fail với `failed to import`.

## Giới hạn đã biết

- `ctx.web.search` bị bọc trên instance, không phải trên prototype. Nếu DSH đổi
  cấu trúc `WebRuntime` (vd. `search` thành getter riêng), `apply()` sẽ cảnh báo
  và bỏ qua wrap chứ không crash.
- Chỉ bọc capability **search**. `web_fetch` không bị ảnh hưởng.
- Fallback không che giấu vấn đề: mỗi lần chuyển hướng đều log `warn`.
- **Queue là serialize hoàn toàn**, không phải chỉ giãn start-to-start: một request
  chậm làm request sau chờ thêm đúng thời gian của nó. `dsh-tool-web` chạy 4 query
  song song nên một tool call có thể mất vài giây (đo được ~4.5s với 4 query).
- **Disposer trả lại đúng layer `web.search` cũ.** Nếu plugin khác bọc trước, nó
  được khôi phục; nếu plugin khác bọc sau, wrapper của họ được giữ nguyên và
  marker `WRAPPED` cũng được giữ để reload không chồng thêm một lớp fallback.
- **Retry có budget tổng** (`retryBudgetMs`, default 55s). Một retry chỉ được thử
  nếu `elapsed + backoff + timeoutMs` còn lọt budget; với `timeoutMs: 30000`, một
  timeout đã gần hết budget nên **timeout thực tế không retry** — đó là chủ ý,
  tránh vượt budget 60s của `dsh-tool-web`.
