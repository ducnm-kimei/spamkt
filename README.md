# spamkt — Spa Marketing

Nền tảng SaaS multi-tenant giúp chuỗi spa chăm sóc khách qua Zalo: hộp chat Zalo tập trung, hồ sơ khách hàng, đặt lịch qua link, lịch làm việc KTV/bác sỹ, campaign tự động. Phase 1: Web + PWA; Phase 2: app React Native.

- Brief: [`docs/brief/brief-spa-marketing-2026-10-17.md`](docs/brief/brief-spa-marketing-2026-10-17.md)
- Quy tắc cho agent và bất biến nghiệp vụ: [`CLAUDE.md`](CLAUDE.md)
- Kiến trúc: [`docs/plan/architecture.md`](docs/plan/architecture.md) · Task hiện tại: [`docs/plan/tasks/S0.md`](docs/plan/tasks/S0.md)

## Cách dự án được làm

Code do luồng tự động **cook** thực hiện: Claude Code điều phối, Codex lập kế hoạch (chỉ đọc), agent Claude code trong git worktree, review bằng `code-review`, PR vào nhánh `dev`. Chủ dự án duyệt PR nhạy cảm và theo dõi qua `OWNER-REPORT.md`, `make cook2-status` và thông báo trên máy (không dùng Remote Control hay ntfy). Chi tiết: [`docs/plan/workflow/agent-workflow.md`](docs/plan/workflow/agent-workflow.md).

```bash
make cook2-check       # kiểm tra claude, codex, gh, docker, python3
make workflow-stable T=S0        # chạy sprint S0 ở phiên nền "cook-S0", tự tiếp tục khi hết limit
make cook2-status      # xem đang làm gì
```

Trên điện thoại: app Claude → mục Code → phiên **cook-S0** → nhắn `trạng thái`, `merge #12`, `sửa #12: …`, `dừng`, `tiếp tục`.

### Cook2 (thử nghiệm, đo so sánh với cook)

Luồng thứ hai: Claude brainstorm và lập kế hoạch (sonnet cho task dễ, opus cho task vừa và khó), **Codex viết code** từng phase, Claude kiểm chứng trong Docker, review độc lập bằng `code-review`, merge qua cổng `scripts/cook-merge-check.sh` (cùng test trên máy với cook), ghi số đo thời gian và token. Chạy trong worktree riêng `../spamkt-cook2-<sprint>` với stack Docker và cổng riêng, không đụng stack chính hay cook cũ. PR gắn nhãn `cook2-trial`. Quy trình: [`.claude/skills/workflow-stable/SKILL.md`](.claude/skills/workflow-stable/SKILL.md).

```bash
make cook2-check                 # kiểm tra claude, codex (đã đăng nhập), gh, docker, python3 + tzdata, curl, perl
make workflow-stable T=S2                  # chạy sprint S2 ở phiên nền "cook2-S2", tự merge theo luật
make workflow-stable T=S2-03 MERGE=owner   # chạy một task, không bao giờ tự merge
make cook2-status T=S2           # trạng thái, 15 sự kiện gần nhất, PR đang mở, log runner
```

Chạy nền lâu: `nohup make workflow-stable T=S2 > /dev/null 2>&1 &`. Trên điện thoại: phiên **cook2-S2**, cùng các lệnh như cook. Dừng: nhắn `dừng`, hoặc `kill <pid runner>` (xem `make cook2-status`) rồi `claude stop <mã phiên>`. Mỗi sprint chỉ một runner; không chạy cook và cook2 cùng một sprint.

## Chạy môi trường dev

Máy chỉ cần Docker (macOS dùng OrbStack) và `make`; không cài Node/Postgres trên máy. Clone xong chạy được ngay, không cần copy `.env` (mặc định nằm trong `compose.yaml`, giống `.env.example`).

```bash
make up            # build + chạy stack, chờ đến khi mọi service healthy
make ps            # trạng thái · make logs s=api: xem log · make restart · make down (giữ dữ liệu)
make lint          # ESLint + Prettier + typecheck   · make fmt: định dạng code
make test          # Vitest                          · make web-check: chặn mã màu hex thô (web + app khách)
make customer-web-test # Vitest riêng apps/customer-web, không DB
make web-build     # build Next production web + app khách như CI · make build-images: image runtime api/web/customer-web/zalo-gateway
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

Định tuyến (Caddy, `deploy/docker/Caddyfile`): `/healthz`, `/readyz` → API giữ nguyên đường dẫn; `/api` và `/api/*` → API sau khi **bỏ tiền tố `/api`** (`/api/healthz` tới API là `/healthz`); `/khach` và `/khach/*` → app khách ở `http://<tenant>.spa.localhost/khach/`, **giữ tiền tố `/khach`**, host Super Admin `admin.spa.localhost` trả 404; còn lại → web. Header `Host` giữ nguyên để sau này nhận diện tenant theo subdomain.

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
make platform-admin ARGS="create --email you@example.vn --name 'Dev'"   # một lần: seed cần Super Admin thật làm người thao tác audit
SEED_ALLOW=dev make seed     # chạy lại bao nhiêu lần cũng được
make up
curl -i -H 'Host: demo.spa.localhost' http://127.0.0.1/readyz   # hoặc mở http://demo.spa.localhost/readyz
```

- Tạo tenant **Spa Demo** với 2 cơ sở và domain `demo.spa.localhost`, id cố định (`DEMO_FIXTURE` trong `apps/api/src/seed.ts`; test kiểm id trong `seed-domains.sql` khớp): tenant `0199f000-0000-7000-8000-00000000d001`, cơ sở `…d101`, `…d102`. Ở dev, `/readyz` của host đó trả header `X-Debug-Tenant-Id` bằng id tenant (lần gọi đầu tiên có thể chưa có, khi tra cứu chưa kịp xong). Host chưa đăng ký dưới `spa.localhost` → 404 `TENANT_NOT_FOUND` (trừ `/healthz`, `/readyz` luôn không cần tenant).
- **Chỉ dev:** `make seed` không có `SEED_ALLOW=dev` thì dừng ngay; trong container script còn từ chối nếu `NODE_ENV` khác `development`, `DB_NAME` khác `spamkt` (không bao giờ chạy trên DB test `spamkt_test`) hoặc DB không phải service `postgres` của Compose (từ chối trước khi kết nối DB). Sau khi kết nối, trước mọi lệnh ghi, cả hai bước còn đòi **dấu dev** `app.environment = 'development'` trên DB: chỉ service `postgres` trong `compose.yaml` đặt (dòng `command`); DB test có `test` (`make test-db`), production không bao giờ đặt. Thiếu thì `SEED_NOT_DEV_DATABASE`. Từ chối thì thoát mã 2. `seed.ts`, `dev-seed.ts` không nằm trong `dist/` của image runtime (`tsconfig.build.json` loại ra); service `seed` chạy từ source.
- Lần đầu (tenant demo chưa có), `make seed` dựng tenant bằng `provision_tenant` (nguyên tử: tenant, domain, gói, khóa, role, cơ sở đầu, chủ sở hữu được mời, audit với Super Admin thật). Chưa có Super Admin thì dừng với `SEED_ADMIN_MISSING` (chạy `make platform-admin` trước; seed không tự tạo). Link kích hoạt một lần của chủ demo (`/kich-hoat#…`) chỉ in ra console của bạn, không vào log. Link được in ngay khi `provision_tenant` commit (trước các bước sau), nên bước sau lỗi cũng không mất link. Lỗi dựng tenant ghi kèm mã `PROVISION_*` gốc (ví dụ thiếu `TENANT_ROOT_DOMAIN`, gói không hoạt động). Chạy lại chỉ kiểm tra, không gọi lại `provision_tenant`. Tenant `demo` còn sót từ seed cũ (có dòng tenant nhưng chưa có chủ sở hữu) thì seed dừng với `SEED_TENANT_INCOMPLETE`: xóa DB dev (`make down` kèm xóa volume, rồi `make up`) và seed lại. Tương tự, tenant `demo` cũ chưa có dòng `subscriptions` (seed cũ tự tạo; từ migration 0029 `spa_platform` không còn ghi bảng này, gói chỉ do `provision_tenant` tạo) thì seed dừng với `SEED_SUBSCRIPTION_MISSING`: cũng dựng lại DB dev như trên.
- `make seed` chạy hai bước:
  1. Service `seed` bằng `spa_app` (giống `api`, không có mật khẩu `spa_migrator`): tenant, cơ sở và khóa mã hóa (`CryptoService.initialize`) tạo trong **một** transaction `withTenant`; lỗi thì không còn gì. Chạy lại không đổi tên, không thêm cơ sở, không xoay khóa; bản ghi trùng id mà khác dữ liệu → `SEED_FIXTURE_CONFLICT`, giữ nguyên. Log in id tenant và version khóa (`keyVersion`).
  2. Service `migrate` (container duy nhất có mật khẩu `spa_migrator`) chạy file SQL cố định `apps/api/db/dev/seed-domains.sql`: ghi `demo.spa.localhost` → tenant demo vào `tenant_domains`; nếu `provision_tenant` đã đăng ký domain mặc định (`demo.${TENANT_ROOT_DOMAIN}`, khác `spa.localhost`) thì bước này bỏ qua, không ghi gì. File tự từ chối nếu DB không phải `spamkt` hoặc thiếu dấu dev, nếu domain đã thuộc tenant khác (`SEED_DOMAIN_CONFLICT`) hoặc id cố định của dòng đã thuộc domain khác (`SEED_DOMAIN_ID_TAKEN`); cả hai giữ nguyên dữ liệu. `spa_app` vẫn không có quyền gì trên bảng này. Bước 2 lỗi thì chạy lại `make seed` là đủ.
- Khóa master: service `seed` thấy cùng đường dẫn với `api` (`apps/api` là thư mục chạy của cả hai; `/app/apps/api/…`, `/app/packages/…` cũng được mount), nên `CRYPTO_MASTER_KEY_FILE` / `CRYPTO_MASTER_KEYRING_FILE` trong `.env` dùng chung được.
- API cache Host → tenant tối đa 5 phút mỗi tiến trình: đổi/xóa domain thì chờ 5 phút hoặc `make restart`.
- Chưa có user, role hay chủ sở hữu: S1 thêm khi có schema phân quyền.
- Gói của tenant demo là `dev_full` (tính năng `campaign`, `inventory`, `customer_app`, `customer_app_phase2`). Seed không sửa gói đã có: DB dev đã seed trước đây giữ gói cũ; muốn có các tính năng mới thì `make clean` rồi seed lại.
- Gỡ dữ liệu demo: `make clean` (xóa cả volume DB dev).

## Khóa phiên Zalo dev

Phiên Zalo (cookie) mà gateway dev lưu ở volume `zalodata` được mã hóa AES-256-GCM bằng một khóa 32 byte, gắn với đúng tài khoản Zalo (file của tài khoản này chép sang tài khoản khác không mở được). Không cấu hình khóa thì gateway không đọc phiên (coi như chưa có phiên) và không lưu (`CREDENTIALS_KEY_MISSING`), nên lần nào cũng phải quét QR. Đã cấu hình mà file khóa không có, sai hoặc không đọc được thì báo lỗi `CREDENTIALS_KEY_MISSING`/`CREDENTIALS_KEY_INVALID`/`CREDENTIALS_KEY_UNREADABLE` (log chỉ có mã). File phiên dạng rõ kiểu cũ `sessions/<id>.json` không bao giờ được đọc; gateway xóa nó khi đọc (kể cả khi chưa cấu hình khóa) hoặc lưu phiên của tài khoản đó. Production không dùng khóa này (phiên nằm ở DB, S2).

```bash
mkdir -p ~/.config/spamkt/zalo-dev && chmod 700 ~/.config/spamkt/zalo-dev
(umask 077 && openssl rand -base64 32 > ~/.config/spamkt/zalo-dev/credentials.zalo.key)
```

Trong `.env`: `ZALO_CREDENTIALS_KEY_HOST_FILE=/Users/<bạn>/.config/spamkt/zalo-dev/credentials.zalo.key` (đường dẫn tuyệt đối, ngoài repo, `.env` không mở rộng `~`). Profile Compose `zalo` (`make zalo-spike`) gắn file này chỉ đọc, riêng cho `zalo-gateway`, dưới dạng secret `/run/secrets/zalo_credentials_key` (biến `ZALO_CREDENTIALS_KEY_FILE`). File khóa phải là base64 chuẩn của đúng 32 byte, mode 0600 (hoặc 0400): không có quyền gì cho nhóm hay người khác, kể cả 0640. Trên Linux, chủ file phải là uid 1000 (user `node` trong container). Cách chạy gateway, trang dev và nghiệm thu: [`apps/zalo-gateway/README.md`](apps/zalo-gateway/README.md). Đổi hoặc mất khóa: phiên đã lưu không mở được nữa, quét QR lại (`make zalo-reset` xóa phiên cũ).

## Kiểm tra push

Khóa VAPID dev chỉ dùng cho trang kiểm tra push ở máy dev (S0-11); không cấu hình thì API vẫn chạy bình thường, chỉ không có push. Chỉ `NODE_ENV=development` đọc các biến `PUSH_VAPID_*`; production và test bỏ qua, không mở file khóa. Mỗi môi trường một cặp khóa riêng; production dùng cặp khác; ai giữ và sao lưu ở đâu là câu hỏi mở Q-11 (`docs/plan/open-questions.md`; bài học 7 của `docs/research/web-push-wsm/REPORT.md`).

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

   Biến nào tới service nào: `api` nhận cả ba (khóa công khai, subject, file khóa bí mật qua secret); `web` **chỉ** nhận `PUSH_VAPID_PUBLIC_KEY`, lúc chạy (không phải `NEXT_PUBLIC_*`, nên không bị ghi vào bản build), để trang `/push-check` đưa cho trình duyệt làm `applicationServerKey`. Không đưa subject hay khóa bí mật cho `web`.

3. **`make up`** để tạo lại **cả `api` và `web`** (Compose tạo lại container nào có biến môi trường đổi). Nếu `web` còn chạy bản cũ không có khóa công khai, trang báo "chưa cấu hình VAPID" dù `api` đã có khóa; đổi khóa mà `web` chưa tạo lại thì trang báo khóa không khớp. Chắc chắn nhất: `make down && make up`. Thiếu `PUSH_VAPID_PRIVATE_KEY_HOST_FILE` hoặc file không tồn tại thì `make up` dừng ngay với lỗi của Compose. Cấu hình sai thì API dừng; dòng log `startup failed` có `variables` (tên biến) và `reasons` (lý do cố định theo từng biến, không bao giờ có giá trị), ví dụ `"reasons":{"PUSH_VAPID_SUBJECT":"must name a public host, …"}`; lý do của file khóa: `unreadable…`, `not a 32-byte base64url key`, `not a P-256 private key`, `does not match PUSH_VAPID_PUBLIC_KEY`. Tắt push: bỏ dòng `COMPOSE_FILE` rồi `make up`.
4. Đổi cặp khóa: thiết bị phải đăng ký push lại (iPhone: gỡ và cài lại PWA rồi cấp quyền lại).
5. **Tạo tenant demo** nếu chưa có: `SEED_ALLOW=dev make seed` (mục "Dữ liệu demo"). Endpoint push gắn mỗi đăng ký với tenant phân giải từ Host, nên phải mở trang trên host của một tenant; host chưa đăng ký trả 404 `TENANT_NOT_FOUND`. Endpoint chỉ có ở `DEPLOYMENT_MODE=multi_tenant` (mặc định).
6. **Mở trang** `http://demo.spa.localhost/push-check` (đổi `HTTP_HOST_PORT` thì thêm `:<cổng>`). Tenant được phân giải theo **tên host** trong bảng `tenant_domains`, không theo slug; seed chỉ ghi `demo.spa.localhost`, nên host khác phải có dòng riêng trong `tenant_domains`, nếu không là 404 `TENANT_NOT_FOUND`.

### Thử trên máy tính

Dùng Chrome, Edge hoặc Firefox trên chính máy dev: các trình duyệt này tự trỏ `*.localhost` về máy mình và coi `http://*.localhost` là ngữ cảnh an toàn, nên không cần HTTPS. Không dùng Safari cho bước này: Safari không tự phân giải `*.localhost` về loopback, nên `demo.spa.localhost` có thể không mở được (hướng dẫn trên trang cũng chỉ ghi Chrome, Edge, Firefox).

1. Bấm **Đăng ký thiết bị**, cho phép thông báo khi trình duyệt hỏi (lời hỏi xuất phát từ chính cú bấm). Trang hiện hạn của đăng ký (giờ Việt Nam).
2. Bấm **Gửi thông báo thử**: API gửi một thông báo cố định, nội dung giả (TTL 300 giây) tới **đúng** đăng ký đó, không gửi cho ai khác. Hai lần thử cùng một thiết bị phải cách nhau ít nhất 5 giây (429 kèm thời gian chờ).
3. Bấm vào thông báo: trình duyệt mở lại `/push-check` (đường tự dựng từ id, không lấy từ payload) và trang báo đã mở thông báo. Việc mở lại tải lại trang, nên muốn thử tiếp phải bấm **Đăng ký thiết bị** lần nữa (trình duyệt dùng lại đăng ký cũ).

Không thấy thông báo: kiểm tra quyền thông báo của trang và của hệ điều hành (macOS: Cài đặt hệ thống → Thông báo → trình duyệt), chế độ Tập trung/Không làm phiền.

### Thử trên điện thoại thật (tùy chọn)

Không bắt buộc: luồng này đã kiểm chứng trên iPhone và Android ở WSM (`docs/research/web-push-wsm/REPORT.md` §1). Agent không chạy bước này.

Điện thoại cần mở trang qua **HTTPS** với chứng chỉ máy tin. Stack dev hiện **không** làm được việc này: Caddy chỉ được publish trên loopback `127.0.0.1:${HTTP_HOST_PORT:-80}`, HTTP thuần (`auto_https off`), nên điện thoại không vào được; vào qua IP LAN bằng HTTP thì trang không phải ngữ cảnh an toàn và báo không hỗ trợ. Hai cách thực tế (repo chưa có cấu hình cho cách nào; chọn origin nào là câu hỏi Q-12 ở `docs/plan/open-questions.md`):

- **Tunnel HTTPS** (ví dụ Cloudflare Tunnel, ngrok, Tailscale Funnel) trỏ vào Caddy của máy dev. Dễ nhất vì chứng chỉ hợp lệ sẵn, nhưng trang lộ ra Internet trong lúc chạy tunnel: chỉ bật khi đang thử, tắt ngay sau đó.
- **TLS trong LAN** bằng `mkcert`: tạo CA cục bộ, cài và tin CA đó trên điện thoại (iOS: cài hồ sơ rồi bật tin cậy trong Cài đặt → Cài đặt chung → Giới thiệu → Cài đặt tin cậy chứng nhận), cho Caddy nghe địa chỉ LAN với chứng chỉ đó và dùng một tên máy phân giải được từ điện thoại.

Với cả hai cách, hiện còn bốn chỗ chặn ở cấu hình dev, cần một PR riêng trước khi thử: (1) Caddy chỉ nhận host `*.spa.localhost`, và tên host mới phải có dòng trong `tenant_domains` (seed chỉ ghi `demo.spa.localhost`), nếu không API trả 404 `TENANT_NOT_FOUND`; (2) API so scheme của `Origin` (`https`) với kết nối Caddy → API (`http`, chưa cấu hình `trust proxy`), nên đăng ký bị từ chối 403 `FORBIDDEN` khi TLS kết thúc trước API; (3) `apps/web/next.config.mjs` không đặt `allowedDevOrigins`, `next dev` chỉ cho `**.localhost`, nên trên host tunnel/LAN các request `/_next/*` và HMR bị chặn, trang không hydrate và nút Đăng ký không làm gì; (4) với cách LAN, `compose.yaml` publish Caddy chỉ trên `127.0.0.1:${HTTP_HOST_PORT:-80}`, phải đổi cả cổng publish đó.

- **Android**: mở bằng Chrome, bấm Đăng ký (cài PWA lên màn hình chính là tùy chọn).
- **iPhone/iPad (iOS 16.4+)**: phải mở bằng Safari → Chia sẻ → **Thêm vào Màn hình chính**, rồi mở app từ biểu tượng đó; trong tab Safari thường, trang báo cần cài trước và không xin quyền.

**Khi thử trên máy thật, không bắn push dồn dập**: dịch vụ push của Apple/Google có thể chặn hoặc hạ ưu tiên, Chrome Android có thể gắn cờ "thông báo rác" mà server không hề biết (WSM: 16 thông báo trong 4 phút không bấm). Chỉ dùng nội dung giả, mỗi lần thử cách nhau vài giây, và bấm vào thông báo nhận được.

### Giới hạn của bản dev

- Đăng ký nằm **trong bộ nhớ** của tiến trình `api`: không có bảng DB, tối đa 20 đăng ký mỗi tenant (đầy thì bỏ cái cũ nhất của chính tenant đó) và 200 cho cả tiến trình, mỗi đăng ký sống **1 giờ**.
- Khởi động lại `api` (`make up` khi đổi cấu hình, `make restart`, lưu file code của API, vì tiến trình chạy `node --watch` tự khởi động lại) là **mất hết** handle: trang báo đăng ký không còn, bấm **Đăng ký thiết bị** lại.
- Không có xác thực, không có người nhận theo quyền, không có chế độ riêng tư theo tenant: handle chỉ chọn được đúng đăng ký mà trình duyệt đó vừa tạo.
- Ngoài `NODE_ENV=development`, `/push-check` là trang **404** (bản build production là 404 tĩnh) và API không có route `/api/dev/push/*`, không tạo bộ gửi và không đọc file khóa.

### Bàn giao production (S1/S3)

Bản dev ở trên **không** được dùng lại cho push thật: không gửi nghiệp vụ nào qua handle dev. Push production (module PUSH, S3; nền xác thực S1) phải có các điểm dưới đây; mỗi điểm mang theo một bài học WSM (`docs/research/web-push-wsm/REPORT.md` §2, đánh số theo bài học).

| Hạng mục | Yêu cầu | Bài học WSM | Sprint |
| --- | --- | --- | --- |
| Lưu subscription | Bảng có `tenant_id` + `user_id`, chủ lấy từ phiên đăng nhập ở server (không từ body); `ENABLE` + `FORCE ROW LEVEL SECURITY` + policy trong cùng migration; mọi truy cập qua `withTenant` (bất biến 1). Endpoint/khóa của subscription không bao giờ ghi log. | — | S1 (bảng, đăng ký) / S3 |
| Đăng xuất | Hủy đăng ký push **trước** khi đăng xuất/hết phiên; server tách subscription khỏi user khi đăng xuất. | 9 | S1 |
| Giới hạn thiết bị | Tối đa N thiết bị mỗi user (WSM: 10), bỏ cái cũ nhất. | 8 | S3 |
| Người nhận theo quyền | Chỉ user **đang** có quyền xem hội thoại, lọc ở server ngay trước khi gửi, gồm phân công đã thu hồi hoặc xóa mềm; có test cho ca vừa bị thu hồi (bất biến 2). Push và realtime dùng cùng bộ lọc. | 13 | S3 |
| Chỉ tin live | Không đẩy push từ đường lấy bù/đồng bộ sau khi gateway kết nối lại (bất biến 4, 5); chặn theo tuổi tin ở server (WSM: 120 s), vì Apple không tôn trọng `TTL: 0`; `TTL` 300 s. | 2, 3 | S3 |
| Chống bão | Cooldown theo người nhận + hội thoại ở server (iOS không gộp thông báo; Chrome gắn cờ rác mà vẫn trả `201`); tra subscription trước, ghi cooldown sau (người không có subscription không bị trừ); theo dõi tỉ lệ bấm. Không dùng `getNotifications` để gộp. | 1, 4, 10 | S3 |
| Van tắt khẩn cấp | Biến env tắt push / hạn mức chấp nhận giá trị `0` (kiểm rỗng tường minh, không `Number(v) \|\| DEFAULT`), có test cho `'0'`. | 11 | S3 |
| Dọn subscription | Gửi lỗi `404`/`410` thì xóa đúng subscription đó; lỗi tạm thời thì giữ; không vòng lặp gửi lại; không lộ thân lỗi của dịch vụ push. | 8 | S3 |
| Chế độ riêng tư | Tenant bật riêng tư thì payload **không chứa** tên người gửi và nội dung (không chỉ ẩn khi hiển thị); tắt thì nội dung qua `safeText` (bất biến 7). `push-payload.ts` đã có nhánh riêng tư; cài đặt theo tenant và chữ hiển thị (Q-13) làm ở S3. | 6 | S3 |
| Đường mở khi bấm | Giữ cách của worker: URL tự dựng từ id đã kiểm, loại thông báo theo danh sách trắng, không lấy URL từ payload. | 5 | S3 |
| Khóa VAPID | Mỗi môi trường một cặp, sinh trên chính server, cất dạng file secret (không env inline, không gửi qua chat/AI), có người giữ và bản sao lưu; mất khóa là mọi subscription chết, iPhone phải cài lại PWA (Q-11). | 7 | trước khi bật production |
| Cài PWA trên iOS | Màn hướng dẫn "Thêm vào Màn hình chính" trước khi xin quyền (`apps/web/lib/push-support.ts`). | 12 | S3 |
