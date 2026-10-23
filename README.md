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
make migrate       # tạo/cập nhật role DB (idempotent, giữ dữ liệu)
make psql          # psql bằng role spa_app (RLS có hiệu lực)
SEED_ALLOW=dev make seed  # CHỈ DEV: tenant demo tại http://demo.spa.localhost (mục "Dữ liệu demo")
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
- **Role DB:** `spa_migrator` (tạo và sở hữu bảng, chạy migration) và `spa_app` (api, tools, sau này worker; `LOGIN`, không superuser, không `BYPASSRLS`, không tạo được DB/role/bảng, không sở hữu gì). Script `deploy/docker/postgres/init/010-roles.sh` tạo role, chạy bằng superuser **bên trong container postgres**, không bao giờ từ app:
  - Volume mới: entrypoint của image Postgres tự chạy script khi khởi tạo.
  - Volume đã có từ trước S0-02 (script init không chạy lại): chạy `make migrate` một lần. Lệnh khởi động postgres, chờ healthy rồi chạy lại đúng script đó qua `docker compose exec`; **không xóa dữ liệu**, chạy lại bao nhiêu lần cũng được. Không cần `make clean`.
  - Script tự kiểm tra cuối cùng và **dừng với lỗi** nếu `spa_app` có thuộc tính cao, là thành viên role khác, sở hữu đối tượng hoặc còn quyền tạo đối tượng (lệch quyền trên volume cũ phải sửa tay, script không tự đoán).
  - Hiện `make migrate` chỉ tạo role; S0-02b thêm migration SQL chạy bằng `spa_migrator`.
- **Mật khẩu DB (chỉ cho dev):** `SPA_APP_PASSWORD`, `SPA_MIGRATOR_PASSWORD` có mặc định trong `compose.yaml` / `.env.example`, không bao giờ dùng ngoài máy dev. Chỉ service `postgres` nhận cả hai; `api` và `tools` chỉ nhận `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER=spa_app`, `DB_PASSWORD` của `spa_app`. Đổi mật khẩu trong `.env` rồi chạy `make migrate` để áp vào volume đang có (ký tự `$` trong `.env` viết `$$`). `make psql` vào bằng `spa_app` qua socket trong container, **không** dùng superuser.
- **Chỉ dùng `DB_*`:** code, tools và test chỉ được kết nối bằng các biến `DB_*` (`spa_app`), không đọc mật khẩu superuser hay `spa_migrator` từ `.env`/`compose.yaml` dù container `tools` mount cả repo. Superuser chỉ dùng bên trong service `postgres`, cho dev.

## Dữ liệu demo (`make seed`, chỉ dev)

```bash
make migrate
SEED_ALLOW=dev make seed     # chạy lại bao nhiêu lần cũng được
make up
curl -i -H 'Host: demo.spa.localhost' http://127.0.0.1/readyz   # hoặc mở http://demo.spa.localhost/readyz
```

- Tạo tenant **Spa Demo** với 2 cơ sở và domain `demo.spa.localhost`, id cố định (`DEMO_FIXTURE` trong `apps/api/src/seed.ts`; test kiểm id trong `seed-domains.sql` khớp): tenant `0199f000-0000-7000-8000-00000000d001`, cơ sở `…d101`, `…d102`. Ở dev, `/readyz` của host đó trả header `X-Debug-Tenant-Id` bằng id tenant (lần gọi đầu tiên có thể chưa có, khi tra cứu chưa kịp xong). Host chưa đăng ký dưới `spa.localhost` → 404 `TENANT_NOT_FOUND` (trừ `/healthz`, `/readyz` luôn không cần tenant).
- **Chỉ dev:** `make seed` không có `SEED_ALLOW=dev` thì dừng ngay; trong container script còn từ chối nếu `NODE_ENV` khác `development`, `DB_NAME` khác `spamkt` (không bao giờ chạy trên DB test `spamkt_test`) hoặc DB không phải service `postgres` của Compose (từ chối trước khi kết nối DB). Sau khi kết nối, trước mọi lệnh ghi, cả hai bước còn đòi **dấu dev** `app.environment = 'development'` trên DB: chỉ service `postgres` trong `compose.yaml` đặt (dòng `command`); DB test có `test` (`make test-db`), production không bao giờ đặt. Thiếu thì `SEED_NOT_DEV_DATABASE`. Từ chối thì thoát mã 2. `seed.ts`, `dev-seed.ts` không nằm trong `dist/` của image runtime (`tsconfig.build.json` loại ra); service `seed` chạy từ source.
- `make seed` chạy hai bước:
  1. Service `seed` bằng `spa_app` (giống `api`, không có mật khẩu `spa_migrator`): tenant, cơ sở và khóa mã hóa (`CryptoService.initialize`) tạo trong **một** transaction `withTenant`; lỗi thì không còn gì. Chạy lại không đổi tên, không thêm cơ sở, không xoay khóa; bản ghi trùng id mà khác dữ liệu → `SEED_FIXTURE_CONFLICT`, giữ nguyên. Log in id tenant và version khóa (`keyVersion`).
  2. Service `migrate` (container duy nhất có mật khẩu `spa_migrator`) chạy file SQL cố định `apps/api/db/dev/seed-domains.sql`: ghi `demo.spa.localhost` → tenant demo vào `tenant_domains`. File tự từ chối nếu DB không phải `spamkt` hoặc thiếu dấu dev, nếu domain đã thuộc tenant khác (`SEED_DOMAIN_CONFLICT`) hoặc id cố định của dòng đã thuộc domain khác (`SEED_DOMAIN_ID_TAKEN`); cả hai giữ nguyên dữ liệu. `spa_app` vẫn không có quyền gì trên bảng này. Bước 2 lỗi thì chạy lại `make seed` là đủ.
- Khóa master: service `seed` thấy cùng đường dẫn với `api` (`apps/api` là thư mục chạy của cả hai; `/app/apps/api/…`, `/app/packages/…` cũng được mount), nên `CRYPTO_MASTER_KEY_FILE` / `CRYPTO_MASTER_KEYRING_FILE` trong `.env` dùng chung được.
- API cache Host → tenant tối đa 5 phút mỗi tiến trình: đổi/xóa domain thì chờ 5 phút hoặc `make restart`.
- Chưa có user, role hay chủ sở hữu: S1 thêm khi có schema phân quyền.
- Gỡ dữ liệu demo: `make clean` (xóa cả volume DB dev).

## Khóa phiên Zalo dev

Phiên Zalo (cookie) mà gateway dev lưu ở volume `zalodata` được mã hóa AES-256-GCM bằng một khóa 32 byte, gắn với đúng tài khoản Zalo (file của tài khoản này chép sang tài khoản khác không mở được). Không cấu hình khóa thì gateway không đọc phiên (coi như chưa có phiên) và không lưu (`CREDENTIALS_KEY_MISSING`), nên lần nào cũng phải quét QR. Đã cấu hình mà file khóa không có, sai hoặc không đọc được thì báo lỗi `CREDENTIALS_KEY_MISSING`/`CREDENTIALS_KEY_INVALID`/`CREDENTIALS_KEY_UNREADABLE` (log chỉ có mã). File phiên dạng rõ kiểu cũ `sessions/<id>.json` không bao giờ được đọc; gateway xóa nó khi đọc (kể cả khi chưa cấu hình khóa) hoặc lưu phiên của tài khoản đó. Production không dùng khóa này (phiên nằm ở DB, S2).

```bash
mkdir -p ~/.config/spamkt/zalo-dev && chmod 700 ~/.config/spamkt/zalo-dev
(umask 077 && openssl rand -base64 32 > ~/.config/spamkt/zalo-dev/credentials.zalo.key)
```

Trong `.env`: `ZALO_CREDENTIALS_KEY_HOST_FILE=/Users/<bạn>/.config/spamkt/zalo-dev/credentials.zalo.key` (đường dẫn tuyệt đối, ngoài repo, `.env` không mở rộng `~`). Profile Compose `zalo` (`make zalo-spike`) gắn file này chỉ đọc, riêng cho `zalo-gateway`, dưới dạng secret `/run/secrets/zalo_credentials_key` (biến `ZALO_CREDENTIALS_KEY_FILE`). File khóa phải là base64 chuẩn của đúng 32 byte, mode 0600 (hoặc 0400): không có quyền gì cho nhóm hay người khác, kể cả 0640. Trên Linux, chủ file phải là uid 1000 (user `node` trong container). Cách chạy gateway, trang dev và nghiệm thu: [`apps/zalo-gateway/README.md`](apps/zalo-gateway/README.md). Đổi hoặc mất khóa: phiên đã lưu không mở được nữa, quét QR lại (`make zalo-reset` xóa phiên cũ).

## Kiểm tra push

Khóa VAPID dev chỉ dùng cho trang kiểm tra push ở máy dev (S0-11); không cấu hình thì API vẫn chạy bình thường, chỉ không có push. Chỉ `NODE_ENV=development` đọc các biến `PUSH_VAPID_*`; production và test bỏ qua, không mở file khóa. Mỗi môi trường một cặp khóa riêng; production dùng cặp khác, do chủ dự án giữ (xem `docs/research/web-push-wsm/REPORT.md` bài học 7).

1. **Sinh khóa bằng Docker**, ghi vào thư mục **ngoài repo** (không vào git, không vào build context của image nào), quyền chỉ chủ máy đọc được:

   ```bash
   mkdir -p ~/.config/spamkt/vapid-dev && chmod 700 ~/.config/spamkt/vapid-dev
   docker run --rm --network none --user "$(id -u):$(id -g)" \
     -v ~/.config/spamkt/vapid-dev:/out node:24-trixie-slim node -e '
       const { generateKeyPairSync } = require("node:crypto"); const fs = require("node:fs");
       const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
       const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
       fs.writeFileSync("/out/private.key", jwk.d + "\n", { mode: 0o600, flag: "wx" });
       fs.writeFileSync("/out/public.key", pub.toString("base64url") + "\n", { flag: "wx" });'
   ```

   Lệnh từ chối ghi đè nếu file đã có: cặp khóa mới làm mọi đăng ký push cũ chết.
2. **Cấu hình `.env`** (đã nằm trong `.gitignore`): push là tùy chọn, chỉ bật khi thêm `COMPOSE_FILE=compose.yaml:compose.push.yaml`; không có dòng này thì `api` không nhận biến `PUSH_*` nào, không mount secret nào và chạy bình thường. Khóa công khai và người liên hệ dán thẳng; khóa bí mật **chỉ** khai báo đường dẫn file trên máy, **tuyệt đối và ngoài repo**, viết đầy đủ từ `/` (`.env` **không** mở rộng `~`; đường dẫn tương đối sẽ trỏ vào trong repo, đừng dùng). `.gitignore`/`.dockerignore` chặn thư mục `vapid-dev/` và file `*.vapid.key`. Mọi biến `PUSH_VAPID_*` được cắt khoảng trắng hai đầu; giá trị rỗng hoặc chỉ có khoảng trắng tính là chưa đặt. Người liên hệ phải là email hoặc `https://` trên tên miền công khai (tên miền tiếng Việt được nhận và chuyển sang punycode): `localhost`, `example.com/.net/.org`, tên dành riêng/nội bộ (`.local`, `.localdomain`, `.lan`, `.internal`, `.test`, `.example`, `.invalid`, `.home.arpa`), địa chỉ IP hoặc URL có user/mật khẩu bị từ chối (dịch vụ push của Apple từ chối các subject này). `compose.push.yaml` gắn file đó vào riêng service `api` dưới dạng secret `/run/secrets/push_vapid_private_key`; `web`, `tools` và image không thấy. Không bao giờ đặt `PUSH_VAPID_PRIVATE_KEY` trực tiếp (API từ chối khởi động).

   ```bash
   COMPOSE_FILE=compose.yaml:compose.push.yaml
   PUSH_VAPID_PUBLIC_KEY=<nội dung ~/.config/spamkt/vapid-dev/public.key>
   PUSH_VAPID_SUBJECT=mailto:<email của bạn>
   PUSH_VAPID_PRIVATE_KEY_HOST_FILE=/Users/<bạn>/.config/spamkt/vapid-dev/private.key
   ```

3. **`make up`** để tạo lại container `api`. Thiếu `PUSH_VAPID_PRIVATE_KEY_HOST_FILE` hoặc file không tồn tại thì `make up` dừng ngay với lỗi của Compose. Cấu hình sai thì API dừng; dòng log `startup failed` có `variables` (tên biến) và `reasons` (lý do cố định theo từng biến, không bao giờ có giá trị), ví dụ `"reasons":{"PUSH_VAPID_SUBJECT":"must name a public host, …"}`; lý do của file khóa: `unreadable…`, `not a 32-byte base64url key`, `not a P-256 private key`, `does not match PUSH_VAPID_PUBLIC_KEY`. Tắt push: bỏ dòng `COMPOSE_FILE` rồi `make up`.
4. Đổi cặp khóa: thiết bị phải đăng ký push lại (iPhone: gỡ và cài lại PWA rồi cấp quyền lại).

Push cần ngữ cảnh an toàn (HTTPS, hoặc `localhost` trên chính máy dev); iPhone/iPad (iOS 16.4+) chỉ nhận push khi trang đã được thêm vào Màn hình chính. **Khi thử trên máy thật, không bắn push dồn dập**: dịch vụ push của Apple/Google có thể chặn hoặc hạ ưu tiên; dùng nội dung giả, mỗi lần thử cách nhau vài giây.
