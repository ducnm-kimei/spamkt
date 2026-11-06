# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Dự án

**spamkt** (Spa Marketing) là nền tảng SaaS multi-tenant giúp chuỗi spa chăm sóc khách qua Zalo: hộp chat Zalo tập trung, hồ sơ khách hàng, đặt lịch qua link, lịch làm việc KTV/bác sỹ và campaign tự động. Trọng tâm Phase 1 là **hộp chat Zalo**: không mất tin, phân quyền ai được chat với khách nào, push về điện thoại trong vài giây.

- **Tài liệu gốc:** `docs/brief/brief-spa-marketing-2026-10-17.md`. Khi có mâu thuẫn, brief là chuẩn. Brief đánh số mục §1–§14; dẫn chiếu theo số mục đó (ví dụ "§6").
- **Trạng thái:** repo vừa khởi tạo (17/10/2026). Chưa có code ứng dụng. PoC kỹ thuật zca-js đã làm ở workshopman-crm (08/10/2026), kết quả + code spike ở `docs/research/zca-spike/`, quyết định ở `docs/plan/adr/0001-zalo-gateway-zca.md`. Web Push (PWA, iPhone + Android) đã chạy production ở WSM; bài học + code tham khảo ở `docs/research/web-push-wsm/`. Bộ tài liệu kế hoạch ở `docs/plan/` (kiến trúc nháp, task S0); user story, ERD chi tiết, wireframe chưa viết. Chủ dự án đã duyệt `docs/plan/architecture.md`, ADR 0001 và `docs/plan/tasks/S0.md` (19/10/2026; S0 chạy chế độ merge `owner`). Việc tiếp theo: `make cook T=S0`.
- **Ngôn ngữ:** giao diện và tài liệu nghiệp vụ viết tiếng Việt (chuẩn bị sẵn i18n); code, tên định danh và commit viết tiếng Anh.

## Lệnh phát triển

Mọi lệnh chạy trong Docker (macOS dùng OrbStack). Máy host chỉ cần Docker; không cài Node/Postgres trên host để chạy app. Stack dev do task S0-01 dựng; trước đó các lệnh dưới đây chưa chạy được.

- `make up` / `make down` / `make logs s=api` / `make ps`: chạy stack dev. Web ở `http://<tenant>.spa.localhost`, API ở `/api/*` và `/healthz`.
- `make test` (Vitest bằng `spa_app`, rồi `make test-sql`: các file `apps/api/test/db/*.test.sql` chạy bằng `spa_migrator` trong service `migrate`, cùng các fixture catalog chạy bằng `spa_migrator` và superuser `postgres`, luôn rollback), `make lint`, `make fmt`, `make gen` (OpenAPI → client TS), `make migrate`, `make seed` (chỉ dev), `make psql` (vào DB bằng role `spa_app`, RLS có hiệu lực), `make web-check`.
- `make audit-partitions` / `make audit-partitions-check`: gọi `audit_logs_maintenance()` bằng `spa_migrator` trên DB đang chạy (không tự bật postgres): tạo trước phân vùng `audit_logs` (tháng UTC hiện tại + 3, idempotent; timeout khóa chỉ là cảnh báo) rồi kiểm số tháng còn lại (`AUDIT_MIN_MONTHS`, mặc định 2). Mã thoát: 0 ổn, 2 DB không kết nối được, 3 còn dưới ngưỡng, 4 sai đăng nhập/quyền, 5 DB chưa migrate 0005, 6 lỗi khác. `make migrate` tự chạy bước này, rồi kiểm catalog RLS/quyền theo role (cùng bộ kiểm với test, lỗi thì dừng; chạy riêng: `make catalog-gate`); `make test` chạy thêm `test-migrate-gate` trên DB nháp. Production: systemd timer ở `deploy/server/systemd/` (unit lỗi = cảnh báo).
- `make zalo-spike` / `make zalo-logs` / `make zalo-reset`: spike Zalo (S0-10), **chỉ tài khoản Zalo thử nghiệm**.
- Cấu hình host/proxy của API (`.env`): `PLATFORM_HOST` (host Super Admin, dev `admin.spa.localhost`, production `admin.spa-co.shop`), `TENANT_ROOT_DOMAIN` (dev `spa.localhost`, production `spa-co.shop`), bắt buộc ở production cho `APP_ROLE=api`; `TRUST_PROXY` (mặc định tắt) phải đặt bằng địa chỉ Caddy ở production, không thì mọi request ghi bị 403. Mật khẩu `spa_platform` (`DB_PLATFORM_*`) chỉ cấp cho `api`, `tools`, `seed`.
- Chạy stack riêng trong git worktree: đặt `COMPOSE_PROJECT_NAME=spa-<task>` và cổng riêng trong `.env` của worktree.
- **Luồng tự động** (`/cook S0`, skill `cook`): Claude điều phối, Codex lập kế hoạch (chỉ đọc), agent Claude thực thi trong worktree, review bằng skill `code-review`, merge vào **`dev`**. Quy trình: `docs/plan/workflow/agent-workflow.md`; chuẩn xong: `docs/plan/workflow/definition-of-done.md`; task: `docs/plan/tasks/<sprint>.md`. Mọi PR vào `dev`; chỉ chủ dự án merge `dev` → `main`.
- `make cook T=S0` (hoặc `T=S0-03`): chạy luồng tự động ở phiên nền với Remote Control (`cook-S0`), tự tiếp tục khi Claude hết limit (`agent-workflow.md` §10a). Chủ dự án điều khiển từ app Claude trên điện thoại: `merge #N`, `sửa #N: …`, `trạng thái`, `dừng`, `tiếp tục`.
- `make cook-status` / `make cook-check`: xem tiến độ cook / kiểm tra công cụ.

## Tech stack (theo §2, chốt chi tiết ở `docs/plan/architecture.md`)

- **TypeScript toàn stack**, Node.js 24 LTS (cùng bản spike zca-js đã chạy). Monorepo npm workspaces: `apps/api` (NestJS, REST + WebSocket), `apps/web` (Next.js PWA), `apps/zalo-gateway` (service riêng chạy zca-js), `packages/shared` (type, schema zod, danh mục quyền). Phase 2: `apps/mobile` (React Native + Expo).
- DB: **PostgreSQL 16**, shared database, `tenant_id` trên mọi bảng nghiệp vụ, **Row-Level Security**. Truy cập bằng **Drizzle ORM** + `pg` (đề xuất trong `architecture.md`; lý do: cần `SET LOCAL` trong cùng transaction cho RLS).
- Hàng đợi: **BullMQ** trên Redis 7 (dev dùng Valkey). Realtime: **Socket.IO** + Redis adapter.
- File: S3-compatible đặt tại Việt Nam (dev dùng MinIO), key bắt đầu bằng `tenants/<tenant_id>/`.
- Push: Web Push (VAPID) + Service Worker (Workbox) ở Phase 1; FCM/APNs ở Phase 2.
- Triển khai: Docker Compose, server đặt tại Việt Nam, Caddy làm reverse proxy.

## Bất biến nghiệp vụ: không được vi phạm

Đây là những quy tắc dễ bị làm sai nhất; làm sai thì rò dữ liệu khách của spa hoặc làm khóa tài khoản Zalo của spa.

1. **Cách ly tenant bằng RLS** (§4). Mọi bảng nghiệp vụ có `tenant_id uuid not null`, bật `ENABLE` + `FORCE ROW LEVEL SECURITY`, policy theo `current_setting('app.tenant_id')` tạo **trong cùng migration**. App kết nối bằng role `spa_app` (không superuser, không `BYPASSRLS`, không sở hữu bảng). Mọi truy cập dữ liệu tenant đi qua `withTenant(tenantId, fn)` (mở transaction, `set_config('app.tenant_id', …, true)`); thiếu tenant thì truy vấn **lỗi**, không trả rỗng. Job nền và Zalo gateway cũng vậy. Chỉ có ba ngoại lệ: (1) role `spa_relay` chỉ được đọc và đánh dấu `published_at` trên `outbox_events` của mọi tenant (không bảng nào khác), dùng bởi relay outbox; (2) bảng định tuyến `tenant_domains` (chỉ hostname → `tenant_id`) không bật RLS, `spa_app` không có quyền trên bảng và chỉ tra qua hàm `lookup_tenant(host)` trả `tenant_id`; `spa_platform` chỉ `SELECT` (thu `INSERT/DELETE` ở migration 0030, S1-16o): hostname chỉ được thêm/gỡ bởi `provision_tenant` và hàm thêm/gỡ tên miền đã duyệt; (3) role `spa_platform` của Super Admin (không superuser, không `BYPASSRLS`, không sở hữu bảng), chỉ dùng qua `withPlatform(fn)` (không đặt tenant) và `withPlatformTenant(tenantId, fn)` (đặt `app.tenant_id` cho đúng một tenant đích; mọi ghi chịu `WITH CHECK` của policy tenant thường, nên chỉ ghi được vào tenant đích), chỉ trong `modules/platform`, seed dev và fixture test (lint chặn chỗ khác). Quyền đúng bảng `docs/plan/erd.md` §2, test catalog chặn mọi quyền ngoài danh sách: đọc chéo tenant chỉ `SELECT` trên `tenants` và `subscriptions` (Q-14 (a); policy `FOR SELECT`), ngoài bảng định tuyến `tenant_domains` của ngoại lệ (2); **không ghi trực tiếp vào bảng nào có `tenant_id`** (`INSERT` trên `tenants` thu ở migration 0027; `UPDATE status, name` trên `tenants` và `INSERT/UPDATE` trên `subscriptions` thu ở migration 0029, S1-16n2); **mọi ghi vào dữ liệu của tenant chỉ qua các hàm `SECURITY DEFINER` đã duyệt**: `provision_tenant(...)` (chỉ tạo tenant **mới**, từ chối id/slug đã có, không bao giờ sửa tenant cũ), hàm vòng đời tenant (tạm ngưng, kích hoạt lại, mốc cắt phiên), đổi gói/hạn mức, đổi tên miền, cấp lại link kích hoạt cho đúng chủ sở hữu đang `invited` ban đầu, và ghi `audit_logs`/`outbox_events` với actor `platform`. Mọi hàm loại này có `search_path` cố định, chủ sở hữu là `spa_migrator`, có test âm (catalog, quyền `EXECUTE`, giả mạo ngữ cảnh), `spa_platform` chỉ có `EXECUTE`. Mọi thao tác nền tảng lên một tenant ghi audit ở **cả hai nơi** trong cùng một transaction với thao tác gốc: `audit_logs` của tenant (actor `platform`) và `platform_audit_logs` (Q-17 (a)). Tenant bị tạm ngưng thì đăng nhập, refresh và phiên cũ bị chặn (mốc cắt phiên vĩnh viễn: phiên cũ không sống lại khi kích hoạt lại), còn listener Zalo vẫn nhận và lưu tin (Q-19 (a), bất biến 4); việc trên phiên/nhân viên của tenant (ví dụ thu hồi phiên bền khi tạm ngưng) do `spa_app` xử lý sự kiện outbox trong `withTenant`. `spa_platform` không đọc khách, tin nhắn, nhân viên hay bảng nghiệp vụ nào khác, không đăng nhập thay user.
2. **Phân quyền có phạm vi kiểm ở server** (§5). Quyền = `module.action` trong phạm vi `all` → `branch` → `assigned` → `own`. Mọi endpoint, truy vấn danh sách, sự kiện WebSocket và Web Push đều lọc theo quyền + phạm vi. Thiếu quyền chức năng → 403; bản ghi ngoài phạm vi hoặc tenant khác → 404. Push và realtime chỉ gửi tới user **có quyền xem hội thoại đó**.
3. **Không leo thang quyền** (§5). Người tạo/sửa role không cấp được quyền hay phạm vi lớn hơn của chính mình. Role "Chủ sở hữu" không sửa/xóa được; mỗi tenant luôn còn ít nhất 1 chủ sở hữu. Kết nối / quét QR lại / gỡ tài khoản Zalo **chỉ** Chủ sở hữu, không cấp được cho role khác. Quyền nhạy cảm (`customer.export`, xem SĐT đầy đủ, xóa hội thoại) tách riêng, mặc định tắt cho Sale/KTV. Đổi quyền thì xóa cache quyền ngay.
4. **Không mất tin nhắn** (§6). Sự kiện Zalo thô được ghi vào hàng đợi bền **trước** khi xử lý. Xử lý idempotent theo unique `(channel_account_id, zalo_msg_id)`. Sau khi kết nối lại phải bù tin bị lỡ; tin gửi từ điện thoại Zalo của spa cũng được đồng bộ (đánh dấu "gửi từ thiết bị khác").
5. **zca-js bị cô lập** (§3, ADR 0001). Chỉ `apps/zalo-gateway` được import zca-js. Lõi chỉ biết interface `MessagingChannel` (nhận, gửi, tải media, trạng thái phiên), có sẵn chỗ cho `zalo_oa`. Mỗi tài khoản Zalo một tiến trình con; lỗi một phiên chỉ khởi động lại phiên đó. zca-js ghim `2.2.0`; nâng cấp phải chạy lại danh sách kiểm chứng của spike. Ba quy tắc từ spike là bắt buộc: thoát và khởi động lại khi listener đóng bất thường; dò sống mỗi 60 giây bằng `requestOldMessages` và lấy bù sau mỗi lần kết nối; ghép tin gửi đi theo `external_message_id` theo cả hai thứ tự (echo có thể tới trước `msgId`). Zalo ID luôn lưu kèm `channel_account_id`; **không gộp khách theo Zalo ID giữa hai tài khoản** cho tới khi kiểm chứng (`open-questions.md` Q-07).
6. **Mọi tin gửi đi qua hàng đợi theo tài khoản Zalo** (§6, §10). Tuần tự, rate limit theo tin/giờ và tin/ngày, độ trễ ngẫu nhiên; tin chat tay ưu tiên hơn tin campaign. Không có đường gửi nào bỏ qua hàng đợi. Campaign kiểm ở server: khung giờ cho phép, tần suất tối đa mỗi khách, danh sách không nhận (`opt_outs`), bỏ qua khách đang có hội thoại mở hoặc vừa được nhắn tay trong 24h, hạn mức thấp hơn cho khách chưa kết bạn, tự tạm dừng khi tỉ lệ lỗi vượt ngưỡng. Chỉ gửi cho khách có trong CRM; không có tính năng nhập danh sách số lạ để nhắn.
7. **Dữ liệu nhạy cảm** (§7, §13). Cookie/phiên Zalo mã hóa AES-256-GCM (khóa từ secret/KMS qua `KeyProvider`), cột có hậu tố `_enc`. Dữ liệu da/sức khỏe (tình trạng da, dị ứng, chống chỉ định, ghi chú bác sỹ, ảnh trước/sau) có quyền riêng, **ghi log mỗi lần xem**, cần đồng ý của khách (`consents`). SĐT hiển thị dạng che (`09xx xxx 123`) nếu không có quyền xem đầy đủ. Không log cookie, token, mật khẩu, SĐT đầy đủ hay dữ liệu da/sức khỏe. Push trên màn hình khóa không hiện nội dung khi tenant bật chế độ riêng tư.
8. **Audit log append-only, cùng transaction** (§5, §13). Ghi qua outbox trong cùng transaction với thao tác gốc; `REVOKE UPDATE, DELETE` khỏi `spa_app` + trigger chặn sửa; phân vùng theo tháng. Bắt buộc log: đổi quyền/role, kết nối/gỡ Zalo, xem dữ liệu da/sức khỏe, xuất danh sách khách, xóa hội thoại, đăng nhập, đổi cấu hình campaign.
9. **Tồn kho = tổng phiếu nhập/xuất** (§11). `stock_movement` là sổ cái append-only; `stock_balance` chỉ được cập nhật từ movement, không có API sửa tay số tồn. Phase 1 chỉ có schema + API skeleton.
10. **Dữ liệu ở Việt Nam, test không gọi dịch vụ thật** (§13). Server, DB, object storage đặt tại Việt Nam. Test và agent không gọi Zalo thật (dùng `FakeChannel`); spike Zalo chỉ dùng tài khoản thử nghiệm. Lưu UTC, hiển thị `Asia/Ho_Chi_Minh`.

## Nguyên tắc thiết kế

- **Multi-tenant 2 cấp** (§4): Tenant = thương hiệu spa, Branch = cơ sở. Khách thuộc tenant, có "cơ sở chính" và lịch sử ở cơ sở khác. Một user có role khác nhau ở từng cơ sở (`user_branch_roles`). Mỗi cơ sở kết nối đúng 1 tài khoản Zalo, nhưng schema giữ quan hệ 1–n và giới hạn bằng cấu hình.
- **Khách hàng**: một hồ sơ duy nhất trong tenant, `customers` 1–n `customer_identities` (SĐT, Zalo ID); gộp trùng theo SĐT / Zalo ID (§7). Custom field lưu JSONB.
- **Lịch hẹn**: máy trạng thái §8 (Chờ duyệt → Đề xuất giờ khác / Đã xác nhận / Từ chối → Đã check-in → Đang làm → Hoàn thành / Đã hủy / Vắng mặt), lưu `appointment_status_history`. Giữ chỗ tạm 15 phút khi khách chọn giờ. Khả dụng = ca làm − lịch đã nhận − nghỉ − thời gian dọn phòng. Sửa lịch dùng khóa lạc quan theo `version`. Tự duyệt thiết kế sẵn nhưng mặc định tắt.
- **Sự kiện miền** (`appointment.completed`, `message.received`, …) phát qua outbox để campaign theo sự kiện và kho (Phase 2) gắn vào mà không sửa lõi.
- **Hiệu năng** (§2, §13): phân trang cursor, virtual list 30–50 tin/lần, optimistic UI khi gửi; tin khách gửi hiện trên dashboard < 2 giây p95, push < 5 giây; API p95 < 300 ms; mở PWA < 2 giây trên 4G.
- Khóa chính UUID v7. Mọi bảng nghiệp vụ có `tenant_id`, `created_at`, `updated_at`; bảng thuộc cơ sở có `branch_id`. Bảng `messages` partition theo tháng.

## Phạm vi theo phase (§1)

- **Phase 1 (Web + PWA):** đăng nhập, multi-tenant, RBAC + custom role; chat Zalo (zca) + Web Push; CRM khách hàng; đặt lịch qua link + duyệt; lịch làm việc KTV/bác sỹ; campaign cơ bản (broadcast, theo sự kiện, drip, tái kích hoạt); kho chỉ có schema + API skeleton; Super Admin (tenant, gói cước theo số cơ sở, sức khỏe phiên Zalo).
- **Ngoài phạm vi Phase 1:** thanh toán online, POS, hoa hồng, kế toán.
- **Phase 2:** app React Native (nhân viên + khách hàng), push FCM/APNs, kho đầy đủ, Zalo OA/ZNS, A/B test campaign, check-in ca, tích điểm, thanh toán.

Không triển khai sớm tính năng Phase 2. Tuy vậy, lõi phải gắn được chúng vào sau mà không sửa lại (ví dụ: `MessagingChannel` chừa `zalo_oa`; quyền `inventory.*` có sẵn trong danh mục).

## Câu hỏi còn mở

Brief ghi đã chốt hết, chỉ còn đo hạn mức gửi cho khách chưa kết bạn trong PoC. Từ spike zca-js còn hoãn: `uid` của cùng một người giữa hai tài khoản Zalo (quan trọng vì mỗi cơ sở một Zalo), Zalo PC song song, tốc độ gửi an toàn. Câu hỏi phát sinh khi lập kế hoạch nằm ở `docs/plan/open-questions.md`; không tự trả lời thay chủ dự án.

## Cấu trúc thư mục

- `docs/brief/`: brief gốc, chỉ đọc. Brief có phiên bản mới thì thêm file mới, không sửa file cũ.
- `docs/plan/`: tài liệu kế hoạch (kiến trúc, ERD, user story, wireframe, sprint, task, quy trình).
- `apps/`, `packages/`: mã nguồn (do S0-01 tạo).
- `deploy/`: Dockerfile, cấu hình server production.
- `scripts/`: script của luồng cook (`cook-runner.sh`, `cook-progress.sh`, `cook-merge-check.sh`, `cook-notify.sh`).
- `.claude/skills/`: skill của dự án.
  - Điều phối bộ tài liệu: `docs` (`/docs init|status|check`).
  - Tạo tài liệu kế hoạch: `user-story`, `erd`, `architecture`, `wireframe`, `sprint-plan`.
  - Chạy tự động: `cook`.
  - Quy tắc khi code: `tenant-data` (RLS, phân quyền, dữ liệu nhạy cảm, audit log), `zalo-channel` (zca-js, hàng đợi gửi, không mất tin, campaign). Phải dùng các skill này khi làm việc với vùng code tương ứng.
  - Kỷ luật kỹ thuật (lấy từ workshopman-ai-workspace, luật chung ở `docs/plan/workflow/engineering-rules.md`, bắt buộc cho mọi agent và mọi luồng cook): `verification-before-completion` (có bằng chứng mới báo xong), `systematic-debugging` (nguyên nhân gốc trước khi sửa, dừng sau 2 lần trượt), `test-driven-development` (sửa lỗi và logic thuần: test đỏ trước), `receiving-code-review` (kiểm phát hiện trên code trước khi sửa), `db-migration` (migration chạy chung một transaction, enum, journal, `erd.md`).
  - Skill bên thứ ba theo stack (nằm ở `.agents/skills/`, link sang `.claude/skills/`, khóa trong `skills-lock.json`): `react-best-practices`, `composition-patterns`, `next-best-practices`, `next-cache-components`, `tailwind-css-patterns`, `shadcn`, `typescript-advanced-types`, `playwright-best-practices`, `vitest`, `frontend-design`, `accessibility`. Cài thêm/cập nhật: `npx autoskills` (Node ≥ 22.6).
  - **Thứ tự ưu tiên khi mâu thuẫn:** bất biến trong file này > skill dự án (`tenant-data`, `zalo-channel`) > quyết định trong `docs/plan/architecture.md` > `definition-of-done.md`, `engineering-rules.md` và các skill kỷ luật kỹ thuật > skill bên thứ ba.
