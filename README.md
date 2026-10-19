# spamkt — Spa Marketing

Nền tảng SaaS multi-tenant giúp chuỗi spa chăm sóc khách qua Zalo: hộp chat Zalo tập trung, hồ sơ khách hàng, đặt lịch qua link, lịch làm việc KTV/bác sỹ, campaign tự động. Phase 1: Web + PWA; Phase 2: app React Native.

- Brief: [`docs/brief/brief-spa-marketing-2026-10-17.md`](docs/brief/brief-spa-marketing-2026-10-17.md)
- Quy tắc cho agent và bất biến nghiệp vụ: [`CLAUDE.md`](CLAUDE.md)
- Kiến trúc: [`docs/plan/architecture.md`](docs/plan/architecture.md) · Task hiện tại: [`docs/plan/tasks/S0.md`](docs/plan/tasks/S0.md)

## Cách dự án được làm

Code do luồng tự động **cook** thực hiện: Claude Code điều phối, Codex lập kế hoạch (chỉ đọc), agent Claude code trong git worktree, review bằng `code-review`, PR vào nhánh `dev`. Chủ dự án duyệt PR nhạy cảm và điều khiển từ app Claude trên điện thoại (Remote Control). Chi tiết: [`docs/plan/workflow/agent-workflow.md`](docs/plan/workflow/agent-workflow.md).

```bash
make cook-check       # kiểm tra claude, codex, gh, docker, python3
make cook T=S0        # chạy sprint S0 ở phiên nền "cook-S0", tự tiếp tục khi hết limit
make cook-status      # xem đang làm gì
```

Trên điện thoại: app Claude → mục Code → phiên **cook-S0** → nhắn `trạng thái`, `merge #12`, `sửa #12: …`, `dừng`, `tiếp tục`.

## Chạy môi trường dev

Máy chỉ cần Docker (macOS dùng OrbStack) và `make`; không cài Node/Postgres trên máy. Clone xong chạy được ngay, không cần copy `.env` (mặc định nằm trong `compose.yaml`, giống `.env.example`).

```bash
make up            # build + chạy stack, chờ đến khi mọi service healthy
make ps            # trạng thái · make logs s=api: xem log · make restart · make down (giữ dữ liệu)
make lint          # ESLint + Prettier + typecheck   · make fmt: định dạng code
make test          # Vitest                          · make web-check: chặn mã màu hex thô
make web-build     # build Next production như CI    · make build-images: image runtime api/web/zalo-gateway
make shell         # bash trong container Node (tools)
make psql          # psql bằng role spa_app (RLS có hiệu lực)
make clean         # XÓA volume của project Compose hiện tại (kể cả DB, phiên Zalo)
```

| Service | Địa chỉ trên máy (chỉ 127.0.0.1) | Biến `.env` |
|---|---|---|
| Web + API qua Caddy | `http://spa.localhost`, `http://<tenant>.spa.localhost` | `HTTP_HOST_PORT` (80) |
| PostgreSQL 16 | `127.0.0.1:55442` | `POSTGRES_HOST_PORT` |
| Valkey (Redis) | `127.0.0.1:56389` | `REDIS_HOST_PORT` |
| MinIO (S3) | `127.0.0.1:58343` | `S3_HOST_PORT` |

Định tuyến (Caddy, `deploy/docker/Caddyfile`): `/healthz`, `/readyz` → API giữ nguyên đường dẫn; `/api` và `/api/*` → API sau khi **bỏ tiền tố `/api`** (`/api/healthz` tới API là `/healthz`); còn lại → web. Header `Host` giữ nguyên để sau này nhận diện tenant theo subdomain.

- **Worktree:** đặt trong `.env` của worktree `COMPOSE_PROJECT_NAME=spa-<task>` và bốn cổng `*_HOST_PORT` riêng; container, volume và tag image tách theo tên project.
- **Phụ thuộc npm:** api/web cài sẵn trong image dev từ `package-lock.json` (mount source để hot reload); đổi lockfile thì `make up` tự build lại. Container `tools` dùng volume `node_modules` riêng, tự `npm ci` khi lockfile đổi.
- **`TOOLS_BUILD`** (biến của make, không đọc từ `.env`): mặc định `make lint/test/...` build lại image tools (có cache); `make lint TOOLS_BUILD=` dùng image có sẵn (CI làm vậy).
- **Role DB:** tới S0-02 mới có role `spa_app`; trước đó `make psql` báo lỗi rõ ràng và **không** dùng superuser. Mật khẩu trong `compose.yaml` chỉ dùng cho dev.
