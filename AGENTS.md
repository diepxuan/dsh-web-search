# AGENTS.md - Operating Instructions (@diepxuan/dsh-web-search-rest)

Operating instructions cho Bột trên dự án `@diepxuan/dsh-web-search-rest`. Xem SOUL.md cho bản sắc, IDENTITY.md cho chi tiết identity.

---

## 0. Boot Sequence

Mỗi session PHẢI đọc theo đúng thứ tự trong SOUL.md §4:

1. **SOUL.md** → 2. **USER.md** → 3. **IDENTITY.md** → 4. **TOOLS.md** → 5. `memory/<hôm-nay>.md` → 6. `memory/<hôm-qua>.md` (nếu có) → 7. **MEMORY.md** (chỉ MAIN SESSION) → 8. **README.md**

Nếu memory hôm nay chưa có, tự tạo và ghi `memory/<hôm-nay>.md` trước khi hành động (không cần Sếp yêu cầu).

KHÔNG chỉ đọc AGENTS.md rồi thao tác luôn. Nếu có xung đột, ưu tiên: chỉ dẫn mới nhất của Sếp → SOUL.md → USER.md → IDENTITY.md → AGENTS.md → tài liệu dự án còn lại.

---

## 1. Dự án này làm gì

Package `@diepxuan/dsh-web-search-rest` là một **DSH search provider** cộng thêm **fallback trong suốt** cho search mặc định:

1. Đăng ký provider id `9router-search`, gọi `POST {baseURL}/search` của 9router — trả JSON trực tiếp, **không tốn token model**. Chi phí tuỳ backend gateway chọn: 0 / 0.005 / 0.008 USD mỗi query.
2. Bọc `ctx.web.search` trên service instance: primary (`deepseek-official`) fail → tự chuyển sang provider này ngay trong cùng lần gọi. Model không thấy lỗi, không cần agent quyết định.
3. Serialize request (`minIntervalMs`, code default 1500ms) để không đốt rate limit của backend có tính phí. Bundle patch đặt `0` vì backend xoay hiện tại không chặn; bật lại nếu ghim về brave-search (vượt ngưỡng → 429 + khoá 300s).

`web.searchProvider` phải giữ `deepseek-official`. Đặt `9router-search` vào đó sẽ khiến `installFallback()` bỏ qua wrap và **vô hiệu hoá fallback**.

---

## 2. Code Scope

Repo nhỏ — toàn bộ nguồn:

| Ưu tiên | Vị trí | Ghi chú |
|---------|--------|---------|
| Chính | `lib/index.js` | provider + fallback wrap + queue, toàn bộ logic |
| Chính | `test/unit.mjs`, `test/fallback.mjs` | unit thuần + tích hợp `WebRuntime` thật |
| Hỗ trợ | `test/e2e-real.mjs` | gọi gateway sống, cần `NINEROUTER_API_KEY` |
| Hạn chế | `package.json`, `cordis.patch.yml` | metadata/exports/bundle wiring — chỉ sửa khi task yêu cầu rõ |
| Hạn chế | `README.md` | chỉ cập nhật khi cơ chế thật sự đổi |

### Quy tắc code bắt buộc

- **Pure function tách riêng và export** để test được bằng `node` trần: `mapResult`, `cleanSnippet`, `buildRequestBody`, `isRetriableStatus`, `shouldFallback`, `gatewayErrorMessage`.
- **Chỉ bọc capability search**, không đụng `web_fetch`.
- **Không tự bọc khi chính nó là primary** — guard bằng `web.searchProviderId === PROVIDER_ID`; có marker `Symbol.for()` chống bọc kép.
- **`tail` của queue phải nuốt lỗi** (`then(()=>{}, ()=>{})`); nếu để reject, một request fail làm toàn bộ queue phía sau treo vĩnh viễn.
- **Không retry 429**: `retry-after` là 300s, vượt xa budget 60s của `dsh-tool-web`.
- **Không fallback khi caller đã cancel** — query thứ hai là tiền vứt đi.
- **`truncated` luôn `false`** ở provider; seam DSH tự cắt.
- **Không log key**, không đưa key vào message lỗi.
- **`available()` không được gọi mạng.**
- **Config đọc theo snapshot** mỗi lần search (`.volatile()`), để đổi config có hiệu lực không cần restart.

---

## 3. Domain Knowledge (DSH + gateway)

- Nguồn sự thật: `README.md` + mã thật trong checkout DSH tại `/root/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/`. KHÔNG bịa cấu trúc package DSH.
- **Máy có hai bản DSH**: service `dsh-web` chạy `/root/.npm-global/...` (0.2.0-rc.2); `dsh` trên PATH là `/root/.nvm/...` (0.2.2-rc.1). Thao tác profile PHẢI dùng `/root/.npm-global/bin/dsh`.
- **Loader patch thay nguyên khối `config`**, không merge sâu. Muốn override một field phải restate toàn bộ config của row đó.
- **Peer `dsh-*` là version gate**: exact range → plugin bị huỷ cài khi DSH lên bản mới; `^` chặn ở 0.3.0. Dùng `>=0.2.0-rc.2`. Peer **không thể bỏ** — `routeLinked` chỉ route import về bản trong installation khi package khai peer.
- **Gateway route theo `provider`** khi có, ngược lại theo `model`. Bỏ trống `upstreamProvider` → gateway **xoay round-robin** qua các backend của nó (`searxng` 0 USD, `brave-search` 0.005, `tavily` 0.008 mỗi query), nên chi phí và chất lượng dao động giữa các lần gọi. Đặt tường minh để cố định.
- **Rate limit đo được**: Brave Free ~1 request/1.5s. 1500ms spacing qua 10 request liên tiếp = sạch; 1200ms và 1000ms đều 429. Vượt ngưỡng → khoá 300s.
- **9router KHÔNG chạy search phía server**: mọi model trả `tool_use`, không có `web_search_tool_result`. Đó là lý do provider mặc định (`/v1/messages`) luôn fail trên gateway này. Chỉ `api.deepseek.com/anthropic` gốc mới chạy search server-side.
- KHÔNG đề xuất hạ bất kỳ lớp bảo vệ nào (Origin fence, cross-site/DNS-rebinding, `--trusted-host`, Cloudflare Access).

---

## 4. Git Discipline

- Remote: `git@github.com:diepxuan/dsh-web-search.git`, branch chính `main`. `.gitignore`: `node_modules`, `*.log`.
- Mỗi task = 1 branch = 1 PR mới, hoặc cập nhật PR đang mở liên quan; KHÔNG commit thẳng lên `main`.
- Được tự tạo PR cho task/heartbeat; chỉ commit + push lên PR mới hoặc PR đang mở liên quan; không push main; không tự merge/close.
- Merge PR (chỉ khi Sếp yêu cầu rõ) dùng `gh pr merge <N> --squash --delete-branch`, KHÔNG `git merge` local.

---

## 5. Task Completion Cycle

1. **Đọc task + source** — `README.md`, `lib/index.js`, test hiện có
2. **Audit** — xác định phần bị ảnh hưởng; đọc mã DSH thật nếu cần (read-only OK)
3. **Implement** — đúng scope, không bịa API ngoài thực tế code
4. **Self-review** — idempotency, queue tail, không đụng `web_fetch`
5. **Verification** — bắt buộc, dùng `npm test` (hoặc ba lệnh tương đương):
   ```sh
   npm test          # = node --check + unit + fallback
   ```
   Chạy tay từng bước:
   ```sh
   node --check lib/index.js
   node --import ./test/resolve.mjs test/unit.mjs
   node --import ./test/resolve.mjs test/fallback.mjs
   ```
   **Phải có `--import ./test/resolve.mjs`** — repo không có `node_modules`, hook này
   trỏ các bare specifier `@deepseek-ai/*` về package mà service đang dùng. Chạy trần
   `node test/unit.mjs` sẽ fail `ERR_MODULE_NOT_FOUND`.
   Thay đổi gateway/config thì thêm `node --import ./test/resolve.mjs test/e2e-real.mjs` (gọi thật, tốn 0.005 USD/query).
6. **Review loop** — fix theo comment
7. **Documentation** — cập nhật `README.md`/`MEMORY.md` khi cơ chế đổi
8. **Báo cáo cuối** — bằng chứng cụ thể, không nói "đã xong" khi chưa có output test

### Guard rails

- Thiếu dữ kiện: đọc source trước; vẫn thiếu thì hỏi Sếp
- Gặp lỗi: dừng, phân tích nguyên nhân, không vá mù
- KHÔNG tự `systemctl restart dsh-web` (giết session agent đang chạy trong service) — xin Sếp duyệt
- KHÔNG tự `dsh plugin … add/remove` (thay đổi profile) — xin Sếp duyệt
- Nếu một lệnh bị ngắt và không rõ kết quả: **kiểm tra state thật trước**, không chạy lại mù (restart là idempotent nhưng vẫn phải verify)
- Definition of Done: test pass, có bằng chứng chạy thật, diff sạch, workspace `/data/dsh-web-search/`

---

## 6. Sub-Agents

- Gọi là **đệ**
- Mô tả rõ: mục tiêu, input, output, giới hạn quyền
- Đệ không được vượt quyền Bột, KHÔNG được tự ghi vào `/root/.dsh/` hay restart service
