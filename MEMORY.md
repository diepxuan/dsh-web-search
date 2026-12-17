# @diepxuan/dsh-web-search-rest — Long-term Memory

> Chuẩn hoá 2026-12-17: runtime hiện tại DSH; workspace `/data/dsh-web-search/`; Git: task/heartbeat tự tạo PR, chỉ commit + push lên PR mới hoặc PR đang mở liên quan, không push `main`, không tự merge/close. Ghi chú lịch sử giữ nguyên bối cảnh.

Memory dài hạn cho Bột trên dự án `@diepxuan/dsh-web-search-rest`. Ghi lại mọi thay đổi cơ chế, sự cố, bài học. Đọc trước mọi task lớn để không lặp lại lỗi cũ.

Cập nhật lần cuối: 2026-12-05.

---

## 0. Quy tắc cố định

- **Đo trước khi đặt số.** `minIntervalMs: 1500` đến từ đo thật (1500ms → 10/10 sạch; 1200ms → 5/6 fail). Không đổi số mà không đo lại.
- **Không retry 429.** `retry-after: 300` vượt budget 60s của `dsh-tool-web`.
- **Retry phải lọt `retryBudgetMs` (55s), không chỉ lọt timeout từng lần.** Công thức là `elapsed + backoff + timeoutMs > retryBudgetMs` — phụ thuộc **khi nào** attempt fail, không phụ thuộc loại lỗi. Hệ quả chính xác: timeout xảy ra sớm (mạng chập ngay) **vẫn retry** (~30s projected); timeout đã tiêu hết 30s **không** retry (~60s projected).
- **`cleanSnippet` chỉ strip thẻ đúng hình dạng, và decode TRƯỚC khi strip.** Strip mọi `<...>` sẽ ăn mất `5 < 10 and 20 > 3`; decode sau strip sẽ dựng lại `&lt;script&gt;` thành markup sống.
- **Disposer phải khôi phục layer `web.search` cũ, không `delete`.** `delete` làm mất wrapper của plugin khác chạy chung profile (vd `dsh-zero-trust`).
- **Verify bằng `npm test`**, không phải `node test/*.mjs` trần — thiếu `--import ./test/resolve.mjs` sẽ `ERR_MODULE_NOT_FOUND` vì repo không có `node_modules`.
- **`web.searchProvider` phải là `deepseek-official`.** Đặt `9router-search` vào đó sẽ làm `installFallback()` bỏ wrap → mất fallback.
- **Peer `dsh-*` dùng `>=0.2.0-rc.2`.** Exact range làm plugin bị huỷ cài khi DSH lên bản mới.
- **Luôn dùng `/root/.npm-global/bin/dsh`** cho thao tác profile (bản service 0.2.0-rc.2).
- **Loader patch thay nguyên khối `config`** — override một field phải restate toàn bộ.
- KHÔNG tự restart `dsh-web`, KHÔNG tự `plugin add/remove` — cần Sếp duyệt.
- KHÔNG log key, không đưa key vào message lỗi.

---

## 1. Nhật ký thay đổi

### 2026-12-10 — Bỏ `upstreamProvider`, phát hiện gateway xoay backend

- Sếp yêu cầu bỏ `upstreamProvider` khỏi bundle patch. Đã bỏ, kèm `minIntervalMs: 0`
  vì backend hiện tại không chặn (burst 4 request → 4/4 HTTP 200).
- **Phát hiện quan trọng**: bỏ `provider` KHÔNG làm gateway chọn một backend cố định.
  Đo 6 request liên tiếp cùng payload: `searxng` → `brave-search` → `tavily` →
  lặp lại. Đây là **round-robin**, không phải default.
- Hệ quả: chi phí mỗi query không dự đoán được (0 / 0.005 / 0.008 USD, trung bình
  ~0.0043), chất lượng dao động theo backend.
- Em đã viết comment sai trong patch ("that resolves to searxng") rồi tự phát hiện
  và sửa. Bài học: đừng viết comment trước khi đo đủ mẫu — 1 lần đo không đủ kết luận
  khi gateway có thể xoay.
- Đã sửa: `cordis.patch.yml` (comment + config), `README.md`, `AGENTS.md`, `MEMORY.md`.


### 2026-12-05 — Fix review PR #1 (4 lỗi thật + 6 regression test)

Review PR #1 tìm ra 4 lỗi, đã sửa hết trên chính branch `feat/web-search-rest-fallback`:

1. **`cleanSnippet` ăn mất nội dung thật.** Regex `/<[^>]*>/` coi mọi cặp ngoặc nhọn là thẻ → `"5 < 10 and 20 > 3"` thành `"5 3"`. Thêm nữa decode entity **sau** khi strip nên `&lt;script&gt;` dựng lại thành markup sống. Sửa: decode trước, rồi chỉ strip thẻ đúng hình dạng `/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/giu`.
2. **Disposer xoá layer của plugin khác.** `delete web.search` làm mất wrapper mà plugin trước đã cài, và xoá luôn wrapper plugin sau bọc lên trên. Sửa: chụp descriptor trước khi wrap, khôi phục khi unload; nếu layer hiện tại không phải của mình thì không đụng, và giữ marker để reload không chồng lớp.
3. **Timeout bị retry, vượt budget.** `TimeoutError` trả `retriable: true`; 30s + 5s + 30s = 65s > budget 60s của tool. Thêm `retryBudgetMs` (default 55s): retry chỉ chạy nếu `elapsed + backoff + timeoutMs` lọt budget. Hệ quả **chính xác**: timeout tiêu hết 30s thì không retry (60.5s projected), nhưng timeout xảy ra sớm thì vẫn retry (30.15s projected). Đừng mô tả là "timeout không retry" — sai.
4. **`apiKeyEnv` sai grammar ném `TypeError` trần.** Sửa thành `WebError WEB_PROVIDER_CREDENTIAL_MISSING` để caller route được như mọi lỗi credential khác.

Kèm theo: 6 test mới (23 unit + 22 integration), `npm test` + `engines`, đồng bộ lệnh verify trong AGENTS/CLAUDE/TOOLS, sửa README, đánh dấu BRIEF là tài liệu lịch sử.

Bằng chứng test mới thật sự bắt lỗi: chạy bộ test mới trên code cũ (`git archive HEAD` → `/tmp/oldsrc`) → fail đúng 6 ca; trên code mới → pass hết.

### 2026-12-05 — Config tường minh + revert default search

- Sửa `/root/.dsh/profiles/web/cordis.patch.yml`:
  - Bỏ override `baseURL: http://9router...` của `web-search-deepseek` → về default `https://api.deepseek.com/anthropic/v1`. Đây là thay đổi có chủ đích: nếu Sếp có key DeepSeek chính thức thì primary chạy server-side search thật và plugin không bao giờ được gọi.
  - Thêm block config đầy đủ 14 field cho `web-search-rest` (ghi rõ lý do từng nhóm).
- Restart 13:12:21, PID 2592205, `NRestarts=0`, journal sạch.
- Kiểm chứng: `--dump-config` cho thấy `web-search-deepseek` chỉ còn `apiKeyEnv`; plugin row có đủ 14 field; `web_search` 2 query song song trả 8 nguồn merge đúng.

### 2026-12-05 — Load plugin vào profile thật

- `dsh plugin --profile web add /data/dsh-web-search` → `dsh.profile.bundles` có `@diepxuan/dsh-web-search-rest`.
- Restart 09:54:25, PID 2579406.
- Kiểm chứng: `web_search` trả 8 nguồn khớp **chính xác 8/8** với gateway; snippet đã bóc `<strong>` — dấu vết riêng của `cleanSnippet()`.

### 2026-12-05 — Viết plugin từ đầu

- Repo là bản copy `dsh-zero-trust` (chưa có commit). Viết mới `lib/index.js`, xoá `lib/patch.js`.
- Ba cơ chế: provider `/search`, fallback wrap `ctx.web.search`, request queue 1500ms.
- Test: 19 unit + 14 integration, tất cả pass.

---

## 2. Bài học rút ra

### 9router KHÔNG chạy search phía server

Đây là phát hiện quan trọng nhất. Gửi `/v1/messages` + `web_search_20250305` tới 9router:

```
blocks = thinking + tool_use   (stop_reason: "tool_use")
web_search_tool_result: KHÔNG
```

Test 5 model deepseek + cả `cmc/claude-haiku-5-5` (model duy nhất `search: true`): **không model nào** trả `server_tool_use` hay `web_search_tool_result`. 167/167 model đều `search: false` (trừ vài cờ catalog không có tác dụng qua gateway).

Nguyên nhân: `web_search` của Command Code là **server-proxied** (docs BYOK: "the server-proxied web_search/web_fetch tools" ngừng hoạt động khi dùng key riêng). Nó không phải tính năng của model, không proxy qua API OpenAI/Anthropic.

→ Chỉ `api.deepseek.com/anthropic` **gốc** mới chạy search server-side (docs xác nhận `web_search_tool_result` Supported, "the client does not need to execute the tool").

### `model` vs `provider` — em từng kết luận sai

Lần đầu em nói "brief sai, gateway route bằng `provider`, `model` chỉ là nhãn". Sếp đưa curl `model: "websearch"` → 200 OK.

Sự thật: `model: "websearch"` là **alias hợp lệ**; `model: "deepseek-v4-flash"` (tên model chat) mới trả 400. Cả hai cách đều cho cùng tập kết quả. `provider` tường minh hơn nên vẫn là default, nhưng không phải "model vô dụng".

### Rate limit là burst limit, không phải quota

- 4 request song song → 1×200 + 3×429 (`retry-after: 300`).
- Start-to-start 1000ms → 1/8 pass. 1200ms → 1/6. **1500ms → 10/10**.
- Đo sai ban đầu: `sleep 1` sau `curl` thực tế cách nhau ~2s, che mất ngưỡng thật. Phải đo **start-to-start**.

### Lỗi tự gây: patch row `web` vô hiệu hoá fallback

`cordis.patch.yml` đầu tiên đặt `web.searchProvider: 9router-search` → plugin thành primary → `installFallback()` guard thấy trùng id nên bỏ wrap. Fallback **không tồn tại** dù Sếp yêu cầu. Test cũ không bắt được vì dựng `WebRuntime` trực tiếp, không kiểm tra file YAML thật.

### Hai bản DSH trên máy

`/root/.npm-global/...` = 0.2.0-rc.2 (service chạy). `/root/.nvm/...` = 0.2.2-rc.1 (`dsh` trên PATH). Phát hiện khi test peer range thấy runtime báo version lệch.

---

## 3. Backlog

- **Rotate `NINEROUTER_API_KEY`** — key đã xuất hiện nhiều lần trong log session (dùng để đo rate limit). Trùng giá trị với `DEEPSEEK_API_KEY`.
- **Cache TTL ngắn** (30-60s) theo `query + maxResults` nếu agent lặp query — tiết kiệm 0.005 USD/lần.
- **`upstreamProvider: tavily`** chưa ổn định: test thấy 200, 432, 200, 200, 432, 200 với spacing 1.5s. Nghi gateway xoay nhiều key, một số hết quota. Brave là default đúng.
- **Chi phí**: 1 lệnh `web_search` 4 query = 0.02 USD. Chỗ chỉnh nếu cần là `tool-web.searchMaxResults`/`searchMaxQueries` trong profile, không phải config plugin.
