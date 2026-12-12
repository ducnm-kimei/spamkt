---
name: tenant-data
description: Quy tắc multi-tenant, RLS, RBAC có phạm vi, custom role, dữ liệu nhạy cảm (cookie Zalo, da/sức khỏe, SĐT) và audit log của spamkt. Dùng khi tạo bảng/migration, viết query hoặc repository, API endpoint, guard phân quyền, sự kiện realtime/push, xuất dữ liệu, hoặc ghi audit log.
---

# Dữ liệu theo tenant

Nguồn chuẩn: brief §4 (multi-tenant), §5 (phân quyền), §7 (dữ liệu da/sức khỏe), §13 (bảo mật, dữ liệu cá nhân). Bất biến 1, 2, 3, 7, 8 trong `CLAUDE.md`.

## Cách ly tenant

- Mọi bảng nghiệp vụ có `tenant_id uuid not null`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, policy `tenant_id = current_setting('app.tenant_id')::uuid` (USING và WITH CHECK) **trong cùng migration** với `CREATE TABLE`, kèm `GRANT` tường minh cho `spa_app`.
- Truy cập chỉ qua `withTenant(tenantId, (tx) => …)` của `apps/api/src/platform/db`. Job BullMQ, Zalo gateway, script seed cũng vậy. Ngoại lệ duy nhất: relay outbox (`spa_relay`), role Super Admin `spa_platform` (đúng phạm vi ngoại lệ (3) của bất biến 1 trong `CLAUDE.md`: `withPlatform`/`withPlatformTenant` chỉ trong `modules/platform`, seed dev và fixture test; quyền đúng `erd.md` §2; đọc chéo tenant chỉ `SELECT` trên `tenants` + `subscriptions` (Q-14 (a)) và bảng toàn hệ thống `platform_channel_health` (Q-25 (b), chỉ `SELECT`; ghi chỉ qua `channel_health_sync(id)` của `spa_app` trong cùng transaction với mọi lần ghi cột sức khỏe `channel_accounts`; không policy chéo tenant trên `channel_accounts`); `spa_platform` không ghi trực tiếp bảng nào có `tenant_id` (thu `INSERT tenants` ở 0027, `UPDATE tenants` và `INSERT/UPDATE subscriptions` ở 0029); mọi ghi vào dữ liệu tenant chỉ qua hàm `SECURITY DEFINER` đã duyệt, chủ sở hữu `spa_migrator`, `search_path` cố định, `spa_platform` chỉ `EXECUTE`, có test âm: `provision_tenant` (chỉ tenant **mới**, từ chối id/slug đã có), vòng đời tenant (tạm ngưng/kích hoạt lại/mốc cắt phiên), đổi gói, đổi tên miền, cấp lại link kích hoạt cho chủ sở hữu `invited` ban đầu, ghi audit/outbox actor `platform`; thao tác nền tảng ghi audit cả `audit_logs` của tenant (actor `platform`) lẫn `platform_audit_logs` trong cùng transaction (Q-17 (a)); tạm ngưng chặn đăng nhập/phiên nhưng listener Zalo vẫn nhận tin (Q-19 (a)); `INSERT` vào `tenants` đã thu ở migration 0027: tenant mới chỉ tạo qua `provision_tenant`; fixture test ghi dòng trơn bằng `spa_migrator`) và bảng định tuyến `tenant_domains` (chỉ hostname → `tenant_id`, không bật RLS, `spa_app` không có quyền trên bảng, chỉ tra qua hàm `lookup_tenant(host)` trả `tenant_id`; `spa_platform` chỉ `SELECT`, `INSERT/DELETE` thu ở 0030: hostname đổi qua `provision_tenant` và hàm thêm/gỡ tên miền), role `spa_gateway` (Q-21 (a)) chỉ trong `apps/zalo-gateway`, qua `withTenant` với quyền cột `erd.md` §2.1, ngoại lệ duy nhất `gateway_list_channel_accounts()` trả id; không thêm ngoại lệ khác.
- Unique index và FK tổng hợp bắt đầu bằng `tenant_id`. Bảng con tham chiếu `(tenant_id, id)` của bảng cha để không trỏ chéo tenant.
- Object storage: key `tenants/<tenant_id>/…`. Redis key, kênh pub/sub, payload job mang `tenant_id`; không có cache key chung giữa tenant.
- Super Admin không đọc dữ liệu khách hay tin nhắn của tenant.

Test bắt buộc cho repository/endpoint mới: dữ liệu tenant A không đọc/sửa được từ ngữ cảnh tenant B.

## Phân quyền có phạm vi

- Quyền `module.action` từ danh mục trong `packages/shared` (`permissions.md` §2); phạm vi `own < assigned < branch < all`.
- Controller khai báo `@RequirePermission('chat.send')`; guard nạp quyền của user tại cơ sở đang chọn từ cache Redis (`perm:<tenant>:<user>`), xóa cache khi role/gán role đổi.
- Repository nhận `Scope` và tự thêm điều kiện (`branch_id = ANY(...)`, người phụ trách, `created_by`). Không lọc phạm vi ở frontend.
- Khách không có cột cơ sở: phạm vi `branch` của khách suy từ lịch hẹn/hội thoại (`customer-scope.ts`); không thêm lại `customers.branch_id`/`primary_branch_id` (S15-07).
- Thiếu quyền chức năng → 403; ngoài phạm vi / tenant khác → 404 (không tiết lộ bản ghi tồn tại).
- Realtime (Socket.IO room) và Web Push: tính danh sách người nhận bằng cùng hàm kiểm quyền với API, không broadcast theo tenant.
- **Custom role:** từ chối khi role mới có quyền hoặc phạm vi lớn hơn của người tạo; role "Chủ sở hữu" bất biến; tenant luôn còn ≥ 1 chủ sở hữu (kiểm trong transaction, sau `lockRbacRevision(tx)`); mọi transaction đổi role/grant/gán role/trạng thái user hoặc cơ sở gọi `lockRbacRevision(tx)` **trước mọi câu lệnh RBAC** (sau khóa `subscriptions … FOR UPDATE` nếu cần), không `FOR UPDATE`/`FOR SHARE` trên `tenants` (quy tắc thứ tự khóa của migration 0021 / `erd.md` §4); `channel.connect` chỉ role hệ thống giữ: Chủ sở hữu (`all`) và Quản lý (`branch`, chỉ trên tài khoản liên kết tới cơ sở của mình; trigger DB chặn phạm vi khác); role tùy chỉnh và role hệ thống khác không gán được; gỡ tài khoản dùng chung và sửa danh sách cơ sở của tài khoản cần `all`.

## Dữ liệu nhạy cảm

| Loại | Lưu | Đọc |
| --- | --- | --- |
| Cookie/phiên Zalo | `_enc` (AES-256-GCM, `platform/crypto`) | chỉ zalo-gateway; không bao giờ trả qua API |
| Da/sức khỏe (tình trạng da, dị ứng, chống chỉ định, ghi chú bác sỹ, ảnh trước/sau) | bảng/trường riêng, quyền `customer.clinical.*` | ghi audit **mỗi lần xem**; cần `consents` hợp lệ |
| SĐT | đầy đủ trong DB; `blindIndex` khi cần tra | trả dạng che nếu thiếu `customer.phone.full` |
| Mật khẩu | argon2id | — |

- Không log cookie, token, mật khẩu, SĐT đầy đủ, dữ liệu da/sức khỏe, nội dung tin nhắn (logger redact).
- Push màn hình khóa không chứa nội dung khi tenant bật chế độ riêng tư.
- Hỗ trợ quyền xóa dữ liệu khách và xuất dữ liệu theo Luật Bảo vệ dữ liệu cá nhân 2025 / Nghị định 356/2025.

## Audit log

- `AuditWriter.record(tx, entry)` ghi qua outbox **cùng transaction**; append-only (`REVOKE UPDATE, DELETE` + trigger); phân vùng theo tháng.
- Ghi: ai (user / hệ thống / gateway), hành động, loại + id đối tượng, trước/sau (trường nhạy cảm chỉ ghi "đã thay đổi"), thời điểm, IP, thiết bị, request id.
- Bắt buộc: đăng nhập, đổi quyền/role/gán role, kết nối/gỡ/quét lại Zalo, xem dữ liệu da/sức khỏe, xem SĐT đầy đủ, xuất danh sách khách, xóa hội thoại, tạo/duyệt/dừng campaign, đổi cấu hình tenant.

## Khác

Lưu UTC, hiển thị `Asia/Ho_Chi_Minh`. Khóa chính UUID v7. Văn bản hiển thị qua i18n (mặc định tiếng Việt).

## Gotchas (lỗi nghiêm trọng review đã bắt, thêm khi gặp lần 2)

- **Che SĐT ở mọi đường ra mới**, không chỉ trường `phone`: bản xem trước tin cuối (`lastMessagePreview`, #451), nội dung tin trong lịch sử (#453), payload realtime/push. Mỗi endpoint trả văn bản của khách cần test "thiếu `customer.phone.full` → chuỗi đã che".
- **So id sau khi chuẩn hóa chữ thường.** UUID viết hoa làm so sánh người dùng lệch: người bị gỡ không nhận `access_revoked` và tự báo cho chính mình (#598).
- **Thu hồi phiên chỉ cắt đúng `sessionIds` của sự kiện**, không "mọi phiên đang có": sự kiện trễ hoặc replay sẽ cắt nhầm phiên mới đăng nhập (#465).
- **Phát realtime theo từng audience độc lập**: lỗi một audience không chặn audience khác; đọc dòng một lần mỗi sự kiện; không tự bỏ sự kiện "cũ" theo phỏng đoán (có thể làm mất sự kiện hợp lệ) (#469).
- **Đếm theo trạng thái không trùng nhóm**: một bản ghi chỉ thuộc một ô (#508).
- Khóa: theo thứ tự đã ghi trong `erd.md` (RBAC: §4 `rbac_revisions`; chat: §7 quyết định 21, khóa dòng `customers`); thêm `FOR SHARE`/`FOR UPDATE` mới trên bảng mà luồng nhận tin cũng khóa (ví dụ `channel_accounts`) là dấu hiệu deadlock (#456).
