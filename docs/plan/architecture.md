# Kiến trúc hệ thống

Brief: §2, §3, §4, §6, §12, §13 · Trạng thái: đã duyệt · Cập nhật: 2026-10-19

Tài liệu này chốt các lựa chọn kỹ thuật mà brief §2 còn để ngỏ, đủ để chạy S0. Chi tiết từng module viết dần cùng user story và ERD.

## 1. Thành phần

```mermaid
flowchart LR
  subgraph Client
    PWA[Next.js PWA<br/>nhân viên]
    BK[Trang đặt lịch công khai<br/>SSR, không đăng nhập]
  end
  subgraph VN[Server tại Việt Nam]
    CADDY[Caddy]
    API[apps/api<br/>NestJS REST + Socket.IO]
    WK[apps/api worker<br/>BullMQ processors]
    GW[apps/zalo-gateway<br/>zca-js, 1 listener / tài khoản]
    PG[(PostgreSQL 16<br/>RLS)]
    RD[(Redis 7<br/>BullMQ, pub/sub, cache quyền)]
    S3[(Object storage S3<br/>tenants/&lt;id&gt;/…)]
  end
  ZALO[Zalo]
  PUSH[Web Push service<br/>FCM / APNs / Mozilla]

  PWA --> CADDY --> API
  BK --> CADDY
  API <--> PG
  API <--> RD
  WK <--> PG
  WK <--> RD
  WK --> S3
  WK --> PUSH
  GW <--> ZALO
  GW -- sự kiện thô --> RD
  RD -- lệnh gửi theo tài khoản --> GW
  API -. WebSocket .-> PWA
```

- **apps/api**: một codebase NestJS chạy hai vai trò bằng biến môi trường: `api` (HTTP + WebSocket) và `worker` (BullMQ processors: chuẩn hóa tin, tải media, push, campaign, nhắc lịch, relay outbox).
- **apps/zalo-gateway**: service Node riêng, là nơi **duy nhất** import zca-js. Một tiến trình giám sát + mỗi tài khoản Zalo một tiến trình con (ADR 0001): giữ phiên, nhận sự kiện, ghi sự kiện thô vào Redis Stream, nhận lệnh gửi từ hàng đợi theo tài khoản. Không truy cập DB nghiệp vụ trực tiếp ngoài bảng phiên của chính nó (qua `withTenant`).
- **apps/web**: Next.js App Router; dashboard là SPA (TanStack Query), trang đặt lịch công khai render SSR. Service Worker (Workbox) cho cache giao diện và Web Push.
- **packages/shared**: type, schema zod, danh mục quyền `module.action`, mã lỗi.

## 2. Luồng chính

### 2.1 Tin nhắn vào (§6)

```mermaid
sequenceDiagram
  participant Z as Zalo
  participant G as zalo-gateway
  participant R as Redis Stream (bền)
  participant W as worker
  participant DB as Postgres
  participant A as api (Socket.IO)
  participant P as Web Push
  Z->>G: sự kiện tin nhắn
  G->>R: XADD channel_events (tenant_id, channel_account_id, raw)
  G-->>Z: (không chờ xử lý)
  W->>R: XREADGROUP
  W->>DB: withTenant: insert channel_events_raw, messages ON CONFLICT (channel_account_id, zalo_msg_id) DO NOTHING
  W->>DB: tìm/tạo customer + conversation, áp quy tắc chỉ định
  W->>DB: outbox: message.received
  W->>R: XACK (chỉ sau commit)
  W->>A: publish t:<tenant>:conversation:<id>
  A-->>A: lọc user có quyền xem hội thoại
  W->>P: push cho user có quyền nhưng không đang mở hội thoại
```

- Sự kiện chỉ `XACK` sau khi transaction commit, nên worker chết giữa chừng thì sự kiện được xử lý lại; unique `(channel_account_id, zalo_msg_id)` chống trùng.
- Media tải về S3 bằng job riêng, không chặn việc hiện tin.
- Kết nối lại: mỗi lần `connected`, tiến trình con gọi `requestOldMessages` (spike: trả mọi tin kể từ lúc tài khoản được kết nối) và đưa vào cùng stream; chống trùng lo phần còn lại. Dò sống mỗi 60 giây bằng chính lệnh này để phát hiện socket chết (ADR 0001).

### 2.2 Tin nhắn ra (§6, §10)

API kiểm quyền → ghi `messages` trạng thái `queued` → job vào hàng đợi BullMQ **theo tài khoản Zalo** (`send:<channel_account_id>`, concurrency 1, giãn cách ≥ 2 giây + ngẫu nhiên < 1 giây, không trần tin/giờ/ngày chung (A16, S15-13); campaign thêm hạn mức khách chưa kết bạn) với hai mức ưu tiên: chat tay cao, campaign thấp → gateway gửi → cập nhật `sent`/`failed` → realtime về giao diện (optimistic UI đã hiện "đang gửi").

### 2.3 Đặt lịch qua link (§8)

Nhân viên tạo `booking_links` (token ngẫu nhiên, gắn khách + cơ sở, hết hạn 7 ngày) → khách mở trang SSR, chọn khung giờ (tính từ ca làm − lịch đã nhận − nghỉ − dọn phòng) → giữ chỗ 15 phút → `appointments` trạng thái `pending` → push cho quản lý → duyệt/đề xuất giờ/từ chối → tin Zalo kết quả qua hàng đợi gửi → nhắc lịch bằng job hẹn giờ (24h, 2h).

Tự đóng lịch quá ngày (S28-06, Q-97): tiến trình `api` có bộ lập lịch, mỗi 60 giây đưa job `booking.appointment_past_due` của từng tenant vào hàng đợi `maintenance` (mã job theo tenant + khung 15 phút nên không trùng; `spa_platform` chỉ đọc id tenant). Worker đóng theo lô các lịch đã qua ngày hẹn (giờ Việt Nam) với actor `system`, không gửi tin cho khách.

Đóng số dư cấp quá hạn (S32-07): tiến trình `api` có bộ lập lịch, mỗi 60 giây và từ 00:05 giờ Việt Nam đưa job `customer_balance.expire` của từng tenant vào hàng đợi `maintenance` (mã job theo tenant + ngày nên không trùng; `spa_platform` chỉ đọc id tenant). Worker ghi `grant_close`/`expired` cho phần còn lại của từng khoản cấp quá hạn, mỗi khoản một transaction kèm audit, actor `system`; tenant tạm ngưng và cơ sở lưu trữ vẫn đóng vì đây chỉ là ghi sổ. Số dư đã đúng khi job chưa chạy.

## 3. Cấu trúc thư mục

```
apps/
  api/
    src/
      main.ts                 # role=api | worker
      platform/               # db (withTenant, pool), crypto, config, logger, queue, outbox, errors
      modules/                # auth, rbac, tenant, branch, user, channel, chat, customer,
                              # booking, schedule, campaign, notification, audit, inventory, admin
      db/schema/              # Drizzle schema
    db/migrations/            # SQL migration (drizzle-kit + RLS viết tay)
    openapi.json              # sinh từ code, commit
    test/                     # test tích hợp
  web/                        # Next.js PWA
  zalo-gateway/
    src/
      channel/                # MessagingChannel adapter zca-js
      supervisor/             # fork / khởi động lại tiến trình con theo tài khoản
      session/                # tiến trình con: đăng nhập, lưu/khôi phục phiên (mã hóa) — R3
  mobile/                     # Phase 2
packages/
  shared/                     # zod schema, permission catalog, error codes, API client sinh ra
deploy/
  docker/                     # Dockerfile từng app, init Postgres roles
  server/                     # compose + Caddyfile production
```

Ranh giới module: module chỉ gọi nhau qua service được export; sự kiện xuyên module đi qua outbox. Lint chặn import `zca-js` ngoài `apps/zalo-gateway`.

- Module `inventory` (S8): danh mục, kho, tồn theo lô, phiếu, đơn đặt hàng, định mức và tự trừ qua `appointment.completed`.
- Job BullMQ `inventory.reconcile` và `inventory.alert`: đối soát tự trừ và cảnh báo kho; envelope có `tenantId`, worker qua `withTenant` (`permissions.md` §7.11, `erd.md` quyết định 63–64).

## 4. Multi-tenant và phân quyền

- **Phân giải tenant:** theo `Host` (subdomain `<slug>.<domain gốc>` hoặc tên miền riêng trong `tenant_domains`), cache trong tiến trình có TTL. Chế độ `DEPLOYMENT_MODE=single_tenant` cho bản cài riêng.
- **RLS:** mỗi request/job mở transaction, `set_config('app.tenant_id', $1, true)`, policy `tenant_id = current_setting('app.tenant_id')::uuid`. Thiếu biến → `current_setting` báo lỗi → truy vấn lỗi (fail closed).
- **Role DB:** `spa_migrator` (sở hữu bảng, chạy migration), `spa_app` (API + worker, không `BYPASSRLS`), `spa_relay` (chỉ đọc/đánh dấu `outbox_events` của mọi tenant, ngoại lệ (1) của bất biến 1), `spa_platform` (Super Admin, ngoại lệ (3) của bất biến 1: bảng toàn hệ thống, đọc chéo chỉ `tenants`/`subscriptions`, không đọc dữ liệu khách). `spa_gateway` (Zalo gateway: chỉ `EXECUTE` hàm liệt kê + quyền cột trên `channel_accounts`/`tenant_encryption_keys` dưới RLS; ngoại lệ bất biến 1 đã chốt ở Q-21 (a)).
- **RBAC có phạm vi:** quyền `module.action` + scope `all|branch|assigned|own`, gán theo `user_branch_roles`. Guard NestJS nạp quyền từ cache Redis theo phiên (xóa khi role đổi), repository nhận `Scope` để thêm điều kiện `branch_id` / người phụ trách. Chi tiết: `permissions.md`.
- **Nhiều cơ sở** (S15, [ADR 0003](adr/0003-multi-branch-zalo.md)): phạm vi `branch` của chat/kênh theo danh sách Zalo của cơ sở; khách thuộc tenant, không cơ sở chính (A7; cột đã xóa ở migration 0100, S15-07); lịch và báo cáo theo nơi diễn ra lịch; gộp khách theo `globalId` trong tenant.
- **Đăng nhập:** SĐT/email + mật khẩu (argon2id), OTP tuỳ chọn, JWT access ngắn hạn (15 phút) + refresh token xoay vòng lưu DB (thu hồi được → đăng xuất từ xa).

## 5. Triển khai

- Dev: `compose.yaml` gồm `postgres`, `redis` (Valkey), `minio`, `caddy`, `api`, `worker`, `web`, `zalo-gateway` (profile `zalo`), `tools`. Web ở `http://<tenant>.spa.localhost`.
- Production: Docker Compose trên VPS/cloud tại Việt Nam (Viettel IDC, VNPT, FPT, CMC…), Caddy TLS, image `linux/amd64` build từ CI. Gateway scale ngang bằng cách chia tài khoản Zalo theo instance (Phase 1: 1 instance, giới hạn ~300 phiên).
- Sao lưu: `pg_dump` hằng ngày + WAL archiving (PITR 7 ngày); bucket S3 bật versioning.
- Bảo trì phân vùng (S0-07c, S2-05a, S2-10): hai cặp systemd service/timer độc lập (`spamkt-audit-partitions` và `spamkt-tenant-partitions`, `deploy/server/systemd/`, `Persistent=true`) chạy hằng ngày bằng `spa_migrator` từ image postgres, trên DB đang chạy (không bật postgres, không cần repo). Audit gọi `audit_logs_maintenance(2)` (0005); tenant gọi `tenant_partitions_maintenance(2, false, 30)` (0038), cũng gỡ raw hết hạn nhưng không bao giờ gỡ tháng trước; check-only không gỡ. Mỗi service failed là một cảnh báo riêng; audit lỗi không chặn tenant. Cài và bật cả hai timer theo `deploy/server/README.md`. Hàm tenant chỉ cho owner của bảng cha chạy ensure, tạo tháng UTC hiện tại đến +3 và thêm tháng trước cho raw để nhận Redis backlog. Runway hiện tại vẫn là 3; timeout khóa (55P03) chỉ cảnh báo, lỗi khi runway dưới 2, DB không kết nối được, sai đăng nhập, thiếu hàm hoặc phân vùng sai hình dạng. Không có phân vùng mặc định. Make dùng macro chung, kiểm/gọi audit trước rồi mới kiểm/gọi tenant: thiếu 0038 vẫn gia hạn audit rồi báo mã 5; mỗi hàm có sẵn vẫn chạy, mã tổng hợp lấy giá trị lớn nhất trong 0/2/3/4/5/6 (6 lỗi bảo trì khác).
- Checklist nâng cấp Postgres (bản major): chạy `make test-sql`. Hàm tạo phân vùng audit (0005) và tenant (0034) dựa vào hành vi không có trong tài liệu của `RI_Initial_Check` (bỏ truy vấn kiểm FK khi user không có SELECT trên bảng con); nếu bản mới đổi hành vi này, ATTACH lỗi 42704 khi không có tenant context, bước 0 của `apps/api/test/db/audit-partitions.test.sql` và `apps/api/test/db/tenant-partitions.test.sql` bắt được.
- Giám sát: Sentry (lỗi), Prometheus + Grafana (độ trễ tin, số phiên Zalo sống, tỉ lệ gửi lỗi), Loki (log). Cảnh báo khi phiên rớt hoặc tỉ lệ lỗi gửi tăng.

## 6. Phi chức năng (§13)

| Mục tiêu | Cách đạt |
| --- | --- |
| Tin hiện < 2 s p95, push < 5 s | Gateway không chờ xử lý; worker xử lý stream ngay; Socket.IO + Redis adapter |
| 0 tin mất | Stream bền + `XACK` sau commit + unique chống trùng + bù tin khi reconnect |
| API p95 < 300 ms | Phân trang cursor, index `(conversation_id, sent_at desc)`, `messages` partition theo tháng |
| PWA < 2 s trên 4G | Workbox precache shell, ảnh qua thumbnail |
| Quy mô 300 tài khoản Zalo, 1 triệu tin/tháng | Gateway một tiến trình nhiều phiên, scale ngang theo nhóm tài khoản |

## 7. Rủi ro zca-js (§3)

PoC kỹ thuật đã xong ở workshopman-crm (`docs/research/zca-spike/REPORT.md`): zca-js 2.2.0 dùng được, 3 lỗi đã có cách xử lý (ADR 0001). Ghim phiên bản; mọi thứ của zca-js nằm sau `MessagingChannel`; dò sống 60 s, khởi động lại tiến trình con khi lỗi; bảng "sức khỏe kết nối"; phiên mã hóa. Còn phải đo với spa thật (cổng PoC §14): chạy ổn 7 ngày không mất tin, hạn mức gửi cho khách chưa kết bạn (Q-01), `uid` giữa hai tài khoản (Q-07).

## 8. Quyết định (ADR tóm tắt)

Mỗi dòng là một quyết định. Khi cần đổi, thêm file `adr/NNNN-<tên>.md` và cập nhật bảng.

| # | Quyết định | Lý do | Phương án loại |
| --- | --- | --- | --- |
| 1 | Monorepo npm workspaces, TypeScript toàn stack, Node 24 LTS | zca-js chạy trên Node; chia sẻ type/zod giữa api, web, gateway, mobile (§2) | Go/Java cho lõi (brief §2 phương án thay thế) |
| 2 | NestJS cho API + worker cùng codebase | Module hóa rõ, DI, guard cho RBAC, WebSocket gateway có sẵn | Express/Fastify thuần |
| 3 | **Drizzle ORM** + `pg`, migration SQL bằng drizzle-kit, RLS viết tay trong migration | Transaction tường minh để `SET LOCAL app.tenant_id` cho RLS; SQL migration đọc được | Prisma (RLS cần interactive transaction, khó kiểm soát kết nối) |
| 4 | BullMQ trên Redis; hàng đợi gửi theo tài khoản Zalo, rate limiter + ưu tiên | Rate limit, retry, job hẹn giờ có sẵn (§2) | pg-boss |
| 5 | Redis Stream cho sự kiện Zalo thô | Bền, consumer group, `XACK` sau commit | Gọi thẳng API từ gateway |
| 6 | Socket.IO + Redis adapter | Realtime nhiều instance (§2) | SSE |
| 7 | Gateway Zalo là service riêng sau `MessagingChannel`, mỗi tài khoản một tiến trình con — chi tiết [ADR 0001](adr/0001-zalo-gateway-zca.md) | Cô lập lỗi, phục hồi bằng khởi động lại đã kiểm chứng trong spike, chừa `zalo_oa` (§3) | Import zca-js trong api; một container mỗi tài khoản |
| 8 | Mã hóa phong bì AES-256-GCM, khóa dữ liệu theo tenant, master key qua `KeyProvider` (env/secret file, KMS sau) | Cookie Zalo và dữ liệu da/sức khỏe (§13) | pgcrypto |
| 9 | Auth: argon2id, JWT access 15 phút + refresh token xoay vòng lưu DB | Đăng xuất từ xa khi nhân viên nghỉ (§5) | Session cookie thuần |
| 10 | OpenAPI sinh từ code (`@nestjs/swagger`), client TS bằng `openapi-typescript` + `openapi-fetch` | Một nguồn sự thật, CI kiểm lệch | Spec viết tay trước |
| 11 | Vitest cho mọi package; test tích hợp dùng Postgres/Redis của Compose | Nhanh, cùng cấu hình ESM | Jest, testcontainers |
| 12 | Mọi lệnh chạy trong Docker qua `make` | Máy host không cần toolchain; agent chạy trong worktree với cổng riêng | Cài Node trên host |
| 13 | App khách hàng là PWA riêng `apps/customer-web` ở `/khach/` trên subdomain tenant, phiên khách tách khỏi nhân viên — chi tiết [ADR 0002](adr/0002-customer-app.md) | Chủ dự án chốt làm app khách ở Phase 1 (D1–D12, U1–U16, `decisions/2026-12-07-customer-app-owner-answers.md`); tách bundle, SW, phiên của hai đối tượng | Gộp vào `apps/web`; subdomain riêng cho khách; OTP SMS |
| 14 | Nhiều cơ sở: bảng nối Zalo–cơ sở n–n, khách toàn spa, gộp theo globalId — chi tiết [ADR 0003](adr/0003-multi-branch-zalo.md) | A7–A17 (07/12/2026) | Mỗi cơ sở một dòng channel_accounts chung phiên |

## 9. App khách hàng (S10)

Quyết định phạm vi: [`decisions/2026-12-05-customer-app.md`](decisions/2026-12-05-customer-app.md) (D1–D12, chủ dự án 05/12/2026). Kiến trúc: [ADR 0002](adr/0002-customer-app.md). Tóm tắt:

- **Thành phần mới:** `apps/customer-web` (Next.js, `basePath: '/khach'`, service Compose `customer-web`), Caddy chuyển `/khach*` tới đó; `apps/api` thêm module `portal` (API công khai `/api/portal/public/*`, API khách `/api/portal/me/*`, đăng nhập `/api/portal/auth/*`) và cài đặt `MessagingChannel` loại `app` trong `modules/channel/app` (không qua `apps/zalo-gateway`).
- **Tenant theo Host** như mọi request; không nhận spa ID từ client. Mọi truy vấn của khách chạy trong `withTenant` **và** lọc theo `customer_id` của phiên khách.
- **Luồng đăng nhập:** khách nhập SĐT → (nếu khớp khách có hội thoại Zalo) tin hệ thống chứa link một lần vào hàng đợi `send-<tài khoản Zalo>` ưu tiên thấp hơn chat tay → khách bấm link → phiên 90 ngày (cookie `spa_portal`, `Path=/api/portal`). Phản hồi không lộ SĐT có trong CRM.
- **Tin app:** khách gửi → ghi `messages` + outbox `message.received` cùng transaction → hộp chat nhân viên như Zalo; nhân viên trả lời → hàng đợi `send-<tài khoản app>` → `AppChannel` → push khách.
- **Sự kiện:** `appointment.completed` thêm handler trừ buổi gói liệu trình (ghép cùng handler campaign và kho); thông báo lịch cho khách qua Web Push khách (bảng đăng ký riêng).
- **Hết hạn gói (S31-04):** từ 00:05 giờ Việt Nam, `api` enqueue mỗi tenant một job `customer_package.expire` mỗi ngày (hàng đợi `maintenance`, idempotent; trễ thì tự bù). Job trừ bù các lịch đã hoàn thành trong hạn rồi mới đóng gói quá hạn; cùng transaction với sổ ghi audit `customer.package_expired` và outbox `package.expired` v1 `{packageId, customerId}`. Cùng job này, **trước** phần đóng gói, ghi outbox `package.expiring` v1 `{packageId, customerId, daysBefore: 7|1, expiresOn}` cho gói `active` (S31-06): cửa sổ còn 6–7 ngày và 0–1 ngày trước ngày cuối dùng được (ngày giờ Việt Nam), mỗi gói mỗi mốc đúng một lần nhờ cột đánh dấu `expiring_7_at`/`expiring_1_at`, đặt cột và ghi sự kiện trong cùng transaction; payload chỉ có id, số và ngày. Consumer của `package.expiring` ghi danh chủ gói vào campaign `event` trigger `package_expiring` đang chạy; `campaign.tick` quét mốc trong 24 giờ qua để bù sự kiện bị lỡ; gửi qua đúng đường recipient → vòng nạp → hàng đợi theo tài khoản, không có đường gửi mới (`erd.md` quyết định 100).
- **Hai service worker cùng nguồn gốc:** nhân viên phạm vi `/` bỏ qua `/khach*`; khách phạm vi `/khach/`, không cache API/dữ liệu da.
