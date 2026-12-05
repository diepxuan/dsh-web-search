# @diepxuan/dsh-web-search-rest — Long-term Memory

Memory dài hạn cho Bột trên dự án `@diepxuan/dsh-web-search-rest`. Ghi lại mọi thay đổi cơ chế, sự cố, bài học. Đọc trước mọi task lớn để không lặp lại lỗi cũ.

Cập nhật lần cuối: 2026-12-05.

---

## 0. Quy tắc cố định

- **Đo trước khi đặt số.** `minIntervalMs: 1500` đến từ đo thật (1500ms → 10/10 sạch; 1200ms → 5/6 fail). Không đổi số mà không đo lại.
- **Không retry 429.** `retry-after: 300` vượt budget 60s của `dsh-tool-web`.
- **`web.searchProvider` phải là `deepseek-official`.** Đặt `9router-search` vào đó sẽ làm `installFallback()` bỏ wrap → mất fallback.
- **Peer `dsh-*` dùng `>=0.2.0-rc.2`.** Exact range làm plugin bị huỷ cài khi DSH lên bản mới.
- **Luôn dùng `/root/.npm-global/bin/dsh`** cho thao tác profile (bản service 0.2.0-rc.2).
- **Loader patch thay nguyên khối `config`** — override một field phải restate toàn bộ.
- KHÔNG tự restart `dsh-web`, KHÔNG tự `plugin add/remove` — cần Sếp duyệt.
- KHÔNG log key, không đưa key vào message lỗi.

---

## 1. Nhật ký thay đổi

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
