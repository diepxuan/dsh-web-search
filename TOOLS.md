# TOOLS.md - Local Notes (@diepxuan/dsh-web-search-rest)

Ghi chú môi trường riêng của workspace `@diepxuan/dsh-web-search-rest`.

## Nguyên tắc

- Không lưu bí mật, token, mật khẩu vào file dự án.
- Không ghi lại hướng dẫn chung có thể sống trong skill/plugin.
- Khi thêm tool mới, ghi rõ phạm vi áp dụng và cách nhận diện.

## Môi trường DSH

| Thành phần | Giá trị | Ghi chú |
|------------|---------|---------|
| Binary service | `/root/.npm-global/bin/dsh` | **0.2.0-rc.2** — bản `dsh-web` chạy |
| `dsh` trên PATH | `/root/.nvm/.../bin/dsh` | **0.2.2-rc.1** — khác bản service, KHÔNG dùng cho profile |
| Profile web | `/root/.dsh/profiles/web/` | chứa `cordis.patch.yml` (user layer) |
| Patch của profile | `/root/.dsh/profiles/web/cordis.patch.yml` | nơi đặt config override |
| Gateway | `http://9router.diepxuan.corp:3000/v1` | `/search` cho provider, `/messages` cho chat |
| Credentials | `/root/.dsh/.credentials.yaml` | vùng ĐỌC NHẠY CẢM — không in giá trị ra output |
| Service | systemd unit `dsh-web` | restart giết session agent đang chạy trong service |

## Vòng đời plugin

1. `dsh plugin --profile web add /data/dsh-web-search` → thêm vào `node_modules` + `dsh.profile.bundles`.
2. Boot: loader áp `cordis.patch.yml` của bundle (sau `dsh-base`, trước user layer) → insert row `web-search-rest`.
3. `apply(ctx, config)` → đăng ký provider `9router-search` → cài fallback wrap lên `ctx.web.search`.
4. Search: primary fail → plugin chạy → trả kết quả.
5. Rollback: `dsh plugin --profile web remove @diepxuan/dsh-web-search-rest` + restart.

## Phân nhóm lệnh theo quyền

**Read-only (KHÔNG cần hỏi Sếp):**

- `cat`, `head`, `tail`, `grep`, `ls`, `stat`, `diff`
- `node --check lib/index.js`
- `npm test` hoặc `node --import ./test/resolve.mjs test/unit.mjs` + `... test/fallback.mjs` (không gọi mạng)
- `git status/log/diff/show`
- `systemctl status dsh-web`, `journalctl -u dsh-web`
- `dsh --profile web --dump-config` (chỉ đọc)

**Ghi local trong workspace (KHÔNG cần hỏi Sếp):**

- Tạo/sửa file dự án bằng write/edit
- `mkdir`, `cp`, `mv` trong thư mục dự án
- Test trên bản sao trong `/tmp`
- `git push` lên nhánh PR mới hoặc PR đang mở liên quan; `gh pr create/edit` cho PR mới/PR liên quan — được phép tự động theo SOUL.md
- `node test/e2e-real.mjs` — **tốn tiền thật** (0.005 USD/query), chỉ chạy khi cần kiểm chứng gateway

Quy tắc tuyệt đối: không push trực tiếp lên `main`; commit + push chỉ lên nhánh PR mới hoặc PR đang mở liên quan.

**Ghi cần xin phép Sếp:**

- `systemctl restart/reload/stop/start dsh-web` — kết thúc session agent đang chạy trong service
- `dsh plugin --profile web add/remove` — thay đổi profile
- Sửa `/root/.dsh/profiles/web/cordis.patch.yml`
- `gh pr merge/close`
- `npm install/publish`
- Mọi lệnh ghi ra ngoài workspace

## Lưu ý verify

- Sau khi sửa `lib/index.js`: `node --check` + 2 bộ test (unit + fallback) là tối thiểu.
- Sau khi sửa config/profile: phải `--dump-config` xác nhận composition, rồi mới restart.
- Sau restart: `systemctl is-active`, `pgrep`, và `journalctl` để chắc không có lỗi import.
- **Bằng chứng search chạy qua plugin**: snippet sạch HTML (`cleanSnippet` bóc `<strong>`). Gateway trả thô có tag; nếu output không có tag nghĩa là đã qua plugin.
- Lệnh bị ngắt không rõ kết quả → kiểm tra state thật trước, không chạy lại mù.

## Sandbox & Escalation

- Runtime có thể giới hạn ghi trong session workspace. Workspace này thường nằm ngoài vùng đó.
- Khi thao tác ghi bị từ chối: DỪNG, không né sandbox, retry đúng một lần với escalation của runtime (`sandbox_permissions` + justification), chờ Sếp duyệt.
- Justification: tiếng Việt, 1 dòng, nêu rõ lệnh/mục đích/phạm vi.
