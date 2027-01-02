# ERD

Brief: §4, §5, §6, §7, §12, §13 · Trạng thái: nháp (phần S0, S1 đã có trong code; phần S2 chờ duyệt) · Cập nhật: 2026-12-11 (S15-01: thiết kế nhiều cơ sở, mục 19, quyết định 81–88), 2026-12-03 (S8-05: migration 0084 đơn đặt hàng, liên kết sổ, kind inventory_alert), 2026-12-01 (S8-01b: đơn đặt hàng, kind `inventory_alert`, quyết định 61–66, truy vết US-INV), 2026-12-01 (S8-01a: mục 17 Kho danh mục + sổ/tồn, §2.4, quyết định 54–60), 2026-11-20 (S5-01a: mục 15 Ca làm, nghỉ, nhắc lịch, mục 2.2, quyết định 40-41, truy vết US-SHF/US-BKG), 2026-11-14 (S4-01a: mục 14 Dịch vụ & lịch, mục 2.2, quyết định 34-39, truy vết US-BKG), 2026-11-08 (S3-01 bổ sung chat S3 + push; S3-01b khách, nhãn, gộp, đồng ý, da/sức khỏe), 2026-11-09 S3-04: migration 0046, 0047

File này viết dần theo sprint. Hiện có: **Hạ tầng** (S0, đã chạy), **Tổ chức**, **Người dùng & quyền**, **Nền tảng** (S1), **Kênh Zalo** (mục 8), **Khách hàng tối thiểu** (mục 9), **Chat** (mục 10) (S2-01, chưa có migration: S2-03…S2-05, S2-18). Để giữ số mục mà tài liệu khác đang dẫn (`erd.md` §2, §4, mục 7), nhóm S2 nằm sau mục 7. **Dịch vụ & lịch** đã viết ở mục 14 (S4-01a, chưa có migration: S4-02, S4-03). Các nhóm Khách hàng đầy đủ, Ca làm, Campaign, Thông báo, Kho (brief §12) viết khi lập kế hoạch S3–S8. **Kho** (danh mục, sổ/tồn) viết ở mục 17 (S8-01a).

Quy ước chung (skill `tenant-data`, `erd`): khóa chính `id uuid` (UUID v7, sinh ở app); bảng nghiệp vụ có `tenant_id uuid not null`, `created_at`, `updated_at timestamptz`; `ENABLE` + `FORCE ROW LEVEL SECURITY` + policy `tenant_isolation` (USING + WITH CHECK theo `current_setting('app.tenant_id')`) + `GRANT` tường minh trong cùng migration; unique và FK tổng hợp bắt đầu bằng `tenant_id`, bảng con tham chiếu `(tenant_id, id)` của bảng cha; không cấp `TRUNCATE`, `REFERENCES`, `TRIGGER`.

## 1. Sơ đồ

```mermaid
erDiagram
  %% Tổ chức
  tenants ||--o{ branches : "có"
  tenants ||--o{ tenant_domains : "định tuyến"
  tenants ||--|| subscriptions : "gói hiện tại"
  plans ||--o{ subscriptions : "áp dụng"
  %% Người dùng & quyền
  tenants ||--o{ users : "có"
  users ||--|| user_credentials : "mật khẩu"
  users ||--o{ user_credential_tokens : "link kích hoạt / đặt lại"
  users ||--o{ user_sessions : "đăng nhập"
  user_sessions ||--o{ refresh_tokens : "xoay vòng"
  users ||--o{ otp_challenges : "OTP"
  tenants ||--o{ roles : "có"
  roles ||--o{ role_permissions : "quyền + scope"
  users ||--o{ user_branch_roles : "được gán"
  roles ||--o{ user_branch_roles : "gán"
  branches |o--o{ user_branch_roles : "tại cơ sở (null = toàn chuỗi)"
  tenants ||--o| rbac_revisions : "revision RBAC"
  %% Nền tảng (toàn hệ thống)
  platform_admins ||--o{ platform_sessions : "đăng nhập"
  platform_sessions ||--o{ platform_refresh_tokens : "xoay vòng"
  platform_admins ||--o{ platform_audit_logs : "thực hiện"
  %% Hạ tầng (S0)
  tenants ||--o{ tenant_encryption_keys : "DEK"
  tenants ||--|| tenant_index_keys : "khóa blind index"
  tenants ||--o{ outbox_events : "sự kiện"
  outbox_events ||--o| audit_logs : "ghi kèm"
  %% Kênh Zalo (S2)
  branches ||--o{ channel_accounts : "kết nối (cấu hình: 1 active)"
  channel_accounts ||--o{ channel_account_status_events : "lịch sử trạng thái"
  channel_accounts ||--o| platform_channel_health : "bản sao sức khỏe (toàn hệ thống)"
  %% Khách hàng tối thiểu (S2)
  customers ||--o{ customer_identities : "Zalo ID / SĐT"
  channel_accounts ||--o{ customer_identities : "Zalo ID theo tài khoản"
  customers ||--o{ customer_assignees : "người phụ trách"
  users ||--o{ customer_assignees : "phụ trách"
  %% Chat (S2)
  channel_accounts ||--o{ conversations : "thread"
  customers |o--o{ conversations : "khách (null với nhóm)"
  conversations ||--o{ conversation_reads : "đã đọc theo user"
  users ||--o{ conversation_reads : "đọc"
  conversations ||--o{ messages : "tin (phân vùng tháng)"
  messages ||--o{ message_keys : "khóa chống trùng / ghép"
  messages ||--o{ attachments : "media"
  users |o--o{ messages : "gửi (staff)"
  channel_accounts ||--o{ channel_events_raw : "sự kiện thô (phân vùng tháng, 30 ngày)"
  %% Chat S3 + push (S3-01)
  customers ||--o{ customer_assignee_events : "lịch sử phụ trách"
  users ||--o{ customer_assignee_events : "được gán / gỡ"
  conversations ||--o{ internal_notes : "ghi chú nội bộ"
  users ||--o{ internal_notes : "viết"
  internal_notes ||--o{ internal_note_mentions : "nhắc tên"
  users ||--o{ internal_note_mentions : "được nhắc"
  tenants ||--o{ quick_replies : "tin mẫu"
  branches |o--o{ quick_replies : "tin mẫu cơ sở (null = toàn spa)"
  users ||--o{ notifications : "chuông"
  conversations |o--o{ notifications : "liên quan"
  conversations ||--o{ conversation_response_events : "thời gian phản hồi"
  users ||--o{ push_subscriptions : "thiết bị push"
  user_sessions ||--o{ push_subscriptions : "theo phiên"
  users ||--o| user_notification_settings : "cài đặt thông báo"
  %% Khách hàng S3 + da/sức khỏe (S3-01b)
  customers |o--o{ customers : "gộp vào (merged_into_id)"
  customers ||--o{ customer_notes : "ghi chú khách"
  users ||--o{ customer_notes : "viết"
  tenants ||--o{ customer_tag_defs : "danh mục nhãn"
  customers ||--o{ customer_tags : "gắn nhãn"
  customer_tag_defs ||--o{ customer_tags : "nhãn"
  tenants ||--o{ customer_field_defs : "trường tuỳ biến"
  customers ||--o{ customer_merges : "lịch sử gộp"
  customers ||--o{ customer_phone_claims : "nhận SĐT trùng"
  users ||--o{ customer_imports : "nhập"
  customer_imports ||--o{ customer_import_rows : "kết quả ghép"
  customers ||--o{ customer_import_rows : "được ghép"
  users ||--o{ customer_exports : "xuất"
  customers ||--o{ consents : "đồng ý (append-only)"
  branches ||--o{ consents : "cơ sở ghi nhận"
  customers ||--o| customer_clinical_profiles : "hồ sơ da"
  customers ||--o{ customer_clinical_notes : "ghi chú chuyên môn"
  branches ||--o{ customer_clinical_notes : "tại cơ sở"
  customers ||--o{ customer_clinical_photos : "ảnh trước/sau"
  %% Dịch vụ & lịch (S4)
  tenants ||--o{ services : "danh mục dịch vụ"
  services ||--o{ branch_services : "bật theo cơ sở"
  branches ||--o{ branch_services : "dịch vụ của cơ sở"
  branches ||--o{ resources : "phòng/giường/máy"
  branches ||--o{ branch_opening_hours : "giờ mở cửa"
  branches ||--o{ branch_closures : "ngày đóng cửa"
  branches ||--o| branch_booking_settings : "cấu hình đặt lịch"
  branches ||--o{ branch_performers : "người làm"
  users ||--o{ branch_performers : "làm tại cơ sở"
  branch_performers ||--o{ staff_skills : "kỹ năng"
  services ||--o{ staff_skills : "làm được"
  customers ||--o{ appointments : "đặt lịch"
  branches ||--o{ appointments : "tại cơ sở"
  services ||--o{ appointments : "dịch vụ"
  branch_performers |o--o{ appointments : "người làm"
  resources |o--o{ appointments : "tài nguyên"
  appointments ||--o{ appointment_status_history : "lịch sử trạng thái (append-only)"
  users |o--o{ appointment_status_history : "người thực hiện"
  appointments ||--o{ appointment_holds : "giữ giờ đề xuất"
  booking_links ||--o{ appointment_holds : "giữ chỗ 15 phút"
  resources |o--o{ appointment_holds : "tài nguyên giữ"
  customers ||--o{ booking_links : "link của khách"
  conversations ||--o{ booking_links : "tạo từ hội thoại"
  booking_links |o--o{ appointments : "nguồn lịch"
  appointments |o--o{ booking_links : "link xác nhận đề xuất"
  appointments |o--o{ customer_clinical_notes : "ghi chú buổi làm (FK ở S4-03c)"
  %% Ca làm, nghỉ, nhắc lịch (S5; dự kiến)
  branches ||--o{ shift_templates : "mẫu ca"
  shift_templates ||--o{ shift_template_segments : "đoạn giờ cùng cơ sở"
  branches ||--o{ shifts : "ca đã xếp"
  users ||--o{ shifts : "nhân viên được xếp ca"
  shift_templates |o--o{ shifts : "mẫu nguồn (tùy chọn)"
  users ||--o{ shifts : "tạo ca"
  branches ||--o{ staff_weekly_schedules : "lịch tuần tại cơ sở"
  users ||--o{ staff_weekly_schedules : "lịch tuần nhân viên"
  shift_templates |o--o{ staff_weekly_schedules : "mẫu ca (null là nghỉ)"
  users ||--o{ time_off_requests : "nhân viên nghỉ"
  users ||--o{ time_off_requests : "người yêu cầu"
  users |o--o{ time_off_requests : "quyết định nghỉ"
  time_off_requests ||--o{ time_off_request_history : "lịch sử append-only"
  users |o--o{ time_off_request_history : "thực hiện"
  users ||--o{ shift_swap_requests : "xin đổi toàn bộ ca ngày nguồn của mình"
  shift_templates ||--o{ shift_swap_requests : "mẫu đích cùng cơ sở"
  users |o--o{ shift_swap_requests : "quyết định đổi ca"
  shift_swap_requests ||--o{ shift_swap_request_history : "lịch sử append-only"
  users |o--o{ shift_swap_request_history : "thực hiện"
  branches ||--o{ appointment_reminders : "nhắc tại cơ sở"
  appointments ||--o{ appointment_reminders : "nhắc theo giờ hẹn"
  users |o--o{ appointments : "đã nhận (performer_ack_by)"
  %% Campaign (S6)
  customers ||--o| opt_outs : "trạng thái không nhận hiện tại"
  customers ||--o{ opt_out_events : "lịch sử opt-out (append-only)"
  branches |o--o{ segments : "cơ sở (null = toàn spa)"
  segments ||--o{ campaigns : "đối tượng"
  branches ||--o{ campaigns : "tại cơ sở"
  channel_accounts ||--o{ campaigns : "tài khoản gửi"
  campaigns ||--o{ campaign_status_history : "lịch sử trạng thái (append-only)"
  campaigns ||--o{ campaign_enrollments : "lượt tham gia"
  customers ||--o{ campaign_enrollments : "khách tham gia"
  appointments |o--o{ campaign_enrollments : "lịch hẹn kích hoạt"
  campaigns ||--o{ campaign_recipients : "người nhận"
  campaign_enrollments |o--o{ campaign_recipients : "người nhận theo bước"
  customers ||--o{ campaign_recipients : "khách nhận"
  conversations |o--o{ campaign_recipients : "hội thoại gửi"
  campaigns ||--|{ campaign_channel_accounts : "bộ Zalo (S15-08)"
  channel_accounts ||--o{ campaign_channel_accounts : "Zalo của campaign"
  campaign_channel_accounts ||--o{ campaign_recipients : "tài khoản người nhận"
  campaigns |o--o{ booking_links : "link đặt lịch của campaign"
  %% Gọi thoại trong app (S36)
  branches ||--o{ calls : "cuộc gọi của cơ sở"
  customers ||--o{ calls : "khách gọi / được gọi"
  users |o--o{ calls : "nhân viên nghe hoặc gọi"
  users ||--o| call_duty : "đang trực nhận cuộc gọi"
```

## 2. Phạm vi bảng và role DB

| Bảng | Loại | `spa_app` | `spa_platform` | Ghi chú |
| --- | --- | --- | --- | --- |
| `tenants` | tenant (RLS) | SELECT; UPDATE chỉ cột `name`, `settings`, `updated_at` (S1-04b, migration 0011) — **thu INSERT, DELETE** (#24 b, 0009) | **không INSERT** (0008 cấp tạm, **thu ở migration 0027, S1-16i**; tenant mới chỉ tạo qua `provision_tenant`); **không UPDATE** (cột `name`, `status`, `updated_at` của S1-04b **thu ở migration 0029, S1-16n2**; đổi trạng thái chỉ qua `platform_suspend_tenant` / `platform_reactivate_tenant`); SELECT chỉ các cột `id`, `slug`, `name`, `status`, `created_at`, `updated_at` của **mọi** tenant (thư mục tenant cho danh sách/chi tiết Super Admin S1-16, chỉ api; S1-06c, migration 0019, Q-14 (a): policy `platform_directory` `FOR SELECT USING (true)`, có trong `POLICY_EXCEPTIONS`; áp cả trong `withPlatformTenant(A)`: đọc được mọi tenant; S1-16b, migration 0023 mở rộng quyền cột từ `id`); **không** `tenant_id`, **không** `settings` (cấu hình thương hiệu / OTP của tenant, Super Admin không cần) | `updated_at` có trong quyền vì `$onUpdate` của Drizzle luôn ghi cột này; từ 0019 policy `tenant_isolation` chỉ áp cho `spa_app`, `spa_migrator`; các policy `platform_insert`/`platform_update` đã bỏ ở 0029 (không còn ghi trực tiếp) |
| `branches` | tenant | CRUD (không DELETE: chỉ `archived`) | — (tạo qua `provision_tenant`, Q-14) | |
| `tenant_domains` | toàn hệ thống (định tuyến, S0-09) | chỉ `lookup_tenant(host)` | chỉ SELECT (`INSERT`, `DELETE` của 0008 **thu ở migration 0030, S1-16o**; hostname chỉ đổi qua `provision_tenant`, `platform_add_tenant_domain`, `platform_remove_tenant_domain`) | test catalog chặn mọi quyền ghi của `spa_platform` trên bảng này |
| `plans` | toàn hệ thống (S1-04c, migration 0012; trong `GLOBAL_TABLES`) | SELECT | CRUD (SELECT, INSERT, UPDATE, DELETE) | danh mục gói, không có `tenant_id`, không RLS; không chứa dữ liệu tenant hay cá nhân |
| `subscriptions` | tenant (RLS, S1-04d, migration 0013) | SELECT; UPDATE chỉ `used_branches`, `used_users` (không `updated_at`) | **không INSERT/UPDATE/DELETE** (INSERT và UPDATE của 0013 **thu ở migration 0029, S1-16n2**: dòng đầu do `provision_tenant`, đổi gói/hạn mức do `platform_change_subscription`); **SELECT mọi cột của mọi tenant** (S1-16b, migration 0023, Q-14 (a)): policy `platform_directory` `FOR SELECT USING (true)` (có trong `POLICY_EXCEPTIONS`; áp cả trong `withPlatformTenant(A)`) | từ 0023 policy `tenant_isolation` chỉ áp cho `spa_app`, `spa_migrator`; `platform_insert`/`platform_update` đã bỏ ở 0029; không policy cho ghi của `spa_platform` |
| `users` | tenant (RLS, S1-05a, migration 0014) | SELECT, INSERT; UPDATE chỉ `full_name`, `phone_e164`, `email`, `status`, `last_login_at`, `disabled_at`, `updated_at`; không DELETE (khóa bằng `disabled`) | **không** | không có cột mật khẩu |
| `user_credentials` | tenant (RLS, S1-05a, migration 0014) | SELECT, INSERT; UPDATE chỉ `password_hash`, `failed_count`, `locked_until`, `lockout_level`, `updated_at`; không DELETE | **không** | `password_changed_at` do trigger đặt |
| `roles` | tenant (RLS, S1-05b, migration 0015) | SELECT, INSERT, DELETE; UPDATE chỉ `name`, `version`, `updated_at` | **không** | trigger bảo vệ role `owner` |
| `role_permissions` | tenant (RLS, S1-05b, migration 0015) | SELECT, INSERT, DELETE; UPDATE chỉ `scope`, `updated_at` | **không** | trigger: grant của `owner` bất biến, `channel.connect` chỉ trên role hệ thống `owner`, `manager`, riêng `manager` chỉ ở `branch` (0015, 0093); `customer.portal_code_view` cùng nhóm role hệ thống, `manager` chỉ ở `all` (0113, S24-03a1) |
| `user_branch_roles` | tenant (RLS, S1-05c, migration 0016) | SELECT, INSERT, DELETE; UPDATE chỉ `role_id`, `updated_at` (chuyển cơ sở = xóa + thêm) | **không** | trigger: role `owner` chỉ gán toàn chuỗi |
| `rbac_revisions` | tenant (RLS, S1-08c, migration 0021) | SELECT; INSERT chỉ `tenant_id`; UPDATE chỉ `updated_at` (cho bump SECURITY INVOKER và `lockRbacRevision`; `revision` do trigger gán `nextval`); USAGE trên `rbac_revision_seq`; EXECUTE trên `rbac_revision_lock_current()` (hàm khóa chung, SECURITY INVOKER, migration 0022) | **không** | trigger: `revision` chỉ tăng; chặn DELETE và TRUNCATE (cả chủ bảng) |
| `user_sessions` | tenant (RLS, S1-06a, migration 0017) | SELECT, INSERT, DELETE; UPDATE chỉ `last_seen_at`, `idle_expires_at`, `last_ip`, `revoked_at`, `revoke_reason`, `updated_at` | **không** | trigger: thu hồi là vĩnh viễn; chỉ xóa được phiên đã thu hồi hoặc quá hạn tuyệt đối |
| `refresh_tokens` | tenant (RLS, S1-06a, migration 0017) | SELECT, INSERT, DELETE; UPDATE chỉ `used_at`, `updated_at` | **không** | trigger: `used_at` đặt rồi giữ nguyên; chỉ xóa được token hết hạn hoặc của phiên đã thu hồi/quá hạn |
| `user_credential_tokens` | tenant (RLS, S1-06b, migration 0018) | SELECT, DELETE; INSERT mọi cột trừ `consumed_at`, `created_at`, `updated_at`; UPDATE chỉ `consumed_at`, `updated_at` | **không** (ghi khi tạo tenant chỉ qua `provision_tenant`) | trigger: `consumed_at` giữ giá trị đầu; chỉ xóa được dòng đã dùng hoặc hết hạn; chặn TRUNCATE |
| `otp_challenges` | tenant (RLS, S1-06b, migration 0018; chưa dùng, Q-05 (d)) | SELECT, DELETE; INSERT mọi cột trừ `consumed_at`, `created_at`, `updated_at`; UPDATE chỉ `code_hash`, `expires_at`, `attempts`, `resend_count`, `consumed_at`, `updated_at` | **không** | trigger: bộ đếm và `expires_at` không giảm, `consumed_at` giữ giá trị đầu; chỉ xóa được dòng đã dùng hoặc hết hạn; chặn TRUNCATE |
| `platform_admins` | toàn hệ thống (S1-15a, migration 0020, `GLOBAL_TABLES`) | **không** | SELECT, INSERT; UPDATE mọi cột trừ `id`, `email`, `created_at`; **không DELETE** (khóa bằng `status`) | không có `tenant_id`; trigger: `last_totp_step` chỉ tăng (trừ khi đổi bí mật TOTP cùng lúc) |
| `platform_sessions`, `platform_refresh_tokens` | toàn hệ thống (S1-15a, migration 0020, `GLOBAL_TABLES`) | **không** | như `spa_app` trên `user_sessions` / `refresh_tokens`: SELECT, INSERT, DELETE; UPDATE chỉ hoạt động, hạn idle, thu hồi / `used_at`, và `updated_at` | không có `tenant_id`; trigger như 0017: thu hồi và `used_at` giữ giá trị đầu; chặn xóa phiên còn sống và token chưa hết hạn của phiên còn sống; chặn TRUNCATE |
| `platform_audit_logs` | toàn hệ thống, append-only (S1-15a, migration 0020, `GLOBAL_TABLES`) | **không** | SELECT; INSERT mọi cột trừ `created_at` (server ghi) | trigger chặn UPDATE/DELETE/TRUNCATE với mọi role, cả owner |
| `audit_logs`, `outbox_events` | tenant (S0) | như S0 | không; bản ghi `platform` chỉ ghi qua hàm `SECURITY DEFINER` đã duyệt (`provision_tenant` và hàm audit/outbox đóng, có `search_path` cố định, chủ `spa_migrator`, `spa_platform` chỉ `EXECUTE`), cùng transaction với thao tác gốc và với `platform_audit_logs` (Q-14, Q-17 (a)) | thêm `actor_kind = 'platform'` (S1-16c, migration 0024: CHECK `actor_id` bắt buộc; hai trigger BEFORE INSERT `audit_logs_platform_actor` và `outbox_events_platform_actor` chỉ cho owner của `audit_logs` (suy từ `pg_class.relowner`, không ghi cứng tên role) ghi actor `platform`, kể cả sự kiện `audit.platform.%` hay payload `actor.kind = 'platform'` trên outbox; `spa_app`/`spa_relay` bị 42501; `audit_logs_ensure_partitions` đòi trigger này trên mọi phân vùng). Hàm `platform_record_tenant_audit(tenant, admin, action, object, before, after, ip, request)` ghi đúng ba dòng cùng transaction (outbox `audit.<action>`, `audit_logs`, `platform_audit_logs`); danh mục đóng 8 hành động `platform.tenant.{created,suspended,reactivated,domain_added,domain_removed,subscription_changed,owner_link_issued,booking_defaults_applied}` (`booking_defaults_applied`: object `branch`, không before/after; S16-11b, migration 0091), before/after là tập khóa cố định gồm uuid / số đếm < 10^9 / `active\|suspended`, không văn bản tự do; tenant phải tồn tại, admin phải `active`. Hàm kiểm HÌNH DẠNG và giá trị đóng, **không** xác minh thay đổi mô tả có thật sự xảy ra: `spa_platform` là bên gọi đáng tin cho hành động của chính nó; các hàm nghiệp vụ `SECURITY DEFINER` ở PR sau ghi audit ngay trong hàm đổi trạng thái nên hai việc nguyên tử |
| Hàm `provision_tenant(...)` | `SECURITY DEFINER` (S1-16d, migration 0025; `search_path = pg_catalog, pg_temp`, chủ `spa_migrator`) | **không** (`EXECUTE` không cấp, 42501) | chỉ `EXECUTE` (PUBLIC, `spa_app`, `spa_relay` không có) | Tạo tenant **mới** nguyên tử trong transaction của người gọi, phải gọi trong `withPlatformTenant(<id tenant mới>)` (context khác/thiếu: 42501; hàm không tự đặt context): hàng `tenants`, domain mặc định (`tenant_domains.is_default`), `subscriptions` (quota như truyền vào, `used_branches = used_users = 1`), `tenant_encryption_keys` v1 và `tenant_index_keys` (chỉ nhận khóa **đã wrap**, đúng 64 byte; DB không bao giờ thấy khóa thô), `rbac_revision_lock_current()` rồi 5 role hệ thống cùng grant (bản sao `SYSTEM_ROLE_TEMPLATES`, test so khớp từng dòng với TS), cơ sở đầu tiên, chủ sở hữu `invited` + gán chuỗi `owner`, token kích hoạt (chỉ **digest** SHA-256 32 byte, hạn 72 giờ, `created_by` NULL), khung B2/B3 của cơ sở đầu tiên (0088, `branch_booking_defaults_apply(p_branch_id, true)`, mục 14) kèm audit `platform.tenant.booking_defaults_applied` (object = cơ sở đầu tiên, S16-11b, 0091) và audit `platform.tenant.created` qua `platform_record_tenant_audit`. Từ chối (không ghi gì, không sửa tenant có sẵn): id hoặc slug đã có (23505 `PROVISION_TENANT_EXISTS`), hostname đã có chủ (23505 `PROVISION_DOMAIN_TAKEN`), slug sai định dạng hoặc thuộc danh sách dành riêng (22023), đối số thiếu/sai (22023, `DETAIL` chỉ nêu tên đối số, không bao giờ giá trị), gói không tồn tại hoặc đã ngừng (P0002). Thông báo lỗi cố định, không chứa SQL hay dữ liệu. Không dùng savepoint/khối EXCEPTION bên trong (luật xmin của grant `owner`, 0015). Hàm không kiểm khóa wrap có mở được bằng master key hay quota có khớp gói (app giữ master key và sao quota theo gói). Có trong `DEFINER_FUNCTIONS`; test `platform-provisioning.test.sql` / `.test.ts` |
| Hàm `branch_booking_defaults_apply(p_branch_id, p_seed_services)` | `SECURITY INVOKER` (S16-02a / S16-04a / S27-03, migrations 0088 / 0089 / 0120; `search_path = pg_catalog, pg_temp`, chủ `spa_migrator`) | chỉ `EXECUTE` (S16-02b gọi với `false` khi tạo cơ sở) | **không** (`provision_tenant` gọi bên trong bằng quyền chủ hàm) | Khung đặt lịch mặc định của một cơ sở mới dưới RLS của người gọi, gồm mẫu ca C1, lịch tuần C2 và kho mặc định `Kho chính` (S27-03, migration 0120, bước cuối); mã lỗi và nội dung ở mục 15 "Khung mặc định của cơ sở mới". Không thuộc `DEFINER_FUNCTIONS`; PUBLIC, `spa_relay`, `spa_gateway` không có `EXECUTE` |
| Sáu hàm vòng đời tenant (S1-16j, migration 0028): `platform_suspend_tenant`, `platform_reactivate_tenant`, `platform_change_subscription`, `platform_add_tenant_domain`, `platform_remove_tenant_domain`, `platform_reissue_owner_activation` | `SECURITY DEFINER` (`search_path = pg_catalog, pg_temp`, chủ `spa_migrator`, không savepoint/EXCEPTION/set_config) | **không** (42501) | chỉ `EXECUTE`; phải gọi trong `withPlatformTenant(<tenant đích>)` (context khác/rỗng/thiếu: 42501 `PLATFORM_CONTEXT_MISMATCH`, hàm không tự đặt context; tenant không tồn tại: P0002 `TENANT_NOT_FOUND`; đối tượng của tenant khác luôn là "không thấy") | Mỗi hàm đổi đúng trạng thái theo tên và gọi `platform_record_tenant_audit` trong cùng hàm (tenant `audit_logs` actor `platform` + outbox `audit.*` + `platform_audit_logs`, Q-17 (a)); lỗi giữa chừng (kể cả admin lạ) hoàn tác cả hàm. **Tạm ngưng/kích hoạt lại**: khóa dòng tenant, `TENANT_STATE_CONFLICT` (55000) nếu đã ở trạng thái đó; tạm ngưng đặt `session_cutoff_at`, phát outbox `tenant.suspended`; kích hoạt lại giữ nguyên mốc, phát `tenant.reactivated`; không đụng phiên/nhân viên (`spa_app` xử lý sự kiện trong `withTenant`). **Đổi gói/hạn mức**: khóa dòng `subscriptions` trước (thứ tự khóa 0021/0022), gói mới `FOR SHARE` và phải `active` (`PROVISION_PLAN_UNKNOWN`); gói mới một mình lấy hạn mức của gói, hạn mức tường minh ghi đè; **hạ dưới mức đang dùng vẫn lưu** (US-ADM-05; app tính cảnh báo), cần ít nhất một đối số. **Tên miền**: tuần tự theo tenant; thêm từ chối tên đã có chủ (23505 `DOMAIN_TAKEN`), tên bằng hoặc nằm dưới miền gốc suy từ phần cha của các domain mặc định (22023 `DOMAIN_PROTECTED`; app thêm kiểm host nền tảng cấu hình), tenant đã đủ 100 domain (54000), hostname phải chuẩn hóa sẵn (22023); gỡ từ chối domain mặc định (55000 `DOMAIN_IS_DEFAULT`) và tên tenant không giữ (P0002 `DOMAIN_NOT_FOUND`); phát outbox `tenant_domains.changed`. **Link chủ sở hữu**: chủ ban đầu = user **sớm nhất** của tenant (user không bao giờ bị xóa), còn `invited` và giữ gán `owner` toàn chuỗi, nếu không 55000 `OWNER_NOT_INVITED`; thu hồi link kích hoạt đang sống, chèn link mới từ **digest** 32 byte (72 giờ, `created_by` NULL); trả hạn. Hai hàm phụ SECURITY INVOKER không ai có `EXECUTE` (`platform_assert_target_context`, `platform_new_uuid_v7`). Có trong `DEFINER_FUNCTIONS`; test `platform-lifecycle.test.sql` / `.test.ts` |

Lưới an toàn (S0-03, mở rộng ở S1-01/S1-03): mọi bảng có `tenant_id` bật RLS + FORCE + policy; bảng toàn hệ thống nằm trong danh sách miễn có lý do; `spa_app` không có quyền trên bảng `platform_*`; `spa_platform` chỉ có quyền trên danh sách ở bảng trên (test âm cho mỗi bảng khác).

### 2.1 Bảng S2: Kênh Zalo, Chat, Khách tối thiểu (S2-01; `channel_accounts` và `channel_account_status_events`: migration 0032, S2-03; `customers`, `customer_identities`, `customer_assignees`, `conversations`, `conversation_reads`: migration 0033, S2-04; `channel_events_raw`: migration 0034, S2-05a; `messages`, `message_keys`: migration 0035, S2-05b; `attachments`: migration 0036, S2-05c; `spa_gateway` + hàm liệt kê: migration 0037, S2-07a; gỡ raw quá hạn: migration 0038, S2-10; **S3-01 bổ sung** chat S3 phụ trách + SLA: migration 0042, S3-02a; ghi chú/tin mẫu/thông báo: S3-02b; push: migration 0048 (S3-05a); khách S3: migration 0044 (S3-03a), 0045 (S3-03b), da/sức khỏe: migration 0046 (S3-04a), 0047 (S3-04b))

Role mới **`spa_gateway`** (Q-21 (a), chốt 02/11): không superuser, không `BYPASSRLS`, không sở hữu bảng, chỉ dùng trong `apps/zalo-gateway`; mọi đọc/ghi dữ liệu tenant qua `withTenant` dưới policy `tenant_isolation` thường (policy của các bảng dưới đây và của `tenant_encryption_keys` áp `TO public`). Ngoại lệ duy nhất của nó với bất biến 1 là hàm liệt kê `gateway_list_channel_accounts()` (dòng cuối). `spa_relay` không có quyền trên bảng nào dưới đây. Cột "—" = không quyền nào (test catalog âm). Cập nhật `CLAUDE.md` bất biến 1 + skill `tenant-data` cho `spa_gateway` (Q-21) và `platform_channel_health` (Q-25) đã cập nhật ở S2-18e.

| Bảng / hàm | Loại | `spa_app` | `spa_gateway` | `spa_platform` | Ghi chú |
| --- | --- | --- | --- | --- | --- |
| `channel_accounts` | tenant (RLS) | SELECT mọi cột **trừ `session_enc`** (quyền cột; `SELECT *` → 42501); INSERT `id`, `tenant_id`, `branch_id`, `kind`, `created_by`; UPDATE chỉ `lifecycle`, `desired_state`, `removed_at`, `session_state`, `status_reason`, `close_code`, `status_changed_at`, `last_status_at`, `last_event_at`, `last_probe_at`, `last_connected_at`, `updated_at`; không DELETE | SELECT chỉ `id`, `tenant_id`, `kind`, `lifecycle`, `desired_state`, `self_uid`, `session_enc`, `session_key_version`; UPDATE chỉ `session_enc`, `session_key_version`, `self_uid`, `display_name`, `updated_at` | **không** (Q-25 (b): không policy chéo tenant nào trên bảng này) | Mỗi cột một bên ghi (quyết định 13). Trigger: `branch_id`, `kind` bất biến; `self_uid` đặt rồi chỉ đổi được về NULL khi gỡ; `removed` là trạng thái cuối; gỡ (`removed`) xóa `session_enc` + `session_key_version` bằng trigger; `removed_at` giữ giá trị đầu |
| `channel_account_status_events` | tenant, append-only | SELECT; INSERT theo cột (không `created_at`: mốc server); không UPDATE/DELETE | — | — | trigger `append_only` (UPDATE luôn từ chối; DELETE chỉ dòng `created_at` cũ hơn 90 ngày, chỉ chủ bảng có quyền DELETE) + `refuse_truncate()`; dọn > 90 ngày bằng `spa_migrator` (quyết định 19) |
| `platform_channel_health` | toàn hệ thống (`GLOBAL_TABLES`) | — (chỉ `EXECUTE` hàm đồng bộ) | — | SELECT | Q-25 (b). Không chứa `branch_id`, tên Zalo, Zalo ID, phiên |
| Hàm `channel_health_sync(channel_account_id)` | `SECURITY DEFINER` (chủ `spa_migrator`, `search_path = pg_catalog, pg_temp`; migration 0039, S2-18a) | chỉ `EXECUTE` | — | — | Chỉ nhận id; tự đọc dòng `channel_accounts` của tenant trong `app.tenant_id` (thiếu/rỗng → 42501, id NULL → 22004, không thấy → P0002) rồi upsert/gỡ dòng toàn hệ thống; không ghi đè dòng của tenant khác (23505); người gọi không truyền được giá trị trạng thái (quyết định 15) |
| Hàm `gateway_list_channel_accounts()` | `SECURITY DEFINER` (chủ `spa_migrator`, `search_path` cố định) | — | chỉ `EXECUTE` | — | Q-21 (a). Duyệt các tenant id từ `tenant_domains`, đọc từng tenant dưới `tenant_isolation` (không policy chéo tenant trên `channel_accounts`); từ chối ngữ cảnh tenant có sẵn (42501). Trả **chỉ** `(tenant_id, channel_account_id, desired_state)` khi `lifecycle = 'active' AND kind = 'zalo_personal'` (cả running và stopped), kể cả tenant `suspended` (Q-19 (a)); để `app.tenant_id` rỗng khi xong |
| `tenant_encryption_keys` (S0) | tenant | như S0 | SELECT chỉ `id`, `tenant_id`, `key_version`, `master_key_version`, `master_key_kcv`, `wrapped_dek_enc`, `dek_kcv`, `created_at` dưới RLS (đúng projection của `TenantKeyRepository`, để giải mã/mã hóa phiên bằng DEK đã tồn tại); gateway không tạo DEK, không INSERT/UPDATE; thiếu DEK thì lỗi đóng, chỉ API tạo DEK | như S1 | policy `tenant_isolation` `TO public` đã áp cho `spa_gateway`; chỉ cấp quyền cột |
| `tenant_index_keys` (S0) | tenant | như S0 | chỉ SELECT `tenant_id` dưới RLS để kiểm tồn tại; không đọc khóa index, không INSERT/UPDATE/DELETE | như S1 | gateway chỉ dùng DEK đã tồn tại, không tạo khóa |
| `customers` | tenant | SELECT, INSERT; UPDATE chỉ `display_name`, `updated_at` (quyền UPDATE `primary_branch_id` của 0033 mất cùng cột ở migration 0100, S15-07f); **migration 0044 thêm** UPDATE `full_name`, `birth_date`, `gender`, `address`, `tier`, `stage`, `custom_fields`, `merged_into_id`, `merged_at`, `version`; **migration 0101 thêm** UPDATE `source` (S15-22b; chỉ `zalo_sync` → `zalo`/`booking` trên khách chưa gộp, trigger `source_guard`); **migration 0123 thêm** `nickname`, `customer_code` (S29-01, UPDATE bởi `spa_app`); vẫn không DELETE (gộp = `merged_into_id`, quyết định 29) | — | — | `refuse_truncate()`; trigger gộp ở mục 9 |
| `customer_identities` | tenant | SELECT, INSERT (S3 ghi cả `phone`); **migration 0044** UPDATE chỉ `customer_id`, `display_name`, `updated_at` (gộp, khách đổi tên Zalo); DELETE chỉ dòng `phone` (trigger `delete_guard`, migration 0044; đổi SĐT = xóa + thêm dòng mới, `zalo_uid` không xóa được) | — | — | `refuse_truncate()`; trigger `customer_follows_merge`: `customer_id` chỉ đổi sang `merged_into_id` của khách cũ; `kind`, `channel_account_id`, `value`, `value_bidx` không có quyền UPDATE |
| `customer_global_ids` (S15-14a, migration 0098) | tenant (RLS) | SELECT, INSERT; UPDATE chỉ `customer_id`, `updated_at`; không DELETE/TRUNCATE | — | — | trigger `customer_follows_merge`: `customer_id` chỉ đổi sang `merged_into_id` của khách cũ; `global_id`, `source_channel_account_id` không có quyền UPDATE; ADR 0003 M13 |
| `channel_contacts` (S15-15a, migration 0099) | tenant (RLS) | SELECT; UPDATE chỉ `customer_id`, `excluded_at`, `excluded_by_user_id`, `updated_at`, `alias_synced_at` (S29-01, migration 0123) và `phone_synced_at` (migration 0141); không INSERT/DELETE | SELECT chỉ `tenant_id`, `id`, `channel_account_id`, `kind`, `external_id`, `alias_name`, `global_id`, `is_friend`, `last_synced_at`, `gone_at`, `history_pulled_at`, `excluded_at`; INSERT chỉ `tenant_id`, `id`, `channel_account_id`, `kind`, `external_id`, `display_name`, `alias_name`, `global_id`, `is_friend`, `member_count`, `last_synced_at`; UPDATE chỉ `display_name`, `alias_name`, `global_id`, `is_friend`, `member_count`, `last_synced_at`, `gone_at`, `history_pulled_at`, `updated_at`; thêm SELECT/INSERT/UPDATE `alias_changed_at` (migration 0124), `phone`, `phone_changed_at` (migration 0141) và `account_status` (migration 0151); không DELETE | — | danh sách bạn/nhóm theo tài khoản; trigger `channel_contacts_customer_link` (gắn một lần vào khách còn sống, khóa FOR SHARE khách, sau đó chỉ theo gộp) + `no_truncate`; `spa_relay` không quyền |
| `channel_avatars` (S26-01a, migration 0118) | tenant (RLS) | SELECT; INSERT chỉ `tenant_id`, `id`, `channel_account_id`, `kind`, `external_id`, `source_url`; UPDATE chỉ `source_url`, `storage_key`, `mime_type`, `status`, `attempts`, `last_error`, `next_attempt_at`, `fetched_at`, `updated_at`; không DELETE | SELECT và INSERT chỉ `tenant_id`, `id`, `channel_account_id`, `kind`, `external_id`, `source_url`; UPDATE chỉ `source_url`, `updated_at`; không đọc `storage_key`, `mime_type`, trạng thái tải; không DELETE | — | — | `refuse_truncate()` (`no_truncate`); trigger `channel_avatars_source_change` (BEFORE UPDATE OF `source_url`, INVOKER, `search_path = pg_catalog`): URL đổi thì `status = 'pending'`, `attempts = 0`, `last_error`/`next_attempt_at` NULL; URL về NULL thì xóa luôn `storage_key`, `mime_type`, `fetched_at`; PUBLIC/`spa_platform`/`spa_relay` không có quyền |
| `customer_assignees` | tenant | SELECT; **INSERT, DELETE từ S3-02a, migration 0042** (tự gán, chuyển/gỡ = DELETE + INSERT); không UPDATE (gộp: INSERT dòng cho khách giữ lại `ON CONFLICT DO NOTHING` + DELETE dòng cũ) | — | — | `refuse_truncate()`; quy tắc ghi ở mục 9, quyết định 21 |
| `conversations` | tenant | SELECT, INSERT; UPDATE chỉ `status`, `status_at`, `last_message_at`, `last_message_id`, `last_message_preview`, `last_message_direction`, `last_inbound_at`, `title`, `awaiting_reply_since`, `sla_notified_since` (S3-02), `customer_id` (migration 0044, **chỉ cho gộp**), `updated_at`; không DELETE (`conversation.delete` là S3) | — | — | `refuse_truncate()`; cột SLA ở mục 10, quyết định 23; CHECK `thread_type`/`customer_id` giữ nguyên; trigger `customer_follows_merge` chỉ cho đổi `customer_id` khác null sang `merged_into_id` của khách cũ |
| `conversation_reads` | tenant | SELECT, INSERT; UPDATE chỉ `last_read_at`, `updated_at`; không DELETE | — | — | `refuse_truncate()` |
| `messages` (phân vùng tháng) | tenant | SELECT, INSERT; UPDATE chỉ `merged_into_sent_at`, `send_status`, `send_error`, `send_sdk_code` (migration 0148), `send_attempts`, `zalo_msg_id`, `cli_msg_id`, `provider_ts`, `recalled_at`, `merged_into_id`, `updated_at`; **không DELETE**, không UPDATE `text`, `origin`, `direction`, `sent_at` | — | — | policy + trigger trên bảng cha và mọi phân vùng; hàm bảo trì kiểm |
| `message_keys` | tenant | SELECT, INSERT; UPDATE chỉ `message_id`, `message_sent_at`, `pending_recall_at`, `updated_at`; không DELETE | — | — | không phân vùng (quyết định 8) |
| `attachments` | tenant | SELECT, INSERT; UPDATE chỉ `status`, `error_code`, `attempts`, `storage_key`, `thumbnail_key`, `mime_type`, `size_bytes`, `width`, `height`, `duration_ms`, `source_url`, `stored_at`, `updated_at`; không DELETE | — | — | `source_url` (CDN Zalo) không bao giờ vào DTO |
| `channel_events_raw` (phân vùng tháng) | tenant, append-only | SELECT; INSERT theo cột (`channel_account_id`, `event_type`, `external_event_id`, `id`, `payload`, `stream_at`, `stream_id`, `tenant_id`), không `created_at`; không UPDATE/DELETE | — | — | xóa bằng gỡ phân vùng quá hạn (`spa_migrator`, S2-10, Q-23 (a)) |
| `customer_assignee_events` (S3-02a, migration 0042) | tenant, append-only | SELECT; INSERT theo cột (không `created_at`); không UPDATE/DELETE | — | — | trigger `append_only` (hàm dùng chung `refuse_update_delete()`, migration 0042) + `refuse_truncate()`; quyết định 22 |
| `internal_notes` (S3-02) | tenant | SELECT, INSERT (không `created_at`, `deleted_at`, `updated_at`); UPDATE chỉ `deleted_at`, `updated_at`; không DELETE | — | — | trigger chặn đổi `body`, `deleted_at` giữ giá trị đầu; quyết định 26 |
| `internal_note_mentions` (S3-02) | tenant | SELECT, INSERT; không UPDATE/DELETE | — | — | `refuse_truncate()` |
| `quick_replies` (S3-02) | tenant | SELECT, INSERT, DELETE; UPDATE chỉ `title`, `body`, `version`, `updated_at` | — | — | `branch_id` bất biến (trigger `branch_final`, `refuse_column_change('branch_id')`) |
| `notifications` (S3-02) | tenant | SELECT, INSERT, DELETE (dọn > 90 ngày); UPDATE chỉ `read_at`, `updated_at` | — | — | chỉ id + mã, quyết định 24 |
| `conversation_response_events` (S3-02a, migration 0042) | tenant, append-only | SELECT, INSERT (không `created_at`); không UPDATE/DELETE | — | — | trigger `append_only` (hàm dùng chung `refuse_update_delete()`, migration 0042) + `refuse_truncate()`; quyết định 23 |
| `push_subscriptions` (S3-05a, migration 0048) | tenant | SELECT, INSERT, DELETE; UPDATE chỉ `user_id`, `session_id`, `platform`, `device_label`, `endpoint_enc`, `p256dh_enc`, `auth_enc`, `key_version`, `last_success_at`, `last_failure_at`, `failure_count`, `updated_at` | — | — | quyết định 25; `endpoint_bidx`, `id`, `tenant_id`, `created_at` không có quyền UPDATE (`endpoint_bidx` là khóa upsert); `refuse_truncate()` |
| `user_notification_settings` (S3-05a, migration 0048) | tenant | SELECT, INSERT; UPDATE chỉ `push_enabled`, `kinds_disabled`, `quiet_enabled`, `quiet_start`, `quiet_end`, `quiet_mode`, `updated_at` (mọi cột trừ `tenant_id`, `user_id`, `created_at`); không DELETE | — | — | `refuse_truncate()` |
| `customer_notes` (S3-03b, migration 0045) | tenant | SELECT, INSERT theo cột (không `created_at`, `deleted_at`, `updated_at`); UPDATE chỉ `deleted_at`, `updated_at`; không DELETE | — | — | như `internal_notes`: trigger chặn đổi `body`, `deleted_at` giữ giá trị đầu |
| `customer_tag_defs` (S3-03b, migration 0045) | tenant | SELECT, INSERT; UPDATE chỉ `name`, `color`, `archived_at`, `updated_at`; không DELETE | — | — | `refuse_truncate()` |
| `customer_tags` (S3-03b, migration 0045) | tenant | SELECT, INSERT, DELETE; không UPDATE | — | — | `refuse_truncate()` |
| `customer_field_defs` (S3-03b, migration 0045) | tenant | SELECT, INSERT; UPDATE chỉ `label`, `options`, `sort_order`, `archived_at`, `version`, `updated_at`; không DELETE | — | — | `key`, `type` bất biến; trigger `definition_final` (`refuse_column_change('key','type')`) |
| `customer_merges` (S3-03a, migration 0044) | tenant, append-only | SELECT, INSERT (không `created_at`; `actor_kind` thêm ở migration 0098, S15-14a); không UPDATE/DELETE | — | — | trigger `append_only` + `refuse_truncate()` |
| `customer_phone_claims` (S3-11a, migration 0050) | tenant, append-only | SELECT, INSERT theo cột `tenant_id`, `customer_id`, `value_bidx`, `created_by` (không `created_at`); không UPDATE/DELETE | — | — | trigger `append_only` (`refuse_update_delete()`) + `no_truncate` (`refuse_truncate()`), cả chủ bảng; chỉ blind index, không SĐT; quyết định 33 |
| `zalo_profile_lookups` | tenant (RLS) | SELECT, INSERT; UPDATE chỉ `status`, `attempts`, `next_attempt_at`, `last_error`, `updated_at`; không DELETE/TRUNCATE | — | — | S15-09a, migration 0096; ADR 0003 M14/M16; không lưu giá trị định danh trong lỗi; `uid` chỉ làm khóa tra hồ sơ |
| `customer_identity_conflicts` | tenant (RLS) | SELECT, INSERT; UPDATE chỉ `status`, `resolved_at`, `resolved_by`, `updated_at`; không DELETE/TRUNCATE | — | — | S15-09a, migration 0096; ADR 0003 M14/M16; không lưu giá trị định danh |
| `consents` (S3-04a, migration 0046) | tenant, append-only | SELECT, INSERT theo cột `branch_id`, `customer_id`, `id`, `kind`, `method`, `recorded_by`, `status`, `tenant_id`, `text_version` (không `created_at`); không UPDATE/DELETE | — | — | trigger `append_only` (`refuse_update_delete()`) + `no_truncate` (`refuse_truncate()`), cả chủ bảng |
| `customer_clinical_profiles` (S3-04b, migration 0047) | tenant, nhạy cảm | SELECT, INSERT theo cột (không `version`, `created_at`, `updated_at`); UPDATE chỉ `skin_condition_enc`, `allergies_enc`, `contraindications_enc`, `key_version`, `version`, `updated_by`, `updated_at`; không DELETE | — | — | `refuse_truncate()`; trigger `consent_guard` (`clinical_consent_guard()`, INVOKER, S3-12a, migration 0051: INSERT và UPDATE ba cột `_enc` cần đồng ý hiệu lực, khách chưa gộp); quyết định 27, 31 |
| `customer_clinical_notes` (S3-04a, migration 0046) | tenant, nhạy cảm, append-only | SELECT, INSERT theo cột `appointment_id`, `author_user_id`, `body_enc`, `branch_id`, `customer_id`, `id`, `key_version`, `kind`, `tenant_id` (không `created_at`); không UPDATE/DELETE | — | — | trigger `append_only` (`refuse_update_delete()`) + `no_truncate` (`refuse_truncate()`), cả chủ bảng; trigger `consent_guard` (`clinical_consent_guard()`, INVOKER, S3-12a, migration 0051: INSERT cần đồng ý hiệu lực, khách chưa gộp) |
| `customer_clinical_photos` (S3-04b, migration 0047) | tenant, nhạy cảm | SELECT, INSERT theo cột `appointment_id` (S13-03a, migration 0109), `customer_id`, `id`, `kind`, `mime_type`, `size_bytes`, `storage_key`, `taken_on`, `tenant_id`, `uploaded_by` (không `created_at`), DELETE; không UPDATE | — | — | `refuse_truncate()`; trigger `appointment_guard` (`clinical_appointment_guard()`, INSERT: lịch thuộc khách hoặc khách đã gộp vào nó, S13-03a); trigger `consent_guard` (`clinical_consent_guard()`, INVOKER, S3-12a, migration 0051: INSERT cần đồng ý hiệu lực, khách chưa gộp; DELETE không bị chặn); xóa dòng cùng transaction với audit, xóa đối tượng S3 best effort sau COMMIT (S3-12h) |

Test âm bắt buộc (S2-03, S2-05, S2-07, S2-18): `spa_app` `SELECT session_enc` → 42501; `spa_gateway` không đọc `messages`, `customers`, `conversations`, `channel_events_raw`, `audit_logs`, không ghi cột trạng thái; `spa_platform` không đọc `channel_accounts`, `messages`, `customers`, `conversations`, `channel_events_raw`; không ai ngoài `spa_platform` đọc `platform_channel_health`. S3-02, S3-05: `spa_gateway`, `spa_platform`, `spa_relay` không có quyền nào trên 8 bảng S3 ở trên (`customer_assignee_events`, `internal_notes`, `internal_note_mentions`, `quick_replies`, `notifications`, `conversation_response_events`, `push_subscriptions`, `user_notification_settings`; test catalog âm cho từng bảng); `spa_app` UPDATE `internal_notes.body`, `customer_assignees` → 42501. S3-03, S3-04, S3-11: tương tự cho 10 bảng khách/da/sức khỏe (`customer_notes`, `customer_tag_defs`, `customer_tags`, `customer_field_defs`, `customer_merges`, `customer_phone_claims`, `consents`, `customer_clinical_profiles`, `customer_clinical_notes`, `customer_clinical_photos`); `spa_platform` SELECT bảng da/sức khỏe → 42501; `spa_app` UPDATE/DELETE `consents`, `customer_clinical_notes`, `customer_merges`, `customer_phone_claims` → lỗi; `spa_app` INSERT `customer_phone_claims.created_at` → 42501; `spa_app` UPDATE `customer_identities.value`/`value_bidx`, `customer_field_defs.key` → 42501; `spa_app` DELETE `customer_identities` dòng `zalo_uid` → 42501; đổi `conversations.customer_id` sang khách không phải `merged_into_id` → lỗi trigger. S15-09a: `spa_gateway`, `spa_platform`, `spa_relay` không có quyền trên `zalo_profile_lookups`, `customer_identity_conflicts`; `spa_app` UPDATE cột định danh, DELETE/TRUNCATE cả hai bảng → 42501; thiếu `app.tenant_id` thì SELECT lỗi. S15-14a: `spa_gateway`, `spa_platform`, `spa_relay` không có quyền trên `customer_global_ids`; `spa_app` UPDATE `global_id`/`source_channel_account_id`, DELETE/TRUNCATE → 42501; trùng `(tenant_id, global_id)` → 23505; đổi `customer_id` sang khách không phải `merged_into_id` → lỗi trigger; `customer_merges` `actor_kind = 'system'` kèm `actor_user_id`, hoặc `user` không kèm → 23514.

S12-03a (migration 0110): `spa_gateway`, `spa_platform`, `spa_relay` không có quyền nào trên `customer_push_subscriptions`; `spa_app` UPDATE `id`, `tenant_id`, `customer_account_id`, `customer_session_id`, `created_at` → 42501, TRUNCATE (cả chủ bảng) → 42501.

S15-15a: `spa_gateway` DELETE, SELECT/UPDATE `customer_id`, UPDATE `excluded_at` → 42501; `spa_app` INSERT/DELETE → 42501; `spa_platform`, `spa_relay` none.

### 2.2 Bảng S4: Dịch vụ & lịch (S4-01a; migration từ 0052, S4-02, S4-03)

Không ngoại lệ RLS mới, không role mới, không hàm `SECURITY DEFINER` nào; trang đặt lịch công khai chạy `spa_app` + `withTenant(tenant từ Host)`. `spa_platform`, `spa_gateway`, `spa_relay` **không có quyền nào** trên mọi bảng dưới đây (test catalog âm từng bảng). `spa_app` không có TRUNCATE.

| Bảng | Loại | `spa_app` | `spa_gateway` | `spa_platform` | Ghi chú |
| --- | --- | --- | --- | --- | --- |
| `services` | tenant | SELECT, INSERT; UPDATE chỉ `name`, `category`, `description`, `duration_minutes`, `cleanup_minutes`, `price_vnd`, `requires_doctor`, `resource_kind`, `sort_order`, `status`, `archived_at`, `version`, `image_key` (S28-02), `updated_at`; không DELETE | không | không | mục 14 |
| `branch_services` | tenant | SELECT, INSERT; UPDATE chỉ `enabled`, `duration_minutes`, `cleanup_minutes`, `updated_at`; không DELETE | không | không | |
| `resources` | tenant | SELECT, INSERT; UPDATE chỉ `name`, `kind`, `capacity`, `status`, `archived_at`, `version`, `updated_at`; không DELETE | không | không | `branch_id` bất biến |
| `branch_opening_hours` | tenant | SELECT, INSERT, DELETE; UPDATE chỉ `closes_at`, `updated_at` | không | không | trigger `no_overlap` |
| `branch_closures` | tenant | SELECT, INSERT, DELETE; UPDATE chỉ `reason`, `updated_at` | không | không | |
| `branch_booking_settings` | tenant | SELECT, INSERT; UPDATE chỉ `min_lead_minutes`, `max_advance_days`, `slot_step_minutes`, `version`, `updated_at`; S5 thêm `use_shifts`; không DELETE | không | không | CHECK `auto_approve = false`; `use_shifts` mặc định false (mục 15) |
| `branch_performers` | tenant | SELECT, INSERT; UPDATE chỉ `is_doctor`, `status`, `updated_at`; không DELETE | không | không | điểm khóa chống trùng |
| `staff_skills` | tenant | SELECT, INSERT, DELETE; không UPDATE | không | không | trigger `doctor_only` |
| `appointments` | tenant | SELECT, INSERT; UPDATE chỉ cột khung giờ, người làm, tài nguyên, `proposed_*`, `status`, `internal_note`, `customer_not_notified`, `version`, `updated_at` (danh sách đủ ở mục 14); S5 thêm đúng hai cột `performer_ack_at`, `performer_ack_by` (mục 15); không DELETE | không | không | không UPDATE `branch_id`, `customer_id`, `service_id`, `source`, `created_by`; giữ trigger `keys_final` |
| `appointment_status_history` | tenant, append-only | SELECT, INSERT theo cột (không `created_at`); không UPDATE/DELETE | không | không | trigger `append_only` + `no_truncate` |
| `appointment_holds` | tenant, dữ liệu tạm | SELECT, INSERT; UPDATE chỉ `released_at`, `updated_at`; **DELETE** dòng đã nhả hoặc hết hạn (trigger `delete_guard`) | không | không | dữ liệu tạm: xóa được dòng đã nhả/hết hạn (quyết định 39); các bảng cấu hình ở trên cũng có DELETE theo bảng riêng |
| `booking_links` | tenant | SELECT, INSERT; UPDATE chỉ `revoked_at`, `updated_at`; không DELETE | không | không | chỉ `token_digest`; quyết định 38 |

Bổ sung S5-01a (thiết kế mục 15; migration dự kiến 0061–0064, kiểm số thật trên `origin/dev` khi viết migration). Các giới hạn role ở đầu mục 2.2 áp dụng cho mọi bảng S5 này, kể cả `spa_relay` không có quyền nào.

| Bảng | Loại | `spa_app` | `spa_gateway` | `spa_platform` | Ghi chú |
| --- | --- | --- | --- | --- | --- |
| `shift_templates` | tenant | SELECT, INSERT; UPDATE chỉ `name`, `status`, `version`, `updated_at`; không DELETE | không | không | mẫu lưu trữ; mục 15 |
| `shift_template_segments` | tenant | SELECT, INSERT, DELETE; không UPDATE | không | không | đổi đoạn cùng transaction với `shift_templates.version`; `no_overlap` |
| `shifts` | tenant, dữ liệu kế hoạch | SELECT, INSERT, DELETE; UPDATE chỉ `starts_at`, `ends_at`, `version`, `updated_at` | không | không | xóa qua service, audit `shift.changed`; quyết định 40 |
| `staff_weekly_schedules` | tenant, lịch tuần | SELECT, INSERT; UPDATE chỉ `template_id`, `version`, `updated_at`; không DELETE | không | không | S16-04a, migration 0089; NULL là nghỉ; mục 15 |
| `time_off_requests` | tenant | SELECT, INSERT; UPDATE chỉ `status`, `decided_by`, `decided_at`, `decision_reason`, `version`, `updated_at`; không DELETE | không | không | khoảng nghỉ/người yêu cầu bất biến; hủy bằng trạng thái |
| `time_off_request_history` | tenant, append-only | SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE | không | không | `refuse_update_delete()` + `refuse_truncate()` |
| `shift_swap_requests` | tenant | SELECT, INSERT; UPDATE chỉ `status`, `decided_by`, `decided_at`, `decision_reason`, `version`, `updated_at`; không DELETE | không | không | ngày nguồn/mẫu đích bất biến; duyệt cùng transaction xóa toàn bộ ca ngày nguồn và thêm các đoạn ca đích |
| `shift_swap_request_history` | tenant, append-only | SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE | không | không | `refuse_update_delete()` + `refuse_truncate()` |
| `appointment_reminders` | tenant | SELECT, INSERT; UPDATE chỉ `status`, `reason_code`, `sent_at`, `outbound_message_id`, `updated_at`; không DELETE | không | không | unique theo lịch + loại + giờ hẹn; mục 15 |

### 2.3 Bảng S6–S7: Campaign và nhập/xuất khách (S6-01, S7-01; migration từ 0066, kiểm số trên origin/dev)

Không ngoại lệ RLS mới, không role mới, không hàm `SECURITY DEFINER` mới; mọi đọc/ghi (kể cả job `campaign.tick`, `campaign.dispatch`, `campaign.send`, nhập/xuất/dọn file và bộ phát hiện opt-out) chạy `spa_app` trong `withTenant`. `spa_platform`, `spa_gateway`, `spa_relay` **không có quyền nào** trên mọi bảng dưới đây (test catalog âm từng bảng). `spa_app` không có TRUNCATE, không DELETE. Cột được UPDATE là các cột đánh `=` ở mục 16 và hai bảng nhập/xuất ở mục 9; danh sách dưới đây phải khớp đúng.

Migration `0075_s7_campaign_enrollments` (S7-03a) bổ sung cấu hình campaign liên tục và bảng `campaign_enrollments`, kèm RLS bắt buộc, chặn TRUNCATE và quyền cột đúng bảng dưới. Phần nhận khách và gửi tin được triển khai ở các phase sau. Migration `0137_s31_campaign_package_trigger` (S31-06, chỉ đổi CHECK) thêm trigger `event` `package_expiring` (`daysBefore` 7|1) vào `campaigns_trigger`, khóa nguồn `package:<id gói>:<7|1>` vào `campaign_enrollments_source` và `campaign_enrollments_source_trigger` (loại `package_expiring` khi và chỉ khi khóa bắt đầu `package:`), và lý do dừng `package_changed`; quyền không đổi (quyết định 100).

| Bảng | Loại | `spa_app` | `spa_gateway` | `spa_platform` | Ghi chú |
| --- | --- | --- | --- | --- | --- |
| `opt_outs` | tenant, trạng thái hiện tại | SELECT, INSERT; UPDATE chỉ `status`, `source`, `source_message_id`, `source_message_sent_at`, `changed_by`, `changed_at`, `updated_at`; không DELETE | không | không | PK `(tenant_id, customer_id)`; quyết định 44 |
| `opt_out_events` | tenant, append-only | SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE | không | không | `refuse_update_delete()` + `refuse_truncate()` |
| `segments` | tenant | SELECT, INSERT; UPDATE chỉ `name`, `filter`, `filter_version`, `status`, `archived_at`, `version`, `updated_at`; không DELETE | không | không | lưu trữ thay xóa; `branch_id`, `created_by` bất biến |
| `campaigns` | tenant | SELECT, INSERT; UPDATE chỉ `name`, `status`, `segment_id`, `template`, `trigger`, `steps`, `filter_snapshot`, `filter_version`, `rules_snapshot`, `message_first`, `include_open_conversations`, `include_recent_contacts`, `lookup_unknown`, `image_key`, `image_mime`, `image_size`, `image_width`, `image_height`, `starts_at`, `ends_at`, `segment_baseline_at`, `last_tick_at`, `approved_by`, `approved_at`, `rejection_reason`, `paused_by`, `pause_reason`, `paused_at`, `edited_since_approval`, `completed_at`, `cancelled_at`, `link_origin`, `version`, `updated_at`; không DELETE | không | không | `branch_id`, `channel_account_id`, `kind`, `created_by` bất biến |
| `campaign_status_history` | tenant, append-only | SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE | không | không | `refuse_update_delete()` + `refuse_truncate()` |
| `campaign_recipients` | tenant | SELECT, INSERT; UPDATE chỉ `conversation_id`, `status`, `reason_code`, `message_id`, `message_sent_at`, `queued_at`, `lookup_at`, `lookup_attempts`, `resend_count`, `prior_message_id`, `prior_message_sent_at`, `prior_queued_at`, `decided_at`, `replied_at`, `updated_at`; không DELETE | không | không | `campaign_id`, `channel_account_id`, `customer_id`, `enrollment_id`, `step_no`, `due_at` bất biến; quyết định 42, 43, 46, 50 |
| `campaign_enrollments` | tenant | SELECT, INSERT; UPDATE chỉ `status`, `stop_reason`, `current_step`, `ended_at`, `version`, `updated_at`; không DELETE | không | không | quyết định 50; phạm vi qua campaign cha (16) |
| `customer_imports` | tenant | SELECT, INSERT; UPDATE chỉ cột `=` (9); không DELETE | không | không | quyết định 53; chỉ người tạo xem, xác nhận/tải theo `permissions.md` §7.8 |
| `customer_import_rows` | tenant | SELECT, INSERT; UPDATE chỉ `outcome`, `matched_by`, `reason`, `customer_id`, `hint_customer_id`, `filled_fields`, `kept_fields`, `warning`, `applied_at`, `updated_at`, `lookup_at`, `lookup_attempts`, `found_uid`, `found_global_id`, `found_name`; không DELETE | không | không | migration 0143, 0145; chỉ người tạo lần nhập xem |
| `customer_exports` | tenant | SELECT, INSERT; UPDATE chỉ cột `=` (9); không DELETE | không | không | quyết định 53; kiểm lại quyền người tạo khi tải |
| `booking_links` (bổ sung) | tenant | thêm `campaign_id` vào GRANT INSERT; **không** UPDATE cột này | không | không | quyết định 47; mục 16 |

### 2.4 Bảng S8: Kho (S8-01; S8-03a: migration 0079; S8-03b: migration 0080; S8-04a: migration 0081; S8-05: migration 0084)

Không ngoại lệ RLS mới, không role mới. Mọi đọc/ghi (kể cả job tự trừ, đối soát, cảnh báo) chạy `spa_app` trong `withTenant`. Hai hàm `SECURITY DEFINER` `stock_movements_prepare()`, `stock_movements_apply()` là **hàm đã duyệt duy nhất** của nhóm này: không role nào có `EXECUTE`, chỉ chạy qua trigger trên `stock_movements`, vẫn chịu `tenant_isolation` (FORCE RLS áp cả chủ bảng `spa_migrator`). `spa_platform`, `spa_gateway`, `spa_relay` **không có quyền nào** trên mọi bảng dưới đây (test catalog âm từng bảng); `spa_app` không có `TRUNCATE` (`refuse_truncate()` trên mọi bảng). Chi tiết cột ở mục 17; quyết định 54–60.

| Bảng | Loại | `spa_app` | `spa_gateway` | `spa_platform` | Ghi chú |
| --- | --- | --- | --- | --- | --- |
| `products` | tenant | SELECT, INSERT; UPDATE chỉ cột `=`; không DELETE | không | không | `kind`, `created_by` bất biến; `products_base_unit_guard` (S8-04b); `stock_movements_product_lock()` khóa `FOR SHARE` trước khi ghi sổ; GRANT UPDATE gồm `updated_at`, `sale_price_vnd` (S25-01), `image_key` (S28-02); CHECK `products_sale_price_range`, `products_sale_price_retail_only`, `products_image_key_format` (S28-02); constraint có tiền tố `products_` |
| `product_units` | tenant | SELECT, INSERT, DELETE; **không UPDATE** | không | không | thay cả bộ khi sửa sản phẩm; không có GRANT UPDATE; constraint có tiền tố `product_units_` |
| `suppliers` | tenant | SELECT, INSERT; UPDATE chỉ cột `=`; không DELETE | không | không | liên hệ không vào log/audit/outbox; GRANT UPDATE gồm `updated_at`; constraint có tiền tố `suppliers_` |
| `warehouses` | tenant | SELECT, INSERT; UPDATE chỉ `name`, `is_default`, `status`, `archived_at`, `version`, `updated_at`; không DELETE | không | không | `branch_id` null = kho tổng, **bất biến**; `updated_at` thuộc GRANT UPDATE; quyết định 60; mỗi cơ sở mới được gieo sẵn kho mặc định `Kho chính` (S27-03, migration 0120, qua `branch_booking_defaults_apply`) |
| `service_material_norm_sets` | tenant | SELECT, INSERT; UPDATE chỉ `version`, `updated_by`, `updated_at` | không | không | PK `(tenant_id, service_id)`; khóa lạc quan bộ định mức; `updated_at` thuộc GRANT UPDATE |
| `service_material_norms` | tenant | SELECT, INSERT, DELETE; không UPDATE | không | không | thay bộ = DELETE + INSERT |
| `inventory_settings` | tenant, một dòng | SELECT, INSERT; UPDATE chỉ `auto_deduct_enabled`, `auto_deduct_enabled_at`, `expiry_alert_days`, `require_second_approver`, `version`, `updated_by`, `updated_at` | không | không | PK `tenant_id`; `updated_at` thuộc GRANT UPDATE |
| `stock_min_levels` | tenant | SELECT, INSERT, DELETE; UPDATE chỉ `min_quantity`, `updated_by`, `version`, `updated_at` | không | không | PK `(tenant_id, warehouse_id, product_id)`; `updated_at` thuộc GRANT UPDATE |
| `stock_documents` | tenant, append-only | SELECT, INSERT theo cột (không `created_at`; S25-03a thêm INSERT `customer_order_id`); REVOKE UPDATE, DELETE | không | không | `refuse_update_delete()` + `refuse_truncate()` |
| `stock_movements` (S8-04b; mở rộng S8-05, S25-01) | tenant, append-only | SELECT, INSERT theo cột (không `created_at`, S8-05 thêm `purchase_order_line_id`, S25-01 thêm `unit_cost_vnd`, `supplier_lot_code`); REVOKE UPDATE, DELETE | không | không | `append_only`, `apply`, `no_truncate`, `prepare`, `product_lock`, `reversal_guard`, `sale_return_guard` (0140), `transfer_pair`; FK `stock_movements_purchase_order_line_fk`, CHECK `stock_movements_purchase_receipt_link` + `stock_movements_purchase_link_source` + `stock_movements_unit_cost_range` + `stock_movements_supplier_lot_code_length` + `stock_movements_receipt_lot_meta`, index `stock_movements_purchase_order_line_idx`; quyết định 54, 55; link đơn bắt buộc với `purchase_receipt`, kind `receipt` |
| `stock_lots` | tenant | **chỉ SELECT** | không | không | chỉ hai hàm definer `stock_movements_prepare()` (kiểm kê) và `stock_movements_apply()` ghi; cột `unit_cost_vnd`, `supplier_lot_code` chỉ `stock_movements_apply()` ghi (quyết định 57) |
| `stock_balances` | tenant | **chỉ SELECT** (không INSERT/UPDATE/DELETE) | không | không | chỉ hai hàm definer `stock_movements_prepare()` (dòng 0 khi kiểm kê) và `stock_movements_apply()` ghi; quyết định 54 |
| `stock_pending_issues` | tenant, append-only | SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE | không | không | `refuse_update_delete()` + `refuse_truncate()` |
| `stock_auto_deduction_claims` (S8-04a) | tenant, append-only | SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE | không | không | PK `(tenant_id, appointment_id)`; FK ghép tới `appointments`; `refuse_update_delete()` + `refuse_truncate()` |
| `stock_pending_issue_resolutions` | tenant, append-only | SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE | không | không | `refuse_update_delete()` + `refuse_truncate()` |
| `appointment_status_history` (bổ sung) | tenant | không đổi | không | không | thêm index `appointment_status_history_completed_idx` (S8-04a) |
| `purchase_orders` (S8-05, migration 0084) | tenant | SELECT, INSERT; UPDATE chỉ cột `=`; **không DELETE** (bỏ nháp = hủy) | không | không | FK ghép `cancelled_by` → `users`; index `purchase_orders_status_idx`, `purchase_orders_warehouse_idx`, `purchase_orders_supplier_idx`; `code`, `supplier_id`, `warehouse_id`, `created_by` không có UPDATE grant; quyết định 61 |
| `purchase_order_lines` (S8-05, migration 0084) | tenant | SELECT, INSERT, DELETE (chỉ khi đơn `draft`, API kiểm dưới khóa đơn); UPDATE chỉ cột `=` | không | không | FK `(tenant_id, purchase_order_id, warehouse_id)` → đơn; index `purchase_order_lines_product_idx (tenant_id, product_id)` phục vụ chặn lưu trữ sản phẩm còn dòng đơn mở và tra FK RESTRICT; `purchase_order_id`, `warehouse_id`, `product_id`, `line_no` không có UPDATE grant |
| `notifications`, `user_notification_settings` (bổ sung S8-05, migration 0084) | tenant | không đổi quyền | không | không | DROP + ADD CHECK `notifications_kind`, `user_notification_settings_kinds_disabled` thêm `inventory_alert`; enum `packages/shared` thêm ở S8-13 |
| Hàm `stock_movements_prepare()`, `stock_movements_apply()` | `SECURITY DEFINER` | **không EXECUTE** (chỉ qua trigger) | không | không | chủ `spa_migrator`, `SET search_path = pg_catalog, pg_temp` (tên bảng viết `public.`), `REVOKE ALL … FROM PUBLIC`; test catalog S8-04c: chủ, `prosecdef`, `proconfig`, ACL rỗng |
| Hàm `stock_transfer_pair_check()`, `products_base_unit_guard()`, `stock_movements_product_lock()`, `stock_movements_reversal_guard()`, `stock_movements_sale_return_guard()` (S33-03a, 0140) | `SECURITY INVOKER` | chỉ qua trigger | không | không | `search_path = pg_catalog, pg_temp` cố định; `REVOKE ALL FROM PUBLIC` |

Đơn đặt hàng, liên kết sổ → dòng đơn và kind `inventory_alert` chi tiết ở mục 17; quyết định 61–66.

### 2.5 Bảng S15: Nhiều cơ sở (thiết kế S15-01; migration ở S15-02, S15-05, S15-08, S15-09a, S15-14)

Không ngoại lệ RLS mới, không role mới, không hàm `SECURITY DEFINER` mới; mọi đọc/ghi chạy `spa_app` trong `withTenant`. `spa_relay` không có quyền trên bảng nào dưới đây; `spa_app` không có `TRUNCATE`. Chi tiết cột ở mục 19; quyết định 81–88; ADR 0003 (M1–M23).

| Bảng | Loại | `spa_app` | `spa_gateway` | `spa_platform` | Ghi chú |
| --- | --- | --- | --- | --- | --- |
| `channel_account_branches` (S15-02, migration 0092) | tenant | SELECT, INSERT, DELETE; UPDATE chỉ `is_default`, `updated_at` | không | không | M1: danh sách Zalo n–n của cơ sở, Zalo mặc định; `gateway_list_channel_accounts()` và `platform_channel_health` không đổi (M2). Ba trigger `SECURITY INVOKER` (`search_path` cố định, không cấp `EXECUTE`): `branch_link` (AFTER INSERT trên `channel_accounts`), `unset_default` (AFTER UPDATE OF `lifecycle` `active` → `removed` trên `channel_accounts`), `default_guard` (BEFORE INSERT/UPDATE OF `is_default` khi bật cờ; tài khoản không `active` → 23514 `CHANNEL_DEFAULT_NOT_ACTIVE`) |
| `campaign_channel_accounts` (S15-08, migration 0097) | tenant | SELECT, INSERT; không UPDATE, không DELETE | không | không | M11: Zalo đã chọn của campaign; bộ Zalo bất biến sau khi tạo (như `campaigns.channel_account_id`); trigger `link_primary_account` (AFTER INSERT trên `campaigns`, `SECURITY INVOKER`, `search_path` cố định, không cấp `EXECUTE`) chèn Zalo chính |
| `customer_global_ids` (S15-14a, migration 0098) | tenant | SELECT, INSERT; UPDATE chỉ `customer_id`, `updated_at` (chỉ dùng khi gộp); không DELETE/TRUNCATE | không | không | M13: không log, không DTO; audit/outbox chỉ id/enum |
| `zalo_profile_lookups` (S15-09a, migration 0096) | tenant | SELECT, INSERT; UPDATE chỉ `status`, `attempts`, `next_attempt_at`, `last_error`, `updated_at`; không DELETE/TRUNCATE | — | — | M14: hàng tra hồ sơ bền; worker lõi gọi gateway `getUserInfo`, gateway không ghi bảng; lỗi không lưu giá trị định danh |
| `customer_identity_conflicts` (S15-09a, migration 0096) | tenant | SELECT, INSERT; UPDATE chỉ `status`, `resolved_at`, `resolved_by`, `updated_at`; không DELETE/TRUNCATE | — | — | M16: không lưu giá trị định danh |
| `customers` (bổ sung) | tenant | UPDATE thêm `provisional` (S15-14a, migration 0098) và `source` (S15-22b, migration 0101, trigger `source_guard` chỉ cho `zalo_sync` → `zalo`/`booking`), `nickname`, `customer_code` (S29-01, migration 0123); S15-06 bỏ NOT NULL `primary_branch_id` (migration 0095, S15-06a; quyền cột không đổi); S15-07 xóa cột `primary_branch_id` cùng FK `customers_primary_branch_fk`, `customers_primary_branch_idx`, `customers_branch_recent_idx` (migration 0100, S15-07f); quyền UPDATE trên cột mất cùng cột, không REVOKE/GRANT thêm | không | không | M15, M19; quyết định 87 |

### 2.6 Bảng S11: tài khoản, bằng chứng và phiên app khách (S11-02a/b/c, migration 0102–0104)

RLS + FORCE, policy `tenant_isolation`, SELECT/INSERT/UPDATE theo cột; codes/tickets/sessions có DELETE toàn bảng dưới guard giữ 30 ngày; không TRUNCATE. `spa_platform`, `spa_gateway`, `spa_relay` không có quyền. Không ngoại lệ RLS hay role mới; ba hàm trigger INVOKER của 0103 không cấp EXECUTE cho PUBLIC/runtime. Chi tiết ở mục 18.

| Bảng | Loại | `spa_app` (quyền cột) | `spa_platform` | Ghi chú |
| --- | --- | --- | --- | --- |
| `customer_accounts` | tenant | SELECT mọi cột; INSERT mọi cột trừ `created_at`, `updated_at`; UPDATE chỉ `customer_id`, `updated_at` | không | `customer_id` chỉ chuyển sang hồ sơ được gộp vào (trigger `customer_follows_merge`); SĐT, điều khoản và khóa bất biến (`keys_final`) |
| `customer_credentials` | tenant | SELECT mọi cột; INSERT chỉ `tenant_id`, `customer_account_id`, `password_hash`; UPDATE chỉ `password_hash`, `failed_count`, `locked_until`, `lockout_level`, `updated_at` | không | `password_changed_at` do trigger đặt; không đưa hash vào DTO/log |
| `customer_verification_codes` | tenant | SELECT mọi cột; INSERT mọi cột trừ `created_at`, `updated_at`, `failed_count`, `consumed_at`, `invalidated_at`; UPDATE chỉ `failed_count`, `consumed_at`, `invalidated_at`, `code_enc`, `updated_at` (`code_enc`: SELECT/INSERT/UPDATE cho `spa_app`, 0113; UPDATE chỉ để xóa về NULL); DELETE có guard | không | bindings bất biến (kể cả `lookup_at`, chỉ INSERT, 0112; `code_enc` chỉ INSERT, trigger `code_scrub` xóa khi mã kết thúc), tối đa 5 lần sai; giữ ≥30 ngày từ mốc kết thúc/hết hạn sớm nhất |
| `customer_verification_tickets` | tenant | SELECT mọi cột; INSERT mọi cột trừ `created_at`, `updated_at`, `consumed_at`, `invalidated_at`; UPDATE chỉ `consumed_at`, `invalidated_at`, `updated_at`; DELETE có guard | không | một ticket/mã, digest unique theo tenant; giữ ≥30 ngày như mã |
| `customer_sessions` | tenant | SELECT mọi cột; INSERT chỉ `id`, `tenant_id`, `customer_account_id`, `token_digest`, `expires_at`; UPDATE chỉ `last_seen_at`, `revoked_at`, `revoke_reason`, `updated_at`; DELETE có guard | không | hạn tuyệt đối 90 ngày, thu hồi vĩnh viễn; giữ ≥30 ngày từ thu hồi/hết hạn sớm nhất (migration 0104) |

### 2.7 Bảng S19: Đơn dịch vụ và thu chi của khách (S19-01a, migration 0106)

RLS + FORCE, policy `tenant_isolation`; `spa_app` có SELECT toàn bảng và INSERT theo cột (mọi cột trừ cột server đặt); không DELETE, không TRUNCATE. `spa_platform`, `spa_gateway`, `spa_relay` không có quyền. Không ngoại lệ RLS, role hay hàm mới. Chi tiết ở mục 20.

| Bảng | Loại | `spa_app` (quyền cột) | Role khác | Ghi chú |
| --- | --- | --- | --- | --- |
| `customer_orders` | tenant | SELECT; INSERT chỉ `id`, `tenant_id`, `customer_id`, `branch_id`, `created_by`, `idempotency_key`, `request_hash` (S25-03a); UPDATE chỉ `status`, `cancel_reason`, `version`, `updated_at` | không | hủy = `cancelled`, giữ dòng; `no_truncate` |
| `customer_order_items` | tenant, bất biến | SELECT; INSERT mọi cột trừ `created_at`; không UPDATE | không | `append_only`, `no_truncate` |
| `customer_payments` | tenant, append-only | SELECT; INSERT mọi cột trừ `created_at`; không UPDATE | không | `append_only`, `no_truncate` |
| `customer_order_returns` | tenant, append-only | SELECT; INSERT mọi cột trừ `created_at`; không UPDATE | không | S33-02a, migration 0138; `append_only`, `no_truncate`, `return_guard` |

### 2.8 Bảng S36: Gọi thoại trong app (S36-01a, migration 0152; S36-05a, migration 0153)

RLS + FORCE, policy `tenant_isolation`; không DELETE, không TRUNCATE. `spa_platform`, `spa_gateway`, `spa_relay` không có quyền. Không ngoại lệ RLS, role hay hàm mới. Chi tiết ở mục 21.

| Bảng | Loại | `spa_app` (quyền cột) | Role khác | Ghi chú |
| --- | --- | --- | --- | --- |
| `calls` | tenant, theo cơ sở | SELECT; INSERT chỉ `id`, `tenant_id`, `branch_id`, `customer_id`, `direction`, `status`, `staff_user_id`, `ringing_at`; UPDATE chỉ `status`, `staff_user_id`, `ringing_at`, `answered_at`, `ended_at`, `updated_at` | không | cơ sở, khách, chiều gọi và `created_at` không đổi; `no_truncate` |
| `call_duty` | tenant, theo nhân viên | SELECT; INSERT chỉ `tenant_id`, `user_id`, `on_until`; UPDATE chỉ `on_until`, `updated_at` | không | S36-05a, migration 0153; nhân viên và `created_at` không đổi; `no_truncate` |

## 3. Tổ chức

### `tenants` (S0, S1 bổ sung)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | S0: `CHECK tenant_id = id` |
| `name` | text not null | tên hiển thị |
| `slug` | text not null, **không default** | S1-04b. `UNIQUE (slug)` toàn cục (`tenants_slug_key`), `CHECK char_length(slug) BETWEEN 3 AND 40 AND slug ~ '^[a-z0-9](-?[a-z0-9]){2,39}$'` (`tenants_slug_format`; riêng pattern cho phép tới 79 ký tự khi có gạch nối, nên có thêm giới hạn độ dài, vẫn ≤ 63 của một nhãn DNS); chỉ `spa_platform` đặt (khi INSERT; không ai UPDATE được). Mọi INSERT phải ghi slug (thiếu → 23502); fixture test dùng `freshSlug()`. Backfill 0011 (default tạm `'t-' + uuid ngẫu nhiên bỏ gạch` chỉ trong migration, `DROP DEFAULT` ngay sau): tenant demo → `demo`, tenant có trong `tenant_domains` → `t-` + id bỏ gạch, tenant khác giữ giá trị tạm. Tên dành riêng (`admin`, …) kiểm ở `provision_tenant` (S1-16) |
| `status` | text not null default `active` | S1-04b. `CHECK status IN ('active', 'suspended')`; chỉ `spa_platform` đổi |
| `settings` | jsonb not null default `{}` | S1-04b. `CHECK jsonb_typeof(settings) = 'object'`. `brandColor` (hex #rrggbb chữ thường từ S21-05a; dữ liệu cũ có thể còn tên teal…slate, đọc qua storedBrandColor), `logoKey` (S3 `tenants/<id>/branding/…`), `logoContentType`, `logoIconVersion` (S23-01: 20 hex, bộ biểu tượng ở `branding/icons/<version>/`; đặt và xóa cùng `logoKey`), `loginOtp` (`off` mặc định, Q-05; chỉ `LoginOtpSettingsService` ghi khóa này, `PATCH /api/tenant/login-otp`; bật bị từ chối 409 `OTP_CHANNEL_UNAVAILABLE` khi runtime chưa có kênh, S1-11f); khóa S3 `inbox.slaMinutes`, `push.privacyMode`, `clinical.consentTextVersion` (S3-12b) ở mục 12; cấu hình sau này thêm khóa mới, kiểm bằng zod |
| `session_cutoff_at` | timestamptz null | S1-16j (migration 0028). Mốc cắt phiên (Q-19 (a)): đặt khi tạm ngưng (trigger `tenants_session_cutoff`, cả khi ai đó `UPDATE status` trực tiếp), **không bao giờ giảm hay xóa** (kể cả chủ bảng), giữ nguyên khi kích hoạt lại; phiên/token cấp trước mốc vô hiệu vĩnh viễn (app đọc ở PR sau). `spa_app` đọc được (SELECT cấp bảng), không ai ghi trực tiếp (`spa_platform` chỉ UPDATE `name`, `status`, `updated_at`; không SELECT cột này) |
| `created_at`, `updated_at` | timestamptz | |

### `branches` (S0, S1 bổ sung)

Đã có trong code (S1-04a, migration 0010): `address text`, `phone_e164 text` (SĐT cơ sở, không phải dữ liệu khách; `CHECK phone_e164 ~ '^\+[1-9][0-9]{6,14}$'`), `status text not null default 'active'` (`CHECK status IN ('active', 'archived')`), `archived_at timestamptz` (`CHECK (status = 'archived') = (archived_at IS NOT NULL)`). Unique index `branches_tenant_id_active_name_key` trên `(tenant_id, lower(name)) WHERE status = 'active'`: tên trùng không phân biệt hoa thường chỉ bị chặn giữa các cơ sở đang hoạt động của cùng tenant; tenant khác và cơ sở đã ngừng dùng lại tên được; mở lại cơ sở vào tên đang dùng → 23505. Quyền giữ nguyên (`spa_app` CRUD cấp bảng). Không xóa cứng (dữ liệu nghiệp vụ sau này tham chiếu cơ sở). Giờ mở cửa, số giường: S4/S5.

### `tenant_domains` (S0-09)

Giữ nguyên; S1-04a (migration 0010) thêm `is_default boolean not null default false` (subdomain `<slug>.<TENANT_ROOT_DOMAIN>`, không gỡ được — chặn gỡ ở S1-16), unique index `tenant_domains_tenant_id_default_key` trên `(tenant_id) WHERE is_default`. Chỉ là metadata: `lookup_tenant(host)` và quyền định tuyến không đổi. Seed dev đánh dấu `demo.spa.localhost` là tên miền mặc định của tenant demo. Ghi qua hàm `SECURITY DEFINER` của `spa_migrator` (`spa_platform` không còn `INSERT/DELETE` từ 0030); cùng hàm đó phát `tenant_domains.changed` (outbox → Redis pub/sub) để các instance xóa cache phân giải.

### `plans` (S1-04c, toàn hệ thống)

Đã có trong code (migration 0012). Không `tenant_id`, không RLS, nằm trong `GLOBAL_TABLES` (`db-safety-contract.ts`) với lý do: chỉ chứa định nghĩa gói, mọi tenant đọc được mọi gói mà không lộ gì. `spa_app` chỉ SELECT (không tự nâng hạn mức qua danh mục); `spa_platform` SELECT/INSERT/UPDATE/DELETE; `spa_relay`, PUBLIC không có quyền.

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id` | uuid | UUID v7 sinh ở app |
| `code` | text not null | `UNIQUE (code)` (`plans_code_key`), `CHECK code ~ '^[a-z][a-z0-9_]{1,39}$'`; `trial`, … (Q-18) |
| `name` | text not null | |
| `max_branches`, `max_users` | integer not null | `CHECK > 0` |
| `features` | text[] not null default `{}` | tính năng theo gói, ví dụ `inventory` (Phase 2) |
| `price_note` | text | chỉ hiển thị; không thanh toán ở Phase 1 |
| `active` | boolean not null default `true` | gói ngừng bán vẫn giữ cho tenant cũ (đặt `false` thay vì xóa) |
| `created_at`, `updated_at` | timestamptz | |

Dòng `trial` được tạo cùng `subscriptions` (S1-04d).

### `subscriptions` (S1-04d, tenant)

Đã có trong code (migration 0013): ENABLE + FORCE RLS + policy `tenant_isolation` cùng migration, FK khai báo trong `CREATE TABLE`. Từ migration 0023 (S1-16b, Q-14 (a)) thêm đường đọc chéo tenant duy nhất cho `spa_platform` (policy `platform_directory`, mục 2); `tenant_isolation` chỉ còn áp cho `spa_app`, `spa_migrator`.

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id)`: một gói hiện tại mỗi tenant (lịch sử đổi gói nằm ở audit); `UNIQUE (tenant_id, id)`; FK `(tenant_id, tenant_id) → tenants (tenant_id, id)` |
| `plan_id` | uuid not null → `plans` | FK tới bảng toàn hệ thống, `ON DELETE RESTRICT` (gói đang dùng không xóa được; ngừng bán bằng `active = false`) |
| `branch_quota`, `user_quota` | integer not null | `CHECK > 0`; chép từ gói khi tạo, Super Admin ghi đè được (kể cả thấp hơn số đang dùng, US-ADM-05) |
| `used_branches`, `used_users` | integer not null default 0 | `CHECK >= 0`; **không** ràng buộc `<= quota` (vượt hạn mức vẫn lưu được; chặn tạo mới ở service S1-12/S1-13). Bộ đếm, cập nhật **cùng transaction** khi tạo/ngừng cơ sở, tạo/khóa user bằng service (không trigger); `spa_app` chỉ UPDATE hai cột này, bằng SQL tường minh (Drizzle `update()` luôn ghi `updated_at` → 42501). Lý do: kiểm hạn mức cần khóa hàng (`SELECT … FOR UPDATE`), và Super Admin xem số dùng mà không đọc `users`/`branches` chéo tenant |
| `starts_at`, `ends_at` | timestamptz | `starts_at` not null default `now()`; `ends_at` null = không hạn, `CHECK ends_at > starts_at` |
| `created_at`, `updated_at` | timestamptz | |

Khởi tạo: migration 0013 tạo gói `trial` (id cố định `0199f000-0000-7000-8000-00000000a001`, 2 cơ sở, 10 user — giá trị khởi đầu, Q-18; dòng đã có thì giữ nguyên) và backfill subscription `trial` cho các tenant lấy từ `tenant_domains` + id demo (đặt `app.tenant_id` từng tenant; `used_branches` = số cơ sở active, `used_users` = 0). Seed dev (`TRIAL_PLAN` trong `apps/api/src/seed.ts`) đảm bảo gói rồi subscription của tenant demo qua `spa_platform`, sau đó `spa_app` tính lại `used_branches`; chạy lại không đổi quota đã sửa.

## 4. Người dùng & quyền

### `users`

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `full_name` | text not null | |
| `phone_e164` | text | chuẩn hóa E.164; unique `(tenant_id, phone_e164)` với user chưa `disabled` (index một phần) |
| `email` | text | lưu chữ thường (`CHECK email = lower(email)`); unique `(tenant_id, email)` với user chưa `disabled` (index một phần): user bị khóa nhả SĐT/email cho người mới; mở khóa lại vào SĐT/email đã có người dùng thì lỗi |
| `status` | text not null | `invited` (mặc định) \| `active` \| `disabled`; `CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL)` |
| `last_login_at` | timestamptz | |
| `disabled_at` | timestamptz | có giá trị đúng khi `status = 'disabled'` (CHECK) |

CHECK thêm (S1-05a): `full_name` không rỗng, `phone_e164` đúng E.164, `email` có `@` và tối đa 254 ký tự. FK `(tenant_id, tenant_id)` → `tenants`. SĐT/email nhân viên lưu rõ để đăng nhập và hiển thị cho người có `user.manage`; không log (logger redact). Không gộp user giữa tenant (quyết định 1).

### `user_credentials`

`tenant_id`, `user_id` (PK `(tenant_id, user_id)`, FK → `users`), `password_hash text not null` (argon2id, chuỗi PHC; CHECK bắt đầu bằng `$argon2id$`), `password_changed_at timestamptz not null` (trigger đặt `now()` khi INSERT và mỗi khi `password_hash` đổi; ghi trực tiếp bị bỏ qua), `failed_count int not null default 0`, `locked_until timestamptz`, `lockout_level smallint not null default 0` (thời gian khóa nhân đôi; CHECK 0–20, S1-07 dừng tăng ở 20); `failed_count` không âm. User `invited` chưa có dòng cho tới khi kích hoạt (Q-15). Tách khỏi `users` để truy vấn danh sách nhân viên không bao giờ chạm hash. Cột TOTP (nếu Q-05 chọn TOTP) thêm sau với hậu tố `_enc`.

### `user_credential_tokens`

`id`, `tenant_id`, `user_id`, `purpose` (`activation` \| `password_reset`), `token_hash bytea not null` (unique theo tenant `UNIQUE (tenant_id, token_hash)`, SHA-256 của token 32 byte ngẫu nhiên, CHECK 32 byte), `expires_at` (CHECK `> created_at` và tối đa `created_at` + 72 giờ với `activation`, + 1 giờ với `password_reset`; `spa_app` không ghi được `created_at`), `consumed_at` (đã dùng hoặc bị thay thế), `created_by` (user hoặc null khi Super Admin tạo), `created_at`, `updated_at`. Cách cấp: Q-15 (a). S1-06b (migration 0018): FK `(tenant_id, user_id)` và `(tenant_id, created_by)` → `users`; tối đa một link còn sống mỗi user + mục đích (`UNIQUE (tenant_id, user_id, purpose) WHERE consumed_at IS NULL`): tạo link mới thì trong cùng transaction đặt `consumed_at` cho link cũ trước rồi mới INSERT. `consumed_at` đặt rồi giữ giá trị đầu (trigger `keep_once_set`), nên link cũ không sống lại; nhưng lần ghi thứ hai vẫn khớp dòng, nên **dùng link bắt buộc** dạng `UPDATE … SET consumed_at = now() WHERE tenant_id = … AND token_hash = $1 AND consumed_at IS NULL AND expires_at > now() RETURNING …` và coi 0 dòng là link không hợp lệ (không bao giờ chỉ theo hash). Index `(tenant_id, user_id)`, `(tenant_id, created_by)`, `(tenant_id, expires_at)`. Chỉ xóa được dòng đã dùng hoặc hết hạn (trigger `refuse_live_delete('consumed_at', 'expires_at')`, 42501); TRUNCATE bị chặn.

### `user_sessions`

`id`, `tenant_id`, `user_id`, `created_at`, `last_seen_at`, `idle_expires_at` (trượt 30 ngày), `expires_at` (tuyệt đối 90 ngày), `revoked_at`, `revoke_reason` (`self` \| `manager` \| `user_disabled` \| `password_changed` \| `refresh_reuse` \| `tenant_suspended`), `device_label text` (rút từ User-Agent, ≤ 80 ký tự), `last_ip inet`, `otp_verified_at`. Index `(tenant_id, user_id) WHERE revoked_at IS NULL`. Phiên còn hiệu lực = `revoked_at IS NULL AND idle_expires_at > now() AND expires_at > now()` (không đặt `now()` trong điều kiện index) **và** tenant `active` và (`tenants.session_cutoff_at IS NULL` hoặc `created_at > session_cutoff_at`) (S1-16m, `SESSION_USABLE` = `SESSION_LIVE` thuần trên hàng phiên + `SESSION_TENANT_OK`; thu hồi hàng loạt của user dùng `SESSION_LIVE` nên vẫn chạy khi tenant tạm ngưng: phiên tạo trước mốc cắt vô hiệu vĩnh viễn, cả sau khi kích hoạt lại, cả khi consumer thu hồi bền chưa chạy). Đăng nhập (mật khẩu, OTP) và refresh đọc dòng tenant `FOR SHARE` để một giao dịch tạm ngưng đang chạy được chờ rồi mới thấy `suspended`. Consumer worker `tenant.suspended` (pub/sub, `spa_app` trong `withTenant`) và job `auth.token_cleanup` (đối soát bền, chạy sau đăng nhập/refresh đầu tiên của tenant) thu hồi các phiên chưa thu hồi tạo trước mốc theo lô, khóa theo thứ tự id, lý do `tenant_suspended`, mỗi phiên một `auth.session_revoked` (actor system) cùng giao dịch; chỉ là dọn dẹp, mất tin pub/sub không đổi quyền truy cập. S1-06a (migration 0017): `UNIQUE (tenant_id, id)`, FK `(tenant_id, user_id)` → `users` (không cascade); CHECK `revoke_reason` thuộc danh sách trên, `revoked_at` có giá trị đúng khi có `revoke_reason`, `idle_expires_at <= expires_at` (khi trượt hạn, S1-07 phải kẹp `LEAST(now() + 30 ngày, expires_at)`), `device_label` 1–80 ký tự; thu hồi là vĩnh viễn: khi `revoked_at` đã có, ghi vào `revoked_at`/`revoke_reason` bị bỏ qua, giữ lý do đầu tiên (trigger `keep_once_set`, áp cả chủ bảng; thu hồi hàng loạt lẫn phiên đã thu hồi vẫn chạy). Index thêm `(tenant_id, user_id)` (cho FK) và `(tenant_id, expires_at)` (dọn dẹp). Chỉ xóa được phiên đã thu hồi hoặc quá `expires_at` (trigger, 42501); xóa phiên kéo theo refresh token của phiên đó. Access JWT mang `sid`; `AuthGuard` kiểm phiên trong DB (`user_sessions`, trong `withTenant`) ở mỗi request nên phiên đã thu hồi chết ngay sau COMMIT, không dùng cờ thu hồi Redis và đúng trên mọi instance. Chỗ nối cho sau này (S2/S3: ngắt Socket.IO, xóa subscription push): consumer của sự kiện outbox `user.sessions_revoked`, không phải cờ Redis. S3-05a (migration 0048) thêm `UNIQUE (tenant_id, id, user_id)` (`user_sessions_tenant_id_id_user_id_key`), đích của FK `(tenant_id, session_id, user_id)` từ `push_subscriptions` (mục 12).

### `refresh_tokens`

`id`, `tenant_id`, `session_id` (FK → `user_sessions` ON DELETE CASCADE), `token_hash bytea` (unique theo tenant: `UNIQUE (tenant_id, token_hash)`), `issued_at`, `expires_at`, `used_at`. Dùng lại token có `used_at` → thu hồi cả phiên. Job dọn dòng hết hạn > 7 ngày. S1-06a (migration 0017): FK `(tenant_id, session_id)` → `user_sessions` `ON DELETE CASCADE`; `token_hash` là SHA-256 (CHECK 32 byte), unique **theo tenant** `UNIQUE (tenant_id, token_hash)` (tra cứu luôn trong `withTenant`, tenant lấy từ Host); CHECK `expires_at > issued_at`; index `(tenant_id, session_id)`, `(tenant_id, expires_at)`; `used_at` đặt rồi giữ giá trị đầu (ghi lại bị bỏ qua, trigger `keep_once_set`); S1-07 phát hiện dùng lại bằng `UPDATE … SET used_at = now() WHERE used_at IS NULL RETURNING`. Chỉ xóa được token đã hết hạn, hoặc của phiên đã thu hồi/quá hạn tuyệt đối/đã xóa (cascade) (trigger, 42501), để bằng chứng xoay vòng của phiên đang sống còn nguyên.

### `otp_challenges`

`id`, `tenant_id`, `user_id`, `session_draft_id uuid` (ràng buộc với bước mật khẩu đã qua), `code_hash bytea`, `channel text`, `expires_at` (5 phút), `attempts`, `resend_count`, `consumed_at`. Chỉ dùng khi tenant bật OTP (mặc định tắt). S1-06b (migration 0018), **chưa dùng** (Q-05 (d), S1 không có kênh OTP): FK `(tenant_id, user_id)` → `users`; `session_draft_id` không FK (phiên chỉ cấp sau khi đúng mã), `UNIQUE (tenant_id, session_draft_id)` (gửi lại mã = cập nhật `code_hash`, `expires_at` tại chỗ); `code_hash` là HMAC-SHA-256 có khóa của mã (CHECK 32 byte; SHA-256 trơn của 6 chữ số dò ngược được); `channel` là khóa chữ thường (`^[a-z][a-z0-9_]{0,31}$`); `attempts` 0–5, `resend_count` 0–3 (CHECK), `expires_at` tối đa `created_at` + 15 phút (CHECK); bộ đếm và `expires_at` không giảm (trigger, 42501) nên không reset được số lần đoán, không làm hết hạn sớm để xóa rồi tạo lại; `consumed_at` giữ giá trị đầu (dùng cùng dạng UPDATE có điều kiện như link); TRUNCATE bị chặn; index `(tenant_id, user_id)`, `(tenant_id, expires_at)`; chỉ xóa được dòng đã dùng hoặc hết hạn.

### `roles`

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `name` | text not null | `UNIQUE (tenant_id, lower(name))` |
| `system_key` | text | `owner` \| `manager` \| `doctor` \| `sale` \| `technician`; null với custom role; `UNIQUE (tenant_id, system_key)` |
| `is_system` | boolean not null | `CHECK (is_system = (system_key IS NOT NULL))` |
| `based_on_role_id` | uuid | role được nhân bản từ đó (chỉ để hiển thị); FK `(tenant_id, based_on_role_id)` → `roles` `ON DELETE SET NULL (based_on_role_id)` |
| `version` | integer not null default 1 | khóa lạc quan; `CHECK (version >= 1)` |
| `created_by` | uuid | null với role hệ thống; FK `(tenant_id, created_by)` → `users` |

CHECK thêm (S1-05b): `name` không rỗng; role hệ thống không có `created_by`, `based_on_role_id`. Role hệ thống seed khi tạo tenant từ template trong `packages/shared`. Role `owner` bất biến: trigger từ chối UPDATE (kể cả không đổi gì) và DELETE trên `roles`/`role_permissions` của role `owner` (lớp hai, sau kiểm ở service); `system_key`/`is_system` của mọi role không đổi được (không nâng custom role thành `owner`); INSERT role `owner` vẫn được (seed); grant của `owner` chỉ INSERT được trong chính transaction đã tạo role `owner` (so `xmin`), sau đó cố định; TRUNCATE hai bảng bị chặn bằng trigger mức câu lệnh. Migration cần sửa dòng của `owner` tắt trigger tạm thời trong transaction của nó (ghi ở đầu migration 0015). Hàm trigger thường (SECURITY INVOKER), `search_path` cố định, lỗi 42501.

### `role_permissions`

`tenant_id`, `role_id`, `permission_key text`, `scope text CHECK (scope IN ('own','assigned','branch','all'))`. `created_at`, `updated_at`; `permission_key` CHECK dạng `a.b(.c)`. PK `(tenant_id, role_id, permission_key)`; FK `(tenant_id, role_id)` → `roles` ON DELETE CASCADE. `permission_key` kiểm theo danh mục ở `packages/shared` (zod) khi ghi; không có bảng `permissions` trong DB (quyết định 3). `channel.connect` chỉ có trên role hệ thống `owner` (`all`) và `manager` (`branch`) (migration 0093): `CHECK (permission_key <> 'channel.connect')` không viết được vì phụ thuộc role, nên chặn bằng trigger + service + zod. Trigger (migration 0015) kiểm cả role cũ (OLD) và mới (NEW): không chuyển grant vào/ra role `owner`; `channel.connect` chỉ INSERT/UPDATE được lên role `owner` hoặc `manager` (migration 0093 thay thân trigger; role lạ cũng bị từ chối).

### `user_branch_roles`

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `user_id` | uuid | FK `(tenant_id, user_id)` → `users` |
| `branch_id` | uuid null | FK `(tenant_id, branch_id)` → `branches`; **null = toàn chuỗi** (mọi cơ sở, kể cả cơ sở tạo sau) |
| `role_id` | uuid | FK `(tenant_id, role_id)` → `roles` (không cascade: xóa role đang gán bị từ chối) |
| `created_by` | uuid | null với gán lúc seed; FK `(tenant_id, created_by)` → `users` |

Có `created_at`, `updated_at`; index `(tenant_id, role_id)`, `(tenant_id, branch_id)`, `(tenant_id, created_by)` cho mỗi FK. Cơ sở đang được gán cũng không xóa được (FK không cascade). `UNIQUE NULLS NOT DISTINCT (tenant_id, user_id, branch_id)`: một role mỗi cơ sở, tối đa một role toàn chuỗi. Role `owner` chỉ gán với `branch_id IS NULL` (trigger INSERT/UPDATE OF `role_id`, `branch_id`, migration 0016, hàm SECURITY INVOKER, lỗi 42501; áp cả cho chủ bảng). Luôn còn ít nhất một gán `owner` toàn chuỗi: constraint trigger `last_owner` (DEFERRABLE INITIALLY DEFERRED, kiểm lúc COMMIT nên bàn giao trong một transaction theo thứ tự nào cũng được) từ chối (42501, `LAST_OWNER`) khi xóa/đổi role gán owner cuối cùng; hai transaction đồng thời gỡ hai owner cuối thì chỉ một thành công (từ migration 0021 tuần tự hóa bằng dòng `rbac_revisions` của tenant, không còn khóa hàng `tenants`; xem "Thứ tự khóa" ở mục `rbac_revisions`). TRUNCATE bị chặn. "Chủ sở hữu còn lại phải `active`" (khóa user) vẫn là quy tắc service (S1-09/S1-13), kiểm sau `lockRbacRevision(tx)` (giữ dòng revision tới COMMIT), không bằng `SELECT … FOR UPDATE` trên `tenants`.

### `rbac_revisions`

`tenant_id` (PK; FK `(tenant_id, tenant_id)` → `tenants`), `revision bigint not null default 1 CHECK (revision > 0)`, `created_at`, `updated_at`. Một dòng mỗi tenant: nguồn chuẩn về độ mới của quyền hiệu lực đã cache (`perm:<tenant>:<user>`, S1-08f; `permissions.md` §4.4). Chưa có dòng = revision 0: không cần backfill tenant cũ, thay đổi đầu tiên tạo dòng.

Trigger mức câu lệnh (AFTER … FOR EACH STATEMENT, transition table, migration 0021) gọi `rbac_revision_bump()` **ngay trong transaction đang đổi**, tăng **ít nhất một lần mỗi câu lệnh có thay đổi** (mỗi trigger chạy một lần; `INSERT … ON CONFLICT DO UPDATE` vừa thêm vừa sửa chạy cả trigger INSERT và UPDATE nên tăng hai lần): `role_permissions` (INSERT, DELETE kể cả cascade khi xóa role, UPDATE grant), `user_branch_roles` (INSERT, DELETE, UPDATE user/cơ sở/role), `users` (UPDATE `status`; từ 0022 là trigger mức dòng `AFTER UPDATE OF tenant_id, id, status … WHEN` giá trị đổi, hàm `rbac_revision_bump_row()`, nên ghi `last_login_at` không tốn gì, #240), `branches` (INSERT, DELETE, UPDATE `status`; gán toàn chuỗi phạm vi `branch` là ảnh chụp các cơ sở active, quyết định trên #232). `roles` không có trigger (role mới chưa có grant hay gán; chỉ xóa được role chưa gán, grant cascade qua `role_permissions`; đổi tên/`version` không đổi quyền). Đổi tên cơ sở, ghi `last_login_at`, chỉ đổi `updated_at` không tăng.

**Chỉ tenant của người gọi (chủ dự án chọn 1a trên #236):** hàm bump là **SECURITY INVOKER** (`search_path = pg_catalog`, EXECUTE không cấp cho role runtime nào), chỉ tăng revision của tenant trong `app.tenant_id` của người gọi, dưới policy `tenant_isolation` thường; không bao giờ đổi `app.tenant_id`. Dòng bị đổi thuộc tenant khác, hoặc không có ngữ cảnh tenant, thì lỗi 42501 (đóng kín); dưới RLS một câu lệnh vốn chỉ đổi dòng của tenant mình, nên điều này chỉ chặn role vượt RLS. Bảng chỉ có policy `tenant_isolation`, không đường chéo tenant nào (bất biến 1 giữ đúng ba ngoại lệ). Mọi người ghi đặt tenant trước: `spa_app` qua `withTenant`; `provision_tenant` (S1-16, hàm SECURITY DEFINER do `spa_migrator` sở hữu) tự đặt ngữ cảnh của tenant mới trước khi ghi cơ sở, role, grant, gán owner; **không** ghi RBAC dưới `withPlatformTenant` (bump và khóa chạy bằng quyền người gọi, `spa_platform` không có quyền trên `rbac_revisions` hay sequence; migration 0022); sửa dữ liệu bằng `spa_migrator` đặt `app.tenant_id` cho từng tenant (`set_config(..., true)`) trước các câu lệnh của tenant đó. Hàm từ chối bảng ngoài schema `public` (55000).

**Không bao giờ dùng lại, không ai chọn giá trị:** trigger `revision_forward` (BEFORE INSERT OR UPDATE) gán `revision := nextval(rbac_revision_seq)` cho mọi lần ghi, bất kể người ghi đặt gì, và kiểm tra giá trị tăng (23514); người ghi (kể cả chủ bảng) không chọn, hạ hay làm tràn được giá trị. Với dòng có sẵn, trigger BEFORE UPDATE chạy sau khi đã khóa dòng, nên giá trị lớn hơn mọi giá trị đã commit; bump UPDATE trước và chỉ INSERT khi chưa có dòng, nên mỗi lần tăng lấy một số. Rollback (câu lệnh, savepoint, transaction) hoàn lại thay đổi trên dòng nhưng không hoàn lại số đã lấy: giá trị transaction bị hủy đã thấy (có thể đã gắn vào một mục cache) không bao giờ được commit về sau. Tăng ngặt theo tenant, không liên tiếp; người đọc chỉ so sánh bằng. Quyền `spa_app`: SELECT, INSERT (`tenant_id`), UPDATE (`updated_at`), USAGE trên sequence (nextval/currval, không setval), đủ cho bump invoker và `lockRbacRevision`; `spa_platform`, `spa_relay`, PUBLIC không có gì. DELETE (`keep_rows`) và TRUNCATE bị chặn (42501), áp cả chủ bảng: bộ đếm lùi sẽ làm cache cũ trông như mới. Xóa tenant (purge, dọn dev) cần `spa_migrator` trong một transaction: `ALTER TABLE rbac_revisions DISABLE TRIGGER keep_rows`, các lệnh DELETE, `ENABLE TRIGGER keep_rows` (cách gọn hơn: follow-up #240). Không có ngữ cảnh tenant thì truy vấn `rbac_revisions` lỗi (42704 hoặc 22P02), không trả rỗng.

**Thứ tự khóa (chủ dự án chọn 2a trên #236; ép trong DB từ migration 0022, #244):** dòng `rbac_revisions` của tenant là khóa RBAC của tenant, giữ từ lần khóa đầu tới COMMIT. **DB tự ép:** trigger `rbac_revision_lock` (BEFORE … FOR EACH STATEMENT, SECURITY INVOKER, `search_path = pg_catalog`, chỉ tenant trong `app.tenant_id`, không có ngữ cảnh → lỗi, xem dưới) trên `role_permissions`, `user_branch_roles`, `roles` (INSERT/UPDATE/DELETE, kể cả cascade), `branches` (INSERT/DELETE, UPDATE OF `tenant_id`, `id`, `status`, `name`: `name` vì unique tên cơ sở active; đổi cấu hình khác không lấy khóa RBAC) và `users` (INSERT, UPDATE mọi cột trừ `last_login_at`, `updated_at`: ghi đăng nhập không lấy khóa; test ghim danh sách cột) gọi hàm chung `rbac_revision_lock_current()` (cũng là thân của `lockRbacRevision` và của `provision_tenant`), khóa dòng revision `FOR UPDATE` (tạo dòng nếu tenant chưa có; không có `app.tenant_id` → 42704, rỗng → 42501, tenant không thấy được hoặc không khóa được dòng → 42501, không bao giờ "không khóa gì") **trước** khi câu lệnh khóa dòng nào của nó, nên hai transaction RBAC của một tenant không còn deadlock (40P01) dù quên helper; chạy cả với câu lệnh không đổi dòng nào. **Quy tắc cho mọi transaction đổi RBAC (S1-09, S1-12, S1-13, S1-14, S1-16…):** (1) cần khóa hạn mức thì khóa dòng `subscriptions` (`SELECT … FOR UPDATE`, `used_branches`/`used_users` của S1-12/S1-13) trước mọi câu lệnh RBAC; (2) logic đọc-rồi-ghi (kiểm `LAST_OWNER`/"còn chủ sở hữu active" của S1-09/S1-13, thay cả tập gán của S1-13, sửa role + chống leo thang của S1-14, tạo/ngừng cơ sở của S1-12, `provision_tenant` của S1-16, `seedSystemRoles`) vẫn gọi **`lockRbacRevision(tx)`** (`apps/api/src/modules/rbac/revision-lock.ts`) trước lần đọc đầu tiên: trigger chạy sau khi câu lệnh đã lấy snapshot (đợi đúng nhưng không thấy dữ liệu transaction kia vừa commit), helper là câu lệnh riêng nên các câu lệnh sau thấy snapshot mới, và `SELECT … FOR UPDATE` trên dòng RBAC nằm sau khóa tenant; helper trả revision tại lúc khóa (gọi đầu tiên = giá trị **trước** thay đổi của transaction), không dùng để gắn nhãn cache; (3) trong transaction RBAC không bao giờ `FOR UPDATE` hay `FOR SHARE` trên `tenants` (`FOR NO KEY UPDATE` của UPDATE `tenants` tương thích với `FOR KEY SHARE` của FK); (4) kiểm `LAST_OWNER` / "còn chủ sở hữu active" trong transaction đó, sau `lockRbacRevision`. Trigger bump vẫn là lưới an toàn cho revision. `user_branch_roles_last_owner` (0016) được thay trong 0021, bỏ `FOR NO KEY UPDATE` trên `tenants`, vì transaction gỡ owner đã giữ dòng revision, nên các lần gỡ owner cuối đồng thời vẫn tuần tự. **TRUNCATE** `role_permissions`/`user_branch_roles` không tăng revision (trigger TRUNCATE không thấy dòng nào): ngoài `no_truncate` của 0015/0016, trigger `rbac_revision_truncate` (0022) chặn lại (42501); escape hatch của 0015/0016 không bao giờ tắt trigger này, xóa bằng DELETE dưới `app.tenant_id` của từng tenant. Drizzle `rbacRevisions` chỉ để đọc: INSERT qua Drizzle liệt kê mọi cột nên lỗi 42501 với quyền cột của `spa_app`; mọi ghi là SQL thô của trigger và helper.

## 5. Nền tảng (toàn hệ thống, không `tenant_id`, chỉ `spa_platform`)

Đã có trong code (S1-15a, migration 0020); `platform_channel_health` thêm ở S2-18. Bốn bảng S1 nằm trong `GLOBAL_TABLES` (`db-safety-contract.ts`) có lý do; chỉ `spa_platform` có quyền (mục 2); `spa_app`, `spa_relay`, PUBLIC không có gì.

- `platform_admins`: `id`, `email` unique (chữ thường, ≤ 254 ký tự), `full_name`, `password_hash` (argon2id), `totp_secret_enc bytea not null` (Q-16 (a): TOTP bắt buộc, nên tài khoản chỉ được tạo khi đã xác nhận TOTP; envelope `platform/crypto` mã hóa bằng khóa nền tảng riêng lấy qua `KeyProvider`, không dùng DEK của tenant; CHECK dài hơn 32 byte phần đầu + tag; codec envelope hiện tại buộc AAD theo tenant nên S1-15g định nghĩa envelope nền tảng và có thể siết CHECK này), **`last_totp_step bigint`** (bổ sung so với bản nháp: bước thời gian RFC 6238 đã nhận gần nhất, CHECK 0 ≤ giá trị < 2^40; đăng nhập tiêu thụ bước bằng `UPDATE … WHERE last_totp_step IS NULL OR last_totp_step < $step RETURNING`, nên một mã chỉ dùng được một lần, kể cả khi gửi song song; trigger `totp_step_forward` chỉ cho tăng, không lùi, không về NULL, 23514, trừ khi cùng UPDATE thay `totp_secret_enc` bằng giá trị khác: đăng ký lại / CLI đặt lại TOTP), `status` (`active` \| `disabled`), `failed_count`, `locked_until`, **`lockout_level`** (bổ sung: 0..20 như `user_credentials`, để khóa tăng dần giống S1-07), `last_login_at`, timestamps. Không DELETE: dòng audit và phiên tham chiếu admin.
- `platform_sessions`, `platform_refresh_tokens`: như `user_sessions` / `refresh_tokens`, bỏ `tenant_id`; phiên bỏ `otp_verified_at` (mọi phiên nền tảng đã qua TOTP). Lý do thu hồi: `self`, `admin_disabled`, `password_changed`, `totp_reset`, `refresh_reuse`. Digest refresh unique toàn bảng. Dùng lại `keep_once_set` (0017) và `refuse_truncate()` (0016, chặn TRUNCATE cả hai bảng); guard xóa riêng `platform_sessions_delete_guard`, `platform_refresh_tokens_delete_guard`. Không có index đầy đủ trên `admin_id` (admin không bao giờ bị xóa), chỉ index một phần cho phiên chưa thu hồi.
- `platform_channel_health` (S2-18, Q-25 (b)): bản sao sức khỏe phiên của mọi tài khoản kênh cho Super Admin; mô tả ở mục 8.
- `platform_audit_logs`: `id`, `created_at`, `admin_id` (FK `platform_admins`; null khi không biết admin, ví dụ đăng nhập sai email; không lưu định danh đã nhập), `action` (định dạng chấm), `target_tenant_id` (null nếu không gắn tenant; không FK, để bằng chứng không phụ thuộc dòng tenant), `before`, `after` (object JSON đã lọc), `ip`, `request_id`. Append-only (`REVOKE UPDATE, DELETE` + trigger `append_only`, `no_truncate` qua `refuse_truncate()`, áp cả owner), không phân vùng (lượng nhỏ). Danh mục hành động đóng như `audit-entry.ts` (S1-15c). Thao tác gắn tenant ghi thêm vào `audit_logs` của tenant qua hàm SECURITY DEFINER đã duyệt (Q-17 (a), S1-16).

## 6. Hạ tầng (S0, đã có trong code)

- `tenant_encryption_keys`, `tenant_index_keys` (S0-06): DEK theo tenant bọc bằng master key; khóa blind index.
- `outbox_events` (S0-07/08): relay bằng `spa_relay`.
- `audit_logs` (S0-07): phân vùng tháng, append-only. S1: thêm `'platform'` vào `CHECK actor_kind` và các hành động mới (`AUD-audit-log.md`). S10-02c (migration 0086): `customer` vào CHECK `actor_kind`, CHECK `audit_logs_customer_has_actor_id`.
- `tenant_domains` (S0-09): ở mục 3.

## 7. Quyết định thiết kế

1. **User thuộc tenant, không có user toàn cục.** Đăng nhập luôn trên host của tenant nên tenant đã biết trước khi xác thực; mọi bảng user/phiên dưới RLS, **không thêm ngoại lệ nào cho bất biến 1**. Hệ quả: một người làm cho hai thương hiệu spa có hai tài khoản riêng.
2. **Không có bảng `login_attempts`.** Đếm theo IP ở Redis (cửa sổ trượt, key mang `tenant_id`), khóa theo tài khoản ở `user_credentials`, lịch sử ở `audit_logs` (`auth.login_failed`). Tránh một bảng ghi nhiều, trùng với audit.
3. **Danh mục quyền ở code (`packages/shared`), không ở DB.** Brief §12 liệt kê `permissions`; danh mục do hệ thống định nghĩa và đổi theo phiên bản code, nên giữ một nguồn sự thật. `role_permissions.permission_key` kiểm bằng zod; test khẳng định mọi khóa trong DB thuộc danh mục.
4. **Role toàn chuỗi = `branch_id` null** thay vì gán từng cơ sở: cơ sở mới tự có hiệu lực cho Chủ sở hữu; giữ đúng một bảng gán.
5. **Super Admin tách hẳn khỏi tenant:** bảng, phiên, khóa ký JWT, host và role DB riêng. Mọi chỗ `spa_platform` chạm bảng có `tenant_id` là ngoại lệ của bất biến 1 → **Q-14**, đã chốt (a) ngày 24/10; ngoại lệ (3) của bất biến 1 trong `CLAUDE.md`, quyền theo bảng ở mục 2. Danh sách hàm `SECURITY DEFINER` của `spa_platform` (S1-16, chủ `spa_migrator`, `search_path` cố định, chỉ `EXECUTE`, test âm): `provision_tenant` (chỉ tenant mới), vòng đời tenant (tạm ngưng/kích hoạt lại), đổi gói/hạn mức, đổi tên miền, cấp lại link kích hoạt cho chủ sở hữu `invited` ban đầu, ghi audit/outbox actor `platform`. **Mốc cắt phiên tenant (khái niệm vĩnh viễn, Q-19 (a)):** tạm ngưng đặt mốc thời gian trên tenant; đăng nhập, refresh và access token phát hành trước mốc bị từ chối (401 chung) ngay cả khi worker thu hồi bền của `spa_app` chưa chạy, và không sống lại khi kích hoạt lại. Listener Zalo vẫn nhận tin khi tạm ngưng.
6. **Bộ đếm sử dụng trong `subscriptions`** thay vì đếm `users`/`branches` chéo tenant.
7. **Refresh token trong cookie `HttpOnly`, access token trong bộ nhớ app.** Cần guard same-origin/CSRF dùng chung (S1-02, #147) trước endpoint đổi trạng thái đầu tiên dùng cookie.

Quyết định S2 (S2-01, 02/11/2026; cook quyết theo ủy quyền kỹ thuật trừ chỗ ghi câu hỏi của chủ dự án):

8. **Chống trùng bằng bảng khóa không phân vùng `message_keys`.** `messages` phân vùng theo `sent_at` nên unique `(channel_account_id, zalo_msg_id)` trên bảng cha bắt buộc kèm `sent_at`, mà cùng một tin tới lại (lấy bù, chạy lại) có thể mang `ts` khác hoặc thiếu `ts` → chống trùng hỏng. Bảng khóa giữ unique thật `(tenant_id, channel_account_id, kind, conversation_id, key)` cho ba loại khóa (`zalo_msg_id`, `external_message_id`, `cli_msg_id`) và trỏ về `(message_id, message_sent_at)`. Ghi tin = `INSERT INTO message_keys` với `message_id` và `message_sent_at` dự kiến `… ON CONFLICT DO NOTHING RETURNING` rồi mới `INSERT messages` trong cùng transaction; FK đích `DEFERRABLE INITIALLY DEFERRED` kiểm khi COMMIT, không dùng `pending_recall_at` giả để đặt khóa; 0 dòng = tin đã có. Đã loại: unique kèm `sent_at` (không chống trùng được), không phân vùng `messages` (trái brief §12), phân vùng hash theo tài khoản (không dọn/ghim theo thời gian được).
9. **Ghép echo theo cả hai thứ tự, không bao giờ hạ `staff`/`campaign`** (S0-10g quyết định 1(a)). Dòng `queued` do API tạo (khóa `external_message_id`) là dòng chuẩn, vì giao diện đã hiện nó (optimistic UI). Kết quả `sent` tới trước: dòng chuẩn nhận `zalo_msg_id`/`cli_msg_id` và khóa tương ứng; echo tới sau trúng khóa → bỏ. Echo tới trước (không ghép được ở gateway): tạo dòng tạm `other_device` + khóa; khi `sent` tới, tìm dòng tạm theo khóa `zalo_msg_id` (= `externalEventId`) hoặc `cli_msg_id` (theo hội thoại), đặt cặp `merged_into_id`, `merged_into_sent_at` của dòng tạm = `(id, sent_at)` của dòng chuẩn và trỏ lại khóa về dòng chuẩn, cùng transaction. Cột `origin` **không có quyền UPDATE**, nên không đường nào hạ (hay nâng) nhãn; dòng đã ghép bị ẩn khỏi mọi truy vấn (index một phần `merged_into_id IS NULL`) và không tính vào trạng thái hội thoại. Cả hai id null: giữ hai dòng, đối chiếu khi lấy bù (thread + thời gian + chữ) bằng cùng thao tác ghép; không bao giờ gửi lại.
10. **`conversations.branch_id` sao từ tài khoản kênh, ép bằng FK tổng hợp** `(tenant_id, channel_account_id, branch_id) → channel_accounts (tenant_id, id, branch_id)`; `channel_accounts.branch_id` bất biến (trigger). Lọc phạm vi `branch` không cần join tài khoản kênh; đổi cơ sở của một Zalo = gỡ rồi kết nối mới (hội thoại cũ ở lại cơ sở cũ).
11. **Điều kiện SQL theo phạm vi cho hội thoại** (repository nhận `Scope`, S2-04/S2-13): `all` → chỉ RLS; `branch` → `c.branch_id = ANY(:branchIds)`; `assigned` → `EXISTS (SELECT 1 FROM customer_assignees a WHERE a.tenant_id = c.tenant_id AND a.customer_id = c.customer_id AND a.user_id = :me)` (hội thoại nhóm có `customer_id` null nên không bao giờ thuộc `assigned`); `chat.queue` → `c.branch_id = ANY(:queueBranchIds) AND c.thread_type = 'user' AND NOT EXISTS (SELECT 1 FROM customer_assignees a WHERE a.tenant_id = c.tenant_id AND a.customer_id = c.customer_id AND a.kind = 'sale')`. Theo quyết định chủ dự án ngày 02/11/2026 (a), "chưa phân công" là chưa có Sale phụ trách; chỉ có KTV/bác sỹ thì vẫn thuộc hàng chờ, còn `assigned` vẫn xét mọi loại người phụ trách. `assigned` viết dạng `EXISTS` tương quan trên PK `customer_assignees`; hàng chờ dùng index cơ sở + anti-join theo PK (không có index riêng tới khi S3 thêm cờ). Hợp các điều kiện bằng `OR`. Tab "Chưa phân công" = nhánh queue (người có `chat.view` `branch`/`all` cũng thấy nhánh này với cơ sở của mình). Nhóm Zalo (Q-22 (b)) chỉ thấy qua `branch`/`all`, không vào hàng chờ (nhóm không có người phụ trách). Nếu `EXPLAIN` của nhánh queue chậm khi đa số khách đã có người phụ trách, S3 thêm cột đếm/cờ trên `customers` (thêm cột, không đổi khóa). Helper dùng chung: `apps/api/src/modules/chat/conversation-scope.ts`. S3-02b đo nhánh hàng chờ với 95% khách đã có Sale (`inbox-list.perf.serial.test.ts`): yêu cầu p95 < 300 ms, chưa cần cờ trên `customers`; kết quả đo: xem PR.
12. **`customer_identities` tách theo loại.** `zalo_uid`: `channel_account_id` bắt buộc (CHECK), unique `(tenant_id, channel_account_id, value)`: cùng uid ở hai tài khoản là hai khách (Q-07, bất biến 5). `phone`: `channel_account_id` null, `value` = E.164, `value_bidx` = `blindIndex('customer_phone', E.164)` (S0-06e) và unique `(tenant_id, value_bidx)`; tra/gộp theo SĐT luôn qua `value_bidx` để S3 có thể chuyển `value` sang `value_enc` mà không đổi khóa. **S2 không ghi identity `phone`** (kể cả khi Zalo trả SĐT của bạn bè): ghi SĐT đụng unique theo tenant, tức là gộp khách xuyên cơ sở, việc của S3 (CUS) sau Q-07. **Cập nhật S3 (S3-01b, 08/11/2026):** S3 ghi identity `phone` cho SĐT do nhân viên nhập hoặc xác nhận (E.164 + `value_bidx`); unique `(tenant_id, value_bidx)` làm SĐT trùng khách khác báo xung đột (409 `PHONE_EXISTS`) và dẫn tới luồng gộp có xác nhận, **không gộp tự động**. **Vẫn không gộp theo Zalo ID giữa hai tài khoản** (Q-07 còn Mở, bất biến 5): `zalo_uid` luôn kèm `channel_account_id`. Cột `value` của `phone` **giữ plain E.164**, không chuyển `value_enc`: cần che/hiện cuối số và tìm theo đuôi số trong SQL; che theo `customer.phone.full` ở DTO, không log. Đánh đổi: lộ backup DB lộ SĐT khách (chấp nhận như `users.phone_e164`); chuyển `value_enc` sau này không đổi khóa vì tra/gộp đã qua `value_bidx`.
13. **Một cột, một bên ghi trên `channel_accounts`.** API (`spa_app`): vòng đời và ý định (`lifecycle`, `desired_state`, `removed_at`). Worker lõi (`spa_app`, từ sự kiện `status` của stream): trạng thái phiên và mốc thời gian. Gateway (`spa_gateway`): `session_enc` + `session_key_version`, `self_uid`, `display_name` (biết khi đăng nhập). `self_uid` có trong sự kiện `status` nhưng worker **không** ghi cột này (S2-08c chỉ dùng để kiểm), nên kiểm `account_mismatch` khi quét lại (US-CH-04) chỉ có một nguồn. `spa_app` không có quyền nào trên `session_enc`, kể cả xóa: quét lại do gateway xóa phiên sau lệnh từ outbox (S2-07); gỡ thì trigger xóa. Gỡ (`lifecycle` → `removed`) xóa `session_enc`/`session_key_version` ngay trong cùng UPDATE bằng trigger `channel_accounts_guard` (S2-03): PostgreSQL chỉ kiểm quyền cột trên danh sách SET, nên `spa_app` vẫn không có quyền nào trên cột phiên, và cookie không còn trong DB dù gateway chưa nhận lệnh; gateway vẫn dừng tiến trình con theo lệnh outbox (S2-07).
14. **`spa_gateway` + hàm liệt kê chỉ trả id** (Q-21 (a)): danh sách khởi động là `(tenant_id, channel_account_id, desired_state)`; mọi thứ khác đọc trong `withTenant` từng tài khoản. Tenant `suspended` vẫn được liệt kê (Q-19 (a)). `gateway_list_channel_accounts` liệt kê tenant từ `tenant_domains`; mọi tenant có ≥1 dòng do `provision_tenant` tạo domain mặc định và hàm gỡ từ chối domain mặc định (0025, 0028, 0030). Hàm duyệt từng tenant thay vì thêm policy vì FORCE RLS áp cả cho chủ hàm `spa_migrator`.
15. **Sức khỏe cho Super Admin qua bảng toàn hệ thống riêng** (Q-25 (b)): `platform_channel_health` do hàm `channel_health_sync(id)` ghi, gọi bởi worker **trong cùng transaction** với lần ghi trạng thái/lịch sử (nên thực tế không trễ, không cần consumer riêng). Hàm chỉ nhận id và tự đọc dòng trong tenant hiện tại, nên `spa_app` không giả được giá trị hay ghi cho tenant khác. Cột `last_event_at` chỉ chép khi tiến ≥ 60 giây (tránh mỗi tin một lần ghi bảng toàn hệ thống). Bảng có cột `account_tenant_id` (không phải `tenant_id`) và nằm trong `GLOBAL_TABLES` có lý do, giống `platform_audit_logs.target_tenant_id`. Mọi chỗ ghi cột sức khỏe của `channel_accounts` (`session_state`, `status_reason`, `close_code`, `status_changed_at`, `last_event_at`, `last_probe_at`, `lifecycle`) phải gọi `channel_health_sync` trong cùng transaction. Hàm tính lại `recent_drops` từ `channel_account_status_events` mỗi lần (cùng định nghĩa "số lần rớt 24h" của S2-12), khóa dòng tài khoản `FOR SHARE` trước rồi mới khóa dòng toàn hệ thống, và không ghi gì khi không cột nào đổi.
16. **`channel_events_raw` phân vùng theo `stream_at`**, mốc suy từ phần mili giây của id entry Redis Stream: cùng một entry chạy lại luôn rơi vào cùng phân vùng nên unique `(tenant_id, channel_account_id, stream_id, stream_at)` chống trùng đúng. Giữ 30 ngày (Q-23 (a)) **theo phân vùng tháng**: gỡ phân vùng khi cận trên của nó hết hạn theo ngày và không vượt đầu tháng UTC trước, không bao giờ gỡ tháng trước; một dòng sống từ 30 tới khoảng 62 ngày (cộng một chu kỳ timer), xem mục 10.
17. **`sent_at` không bao giờ đổi.** Tin vào: dùng `ts` khi nằm trong `[đầu tháng UTC trước của received_at, received_at + 10 phút]`, ngoài cửa sổ hoặc thiếu thì dùng `received_at`; `provider_ts` luôn giữ `ts`. Nếu `ts` ngoài cửa sổ, tin vẫn được lưu nhưng không cập nhật `last_message_at/id/preview/direction`, `last_inbound_at` hay `status`/`status_at` của hội thoại đã tồn tại; hội thoại chưa có vẫn được tạo bằng `received_at` như bình thường (quyết định chủ dự án PR #420 (b)). Thiếu `ts` vẫn xử lý theo `received_at` như bình thường. Phân vùng chỉ có từ tháng trước đến +3; thiếu phân vùng sẽ khiến tin vào dead letter nên cần kẹp mốc thời gian. Tin đi: thời điểm API ghi `queued`; `ts` của Zalo khi có lưu ở `provider_ts`. Khóa phân vùng ổn định (không di chuyển dòng giữa phân vùng, khóa `message_keys` không lệch), cursor của client không nhảy. Trạng thái và tin cuối của hội thoại cập nhật có điều kiện theo mốc (`status_at`, `last_message_at` chỉ tiến), nên tin tới muộn do lấy bù không làm sai (S0-10g quyết định 3(a)).
18. **Thu hồi tới trước tin gốc** giữ bằng dòng `message_keys` giữ chỗ (`message_id` null, `pending_recall_at` có giá trị); tin gốc tới sau lấy đúng dòng khóa đó (`UPDATE … WHERE message_id IS NULL RETURNING`) và được ghi với `recalled_at` luôn. Không thêm bảng riêng.
19. **`channel_account_status_events` không phân vùng**, append-only: vài chục dòng mỗi tài khoản mỗi ngày (tối đa 10 lần khởi động lại/giờ rồi `blocked`); job bảo trì của `spa_migrator` xóa dòng > 90 ngày (bảng sức khỏe chỉ cần 24 giờ; 90 ngày cho điều tra). INSERT của `spa_app` theo cột, không `created_at`; trigger chỉ cho xóa dòng > 90 ngày.
20. **Số chưa đọc tính lúc đọc, có trần.** `conversation_reads.last_read_at` (mốc `sent_at`, chỉ tiến) và đếm tin `inbound` mới hơn mốc qua index hội thoại, dừng ở 100 ("99+"). Không giữ bộ đếm theo user × hội thoại (ghi nhiều, dễ lệch). Nhóm tính như hội thoại thường.

Quyết định S3 (S3-01, 08/11/2026; cook tự chọn theo ủy quyền, chủ dự án có thể đổi):

21. **Tự gán nguyên tử bằng khóa dòng `customers` + `NOT EXISTS`, không unique một-`sale`** (cook tự chọn 08/11/2026). Lý do: Quản lý có thể gán nhiều Sale cho một khách, và unique `(tenant_id, customer_id) WHERE kind = 'sale'` sẽ chặn gán thêm và buộc chuyển phải theo thứ tự xóa trước; khóa dòng `customers` tuần tự hóa hai Sale trả lời cùng lúc nên chỉ một người thắng, người còn lại thấy 0 dòng. Mọi đường ghi `customer_assignees` khóa `customers` trước (một thứ tự khóa, tránh deadlock). Đường gửi tin (S3-06a) khóa `customers` trước `conversations` như ingest, và kiểm phạm vi một lần ở câu đọc đầu (không khóa) trước khi chờ khóa; sau khi chờ không kiểm lại, nên người thua đua vẫn gửi được tin.
22. **Lịch sử phụ trách là bảng append-only riêng `customer_assignee_events`; `customer_assignees` chỉ giữ trạng thái hiện tại** (cook tự chọn 08/11/2026). Lý do: truy vấn phạm vi `assigned` (quyết định 11) cần bảng nhỏ, PK gọn; lịch sử để hiện trên hồ sơ và điều tra, không trộn vào audit (audit có thể bị lọc theo quyền xem log).
23. **SLA tính lúc đọc từ ngưỡng tenant; cột chỉ giữ mốc chờ và mốc đã báo; báo cáo dùng `conversation_response_events`** (cook tự chọn 08/11/2026). Lý do: đổi ngưỡng có hiệu lực ngay mà không cần cập nhật hàng loạt; `sla_notified_since` làm cảnh báo idempotent khi job chạy lại; báo cáo thời gian phản hồi (US-INB-15) đọc bảng sự kiện có index theo cơ sở/người, tránh quét `messages` phân vùng.
24. **`notifications` chỉ chứa id + mã loại, `dedupe_key` unique theo user** (cook tự chọn 08/11/2026). Lý do: không chép nội dung tin/ghi chú hay tên khách vào bảng thứ hai (bất biến 7); giao diện đọc nội dung qua API có kiểm quyền lúc mở (mất quyền → 404); unique `(tenant_id, user_id, dedupe_key)` cho `INSERT … ON CONFLICT DO NOTHING` khi job/consumer chạy lại.
25. **`push_subscriptions` lưu endpoint/khóa dạng `_enc` + blind index `endpoint_bidx`** (cook tự chọn 08/11/2026). Lý do: endpoint là URL mang quyền gửi tới thiết bị (ai có endpoint + khóa là đẩy được thông báo); mã hóa như dữ liệu nhạy cảm và tra trùng qua `blindIndex('push_endpoint', endpoint)` để upsert khi thiết bị đăng ký lại.
26. **Ghi chú nội bộ là bảng riêng `internal_notes`, không phải dòng `messages`** (cook tự chọn 08/11/2026). Lý do: hàng đợi gửi, realtime của tin, trạng thái hội thoại và số chưa đọc đều đọc `messages`; tách bảng làm cho ghi chú không thể lọt vào đường gửi tới khách (bất biến 6) dù có lỗi lọc.
27. **Mã hóa cột văn bản da/sức khỏe** bằng envelope AES-256-GCM của `platform/crypto` (DEK của tenant, AAD gắn `<bảng>.<cột>:<id>` như `channel_accounts.session_enc`), hậu tố `_enc` + `key_version` (cook tự chọn 08/11/2026). Lý do: bất biến 7, Luật BVDLCN 2025 (dữ liệu sức khỏe là dữ liệu nhạy cảm); lộ backup hay đọc nhầm bằng role khác không lộ nội dung. Đánh đổi: không tìm/lọc SQL trên nội dung, mọi đọc/ghi qua service (giải mã trong tiến trình API). Ảnh trước/sau không lưu trong DB: object storage, chỉ cấp URL ký ≤ 5 phút, mỗi lần cấp ghi audit; không thumbnail công khai.
28. **Trường tuỳ biến = `customers.custom_fields jsonb` + `customer_field_defs`, không EAV** (cook tự chọn 08/11/2026). Lý do: đọc hồ sơ một dòng, không join theo từng trường; kiểm kiểu ở server theo định nghĩa; trần 30 trường và 16 KB giữ dòng nhỏ. Đánh đổi: lọc theo trường tuỳ biến (S6 segment) cần index biểu thức khi có nhu cầu.
29. **Gộp khách không xóa: `merged_into_id` + `customer_merges`** (cook tự chọn 08/11/2026). Lý do: không mất lịch sử, id cũ còn chuyển hướng được (US-CUS-02, -06), audit nghiệp vụ đọc được mà không cần quyền xem log. Chuyển bản ghi bằng UPDATE `customer_id` (identities, hội thoại) hoặc INSERT + DELETE (người phụ trách, nhãn) dưới quyền cột hẹp và trigger chỉ cho đổi sang `merged_into_id`; bảng append-only giữ `customer_id` gốc, hồ sơ giữ lại đọc hợp theo chuỗi gộp (mục 9).
30. **`consents` append-only, hiệu lực = bản ghi mới nhất** theo `(customer_id, kind)` (cook tự chọn 08/11/2026). Lý do: bằng chứng ai ghi nhận/rút lúc nào phải không sửa được (Nghị định 356/2025); một index đọc dòng mới nhất là đủ nhanh, không cần cột trạng thái phải giữ đồng bộ.
31. **Ghi chú chuyên môn append-only, hồ sơ da sửa tại chỗ theo `version`** (cook tự chọn 08/11/2026). Lý do: ghi chú bác sỹ/buổi làm là hồ sơ chuyên môn, sửa là xóa dấu vết; hồ sơ da (tình trạng, dị ứng, chống chỉ định) là trạng thái hiện tại, khóa lạc quan chặn hai người ghi đè nhau, lịch sử thay đổi nằm ở audit `customer.clinical_changed` (chỉ id + mục).
32. **Khách S3 vẫn một hồ sơ mỗi Zalo ID mỗi tài khoản; gộp theo SĐT chỉ khi nhân viên xác nhận** (cook tự chọn 08/11/2026). Lý do: Q-07 còn Mở (bất biến 5); gộp tự động theo SĐT có thể nhập nhầm hai người dùng chung số; xác nhận tay + audit `customer.merged` cho phép điều tra.
33. **Nguồn "cặp cùng SĐT" là `customer_phone_claims`** (cook tự chọn 10/11/2026). Lý do: SĐT là unique theo tenant trong `customer_identities` (`value_bidx`), nên hai hồ sơ không bao giờ cùng giữ một SĐT; khi nhân viên nhập cho hồ sơ A một SĐT đang thuộc hồ sơ B, server từ chối (409) và ghi `(A, value_bidx)` vào bảng này để làm bằng chứng trùng cho gộp (quyết định 32). Chỉ lưu blind index, không lưu SĐT; không bao giờ ghi từ Zalo ID (Q-07, bất biến 5).

Quyết định S4 (S4-01a, 14/11/2026; cook chọn theo ủy quyền, chủ dự án có thể đổi):

34. **Chống trùng lịch bằng khóa dòng, không dùng exclusion constraint.** Phương án (b) đã chọn (review PR #813): `SELECT … FOR UPDATE` trên các `resources` ứng viên (id tăng dần) rồi **mọi dòng `branch_performers` của người làm đó ở mọi cơ sở** (`WHERE tenant_id = :t AND user_id = :u ORDER BY user_id, branch_id`): PK `branch_performers` là `(tenant_id, branch_id, user_id)` nên người làm ở hai cơ sở có hai dòng, khóa một dòng không chặn đua giữa hai cơ sở; không khóa `users`, `customers`, `branches`; giữ chỗ, tạo lịch, duyệt, dời lịch và xác nhận đề xuất đều theo cùng thứ tự; khách chọn "Bất kỳ" thì server khóa mọi người làm ứng viên đủ điều kiện theo thứ tự `(user_id, branch_id)` rồi gán người làm gợi ý trước khi ghi; rồi kiểm chồng lấn của người làm **trên toàn tenant** (lịch chiếm chỗ và giữ chỗ còn hạn có `performer_user_id = :u`, bất kể `branch_id`), và của tài nguyên (thuộc đúng một cơ sở), trong cùng transaction. Lưu trữ tài nguyên (`RESOURCE_IN_USE`) cũng khóa `resources` trước khi đếm nên không chen ngang. **Phương án loại:** (a) exclusion constraint `tstzrange` cần `btree_gist` (extension tạo bằng superuser trong `deploy/docker/postgres/init` và migration production: R3, đụng `deploy/`); (c) advisory lock theo `(tenant, cơ sở, ngày)` (khóa thô cả ngày, nghẽn). Tiêu chí: 20 yêu cầu song song không bao giờ ra hai lịch chồng nhau trên cùng tài nguyên hoặc cùng người làm, kể cả khi người đó làm ở hai cơ sở và hai yêu cầu nhắm hai cơ sở khác nhau; chỉ đổi sang (a) khi đo được (b) không đạt, ghi `OWNER-REPORT.md`.
35. **Cấu hình đặt lịch của cơ sở ở bảng riêng `branch_booking_settings`.** Lý do: quyền ghi `booking.settings` khác quyền sửa cơ sở, GRANT cột gọn, không đụng `branches` (khóa theo thứ tự RBAC, mục 4). Phương án loại: cột trong `branches`.
36. **Mô hình chiếm chỗ** ghi ở mục 14 ("Mô hình chiếm chỗ"): `pending`, `confirmed`, `checked_in`, `in_progress` chiếm; `proposed` nhả khung cũ và chiếm khung đề xuất bằng giữ chỗ `proposal`; `rejected`, `cancelled`, `no_show`, `completed` không chiếm; `pending` không tự hết hạn (Q-43 (1)); ngoại lệ Q-97: qua hết ngày hẹn thì hệ thống tự đóng.
37. **Link đặt lịch khóa cơ sở theo hội thoại tạo link**, ép bằng FK tổng hợp `(tenant_id, conversation_id, branch_id)` → `conversations`; trang công khai không đổi cơ sở. Phương án loại: link chọn cơ sở trên trang (cần Q-27, còn hoãn). Thay ở S15-05 (ADR 0003 M3): FK chỉ còn `(tenant_id, conversation_id)`; cơ sở do nhân viên chọn trong danh sách Zalo của tài khoản.
38. **`booking_links` không xóa cứng:** `spa_app` không có DELETE, UPDATE chỉ `revoked_at`. Lý do: dòng hết hạn/thu hồi là bằng chứng nguồn của lịch (`appointments.booking_link_id`) và của ô đồng ý.
39. **`appointment_holds` là dữ liệu tạm, `spa_app` được DELETE dòng đã nhả hoặc hết hạn** (job dọn). Lý do: giữ chỗ 15 phút phát sinh nhiều và vô nghĩa sau hạn; mọi chuyển trạng thái đã có `appointment_status_history`. Phương án loại: giữ append-only vĩnh viễn (bảng phình theo mỗi lần khách chọn giờ).

Quyết định S5 (S5-01a, 20/11/2026):

40. **A. Chồng ca bằng khóa dòng, giữ quyết định 34.** Mọi ghi ca, nghỉ, lịch, giữ chỗ đều khóa `resources` liên quan (id tăng dần, nếu có) → **mọi dòng `branch_performers` của người liên quan trên toàn tenant**, `ORDER BY user_id, branch_id`, rồi kiểm chồng lấn và khả dụng trong cùng transaction. Dùng `FOR NO KEY UPDATE` như phần khóa chống trùng ở mục 14 (S4-06) để tương thích `KEY SHARE` của FK; không thêm thứ tự khóa thứ hai. Từ S16-06 ghi ca, nghỉ, đổi ca khóa dòng `users` của người liên quan (`ORDER BY id`, `FOR NO KEY UPDATE`) **trước** mọi dòng `branch_performers` của họ; giữ chỗ/lịch hẹn chỉ khóa `branch_performers`. Thứ tự toàn cục `resources → users → branch_performers`; không bao giờ khóa `users` sau `branch_performers`. Ca/nghỉ của một người và lịch/giữ chỗ chiếm người làm được kiểm **trên toàn tenant**, kể cả khác cơ sở. Duyệt đổi ca cũng giữ khóa đến khi xóa toàn bộ `shifts` của người xin tại cơ sở trong `source_work_date`, thêm các đoạn mẫu đích cho `target_work_date`, cập nhật trạng thái yêu cầu, lịch sử và audit/outbox cùng hoàn tất. **Phương án loại:** exclusion constraint `tstzrange` (cần `btree_gist`, R3, đụng `deploy/`); advisory lock theo ngày (khóa thô, tạo thứ tự khóa thứ hai). **Tiêu chí:** 20 yêu cầu song song, kể cả khi ca/nghỉ vừa đổi, không ra hai ca chồng, hai lịch chồng hay lịch mới được nhận ngoài ca (S5-16); lịch có sẵn bị ảnh hưởng chỉ cảnh báo theo Q-48 (a), không tự hủy/đổi.
41. **B. Khả dụng theo ca tính từ khoảng thời gian** (S5-01a; sửa ở S16-05 theo C2–C4, 09/12/2026). Ở cơ sở `use_shifts = true`, khoảng "được làm" của người làm P tại cơ sở X trong ngày D (`Asia/Ho_Chi_Minh`) là: các đoạn `shifts` của P tại X ngày D nếu P có **bất kỳ** dòng `shifts` nào ngày D ở bất kỳ cơ sở nào của tenant (ngoại lệ thay lịch tuần, C3); nếu không, các đoạn `shift_template_segments` của mẫu mà `staff_weekly_schedules (X, P, thứ của D)` trỏ tới (C2; `template_id` NULL hoặc không có dòng = không làm; mẫu đã lưu trữ vẫn tính). Trừ khoảng nghỉ `approved` của P trên toàn tenant (C4); tiếp tục giao giờ mở cửa, trừ lịch/giữ chỗ và dọn phòng theo quyết định 36. Quy tắc nằm trong một hàm thuần (`buildShiftPresence`, `packages/shared`) dùng chung cho khả dụng và lịch bị ảnh hưởng; bộ nạp chỉ đọc dòng thô, tính lúc truy vấn, không sinh dòng `shifts`. `use_shifts = false` không truyền tập khoảng nào (ca, lịch tuần, nghỉ), giữ nguyên đường cũ và kết quả S4. "Lịch bị ảnh hưởng" ở cơ sở `use_shifts = true` là lịch `pending|confirmed|checked_in` có khung `[starts_at, blocked_until)` không nằm trọn trong khoảng được làm trên hoặc chạm nghỉ đã duyệt; tính lúc truy vấn, không có bảng trạng thái. Ca/nghỉ/lịch tuần/mẫu đổi chỉ cảnh báo, người có `appointment.approve` xử lý (Q-48 (a)). Ghi ca, nghỉ, lịch, giữ chỗ (và mọi API ghi lịch tuần sau này) lấy khóa quyết định 40 rồi mới nạp lại; sửa đoạn mẫu chỉ khóa `shift_templates`, nên lịch được nhận theo giờ mẫu cũ ngay trước khi sửa chỉ hiện trong danh sách ảnh hưởng, không tự hủy. **Phương án loại:** bảng khả dụng materialize, bảng trạng thái lịch bị ảnh hưởng, sinh dòng `shifts` hàng loạt từ lịch tuần (dễ lệch khi ca/nghỉ/lịch tuần/mẫu đổi); ngoại lệ tính riêng từng cơ sở (nhận khách ở cơ sở người làm vắng mặt). **Tiêu chí:** test bảng nhiều đoạn ca/lịch tuần/nghỉ (cả nửa ngày), ngoại lệ thay lịch tuần kể cả ở cơ sở khác, biên dọn phòng, người làm nhiều cơ sở; hồi quy `use_shifts = false` y hệt S4; danh sách ảnh hưởng tự hết khi lịch được xử lý, ca được khôi phục hoặc ngoại lệ bị xóa; cổng đua S5-16 và đua lịch tuần; p95 khả dụng < 300 ms với 30 người làm có lịch tuần, 200 lịch/cơ sở/ngày.

Quyết định S6 (S6-01, 24/11/2026; cook chọn, chủ dự án có thể đổi):

42. **Trần tần suất tuần tự hóa bằng khóa dòng `customers` `FOR NO KEY UPDATE`, không advisory lock.** Job `campaign.dispatch` xử lý **mỗi người nhận một transaction**: `campaigns` `FOR SHARE` (trạng thái còn `running`) → hồ sơ giữ lại (theo `merged_into_id`) `customers` `FOR NO KEY UPDATE` → lượt `campaign_enrollments` `FOR UPDATE` nếu có → recipient. Đếm `campaign_recipients` `status IN ('queued','sent')` có `queued_at >= now() - interval '7 days'` trên **mọi hồ sơ của chuỗi gộp, mọi campaign, lượt và bước** của tenant → kiểm các quy tắc còn lại → chèn/chuyển recipient thành `queued` (hoặc `skipped` + mã lý do) + outbox job `campaign.send`, cùng commit. Gộp: `campaign_recipients` giữ `customer_id` gốc; điều phối và job gửi bỏ qua (`merged`) hồ sơ giữ lại khi hồ sơ khác của chuỗi gộp đã có tin cùng campaign có thể đã tới Zalo (cùng quy tắc với trần tuần) (S6-17).
    - **Thứ tự khóa toàn cục:** `channel_accounts → campaigns → customers → campaign_enrollments → campaign_recipients → conversations → messages`. Ingest và tự gán của quyết định 21 (`customers` → `conversations` → `messages`) là dãy con.
      Job gửi `campaign.send`: `campaigns` `FOR SHARE` → hồ sơ khách của recipient `customers` `FOR NO KEY UPDATE` → lượt `FOR UPDATE` nếu có → recipient `FOR UPDATE` → mọi hội thoại `user` của khách (và hội thoại của recipient) `FOR UPDATE` theo `id` → `messages`. Khóa khách tuần tự hóa với gộp khách và ingest, khóa hội thoại tuần tự hóa với tin trả lời tay; mọi dữ kiện gộp/chủ hội thoại/opt-out/hội thoại mở/24h đọc **sau** các khóa này.
    - Tạm dừng/hủy/kết thúc: `campaigns` → lượt `campaign_enrollments` theo `id` → `campaign_recipients`; broadcast bỏ qua khóa lượt. Tự tạm dừng do kênh: `channel_accounts` → `campaigns`; opt-out: `customers` → `opt_outs`; không chạm khóa `resources`/`branch_performers` của quyết định 34, 40. Mọi đường tự tạm dừng (ngưỡng lỗi sau khi ghi kết quả một recipient, kênh rớt, tenant bị tạm ngưng) đọc tỉ lệ lỗi trong một transaction ngắn riêng, rồi mở transaction mới theo thứ tự `campaigns` → lượt (theo `id`) → recipient; không bao giờ đi recipient → `campaigns` (ngược chiều tạm dừng/hủy/kết thúc, có nguy cơ deadlock).
    - Ghi kết quả gửi (quyết định 46) khóa dòng `campaign_recipients` trước `messages`, đúng thứ tự toàn cục `campaign_recipients` → `conversations` → `messages`. Mỗi transaction chỉ giữ **một** khóa khách nên không tạo vòng với gộp khách (khóa hai hồ sơ). **Phương án loại:** advisory lock theo khách (khóa theo id hồ sơ bị lọt khi hai campaign nhắm hai hồ sơ của cùng chuỗi gộp, và thêm một thứ tự khóa thứ hai như quyết định 34 đã loại). Nạp dần: mỗi tài khoản gửi giữ tối đa 20 recipient `queued` (US-CMP-10).
    - Idempotent: broadcast dùng partial unique `campaign_recipients_broadcast_key` + `external_message_id = uuidv5("<campaign>/<customer>")` (giữ quyết định 9); loại khác dùng `campaign_recipients_step_key` + `external_message_id = uuidv5("<campaign>/<enrollment>/<step>")`. Chạy lại điều phối, worker khởi động lại hay hai worker song song đều ra tối đa một tin mỗi người nhận broadcast hoặc mỗi bước của lượt.
43. **Tin campaign tạo muộn nhất, trong job `campaign.send` v1 `{recipientId}`** (hàng đợi `send-<channel_account_id>`, ưu tiên `campaign`): kiểm lại quy tắc một lần **trước** khi giữ chỗ (người nhận bị bỏ không chiếm khoảng cách gửi của tài khoản, tin chat tay không bị trễ), rồi sau khi giữ chỗ rate limit, trong **cùng transaction** (khóa `campaigns` `FOR SHARE` → `customers` của recipient `FOR NO KEY UPDATE` → lượt `campaign_enrollments` `FOR UPDATE` nếu có → `campaign_recipients` `FOR UPDATE`, thứ tự của quyết định 42) kiểm lượt còn `active` và kiểm lại quy tắc (khung giờ, opt-out, chăm sóc tay, trạng thái campaign). Nội dung broadcast lấy `template`, loại chạy liên tục lấy `steps[step_no-1].template`; `{link_dat_lich}` tạo link có `campaign_id` ở mọi loại (quyết định 47). Chèn dòng `messages` `origin = 'campaign'` cùng link và claim lần 0 (`send_attempts = 1`, `send_error = 'unknown'`), ghi `campaign_recipients.message_id`/`message_sent_at`, commit **trước** khi đẩy sang kênh; recipient đã có `message_id` (job chạy lại) thì đi nhánh settle của `message.send`. `send_expired` (mọi loại campaign) áp dụng khi recipient `queued` chưa có tin quá 24 giờ từ `queued_at` do lỗi hạ tầng. `expired` chỉ cho campaign chạy liên tục khi tin chưa được tạo và `now > due_at + 24 giờ`; nếu cùng khớp, chọn `send_expired` trước `expired`.
    Tin bị bỏ không bao giờ có dòng `messages` nên không thể bị gửi; bỏ sau khi đã giữ chỗ thì `releaseSend`; tin campaign kết thúc `failed` với mã chưa gửi (hay `channel_removed`) trả lại suất hạn mức khách chưa kết bạn. Recipient `queued` chưa có tin quá 24 giờ (job mất hoặc lỗi mãi) bị `skipped/send_expired` ở cả vòng nạp lẫn job gửi, nên vòng nạp luôn kết thúc.
    Broadcast (S6): Campaign không còn `running`: `cancelled` → `campaign_cancelled`, `completed` → `campaign_completed`, `paused`/`auto_paused` → về `pending`, trạng thái khác (đã sửa, chờ duyệt lại) → `skipped/audience_changed` (lần chụp sau đưa lại `pending` nếu còn trong nhóm).
    Với campaign chạy liên tục (`event|drip|reactivation`), campaign không còn `running` và không phải `cancelled`/`completed` → recipient bước về `pending`; `cancelled` → `skipped/campaign_cancelled`; `completed` → `skipped/campaign_ended` (`permissions.md` §7.9).
    Không đổi CHECK của `messages`; quyết định 9 giữ nguyên. **Phương án loại:** tạo tin lúc nạp + `send_error = 'cancelled'` (đổi CHECK trên bảng phân vùng, hộp chat hiện bong bóng đã hủy); tạo tin ngay trước khi thêm job (job vẫn chờ rate limit, tin bị bỏ thì không DELETE được dòng vì `spa_app` không có DELETE trên `messages`). Lệch chữ với US-CMP-10 ("mỗi người nhận hợp lệ tạo một dòng `messages` `queued` + job `message.send`"): chủ dự án đọc lại.
44. **Opt-out = `opt_outs` (trạng thái hiện tại, một dòng mỗi hồ sơ) + `opt_out_events` (append-only).** Khách không nhận nếu **bất kỳ** hồ sơ trong chuỗi gộp có `opted_out`; "đồng ý nhận lại" đặt mọi dòng của chuỗi về `opted_in`, mỗi dòng đổi ghi một sự kiện. Không dùng `consents` (đồng ý xử lý dữ liệu da/sức khỏe là khái niệm khác, quyết định 30).
45. **Duyệt chụp bộ lọc và quy tắc vào campaign** (`filter_snapshot`, `rules_snapshot`); lúc điều phối và lúc gửi, quy tắc hiệu lực là **chặt hơn** giữa bản chụp và cài đặt hiện tại của tenant (khung giờ giao nhau, tần suất và ngưỡng lỗi lấy số nhỏ hơn), nên đổi cài đặt chỉ siết được campaign đã duyệt (US-CMP-15). Ngưỡng tự tạm dừng tính tin `failed` cộng `unknown` (S35-02, quyết định 46).
46. **`campaign_recipients.status` do lõi ghi** (điều phối, job gửi, settle kết quả); giao diện kết quả đọc `messages.send_status` qua cặp `(message_id, message_sent_at)`, không nhân bản số liệu. `sent` của recipient gồm cả tin `unknown` (không thử lại, vẫn tính vào trần tần suất). `replied_at` cũng do lõi ghi, theo quyết định 52. S35-02: recipient `sent` vẫn gồm `unknown` trong DB (tính vào trần tần suất, không thử lại), nhưng báo cáo, số đếm và danh sách người nhận hiện `unknown` riêng (suy từ `messages.send_status`, không thêm trạng thái recipient), và tự tạm dừng tính `failed` cộng `unknown`. Ngoại lệ duy nhất (chủ dự án 30/12/2026, quyết định 111): bấm Tiếp tục campaign gửi một lần thì người nhận chưa tới được gửi lại một lần.
47. **Link đặt lịch của campaign** (`booking_links.campaign_id`) không tính vào trần 3 link `booking` còn hạn của một khách (đếm `WHERE campaign_id IS NULL`), không thu hồi link do nhân viên tạo; `created_by` = người tạo campaign, `conversation_id` = hội thoại của recipient (cùng cơ sở theo quyết định 37).
48. **Campaign bật theo gói**: giá trị `campaign` trong `plans.features` (theo đề xuất (a) của Q-57); `spa_app` đã có SELECT `plans`. Gói thiếu cờ → 403 `CAMPAIGN_DISABLED` cho API segment/campaign/cài đặt campaign và job điều phối không nạp thêm; ghi/đọc opt-out và phát hiện từ khóa **không** phụ thuộc gói.
49. **Kết quả và tự dừng campaign** (S6-10, Q-53 (a), Q-19 (a)): người nhận theo kết quả cuối của tin trong cùng transaction (`sent`/`unknown` → `sent`, `failed` → `failed` + mã lỗi); vòng nạp đối soát và đóng campaign (`completed`) khi không còn ai chờ; campaign gửi một lần trên segment danh sách upload còn thêm người nhận mới mỗi nhịp và chỉ đóng khi `customer_imports.lookup_status` hết `waiting`/`running` ([segment-import-spec.md](segment-import-spec.md) §4). Campaign `running` tự dừng `auto_paused` khi: `error_rate` (20 kết quả mới nhất kể từ lần chạy gần nhất, không tính `not_connected`/`channel_removed`); `channel_down` (tài khoản gỡ, phiên `qr_required|taken_over|blocked`, hoặc một tin campaign kết thúc `failed not_connected|channel_removed`: dừng mọi campaign đang chạy của tài khoản); `tenant_suspended`. Đường nhanh: pub/sub `channel_account.status_changed`, `tenant.suspended`; đường bền: mỗi vòng nạp kiểm tenant và tài khoản trước khi nạp.
    Dừng đúng một lần (khóa dòng `campaigns` theo thứ tự id + CAS `version`), không bao giờ tự chạy lại; `scheduled` không bị dừng, tới giờ chạy thì `scheduled → running → auto_paused` trước khi gửi. Người nhận `queued` chưa có tin về `pending`. Audit `campaign.stopped` actor `system`. Chạy lại (S6-08) xét lại người nhận theo quy tắc hiện tại và dừng lại nếu kênh vẫn hỏng. Listener Zalo không bị đụng tới (bất biến 4).

Quyết định S7 (S7-01a):

50. **Lượt và khóa nguồn** (S7, Q-58 (a)): mỗi lượt nằm trong `campaign_enrollments`; unique `campaign_enrollments_source_key (tenant_id, campaign_id, source_key, customer_id)` khóa nguồn `birthday:<YYYY>` cho sinh nhật, `package:<id gói>:<7|1>` cho `package_expiring` (S31-06, migration 0137), `customer` cho mọi loại khác.
    - Tạo lượt theo thứ tự khóa của quyết định 42, dưới khóa `customers` của hồ sơ giữ lại; kiểm `NOT EXISTS` lượt cùng campaign và `source_key` trên **mọi hồ sơ của chuỗi gộp**. `INSERT … ON CONFLICT DO NOTHING` lượt; khi chèn được lượt, cùng transaction tạo recipient bước 1 `pending` với `conversation_id` null, `due_at` = `anchor_at` + độ trễ (`delayMinutes` hoặc `delayDays`, theo trigger/bước). Không tạo nếu `due_at + 24h` đã qua.
    - Khi tới `due_at`, vòng nạp chọn dưới các khóa của quyết định 42 hội thoại `user` của khách trên đúng tài khoản gửi, `last_inbound_at` mới nhất (`ORDER BY last_inbound_at DESC NULLS LAST, id`, như điều phối broadcast); ghi `conversation_id` cùng transaction chuyển `queued`; không có hội thoại → `skipped/no_thread`. Không `findUser`. Bước đã `queued` rồi quay về `pending` phải chọn lại hội thoại.
    - Sửa `steps`/`trigger` khi đang chạy đưa campaign về `pending_approval`; khi đó không bước nào được gửi. Vì vậy lúc `running`, các cột hiện tại luôn là bản đã duyệt; lượt dở tiếp tục theo bản duyệt lại, không giữ một bản `campaign_steps` riêng cho từng lượt.
    - Vòng nạp tạo bước kế `pending` với `conversation_id` null khi bước trước có kết quả (`sent|failed|skipped`): `due_at` = `due_at` bước trước + `delayDays` của bước kế; bước bị bỏ không làm dời mốc. Hết bước → lượt `completed`. Duyệt lại mà bớt bước → recipient chờ thuộc bước đã mất thành `skipped/steps_changed`.
    - Trần lượt mới mỗi campaign/ngày `Asia/Ho_Chi_Minh` bằng trần người nhận S6: **5.000**; phần dư xét ở tick sau.
51. **Bộ lập lịch `campaign.tick`** (S7, `event|drip|reactivation`): job v1 `{campaignId, version, slot}` trong envelope chuẩn có `tenantId`, hàng đợi `campaign`; `slot` = `YYYY-MM-DDTHH` giờ `Asia/Ho_Chi_Minh`, jobId `uuidv5("<campaign>/tick/<version>/<slot>")`.
    - Chờ tới đầu slot; thoát nếu campaign không còn `running` hoặc khác `version`. Nếu `now >= ends_at`, chuyển campaign → `completed`, lượt đang hoạt động → `stopped/campaign_ended`, recipient chờ → `skipped`, cùng transaction theo thứ tự khóa của quyết định 42.
    - Nếu còn hạn, **một transaction** ghi outbox tick slot kế + feeder `campaign.dispatch` với jobId `uuidv5("<campaign>/dispatch/<version>/<slot>")` + `last_tick_at`; commit rồi mới làm mốc nền và quét nguồn, **mỗi khách một transaction**. Với `segment_entry` khi `segment_baseline_at IS NULL`, khách đang khớp được ghi lượt `excluded/baseline`; xong mốc nền mới đặt `segment_baseline_at`, rồi quét khách vào mới. Các dòng mốc nền được ghi theo lô ≤ 500 khách mỗi transaction dưới khóa `campaigns FOR SHARE` (không tạo recipient, không khóa khách); khách vào mới vẫn mỗi khách một transaction (S7-09c).
    - Nguồn `appointment_completed`: lịch đang `completed`, đúng `campaigns.branch_id`, dịch vụ khớp `serviceIds` (null = mọi dịch vụ); mốc từ dòng `completed` của `appointment_status_history`. Nguồn `new_customer`: `source IN ('zalo','booking','manual')`, chưa gộp, không phải hồ sơ tạm, có hội thoại 1-1 trên Zalo của campaign (S15-08, A13); `import` **không bao giờ** được tính.
    - Nguồn `birthday`: ngày/tháng sinh bằng hôm nay giờ VN, 29/02 tính vào 28/02 năm thường, chưa hết khung gửi. Nguồn `reactivation`: theo Q-61 (a); lịch `checked_in`/`in_progress` và lịch `proposed` còn mở cũng chặn, bất kể `starts_at`. Nguồn `segment_entry`: khớp `filter_snapshot`. **Ba loại cuối chỉ xét khách có hội thoại 1–1 trên tài khoản gửi.**
    - Hai loại đầu có đường nhanh là consumer outbox `appointment.completed`, `customer.created` (pub/sub); đường bền là tick quét đối soát cửa sổ `[now − độ trễ − 24h, now]`. Cả hai đường dùng **cùng một hàm tạo lượt**. Sự kiện hợp lệ khi dòng `campaign_status_history` cuối trước mốc sự kiện có `to_status = 'running'`: sự kiện lúc dừng/chờ duyệt không tính; sự kiện hợp lệ trước khi dừng vẫn được quét sau khi tiếp tục (trong 24 giờ).
    - **Mọi chuyển vào `running`** ghi tick slot hiện tại trong cùng transaction (version mới, jobId mới), đặt `segment_baseline_at` về null. Feeder loại này không chụp người nhận, không hoàn thành campaign khi rỗng (khác broadcast ở quyết định 49), hẹn lại ≤ 60 giây và thoát khi qua giờ kế của `job.timestamp`.
    - Mọi job chạy qua `withTenant(tenantId, …)`; không liệt kê chéo tenant, không thêm role, hàm `SECURITY DEFINER` hay ngoại lệ RLS mới. Tick ghi `segment_baseline_at`/`last_tick_at` không tăng `version`.
    - Mất Redis: `last_tick_at` > 2 giờ → chi tiết cảnh báo; Tạm dừng → Tiếp tục tạo chuỗi mới.
52. **Trả lời và dừng chuỗi** (S7): kiểm ở cả vòng nạp và job gửi, theo thứ tự khóa của quyết định 42. Khi khớp điều kiện dưới đây, cùng transaction đặt lượt `stopped` với `stop_reason` và recipient chờ `skipped` với cùng mã; giữ kết quả các bước đã gửi.

    | Điều kiện | Mã |
    | --- | --- |
    | Khách opt-out trên bất kỳ hồ sơ nào của chuỗi gộp | `opted_out` |
    | Tin khách trên hội thoại gửi, sau `message_sent_at` của bước gần nhất | `replied` |
    | Lịch qua link của campaign được tạo sau lượt | `booked` |
    | Khách không còn khớp `filter_snapshot` | `left_segment` |
    | Gộp hồ sơ: giữ lượt cũ nhất trên chuỗi gộp, dừng các lượt trùng còn lại | `merged` |
    | Lịch nguồn rời trạng thái `completed` | `appointment_reverted` |
    | Có lịch mới khi đang tái kích hoạt | `rebooked` |

    - Không dừng lượt trong transaction opt-out, đặt lịch hoặc gộp khách; hai vòng kiểm trên phát hiện điều kiện, không thêm nhánh khóa mới vào các transaction này.
    Nếu nhiều điều kiện cùng khớp, lấy mã đầu tiên theo thứ tự bảng (`opted_out` trước `replied`, kể cả tin opt-out đã được nhận diện); lượt đã dừng giữ nguyên mã. `replied` dừng chuỗi khi có **bất kỳ** tin khách nào sau bước gần nhất, không giới hạn thời gian (Q-60 (a)). `replied_at` theo Q-64 (a) chỉ phục vụ báo cáo: trong 72 giờ, cùng hội thoại, trừ tin opt-out; không dùng để quyết định dừng chuỗi.

    - `campaign_recipients.replied_at` theo Q-64 (a): tin khách trong **72 giờ**, cùng hội thoại, trừ tin opt-out; quy cho tin campaign gần nhất trước tin khách. Consumer `message.received` ghi **sau commit** của ingest, trong transaction riêng theo thứ tự `customers` → `campaign_enrollments` → `campaign_recipients`; vòng nạp đối soát lại. Không chạm transaction ingest, giữ bất biến 4 (không mất tin).
53. **Import/export** (S7, Q-66 (3a)):
    - Nhập theo thứ tự dòng của file, mỗi lô **≤ 100 dòng**, mỗi lô một transaction: khóa `customer_imports FOR UPDATE` → kiểm còn `running` và `processed_rows` đúng mốc của lô → đọc thẳng DB (không cache), kiểm `confirmed_by` còn `active` và quyền `customer.import` hiện tại phủ mọi cơ sở trong `branch_ids` → tạo khách → cập nhật số đếm và `processed_rows` (kể cả dòng bỏ/lỗi). Nếu kiểm quyền không đạt, trong transaction lô đó đặt `failed`, `failure_code = 'permission_revoked'`, ghi audit `customer.imported` rồi dừng; lô đã commit giữ nguyên, không nhập thêm. Dòng có cơ sở ngoài `branch_ids` bị `branch_invalid`. Chạy lại bỏ qua lô đã commit, không tạo trùng.
    - SĐT đã tồn tại trong tenant → bỏ dòng `phone_exists`; trùng trong file → giữ dòng đầu, các dòng sau `phone_duplicate_file`. Khách tạo có `source = 'import'`, `tier = 'new'`; không tạo identity Zalo, hội thoại hoặc outbox `customer.created`. `customers` không có cột trỏ lần nhập; nhập CRM không mở đường gửi theo danh sách SĐT.
    - Xuất chụp phạm vi tại lúc yêu cầu (`filter`, `branch_ids`); `row_count` được đếm đồng bộ trong transaction tạo yêu cầu và bất biến. Nếu `row_count > 20000`, trả `EXPORT_LIMIT`, không tạo dòng yêu cầu và không ghi audit. Job chỉ xuất khách có `customers.created_at <= customer_exports.created_at`, không ghi nhiều hơn `row_count`; nếu số dòng thực tế vượt `row_count`, đặt `failed/rows_changed`. Trước khi tạo file, job kiểm người tạo còn `active` và quyền `customer.view`, `customer.export` hiện tại đều phủ mọi cơ sở trong `branch_ids`; không đạt → `failed/permission_revoked`. File `.xlsx` chỉ có SĐT che, mọi ô ghi kiểu text.
    - Job xuất commit `file_key`, `file_expires_at = now() + interval '24 hours'` và `status = 'running'`, lên lịch purge rồi mới tải lên; lỗi lên lịch thì không tải file. Khi `ready`, đặt `file_expires_at = completed_at + interval '24 hours'` và lên lịch purge theo mốc mới. Job purge xuất có jobId `uuidv5("<id>/purge/<file_expires_at ISO>")`; purge ngay cho `failed` có file dùng `uuidv5("<id>/purge/failed")`. Job purge nhập giữ jobId `uuidv5("<id>/purge")`. Handler không xóa trước hạn trừ trạng thái `failed`; nếu tải xong mà CAS `status = 'running'` + `version` thất bại, job tự xóa object. Lỗi purge không làm lộ key.
    - Khi hết hạn: nhập `previewed` → `expired`; `running` → `failed/file_expired` rồi xóa object; `completed`/`failed` chỉ ghi `file_deleted_at`. Xuất `ready` → `expired` cùng transaction ghi `file_deleted_at`; `running` quá hạn → `failed/file_expired` rồi xóa; `failed` giữ nguyên trạng thái. Từ chối xác nhận nhập sau `file_expires_at`. URL ký chỉ được cấp cho người tạo sau khi kiểm người tạo và quyền hiện tại; URL không ràng buộc người dùng, ai giữ URL đều tải được trong hạn tối đa **300 giây** và không quá `file_expires_at`; không lưu, không log, không đưa URL vào payload/audit.
    - Job v1 trong envelope chuẩn có `tenantId`: `customer.import` `{importId}`, `customer.export` `{exportId}`, `customer.file_purge` `{kind, id}` (`kind = 'import' | 'export'`). Chạy lại không gây lỗi nếu file đã xóa. Worker dùng `withTenant`, payload/log chỉ id + mã.
54. **Sổ → tồn bằng trigger definer** (S8-04c):
    - BEFORE INSERT `stock_movements_prepare()`: chỉ hàm này xác thực `NEW.tenant_id` với `current_setting('app.tenant_id')::uuid` (thiếu/ngữ cảnh khác → `42501`); `stock_movements_apply()` chỉ được gọi sau đó và các bảng đích vẫn chịu FORCE RLS. Với `stocktake`, theo đúng thứ tự cho mỗi dòng:
      1. `INSERT INTO public.stock_balances (…, quantity) VALUES (…, 0) ON CONFLICT DO NOTHING` (số 0 thỏa `stock_balances_quantity_nonneg`, `last_movement_id` null). **Lý do:** khi chưa có dòng `(warehouse, product, lot)`, `FOR UPDATE` không có gì để khóa; hai kiểm kê song song cùng khóa mới đều tính chênh = đếm − 0 và áp cả hai → tồn cuối = 2 × số đếm. Chèn dòng 0 trước buộc câu chèn thứ hai **đợi** câu chèn chưa commit của transaction kia (xung đột khóa duy nhất), nên luôn có dòng để khóa;
      2. `SELECT quantity FROM public.stock_balances … FOR UPDATE` (dòng giờ luôn có), đặt `NEW.quantity := NEW.counted_quantity − quantity`; chênh bằng 0 → `RETURN NULL` ngay (không ghi dòng sổ và không tạo metadata lô);
      3. chỉ với delta khác 0, nếu `lot_code <> ''`, `INSERT INTO public.stock_lots … ON CONFLICT DO NOTHING` rồi so hạn (lệch → `stock_lots_expiry_match`). Do dòng zero-delta không đi vào sổ nên không thể để lại lô không có chứng từ hoặc kiểm hạn dựa trên dòng sẽ bị bỏ.

      Trigger AFTER ROW chạy ở cuối câu INSERT duy nhất (quyết định 55), còn BEFORE chạy theo từng dòng theo thứ tự dòng đã sắp, nên các khóa BEFORE này cũng theo cùng thứ tự toàn cục `(warehouse_id, product_id, lot_code, kind)`.
    - AFTER INSERT `stock_movements_apply()` khóa/cập nhật `stock_balances` trước rồi mới khóa `stock_lots`, cùng thứ tự với prepare. `quantity > 0` upsert tồn; `quantity < 0` guarded `UPDATE … SET quantity = quantity + NEW.quantity WHERE … AND quantity + NEW.quantity >= 0`; không có dòng tồn hoặc không đủ → `RAISE … USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_balances_quantity_nonneg', DETAIL = 'line_no=' || NEW.line_no`. **Không upsert số âm, chỉ upsert số dương**: Postgres kiểm CHECK trên dòng đề xuất trước khi xét xung đột, nên upsert số âm luôn vỡ `stock_balances_quantity_nonneg` dù tồn đủ. Sau bước tồn, với `lot_code <> ''`, chỉ `quantity > 0` mới `INSERT INTO public.stock_lots … ON CONFLICT DO NOTHING`; sau đó đọc lô, lô thiếu → cùng lỗi `stock_balances_quantity_nonneg`, lệch hạn (`IS DISTINCT FROM`) → `stock_lots_expiry_match`. Các lỗi ở bước lô rollback cả thay đổi tồn trong cùng câu INSERT. INSERT ghi `unit_cost_vnd`, `supplier_lot_code` của dòng sổ; đọc lô lấy thêm `unit_cost_vnd`, với `kind = 'receipt'` lệch giá vốn (`lot_cost IS DISTINCT FROM NEW.unit_cost_vnd`) → `stock_lots_cost_match`.
    - API ánh xạ 23514 theo tên constraint: `stock_balances_quantity_nonneg` → 409 `INSUFFICIENT_STOCK` (kèm `lineNo`), `stock_lots_expiry_match` → 409 `LOT_EXPIRY_MISMATCH`, `stock_lots_cost_match` → 409 `LOT_COST_MISMATCH`, `products_base_unit_locked` → 409 `BASE_UNIT_LOCKED`. Một dòng lỗi → cả phiếu (cả transaction) rollback.
55. **Thứ tự khóa khi ghi sổ** (một service ghi sổ duy nhất ở S8-08, mọi đường gọi nó): (1) chỉ luồng tự trừ lịch hẹn/đối soát: sau khi xác nhận tenant, gói, cài đặt và mốc hoàn thành, INSERT `(tenant_id, appointment_id)` vào `stock_auto_deduction_claims` với `ON CONFLICT DO NOTHING RETURNING`; phải lấy claim **trước khi đọc định mức/chọn kho mặc định**. Không có dòng `RETURNING` nghĩa là lần khác đã claim và sẽ/đã xử lý; đợi kết quả giao dịch cạnh tranh rồi thoát không hiệu ứng. Claim nằm cùng transaction với mọi phiếu, dòng sổ, phiếu cần xử lý và audit của lần thử; rollback xóa claim để lần khác có thể lấy. Claim này không áp dụng cho xuất tay hay retry phiếu cần xử lý; (2) khóa đặc thù: `purchase_orders FOR UPDATE` (nhận hàng); hoặc khi trừ lại, đọc phiếu cần xử lý, chọn kho (nếu `warehouse_id` null, dùng kho mặc định hiện tại của cơ sở; thiếu kho → 409 `DEFAULT_WAREHOUSE_REQUIRED`), INSERT một `stock_documents` hợp lệ `source='auto_retry'`, `kind='consumption'`, có `appointment_id`, kho, `actor_kind='system'` và `created_by` null để làm đích FK, rồi INSERT `stock_pending_issue_resolutions` `retried` làm cổng tuần tự hóa duy nhất, trước các khóa `FOR SHARE` kho/sản phẩm và dòng sổ. Nếu INSERT resolution thua unique thì rollback toàn transaction, gồm phiếu tạm, và trả 409 `PENDING_ISSUE_RESOLVED`; lỗi sau đó cũng rollback phiếu và resolution; (3) `warehouses FOR SHARE` theo id tăng; (4) `products FOR SHARE` theo id tăng (chặn đổi đơn vị gốc/lưu trữ song song; đổi đơn vị gốc dùng `FOR UPDATE` + kiểm `EXISTS` sổ); (5) với luồng thường, INSERT `stock_documents` (phiếu trừ lại đã được tạo ở bước 2); (6) **một câu INSERT** `stock_movements` cho mọi dòng, sắp `(warehouse_id, product_id, lot_code, kind)` → trigger BEFORE stocktake khóa balance rồi lot, trigger AFTER khóa/cập nhật balance rồi lot (quyết định 54); thứ tự toàn cục vẫn đồng nhất nên hai phiếu chuyển kho ngược chiều không deadlock. Không gộp hai dòng cùng `(warehouse, product, lot)` trong một phiếu (trừ cặp chuyển kho ở hai kho); DB `stock_movements_stocktake_key` chỉ chặn duplicate khi cả hai dòng được ghi sổ (delta khác 0), vì zero-delta trả `NULL` trước khi index được xét; service S8-08 phải từ chối duplicate stocktake keys trong cùng document trước INSERT; (7) audit.
56. **Số lượng và đơn vị.** `numeric(14,3)` theo đơn vị gốc; hệ số `numeric(14,6)`; số quy về gốc = nhập × hệ số, vượt 3 chữ số thập phân hoặc ngoài khoảng → 422 `QUANTITY_INVALID` (S8-06 làm phép tính thập phân chính xác, không float). Dòng sổ chụp `entered_unit`, `entered_quantity`, `unit_factor`.
57. **Lô và hạn.** `lot_code = ''` là không lô; hạn cần lô; một hạn mỗi `(product, lot)` toàn tenant (`stock_lots`, chuyển kho giữ hạn); dòng xuất/hủy/chuyển mang hạn đọc từ `stock_lots`. Một giá vốn bất biến mỗi lô; lô con `<mã>#n`, tự sinh `NB-<yymmdd>-<stt>` (Q-95); chuyển kho giữ nguyên lô và giá vốn; dòng không lô không có giá vốn.
58. **Mã phiếu, idempotency, đảo, chuyển kho.** Header `Idempotency-Key` (1–100) + `request_hash`; cùng khóa cùng hash → trả phiếu cũ (200), khác hash → 409 `IDEMPOTENCY_KEY_REUSED` (mã sẵn có ở `booking/appointment-write.service.ts`, `chat/send/outbound.controller.ts`). Đảo: phiếu `reversal` một dòng ngược dấu cho mỗi dòng gốc (`reverses_movement_id`), một lần (unique `reverses_document_id`, `reverses_movement_id`), không đảo phiếu `reversal`, không đảo phiếu có dòng liên kết đơn hàng (409 `REVERSAL_NOT_ALLOWED`, quyết định 61). Chuyển kho: mỗi `line_no` một cặp `transfer_out` (kho nguồn) + `transfer_in` (kho đích), kiểm hoãn ở commit (`stock_transfer_pair_check()`).
59. **Không phân vùng sổ** (`stock_movements`, `stock_documents`): ước 100k dòng/tenant, và unique một phần (tự trừ, trừ lại, đảo) cùng FK toàn bảng cần bảng không phân vùng; xét lại khi > 50 triệu dòng.
60. **Kho tổng và phạm vi.** `warehouses.branch_id IS NULL` = kho tổng, chỉ phạm vi `all` thấy/ghi; kho cơ sở: "phủ kho" = `all`, hoặc `branch` có `branch_id` trong cơ sở được gán của quyền đó. `branch_id` bất biến. Phiếu/đơn/cảnh báo/tồn lọc theo kho (phiếu chuyển thấy khi phủ một trong hai kho, ghi/đảo cần phủ cả hai). Cờ gói `inventory` kiểm sau quyền chức năng (403 `INVENTORY_DISABLED`), trước phạm vi.
61. **Nhận hàng.** Một lần nhận = một `stock_documents` `receipt`, `source = 'purchase_receipt'` qua service ghi sổ (quyết định 55: bước 1 khóa `purchase_orders FOR UPDATE`, rồi khóa các dòng đơn theo id tăng). `POST /purchase-orders/:id/receipts` bắt buộc `Idempotency-Key` + `request_hash` như quyết định 58 và ít nhất một dòng nhận; cùng khóa/hash trả phiếu nhận cũ, không cộng lại `received_quantity`; cùng khóa, hash khác → 409 `IDEMPOTENCY_KEY_REUSED`. Mỗi dòng sổ trỏ `purchase_order_line_id`, có lô/hạn; cộng `purchase_order_lines.received_quantity` cùng transaction; vượt số đặt → 422 `RECEIVE_EXCEEDS_ORDERED`, không ghi gì. Sau khi cộng, hệ thống tự chuyển đơn: mọi dòng đủ → `completed`, còn thiếu → `partially_received`. Nhận song song xếp hàng sau khóa đơn. Đảo phiếu có dòng liên kết đơn → 409 `REVERSAL_NOT_ALLOWED` ở S8 (sửa bằng phiếu hủy/kiểm kê); S8-11c thêm kiểm này vào đường đảo của S8-08.
62. **Tự trừ** (Q-75 mặc định (1a)(2a)(3a)(4a), **chưa xác nhận bởi chủ dự án**). Handler `appointment.completed` v1 (`z.strictObject {appointmentId, customerId, serviceId, branchId}`, **không thêm field**) thêm vào **`Promise.allSettled` hiện có** của `WORKER_SUBSCRIPTIONS` (`apps/api/src/platform/queue/worker.module.ts`). Worker ném lại kết quả bị reject từ `Promise.allSettled`, nên outbox có thể redeliver; mọi handler, gồm handler kho, phải idempotent khi redelivery. Giữ nguyên campaign handlers: enrollment duy nhất theo `(tenant_id, campaign_id, source_key, customer_id)`; tiến độ campaign dùng deterministic UUID + `ON CONFLICT DO NOTHING`. Trong `withTenant`, sau khi gói có `inventory`, `auto_deduct_enabled` và mốc hoàn thành (`appointment_status_history.to_status = 'completed'`) ≥ `auto_deduct_enabled_at` được xác nhận, consumer **và** đối soát dùng cùng hàm lấy claim `stock_auto_deduction_claims`: INSERT `(tenant_id, appointment_id)` `ON CONFLICT DO NOTHING RETURNING` trước khi đọc định mức hoặc chọn kho. Chỉ giao dịch nhận claim tiếp tục; nếu không có dòng `RETURNING`, thoát không hiệu ứng sau khi giao dịch thắng kết thúc. Claim cùng transaction với mọi phiếu, movement, phiếu cần xử lý và audit của lần thử; claim đã commit cũng đánh dấu lịch không định mức là đã xử lý. Giữ các dấu bổ sung: unique `(tenant_id, appointment_id)` của phiếu `auto_deduct` và unique `(tenant_id, appointment_id, product_id)` của `stock_pending_issues`. Kho = kho `is_default` của `branchId`; nếu không có, **không tạo phiếu marker**, mỗi sản phẩm định mức tạo `stock_pending_issues` `no_default_warehouse` với `warehouse_id` và `source_document_id` null; claim cùng unique pending issue ngăn tự trừ trùng. Có kho mặc định thì INSERT phiếu `auto_deduct` (unique theo lịch) `ON CONFLICT DO NOTHING`; không chèn được hoặc đã có bất kỳ pending issue nào của lịch thì đã xử lý. FEFO: lô có tồn > 0, bỏ lô `expiry_date < hôm nay VN`, sắp `expiry_date ASC NULLS LAST, lot_code`; trừ đủ định mức; phần thiếu → `stock_pending_issues` `insufficient_stock` gắn kho và phiếu auto-deduct. Đua với phiếu khác làm âm → thử lại cả transaction ≤ 3 lần. Actor `system`; audit `inventory.auto_deducted`. Lịch hẹn không bị khóa, không đổi `version`. Xuất tay gắn lịch (US-INV-07) và retry phiếu cần xử lý không lấy claim này hay bị claim chặn.

**Audit contract của tự trừ:** `inventory.auto_deducted` ghi đúng `appointmentId`, `documentId` nullable, `reasonCode` (`no_default_warehouse` hoặc null), `lineCount`, `deductedCount`, `pendingCount`. Các count là số dòng định mức (không phải số lượng tồn): `lineCount` = tổng dòng định mức; `deductedCount` = số dòng có lượng đã trừ > 0; `pendingCount` = số dòng có thiếu hụt. Đường có định mức nhưng không có kho mặc định không tạo document: ghi `documentId = null`, `reasonCode = no_default_warehouse`, `deductedCount = 0`, `pendingCount = lineCount`; đường có kho ghi `documentId`, `reasonCode = null` và các count thực tế. Không có dòng định mức ghi các count bằng 0 và `reasonCode = null`. Đây là hợp đồng đóng, khớp `permissions.md` §7.11.

**Ca regression concurrency bắt buộc cho S8-12 (mô tả thiết kế, chưa chạy ở phase tài liệu):** T1 lấy claim, thấy chưa có kho mặc định và tạo các phiếu cần xử lý nhưng chưa commit; bật kho mặc định trong lúc T1 chưa commit; T2 consumer/đối soát xử lý cùng lịch phải chờ claim rồi thoát không hiệu ứng nếu T1 commit. Chỉ một kết quả bền được commit, không đồng thời có tổng phiếu cần xử lý đủ định mức và phiếu tự trừ đủ định mức; redelivery là no-op. Nếu T1 rollback, claim biến mất và T2 có thể lấy claim để xử lý.
63. **Đối soát 48 giờ và "Trừ lại".** Job `inventory.reconcile` v1 `{slot}` (`slot` = giờ VN `YYYY-MM-DDTHH`), jobId `uuidv5("<tenantId>/inventory-reconcile/<slot>")`, chuỗi tự hẹn mỗi giờ **theo tenant** (mẫu `campaign-tick.job.ts`), khởi động idempotent khi bật `inventory` hoặc tự trừ, hoặc khi tạo phiếu cần xử lý; không liệt kê tenant chéo. Enqueue occurrence kế theo tenant **trước khi xử lý occurrence hiện tại**, để lỗi terminal không chấm dứt chuỗi. Boot/recovery cần triển khai ở S8-12/S8-13 lấy UUID từ tệp triển khai qua `INVENTORY_RECOVERY_TENANTS_FILE` (hợp đồng tại mục `stock_auto_deduction_claims`); trong `withTenant(tenantId)`, đọc trạng thái bền của gói và `inventory_settings`, rồi idempotently khôi phục slot giờ hiện tại nếu gói có `inventory` và tự trừ đang bật; khôi phục này phục hồi chuỗi sau khi mất job Redis. Xét lịch hoàn thành trong 48 giờ, sau mốc bật. Có thể lọc trước lịch đã có phiếu `auto_deduct` hoặc `stock_pending_issues` như tối ưu hóa; mọi lịch còn khả năng xử lý phải gọi cùng hàm lấy claim `stock_auto_deduction_claims` của quyết định 62 trước khi đọc định mức/chọn kho/ghi dữ liệu. Chỉ giao dịch lấy được claim tiếp tục; prefilter không phải cơ chế tuần tự hóa. Không có truy vấn liệt kê tenant chéo. "Trừ lại": nếu phiếu cần xử lý có `warehouse_id` null, chọn kho mặc định hiện tại của cơ sở; không có → 409 `DEFAULT_WAREHOUSE_REQUIRED`. Tạo phiếu `auto_retry` hợp lệ trước, sau đó INSERT resolution `retried` có FK đến phiếu vừa tạo như cổng duy nhất trước khóa kho/sản phẩm và ghi sổ (quyết định 55). Nếu thua unique thì rollback phiếu tạm và cả transaction, trả 409 `PENDING_ISSUE_RESOLVED`; mọi lỗi sau đó, gồm không đủ hàng, rollback phiếu lẫn resolution. Phải trừ đủ số thiếu (FEFO); không đủ → 409 `INSUFFICIENT_STOCK`, không ghi gì. Bỏ qua: `dismissed` + lý do. Đã giải quyết → 409 `PENDING_ISSUE_RESOLVED`.
64. **Cảnh báo** (Q-76 mặc định (1a)(2a)(3a), **chưa xác nhận bởi chủ dự án**). Dưới mức: bắt đầu từ `stock_min_levels`, `LEFT JOIN stock_balances` theo `(tenant_id, warehouse_id, product_id)`, tính `COALESCE(SUM(stock_balances.quantity), 0)`; báo khi tổng < `min_quantity`, kể cả sản phẩm chưa có dòng tồn. Lô sắp hết hạn: tồn > 0 và `hôm nay VN <= expiry_date <= hôm nay VN + expiry_alert_days`; lô hết hạn riêng: `expiry_date < hôm nay VN`; cộng phiếu cần xử lý đang mở. Job `inventory.alert` v1 `{day}` (`YYYY-MM-DD` VN), jobId `uuidv5("<tenantId>/inventory-alert/<day>")`, chạy 08:00 `Asia/Ho_Chi_Minh` (01:00 UTC), hẹn ngày kế idempotently. Khởi động/hẹn lại khi gói `inventory` được bật, tự trừ được bật hoặc tạo phiếu cần xử lý, đổi mức tối thiểu/ngưỡng, ghi phiếu `receipt` có hạn dùng, hoặc phiếu `stocktake` có hạn dùng; mỗi occurrence hẹn occurrence kế theo tenant **trước khi xử lý occurrence hiện tại**. Boot/recovery cần triển khai ở S8-12/S8-13 dùng cùng `INVENTORY_RECOVERY_TENANTS_FILE` và hợp đồng tại mục `stock_auto_deduction_claims`; trong `withTenant(tenantId)`, đọc gói bền và `inventory_settings`, rồi khôi phục idempotently slot ngày VN hiện tại để chuỗi phục hồi nếu mất job Redis; không liệt kê tenant chéo. Nếu gói không có `inventory`, job không gửi; tắt gói dừng gửi, bật lại khôi phục lịch. Người nhận: user `active` có `inventory.manage` phủ kho có cảnh báo (tính lại lúc gửi); một `notifications` kind `inventory_alert` mỗi user mỗi ngày (dedupe `inventory_alert:<ngày>`) + push qua module push; nội dung **chỉ số đếm** ("N sản phẩm dưới mức, M lô sắp hết hạn, K lô đã hết hạn"), không tên sản phẩm (thỏa chế độ riêng tư); 0 cảnh báo → không gửi.
65. **Cài đặt kho** (`inventory_settings`). Đọc: `inventory.view` hoặc `inventory.manage` ở bất kỳ phạm vi; đổi: `inventory.manage` `all`, audit `inventory.settings_changed`. Bật tự trừ đặt `auto_deduct_enabled_at = now()`; không trừ bù lịch hoàn thành trước mốc.
66. **Không giá, không bán** (Q-77 (a) mặc định, **chưa xác nhận bởi chủ dự án**; Q-74 (b)). Không cột giá/giá vốn; `sale_issue` chỉ ghi qua tạo đơn S25-03 (xuất bán chỉ qua tạo đơn S25-03, không route tay); không sự kiện outbox kho mới, không realtime kho.

Quyết định S10 (kế hoạch S10, 05/12/2026; phạm vi do chủ dự án chốt ở `decisions/2026-12-05-customer-app.md` D1–D12, chi tiết kỹ thuật do kế hoạch chọn, chủ dự án có thể đổi; ADR 0002; mục 18):

67. **Khách là chủ thể riêng, không phải `users`.** Phiên khách ở `customer_sessions`, không dùng `user_sessions`/`refresh_tokens`, không có quyền `module.action`. Mọi truy vấn của app khách chạy trong `withTenant(tenant của Host)` **và** lọc `customer_id = <phiên>`; RLS không cách ly khách với khách nên lọc này là bắt buộc ở repository (test hai khách cùng tenant cho mọi route). Không thêm ngoại lệ RLS, không role DB mới.
68. **(Đã thay bởi mục 18.)** Không có link đăng nhập; proof và phiên khách chỉ lưu digest như mục 18.
69. **Audit actor `customer`.** Đã làm, migration 0086 (S10-02c): `audit_logs.actor_kind` thêm `customer` (DROP + ADD CHECK trên bảng cha phân vùng, cùng migration), `actor_id = customer_id` bắt buộc khi `actor_kind = 'customer'` (CHECK `audit_logs_customer_has_actor_id`). Hợp đồng ghi chỉ cho phép khách ghi `customer.clinical_viewed` (S13-04b: mỗi lần xem dữ liệu da theo gói, chỉ id) và, từ S13-04a, `customer.consent_granted|withdrawn`, đều với `objectId = actor.id` (hồ sơ của chính mình); các action nhân viên vẫn từ chối actor khách. Không cột mới. `appointment_status_history.actor_kind` đã có `customer`.
70. **Công bố tường minh bằng bảng riêng** (`portal_branches`, `portal_services`), không thêm cột vào `branches`/`services`: không chạm GRANT bảng lõi, không có dòng = không công bố (đóng khi thiếu). Mô tả công khai là cột riêng (không đọc `services.description`); SĐT công khai là cột riêng (không đọc `branches.phone_e164`).
71. **Hiển thị dữ liệu da cho khách bằng bảng `customer_clinical_visibility`** (khóa `(tenant_id, item_kind, item_id)`), vì `customer_clinical_notes` append-only và `customer_clinical_photos` không có UPDATE. **Không có dòng = nội bộ** (đóng khi thiếu): dữ liệu có trước S10 tự ẩn với khách (Q-78 mặc định); ghi chú/ảnh mới chèn dòng theo mặc định Q-78 trong cùng transaction với bản ghi gốc.
72. **Chỉ số buổi là dữ liệu da, mã hóa.** `customer_clinical_session_metrics.metrics_enc` (JSON `{skinScore 0–100, pigmentLevel low|medium|high}` mã hóa phong bì như `body_enc`), một dòng mỗi lịch hẹn, cùng trigger `clinical_consent_guard()` như ghi chú (dòng của khách đã gộp giữ `customer_id` gốc và vẫn sửa được qua hồ sơ giữ lại khi đồng ý `clinical_data` của chuỗi gộp là `granted`). Zod kiểm miền giá trị trước khi mã hóa.
73. **Đồng ý xem trong app** là `consents.kind = 'portal_clinical_view'`, `method = 'customer_app'`, `recorded_by` null khi khách tự bấm (CHECK: `method = 'customer_app'` ⇔ `recorded_by IS NULL`). Khách xem được khi **cả** `clinical_data` và `portal_clinical_view` đang `granted` (bản ghi mới nhất theo loại).
74. **Gói liệu trình nhiều dịch vụ (G1, G4, G5): đã dùng từng dòng = tổng sổ lượt của dòng đó.** Đầu gói `customer_packages` + `customer_package_items` 1–5 dòng; gói tuỳ chọn (không catalog) tới 10 dòng ở tầng app (V8), thêm `price_vnd`; gói có giá khóa dòng (409 `PACKAGE_PRICED`) (dịch vụ, `sessions_included` 1–100, snapshot khi bán, khóa khi đã có lượt — 409 `PACKAGE_IN_USE`); `customer_package_usages` append-only gắn `package_item_id` (lượt `auto` gắn lịch, `manual_use`, `manual_reversal` trỏ lượt bị đảo, unique mỗi lượt chỉ đảo một lần); không cột đếm ghi tay. Trạng thái `completed` do service đặt trong cùng transaction khi **mọi dòng** hết buổi, đọc lại khi đảo. Unique `(tenant_id, appointment_id) WHERE kind = 'auto'` làm tự trừ idempotent; một lịch hẹn một dịch vụ trừ đúng 1 dòng khớp dịch vụ đó; "Sắp hết" theo tổng còn lại của gói ≤ 1 (G2, A5). **Gói theo thời gian (Q-101, V9, S31-03, migration 0133):** đầu gói có `kind` (`sessions`\|`time`) và `valid_days`, chép từ catalog sang gói khách lúc bán (snapshot). Gói `time` không giới hạn số buổi (`sessions_included` null, vẫn ghi lượt để đếm), không bao giờ `completed` vì hết buổi; hạn = ngày bán (giờ VN) + `valid_days`; V1 không gia hạn (Q-101). "Sắp hết" không áp cho gói `time`.
75. **Giữ chỗ và lịch từ app.** `appointment_holds.kind` thêm `portal`, cột mới `customer_id` (FK tổng hợp); CHECK: `kind = 'portal'` ⇔ `customer_id IS NOT NULL AND booking_link_id IS NULL`. `appointments.source` thêm `customer_app`. Không đổi máy trạng thái (Q-37 (a)). Tên ràng buộc (migration 0107, S12-01a): `appointment_holds_kind`, `appointment_holds_kind_customer`, `appointment_holds_customer_fk`, `appointment_holds_expiry_window` (portal +15 phút), unique `appointment_holds_open_customer_key`; `appointments_source`, unique `appointments_customer_app_idempotency_key (tenant_id, customer_id, idempotency_key) WHERE source = 'customer_app' AND idempotency_key IS NOT NULL`.
76. **(Đã bỏ, U4.)** Không có kênh `app`.
77. **Push khách là bảng riêng** `customer_push_subscriptions` (gắn `customer_session_id`), không nới `push_subscriptions` (FK tới `users`, `user_sessions`): bộ chọn người nhận nhân viên và khách không thể lẫn.
78. **Cờ tính năng qua `plans.features`** (`customer_app`, `customer_app_phase2`), giống `inventory`; không bảng cờ mới. Bật/tắt trong tenant ở `portal_settings.enabled`.
79. **Ảnh thương hiệu** ở `tenants/<tenant_id>/portal/<uuid>.<ext>`; `portal_settings` chỉ lưu key; DTO công khai trả URL ký 1 giờ. Xóa ảnh cũ best effort sau COMMIT (như ảnh da).
80. **Giới hạn tốc độ ở Redis**, không bảng đếm (như quyết định 2): khóa HMAC mang `tenant_id`, không SĐT rõ.

Quyết định S15 (thiết kế S15-01, 11/12/2026; ADR 0003 M1–M23; mục 2.5, mục 19; phương án cook tự chọn ở `permissions.md` §9 P-04…P-07):

81. **Bảng nối n–n thay `branch_id` cho phạm vi.** `channel_account_branches` quyết định tài khoản Zalo thuộc cơ sở nào (M1); phạm vi `branch` của chat và `channel.view`, người nhận realtime/push/SLA theo bảng này, không cache danh sách, gỡ khỏi danh sách có hiệu lực ở request kế tiếp (M4).
82. **`channel_accounts.branch_id`, `conversations.branch_id` thành "cơ sở tạo", không xóa.** Giữ cột, FK, trigger bất biến; hạn mức `CHANNEL_ACCOUNTS_PER_BRANCH` vẫn đếm theo cơ sở tạo, unique `self_uid` theo tenant giữ (M2). `conversations.branch_id` chép lúc tạo; sau S15-04 không đọc cho phạm vi, người nhận, hàng chờ, tin mẫu, báo cáo (M3).
83. **Phạm vi `branch` của khách theo lịch hoặc hội thoại; báo cáo theo nơi diễn ra lịch.** Khách thuộc cơ sở B khi có lịch tại B hoặc hội thoại 1-1 trên Zalo trong danh sách của B, xét theo `merged_into_id` (M6). Số liệu báo cáo theo `appointments.branch_id`; phản hồi chat nhóm theo tài khoản Zalo (M8).
84. **Campaign nhiều Zalo, một lượt mỗi khách.** `campaign_channel_accounts` lưu các Zalo đã chọn; mỗi khách tối đa một lượt, gửi qua hội thoại 1-1 gần nhất trên các tài khoản đó, không có thì `skipped` `no_thread` (M11).
85. **`globalId` ở bảng riêng.** `customer_global_ids` khóa `(tenant_id, global_id)`; `uid` vẫn gắn theo tài khoản trong `customer_identities` (M13). Đã làm: migration 0098, S15-14a (kèm `customers.provisional`, `customer_merges.actor_kind`; không đổi dữ liệu cũ, lookup `done` của S15-09 giữ nguyên).
86. **Tra hồ sơ bền, không gọi mạng cho mỗi tin.** Ingest chỉ chèn dòng `zalo_profile_lookups` `pending` cùng transaction tạo định danh `zalo_uid` mới; worker tra theo hạn mức và backoff, ingest không chờ kết quả (M14).
87. **Hồ sơ tạm, chỉ gộp tự động khi sạch.** `customers.provisional` đánh dấu hồ sơ ingest tạo (M15); gộp tự động chỉ khi hồ sơ tạm còn sạch, kiểm lại dưới khóa trong transaction gộp; còn lại ghi `customer_identity_conflicts` (M18).
88. **Thứ tự khóa định danh.** Mọi đường tìm/tạo/gộp khách theo định danh (ingest, tra hồ sơ, đồng bộ bạn bè, đăng ký app) khóa theo mục 19 "Thứ tự khóa"; unique `(tenant_id, global_id)` là chốt cuối (M17).
89. **Catalog gói dịch vụ (G3, 16/12/2026).** `service_packages` (tên, mô tả, ảnh key `tenants/<tenant_id>/portal/…` theo khuôn quyết định 79, giá tham khảo, `archived` thay xóa) + `service_package_items` 1–5 dòng; công bố qua `portal_packages` đúng khuôn `portal_services` (quyết định 70: bảng riêng, không cột lên bảng lõi); app khách chỉ hiện gói `published`, `active`, mọi dịch vụ của gói còn `active`, giá theo `show_prices`, ảnh URL ký 1 giờ. Quản trị/import: `booking.settings` `all` (như danh mục dịch vụ, Q-40 (1a)); công bố: `portal.settings`. Bán gói chọn từ catalog snapshot dòng sang `customer_package_items`, `catalog_package_id` chỉ truy vết; sửa catalog không đổi gói đã bán.
90. **Import catalog gói từ Excel (G3) theo khuôn S7.** `service_package_imports` như `customer_imports` (preview → confirm; file ≤ 5 MB, ≤ 5.000 dòng tại `tenants/<tenant_id>/package-imports/`, xóa sau 7 ngày; chống công thức như Q-66); mỗi dòng file một dịch vụ (tên gói, mô tả, giá tham khảo, tên dịch vụ, số buổi), gộp theo tên gói; lỗi dòng: > 5 dịch vụ/gói, dịch vụ trùng trong gói, tên dịch vụ không khớp dịch vụ `active` (`lower(name)`), số buổi ngoài 1–100; trùng tên gói `active` → cập nhật định nghĩa giữ id, trùng gói `archived` → lỗi dòng; ảnh không trong file, tải tay sau. Không PII; quyền `booking.settings` `all`; audit `booking.package_catalog_imported` chỉ đếm theo kết quả.
91. **Đơn dịch vụ của khách (T1, 16/12/2026).** `customer_orders` (khách, cơ sở bán, `active|cancelled`, hủy có lý do giữ dòng) + `customer_order_items` **bất biến sau khi tạo** (mỗi dòng 1 đơn vị: dịch vụ lẻ hoặc gói của khách, `unit_price_vnd` snapshot lúc bán — đề xuất từ `services.price_vnd`/giá gói, nhân viên chỉnh trước khi lưu); mua nhiều buổi trước = gói (S13, G1–G5), không có "dịch vụ số lượng > 1". Tổng tiền đơn = SUM dòng, không cột tổng tay. S25-02: dòng `product` (`product_id`, `quantity` 1..999, giá snapshot sửa được); dịch vụ/gói vẫn 1 đơn vị; trừ kho ở S25-03 (quyết định 66). S25-03: đơn có dòng `product` ghi một phiếu `sale_issue` (`stock_documents.customer_order_id`, một đơn một phiếu) trong cùng transaction với đơn, trừ lô theo FEFO, `cost_total_vnd` của dòng ghi lúc INSERT, hủy đơn ghi phiếu `reversal`, không cho tồn âm, tạo đơn nhận `Idempotency-Key` (`customer_orders.idempotency_key`/`request_hash`, unique theo `(tenant_id, created_by, idempotency_key)`). Hủy đơn có tuỳ chọn `reversePayments` (20/12/2026, `decisions/2026-12-20-cancel-order-refund.md`): đảo mọi khoản thu gắn đơn chưa đảo trong cùng transaction, cần `customer.payment`; khoản thu trả chung không tự hoàn.
92. **Sổ thu append-only (T2).** `customer_payments` (khách, `branch_id` nơi thu, `amount_vnd > 0`, method `cash|transfer|card|credit|grant`, `kind payment|reversal|credit|grant|grant_close` (`grant`, `grant_close` từ 0130, quyết định 98), `reverses_payment_id` unique mỗi phiếu chỉ đảo một lần, `reason` bắt buộc khi đảo, `actor_user_id` chỉ được NULL ở `grant_close` lý do `expired`); thu gắn đơn hoặc `order_id` null = trả chung trừ nợ; không thanh toán online/gateway (brief §1). Dòng `credit` (0119, 20/12/2026: dùng số dư khách vào một đơn đang hiệu lực) không phải tiền thu mới, không đổi net thu/công nợ/doanh thu, không đảo được; hủy đơn tự giải phóng phần đã trừ. GRANT chỉ SELECT, INSERT + `refuse_update_delete()`.
93. **Công nợ = tổng đơn − tổng thu, không cột tay (T3).** nợ(khách) = SUM(`unit_price_vnd` × `quantity`) dòng các đơn `active` − net thu (payment − reversal, kể cả trả chung) của khách; không cột nợ ghi tay (khuôn bất biến 9 của kho); thu thừa hiển thị "khách dư" (nợ âm được phép); khi S19 triển khai thêm bất biến này vào `CLAUDE.md` (PR riêng R3). Phần số dư cấp: quyết định 98.
94. **Doanh thu theo ngày thu + quyền mới (T4, T5).** Doanh thu kỳ = sổ thu − đảo theo `created_at` (giờ VN), báo cáo theo cơ sở thu/nhân viên thu (`report.view` phủ cơ sở), công nợ cuối kỳ theo khách; **mở lại Q-29/Q-30 ở đúng phần doanh thu thật** (thẻ "Doanh thu thu hôm nay", khối Báo cáo doanh thu), không ước tính theo giá lịch. Quyền mới `customer.order` (tạo/hủy đơn) và `customer.payment` (thu/đảo): assigned/branch/all, Chủ sở hữu `all`, Quản lý `all` (A12), Sale `assigned`, Bác sỹ/KTV tắt; thêm danh mục + template + migration grant ở S19-01 (R3); xem đơn/thu theo `customer.view`.
95. **Import sản phẩm kèm tồn đầu kỳ từ Excel (Q-94: 1a, 2a, 3a, S25-04).** `product_imports` theo khuôn `service_package_imports` (preview → xác nhận đồng bộ; file ≤ 5 MB, ≤ 5.000 dòng tại `tenants/<tenant_id>/product-imports/`, xóa sau 7 ngày; chống công thức như Q-66). Mỗi dòng file một sản phẩm (kèm tồn đầu kỳ tùy chọn); trùng sản phẩm đang có thì cập nhật định nghĩa giữ id, tồn đầu kỳ ghi bằng phiếu nhập qua sổ `stock_movement` (không sửa tay `stock_balance`). Idempotent theo `content_sha256` = băm của các dòng **đã chuẩn hóa** (không băm byte file, nên cùng nội dung xuất lại từ Excel vẫn trùng): unique một phần `(tenant_id, content_sha256) WHERE status = 'completed'` chặn áp dụng hai lần. Không PII; audit `inventory.product_catalog_imported` chỉ đếm theo kết quả.
96. **Phân bổ doanh thu theo loại dòng (S25-08a, S25-08b; không đổi schema).** Báo cáo `GET /reports/revenue` chia mỗi khoản thu của một đơn cho các dòng theo trọng số (`unit_price_vnd` × `quantity`), làm tròn lũy kế theo dòng để tổng khớp đúng khoản thu. Khoản thu không có `order_id` và khoản thu của đơn tổng trọng số 0 vào `unallocatedVnd`; `byKind` + `unallocatedVnd` luôn bằng `totalVnd` (`revenueKindsBalanced`). Đơn đã hủy giữ tiền thu (không tự hoàn): doanh thu không đổi, `soldQuantity` của sản phẩm về 0. Lợi nhuận gộp theo sản phẩm tỉ lệ với phần đã thu của dòng; `productProfit` chỉ có khi người xem có `inventory.cost_view` phủ toàn bộ phạm vi báo cáo; khi có, giá vốn chỉ được tính cho dòng của đơn bán tại cơ sở mà `inventory.cost_view` phủ (cơ sở của đơn, không phải cơ sở thu tiền); dòng ngoài phủ nằm trong nhóm thiếu giá vốn (`revenueWithoutCostVnd`, `linesWithoutCost`), không vào `costVnd`/lợi nhuận.
97. **Ảnh sản phẩm và dịch vụ (S28-02, 22/12/2026).** `services.image_key` và `products.image_key` (text null, migration 0122) lưu ảnh tại `tenants/<tenant_id>/portal/<uuid>.<png|jpg|webp>` đúng khuôn quyết định 79 và 89: CHECK gắn `tenant_id` của dòng, tải lên qua khóa tạm rồi gắn bằng khóa lạc quan `version`, ≥ 600 × 400, ≤ 3 MB, mã hóa lại, URL ký 1 giờ; thay hoặc gỡ ảnh ghi audit chỉ mã cột `image_key`. Chỉ thêm cột và GRANT UPDATE cột, không backfill, không đổi RLS.
98. **Số dư cấp (V1–V4, [23/12/2026](decisions/2026-12-23-balance-voucher-walkin.md); migration 0130, S32-01a).** Không làm ví riêng: `customer_payments` thêm `grant` (cấp số dư, **không phải tiền thu**) và `grant_close` (kết thúc khoản cấp: `expired` hoặc `voided`). Số dư tính từ sổ, không cột ghi tay; khoản cấp không vào doanh thu, không hoàn tiền mặt. Công nợ = tổng đơn `active` − net thu − phần đơn trả bằng khoản cấp. Migration 0130 chỉ thêm hình dạng dòng và ràng buộc; **công thức và nghiệp vụ tiêu/đóng do S32-02 áp dụng**, code hiện tại chưa đổi. S32-07: job hằng ngày `customer_balance.expire` đóng `expired` phần còn lại của khoản cấp quá hạn (actor `system`, audit cùng transaction); không đổi schema.
99. **Danh mục voucher + dòng đơn `voucher` (Q-99, S32-04 P1, migration 0131; bất biến 1, 11).** `vouchers` (mỗi tenant một danh mục: `name` 1–120 ký tự, `face_value_vnd` mệnh giá và `sale_price_vnd` giá bán trong 1..2147483647, `valid_days` null hoặc 1..3650, `active|archived` thay xóa, khuôn `service_packages`: tên duy nhất không phân biệt hoa thường trong các voucher `active`, `archived_guard` chỉ cho khôi phục). Bán voucher = một dòng `customer_order_items` `kind = 'voucher'` (thêm `voucher_id` FK tổng hợp RESTRICT và ba cột snapshot `voucher_name`, `face_value_vnd`, `valid_days`; `unit_price_vnd` ≥ 1, `quantity` = 1), nên sửa giá, đổi tên hay lưu trữ voucher không đổi dòng đã bán. Mệnh giá chỉ thành khoản cấp (`grant_source = 'voucher'`, quyết định 98) khi đơn thu đủ; không phải tiền thu, không vào doanh thu. Migration 0131 chỉ thêm bảng, cột và ràng buộc; **API danh mục voucher và tạo dòng đơn `voucher` do S32-04 (P2–P3) làm; cấp khoản `grant` khi đơn thu đủ do S32-05 làm, hiện chưa có.** S32-07 (migration 0135) thêm quyền `customer.refund`: chỉ dữ liệu quyền (grant cho Chủ sở hữu và Quản lý) và `provision_tenant`, không đổi bảng.
100. **Trigger nhắc gói sắp hết hạn (S31-06; migration 0137; bất biến 1, 6).** Campaign `event` với `trigger {type:'package_expiring', daysBefore: 7|1}`, đúng một bước `delayDays` 0. Nguồn là mốc `customer_packages.expiring_7_at`/`expiring_1_at` (`anchor_at` = mốc, `due_at` = mốc); consumer `package.expiring` là đường nhanh, `campaign.tick` quét bù mốc trong 24 giờ qua; payload chỉ là gợi ý, mọi điều kiện đọc lại trong `withTenant`, không khóa dòng gói. **Quy tắc cơ sở:** gói có `branch_id` chỉ vào campaign của đúng cơ sở đó; gói không có cơ sở chỉ vào khi chủ gói (hồ sơ giữ lại sau gộp) có hội thoại `user` trên tài khoản gửi của campaign. Chủ sở hữu lượt là hồ sơ giữ lại; mỗi gói mỗi mốc một lượt trong một campaign. Gói không còn `active`, quá ngày cuối hoặc được gia hạn ra ngoài mốc (còn lại > `daysBefore` ngày) thì nạp bước và gửi đều dừng lượt `package_changed`; campaign được sửa rồi duyệt lại với mốc khác (hay loại trigger khác) thì lượt của mốc cũ cũng dừng `package_changed`. **Tần suất (chủ dự án chốt 23/12/2026):** mỗi khách (cả chuỗi gộp) tối đa một tin mỗi campaign mỗi ngày VN, ưu tiên gói hết hạn sớm nhất; vòng nạp kiểm ngay trước khi xếp hàng và bỏ qua recipient còn lại với `frequency_cap`. Gửi qua recipient → vòng nạp → hàng đợi theo tài khoản như mọi campaign (opt-out, khung giờ, tần suất, hội thoại mở, nhắn tay 24h không đổi).
101. **Sổ trả của đơn (V11, S33-02a, migration 0138; bất biến 1, 8, 11).** `customer_order_returns` append-only, mỗi dòng là một lần trả một dòng đơn `product` hoặc `service`; `value_vnd` là giá trị đổi của **cả dòng trả** (không phải đơn giá), > 0 thì đi kèm đúng một khoản cấp `product_return`/`service_return` cùng số tiền, bằng 0 thì không có khoản cấp. DB tự chặn trả quá số đã mua kể cả khi hai transaction ghi cùng lúc: trigger `return_guard` khóa dòng `customer_orders` (`FOR NO KEY UPDATE`) rồi mới cộng số đã trả. Sổ trả là nguồn sự thật cho "đã trả": không sửa đơn (T2), không đổi doanh thu tiền thu (T4). Migration 0138 chỉ thêm bảng; endpoint, phiếu kho và việc tạo khoản cấp có từ S33-03 (§20, "Ghi một lần trả").
102. **Lịch tại quầy (V7, S30-01, migration 0139; bất biến 1).** Lịch tạo tại quầy có `appointments.source = 'walk_in'`, luôn có `created_by`. Dòng gói nhân viên chọn để trừ nằm ở cột nullable `appointments.customer_package_item_id` (chỉ lịch `walk_in`, chỉ đặt lúc INSERT), không tách bảng phụ vì quan hệ một lịch một lựa chọn và RLS, quyền của `appointments` đã có sẵn. FK `ON DELETE SET NULL (customer_package_item_id)`: xóa dòng gói (sửa gói chưa dùng) chỉ làm mất lựa chọn cũ, không bị lịch cũ khóa lại. Hợp đồng sự kiện v1 không đổi. Migration 0139 (S30-01a) chỉ đổi schema; tự trừ ưu tiên dòng gói đã chọn từ S30-01b; service tạo lịch tại quầy có từ S30-01c, API `POST /customers/:id/walk-in` từ S30-02.
103. **Khách trả hàng về kho (V11, S33-03a, migration 0140; bất biến 1, 8, 9).** Hàng khách trả được nhập lại (`customer_order_returns.handling = 'restock'`) đi bằng phiếu kho `sale_return` (mã `TH`, `reason_code = 'customer_return'`) gắn đơn bán, vào đúng kho và lô đã bán, không ghi giá: giá vốn là của lô. Trigger `sale_return_guard` chặn nhập lại quá số đã bán của từng (kho, sản phẩm, lô) và chặn đơn không còn `active`, kể cả khi hai transaction ghi cùng lúc. Đơn đã có dòng trả thì không hủy được (Q-106), nên trả hàng và đảo phiếu bán không cùng xảy ra trên một đơn. Bên ghi phiếu trả phải khóa dòng `customer_orders` **trước** khi ghi sổ (cùng thứ tự với hủy đơn) để hai lần trả khác lô không deadlock. Hàng khách trả bị **huỷ** không có phiếu kho: dấu vết ở `customer_order_returns.handling = 'discard'`. Migration 0140 chỉ thêm loại phiếu; luồng trả hàng ghi phiếu này có từ S33-03c (§20, "Ghi một lần trả").
104. **Quy đổi buổi thành số dư (V10, S33-01a, migration 0142; bất biến 1, 8, 11).** Đổi n buổi còn lại của một dòng gói là **một** lượt `conversion` trong sổ `customer_package_usages` (`sessions` = n, `grant_id` trỏ khoản cấp `session_conversion`; null khi spa nhập giá trị 0), hoàn tác là một lượt `conversion_reversal` trả đúng n buổi. Hai loại này không phải lượt dùng: "đã dùng" giữ nghĩa cũ, chỉ trần, "còn lại" và số buổi hết hạn trừ thêm phần đã đổi. Buổi còn nợ lịch hẹn đã hoàn thành trong 48 giờ qua (cùng cửa sổ với job chạy bù mỗi giờ) mà chưa tự trừ thì không đổi được: `convertSessions` trừ số lịch đó khỏi số buổi còn lại, vượt thì trả `PACKAGE_SESSIONS_INSUFFICIENT`. DB tự chặn đổi quá số buổi còn lại, trỏ khoản cấp của khách khác và hoàn tác khi khoản cấp chưa đóng `voided`. Thứ tự khóa: dòng gói → các dòng dịch vụ → `lockCustomerBilling`. Migration 0142 và lõi sổ lượt (`convertSessions`, `reverseConversion`) chưa có endpoint gọi tới; route và audit làm ở phần sau của S33-01.
105. **Tùy chọn đối tượng của campaign gửi một lần (migration 0144; bất biến 1, 5, 6).** `campaigns.message_first`, `include_open_conversations`, `include_recent_contacts` (`boolean not null default false`, CHECK `campaigns_audience_options`: chỉ `broadcast`; `lookup_unknown` cần `message_first`, CHECK `campaigns_lookup_unknown`) gỡ `no_thread`, `open_conversation`, `recent_contact`. Với `message_first`, khách có `zalo_uid` trên tài khoản gửi được chụp `pending` với `conversation_id` null; vòng nạp mở hội thoại ngay trước khi chuyển `queued` (CHECK `campaign_recipients_conversation_required` chỉ cho `pending`, `skipped` thiếu hội thoại). `lookup_unknown`: vòng nạp tra SĐT ngoài transaction; `campaign_recipients.lookup_at` giữ nhịp 25 lượt/giờ mỗi tài khoản, `lookup_attempts` chặn thử lại; không lưu SĐT/uid ở bảng này. Nguồn: [quyết định 25/12/2026](decisions/2026-12-25-campaign-audience-options.md).
106. **Danh sách khách upload vào segment (migration 0145; [thiết kế](segment-import-spec.md); bất biến 1, 5, 6, 7).** `customer_imports` (`kind = 'match'`) thêm `segment_id`, `lookup_account_id`, `lookup_status` (`waiting`/`running`/`done`/`stopped`; cả ba cùng NULL hoặc cùng có) và file giữ tới 30 ngày thay vì 7 khi có segment. `customer_import_rows` thêm `lookup_at`, `lookup_attempts` và `found_uid`, `found_global_id`, `found_name`: chỉ có khi dòng `needs_review`, xóa khi nhân viên quyết định hoặc khi file bị xóa. `candidate_ids` (2–10 ID khách trùng tên, chỉ ghi lúc xem trước) cho dòng `name_many`; từ 26/12/2026 chỉ để đối chiếu, không còn dùng để quyết định. Segment trỏ tới danh sách bằng `filter.importId` (chỉ server đặt), nên lớn dần không giới hạn 200 khách. Job `customer.import_lookup` tra một SĐT mỗi lượt; lượt 25/giờ mỗi tài khoản dùng chung với campaign (`lookup-pace.ts`).
107. **Một ảnh của campaign gửi một lần (migration 0146; US-CMP-26; bất biến 1, 6).** `campaigns.image_key`, `image_mime`, `image_size`, `image_width`, `image_height` (cùng NULL hoặc cùng có, CHECK `campaigns_image_complete`; chỉ `broadcast`; key `tenants/<tenant_id>/campaign/<branch_id>/<image_id>`; JPEG/PNG ≤ 5 MB). Tin campaign có ảnh là `messages.content_kind = 'photo'` giữ nội dung đã điền biến (chú thích) và một dòng `attachments` `stored` mỗi người nhận, mọi dòng trỏ **cùng một object**; CHECK `attachments_storage_key_prefix` nay nhận cả tiền tố `/campaign/`. Object không bị ghi đè hay xóa; dọn media sau này phải kiểm còn dòng trỏ tới.
108. **Tên Zalo trên định danh tra từ SĐT (S35-01a, migration 0147; bất biến 1, 5, 7).** `linkFoundUid` (tra SĐT của lịch hẹn, campaign, danh sách khách) ghi tên Zalo mà lần tra trả về vào `customer_identities.display_name` của đúng tài khoản đã tra: định danh mới, hoặc định danh của chính khách đó còn trống; không ghi đè tên đã có, không ghi `customers.display_name`. **Loại tên gợi nhớ**: tên trùng `channel_contacts.alias_name` của cùng (tài khoản, uid) thì để trống; tên nhân viên nhập không bao giờ thành tên Zalo. Migration 0147 bù một lần các định danh `zalo_uid` còn trống, từ danh bạ của cùng tài khoản, rồi mới tới `customers.display_name` khi hồ sơ chưa bị gộp, chỉ có đúng một định danh `zalo_uid` (kể cả hồ sơ đã gộp vào) và tên không phải biệt danh hay tên gợi nhớ; chạy lại an toàn, chỉ đi tiến (không hoàn tác), số còn trống ghi bằng `WARNING` trong log Postgres.
109. **Kết quả gửi không xác nhận (S35-02, migration 0148; bất biến 1, 6, 7).** `messages.send_sdk_code` giữ mã lỗi **số** SDK Zalo trả cho lần gửi lỗi gần nhất (không bao giờ giữ chữ của lỗi; giá trị thô không bao giờ vào DTO chat, sự kiện, push hay audit log, nhưng báo cáo campaign (có quyền) **trả số đếm gộp theo mã**; không bù dữ liệu cũ). Bảng mã từ chối đã kiểm chứng của gateway (`VERIFIED_REFUSALS`) để trống, nên mọi mã chưa kiểm vẫn là `unknown`, không thử lại. `unknown` của campaign được **suy lúc đọc** từ message của recipient `sent` (không thêm trạng thái, không backfill, nên áp dụng cả dòng cũ) cho số đếm, báo cáo, danh sách người nhận và tự tạm dừng. Từ 01/01/2027 bảng có mã 126 (quyết định 112).
110.  **Tin tự gửi chỉ có mã phụ (migration 0149; bất biến 4, 5).** Đồng bộ từ điện thoại trả tin chữ gõ trên chính máy đó với `msgId` = `0`, chỉ có `cliMsgId`. Chủ dự án đồng ý (30/12/2026) lưu các tin này: dòng `other_device`, `zalo_msg_id` null, chống trùng bằng khóa `cli_msg_id` trong đúng hội thoại (3.146/3.146 tin thấy ở cả hai đường có `cliMsgId` giống nhau). Mã Zalo tới sau thì ghép vào dòng đã có, không tạo dòng thứ hai. Không có cả hai mã, hoặc tin của người khác thiếu mã Zalo, thì vẫn bỏ qua và đếm. `externalEventId` của sự kiện là mã nội bộ `cli.<thread>.<cliMsgId>`, không bao giờ ghi vào `zalo_msg_id`. Chỉ nhận tin đã gửi đi (trạng thái 3–5 của giao thức đồng bộ): loại chữ (0) luôn nhận, loại khác chỉ khi có chữ và không có mục đính kèm nào (tệp có thể không có địa chỉ); sticker (loại 10) không lưu thành chữ. Ảnh tự gửi (loại 4) được lưu như `chat.photo` khi có ít nhất một địa chỉ JPG/PNG/WEBP (ưu tiên `hd`, địa chỉ chính, bản gốc, rồi ảnh thu nhỏ; ảnh chỉ có JXL bỏ qua và đếm `PHOTO_…`), có hay không có mã Zalo; ảnh của khách, sticker, tệp và loại khác chưa đồng bộ. Thu hồi tìm theo mã Zalo, không thấy thì theo mã phụ trong hội thoại, chỉ với dòng tự gửi chưa có mã Zalo. Giới hạn đã biết: lệnh thu hồi tới **trước** khi tin được đồng bộ thì không ghép được theo mã phụ.
111. **Gửi lại khi Tiếp tục campaign (migration 0150; bất biến 1, 4, 6; [quyết định](decisions/2026-12-30-campaign-stranger-pace.md)).** `campaign_recipients.resend_count` (`smallint not null default 0`, CHECK `>= 0`) và `prior_message_id`, `prior_message_sent_at` (cùng có hoặc cùng null), `prior_queued_at`: tin đầu trong lúc chờ gửi lại. `resume` của broadcast, trong cùng transaction (`requeueUnreached`), đưa về `pending` người nhận có tin `unknown` (cấp sau khi tin đó đủ 5 phút, chờ echo muộn), hoặc `failed` với `not_connected`/`temporary`/`rate_limited`; tối đa **một** lần mỗi người. Bỏ qua: tin có `zalo_msg_id`/`cli_msg_id`, mã Zalo từ chối lặp lại (119–126, 128–130, 136; không gồm 127), `replied_at`, hội thoại đã có tin sau tin lỗi, khách đã đặt lịch qua link của tin đó. Tin cũ giữ nguyên; tin gửi lại có `external_message_id = uuidv5("<campaign>/<customer>/resend/<n>")`. Bộ cấp lấy `resend_count` giảm dần trước, rồi mới tới người chưa gửi; mọi quy tắc (opt-out, khung giờ, hạn mức) kiểm lại. Ngay trước khi gửi, tin đầu đã được Zalo xác nhận muộn hoặc hội thoại đã có tin mới thì không gửi nữa. Lần gửi lại không đi được (hủy, bị bỏ qua) thì trả người nhận về tin đầu và kết quả của nó. Tin đầu `unknown` vẫn tính vào trần 7 ngày (`prior_queued_at`). Đổi tệp khách của campaign thì người đã gửi ở tệp cũ không được gửi lại (`closeResends`).
112. **Người nhận đã vô hiệu hóa Zalo (migration 0151; bất biến 6; [quyết định](decisions/2027-01-01-zalo-deactivated-recipient.md)).** `channel_contacts.account_status = 3` của đúng UID sẽ gửi thì campaign bỏ qua (`zalo_account_disabled`), chỉ khi liên hệ đó còn là bạn; kiểm ở vòng nạp của campaign gửi một lần và ngay trước khi gửi của mọi campaign. Mã gửi 126 là từ chối chắc chắn (`invalid_recipient`) và không tính vào tỉ lệ tự tạm dừng.
113. **Cuộc gọi trong app theo cơ sở (S36-01, migration 0152; Q-108, Q-110, Q-112; bất biến 1, 2, 3).** Mỗi dòng `calls` thuộc đúng **một** cơ sở (khách chọn khi bấm gọi), không suy từ hồ sơ khách. Ai thấy và nghe cuộc nào do `call.answer` quyết định (`branch`/`all`; Chủ sở hữu `all`, Quản lý `branch`), lọc theo `calls.branch_id` bằng `callScopeWhere`. Một **hồ sơ** khách (`customer_id`) có tối đa **một** cuộc đang mở (`waiting`, `ringing`, `active`), do unique một phần giữ; sau khi gộp hồ sơ, một người có thể còn cuộc mở ở cả hai hồ sơ, nên S36-02 phải kiểm cuộc mở theo `customerLineage`. Nhận cuộc là `UPDATE … WHERE status = 'ringing'`: người thứ hai cập nhật 0 dòng. Gộp hồ sơ khách không chuyển cuộc gọi (`CUSTOMER_LINKS`: `lineage`). Không ghi âm (Q-109), không lưu SĐT.
114. **Trực nhận cuộc gọi và hẹn gọi lại (S36-05, migration 0153; bất biến 1, 2).** Trạng thái trực là của **từng người** (`call_duty`, một dòng mỗi nhân viên), áp dụng cho mọi cơ sở mà `call.answer` của người đó phủ tới; bảng này không cấp quyền, ai được đổ chuông vẫn do `call.answer` quyết định. Đang trực khi `on_until > now()`; trực tự hết sau 12 giờ kể từ lần bật gần nhất (`CALL_DUTY_HOURS`; giá trị mặc định, chủ dự án chưa xác nhận). Cuộc hẹn gọi lại còn chờ = `status = 'callback' AND ended_at IS NULL`; xử lý xong thì đặt `ended_at`.

Mã audit mới S3 (chỉ id và mã, không nội dung; S3-02/S3-05 thêm vào `apps/api/src/modules/audit/audit-entry.ts`, hiện chưa có): `customer.assignee_added`, `customer.assignee_removed` (đối tượng `customer`; trường `user_id`, `kind`, `mode` = `auto` \| `manual`, `conversation_id`; S3-06a), `quick_reply.changed` (đối tượng `quick_reply`; trường `action`, `branch_id`; S3-08b), `push.subscription_changed` (id, action; không endpoint), `notification_settings.changed` (user_id, khóa đã đổi), `internal_note.deleted` (đối tượng `internal_note`; trường `conversation_id`; S3-07a), `message.recalled_viewed` (đối tượng `message`; trường `conversation_id`; S3-09b). Đổi `inbox.slaMinutes`, `push.privacyMode`, `clinical.consentTextVersion` dùng mã đã có `tenant.settings_changed`.

Mã audit khách/da/sức khỏe (S3-01b; kiểm `audit-entry.ts` 08/11/2026): **đã có** `customer.clinical_viewed` (`sections`), `customer.phone_viewed`, `customer.exported`; **S3-10c thêm** `customer_tag_def.changed` (action), `customer_field_def.changed` (action, key, type), `customer.tag_added` / `customer.tag_removed` (tagId), chỉ id và mã, không tên nhãn, nhãn trường, lựa chọn hay giá trị; **S3-10d thêm** `customer.created` (source `manual`, primaryBranchId, withPhone) và `customer.updated` (fields: mã cột đổi theo thứ tự cố định, customFieldKeys: khóa đổi, tier/stage trước/sau khi đổi), không tên, địa chỉ, ngày sinh, SĐT hay giá trị trường; **S3-11b thêm** `customer.identity_changed` (action = added | changed | removed, kind = phone, identityId, previousIdentityId chỉ khi changed), chỉ id và mã, không SĐT; **S3-11/S3-12 thêm** `customer.clinical_changed` (customer_id, mục, action; ảnh: id), `customer.consent_changed` (customer_id, kind, status, method, text_version); **S13-04a thêm** `customer.consent_granted|withdrawn` (actor `customer`; chỉ id và mã); **S3-11e thêm** `customer.merged` (objectId = hồ sơ giữ lại; `after`: `mergedCustomerId`, `mergeId` = id dòng `customer_merges`), chỉ id, không tên, SĐT hay Zalo ID; cùng transaction có sự kiện outbox `customer.merged` (`keptCustomerId`, `mergedCustomerId`). Đọc hồ sơ da, ghi chú chuyên môn hay cấp URL ảnh ghi `customer.clinical_viewed` (mục + id) cùng transaction; lỗi ghi audit thì không trả dữ liệu.

## 8. Kênh Zalo (S2-03, S2-07, S2-18)

Brief §3, §4, §6; ADR 0001; US-CH-01…07, US-ADM-07. Mọi bảng tenant: ENABLE + FORCE RLS + policy `tenant_isolation` + GRANT cùng migration; `UNIQUE (tenant_id, id)`; FK tổng hợp. Quyền theo role ở mục 2.1.

### `channel_accounts` (S2-03)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)`; `UNIQUE (tenant_id, id, branch_id)` (đích FK của `conversations`, quyết định 10) |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches`; bất biến (trigger). S15 (quyết định 82): cơ sở tạo; phạm vi theo `channel_account_branches` (mục 19) |
| `kind` | text not null | `CHECK kind IN ('zalo_personal', 'zalo_oa')` (`CHANNEL_KINDS`); `zalo_oa` nhận ở schema, chưa có adapter; bất biến |
| `lifecycle` | text not null default `active` | `active` \| `removed`; `removed` là cuối (trigger chặn quay lại); `CHECK (lifecycle = 'removed') = (removed_at IS NOT NULL)` |
| `desired_state` | text not null default `running` | `running` \| `stopped`; `CHECK lifecycle = 'active' OR desired_state = 'stopped'` |
| `session_state` | text not null default `qr_required` | 6 trạng thái ADR 0001 (`SESSION_STATES`), CHECK |
| `status_reason` | text | mã máy `^[a-z0-9_]{1,64}$` (`listener_closed`, `probe_timeout`, `restart_budget_exhausted`, `account_mismatch`, `unknown`…); giao diện đổi sang nhãn |
| `close_code` | integer | mã đóng WebSocket (1006, 3000, 3003) |
| `status_changed_at` | timestamptz not null default `now()` | mốc `at` của sự kiện **đổi** trạng thái hoặc lý do (`status_reason`) ("từ" trên bảng sức khỏe, khóa cảnh báo); cùng trạng thái và lý do (dò sống mỗi phút) không dời (S2-21e, migration 0041; dòng cũ dựng lại từ lịch sử bằng `channel_status_order_backfill()`, hàm bảo trì chỉ chủ sở hữu) |
| `last_status_at` | timestamptz | mốc `at` của sự kiện trạng thái gần nhất đã áp (kể cả cùng trạng thái); chặn sự kiện cũ tới muộn: lõi bỏ sự kiện có `at <= COALESCE(last_status_at, status_changed_at)`. NULL ở dòng có trước 0041. Chỉ `spa_app` đọc/ghi (S2-21e) |
| `last_event_at` | timestamptz | lần nhận sự kiện bất kỳ của tài khoản (theo `received_at`), chỉ tiến |
| `last_probe_at` | timestamptz | lần dò sống có phản hồi gần nhất; `connected` + quá 3 phút → "Chưa xác nhận kết nối" (US-CH-06) |
| `last_connected_at` | timestamptz | lần **chuyển vào** `connected` gần nhất ("kết nối từ"); dò sống cùng trạng thái không dời |
| `display_name` | text | tên Zalo của tài khoản spa (≤ 200 ký tự); gateway ghi |
| `self_uid` | text | uid Zalo của tài khoản spa; gateway ghi ở lần đăng nhập đầu, sau đó chỉ đổi được về NULL (gỡ); quét lại bằng uid khác → `account_mismatch`, không ghi (US-CH-04). `UNIQUE (tenant_id, kind, self_uid) WHERE lifecycle = 'active' AND self_uid IS NOT NULL`: một Zalo không chạy ở hai cơ sở của cùng tenant. Không ép xuyên tenant (unique toàn cục làm lộ tồn tại qua 23505); hai phiên của cùng Zalo sẽ đá nhau và hiện `taken_over` |
| `session_enc` | bytea | cookie + imei + user agent, envelope AES-256-GCM (`platform/crypto`, DEK của tenant, AAD gắn `tenant_id` + `id`); chỉ `spa_gateway` đọc/ghi; `CHECK (session_enc IS NULL) = (session_key_version IS NULL)`; `CHECK lifecycle = 'active' OR session_enc IS NULL`; trigger gỡ xóa phiên và phiên bản khóa |
| `session_key_version` | integer | phiên bản DEK đã dùng (`crypto-key-lifecycle.md`) |
| `send_limits` | jsonb not null default `{}` | ghi đè hạn mức gửi theo tài khoản (`perHour`, `perDay`, `minGapMs`); `{}` = mặc định cấu hình (A16: không trần giờ/ngày, ≥ 2 s + ngẫu nhiên < 1 s, tra 30/giờ; bộ giới hạn chưa đọc cột này); `CHECK jsonb_typeof = 'object'`, kiểm khóa bằng zod; S2 không có API sửa |
| `removed_at` | timestamptz | giữ giá trị đầu (`keep_once_set`) |
| `created_by` | uuid | FK `(tenant_id, created_by)` → `users` (Chủ sở hữu kết nối) |
| `created_at`, `updated_at` | timestamptz | |

Index: `(tenant_id, branch_id) WHERE lifecycle = 'active'` (đếm giới hạn mỗi cơ sở: cấu hình `CHANNEL_ACCOUNTS_PER_BRANCH`, mặc định 1, kiểm ở service dưới khóa theo cơ sở, không cứng hóa trong schema), `(tenant_id, created_by)`. Không xóa dòng: gỡ = `removed` (hội thoại, tin cũ còn tham chiếu). S15: giới hạn vẫn đếm theo cơ sở tạo (M2). Trigger S15-02a (migration 0092, mục 19): `branch_link` (AFTER INSERT) nối cơ sở tạo vào `channel_account_branches`; `unset_default` (AFTER UPDATE OF `lifecycle`, `active` → `removed`) xóa cờ mặc định của tài khoản, giữ dòng nối. Dòng nối không tính vào `branch_quota`/`used_branches`.

### `channel_account_status_events` (S2-03, append-only)

`id`, `tenant_id`, `channel_account_id` (FK `(tenant_id, channel_account_id)` → `channel_accounts`), `from_state` (null ở dòng đầu), `to_state` (CHECK 6 trạng thái), `reason`, `close_code`, `at timestamptz not null` (mốc của sự kiện), `created_at` do server đặt (`spa_app` INSERT theo cột, không `created_at`). Không `updated_at`. Index `(tenant_id, channel_account_id, at desc)`. Chỉ ghi khi trạng thái **đổi** (worker so với dòng hiện tại trong cùng transaction, `FOR UPDATE` dòng tài khoản). "Số lần rớt 24h" (US-CH-06) = `count(*) WHERE from_state = 'connected' AND to_state <> 'connected' AND at > now() - interval '24 hours'`. Outbox `channel_account.status_changed` cùng transaction (US-CH-07).

### `platform_channel_health` (S2-18, toàn hệ thống, Q-25 (b))

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `channel_account_id` | uuid PK | id tài khoản kênh; không FK (bảng toàn hệ thống không trỏ vào bảng RLS) |
| `account_tenant_id` | uuid not null | tenant của tài khoản (join `tenants` qua quyền thư mục Q-14 (a) để hiện tên + slug); index |
| `kind`, `session_state`, `status_reason` | text | như `channel_accounts` (cùng CHECK) |
| `close_code` | integer | như `channel_accounts` (CHECK 1000–4999); mã đóng kết nối để hiện "(3000)" (wireframe chú thích 7), không phải dữ liệu cá nhân |
| `status_changed_at`, `last_event_at`, `last_probe_at` | timestamptz | `last_event_at` chép khi tiến ≥ 60 giây |
| `recent_drops` | timestamptz[] not null default `{}` | mốc các lần rời `connected` trong 24 giờ gần nhất (hàm cắt mốc cũ mỗi lần ghi; `CHECK cardinality(recent_drops) <= 512`); số lần rớt = số phần tử còn trong 24 giờ lúc đọc |
| `synced_at` | timestamptz not null | |

Không có `branch_id`, tên cơ sở, `display_name`, `self_uid`, phiên, số tin hay khách (US-ADM-07). Tài khoản `removed` → hàm xóa dòng. `spa_platform` chỉ SELECT; ghi chỉ qua `channel_health_sync` (mục 2.1, quyết định 15); trigger chặn TRUNCATE. Đối soát: hàm `channel_health_reconcile()` (migration 0039, S2-18a; quyền gọi thường, không `GRANT`, chỉ `spa_migrator` chạy, lệnh `make channel-health-reconcile`): từ chối ngữ cảnh tenant có sẵn (42501); với mỗi tenant của `tenant_domains` ∪ `platform_channel_health.account_tenant_id`, đặt `app.tenant_id`, gọi lại `channel_health_sync` cho mọi tài khoản `active`, xóa dòng không còn tài khoản `active`; trả số tài khoản đã đồng bộ, để `app.tenant_id` rỗng. Migration 0039 gọi nó một lần ở cuối (backfill).

## 9. Khách hàng tối thiểu (S2-04; S3-01 bổ sung cột/bảng, không đổi khóa)

Brief §7; Q-07; `permissions.md` §7.1. Khách thuộc tenant; S2 tạo một khách cho mỗi Zalo ID mới **trong một tài khoản kênh**; không tạo khách cho thành viên nhóm (Q-22 (b)).

### `customers`

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `display_name` | text | tên Zalo lúc tạo (CHECK 1–2000 ký tự khi khác null, có thể là SĐT: DTO che khi thiếu `customer.phone.full`); null → giao diện hiện "Khách Zalo" |
| `source` | text not null | `zalo` \| `manual` \| `booking` \| `import` \| `zalo_sync` \| `customer_app` (S7-02b thêm `import`; S15-15e thêm `zalo_sync`; S11-02c, migration 0104 thêm `customer_app` vào CHECK `customers_source` và `CUSTOMER_SOURCES`, chỉ đặt khi INSERT, không phải nguồn campaign khách mới). Quy tắc S15-22b (migration 0101, trigger `source_guard`): `source` chỉ đổi một lần, từ `zalo_sync` sang `zalo` khi khách nhắn 1-1, hoặc sang `booking` khi có lịch hẹn (nhân viên tạo hoặc link đặt lịch); không bao giờ ghi đè `zalo`/`manual`/`booking`/`import`/`customer_app`, không đổi trên hồ sơ đã gộp, không đổi ngược; giữ cột text + CHECK, không enum. S2 chỉ ghi `zalo`, S3 thêm `manual`; import theo quyết định 53 |
| `full_name` | text | S3-03. Họ tên do nhân viên nhập; CHECK 1–200 ký tự khi khác null; danh sách khách, tra cứu theo id (lookup), ứng viên gộp, lịch hẹn, đơn của cơ sở và báo cáo công nợ khách dùng `customerListName` (S35-01; hiện chưa áp dụng cho mọi danh sách nhân viên khác): `nickname`, nếu không có thì `<customer_code> - <tên>`, tên = `full_name` rồi `display_name` (không có tên thì chỉ mã); mã và `full_name` chỉ trả trong phạm vi `customer.view`; tin gửi khách và tiêu đề push không mang mã |
| `nickname` | text | S29-01, migration 0123. Tên gợi nhớ = alias Zalo của bạn bè theo tài khoản, API đồng bộ từ `channel_contacts.alias_name` (không sửa tay qua API); CHECK 1–200 ký tự khi khác null, không rỗng sau trim |
| `customer_code` | text | S29-01, migration 0123. Mã khách hàng do nhân viên nhập, nullable; CHECK 1–50 ký tự khi khác null, không rỗng sau trim; không unique trong DB |
| `birth_date` | date | S3-03 |
| `gender` | text not null default `unknown` | S3-03. `male` \| `female` \| `other` \| `unknown` (CHECK) |
| `address` | text | S3-03. CHECK ≤ 500 ký tự |
| `tier` | text not null default `new` | S3-03. `new` \| `loyal` \| `vip` (CHECK; brief §7) |
| `stage` | text not null default `consulting` | S3-03. `consulting` \| `booked` \| `in_treatment` \| `dormant` (CHECK) |
| `custom_fields` | jsonb not null default `{}` | S3-03. CHECK `jsonb_typeof(custom_fields) = 'object'` và `octet_length(custom_fields::text) <= 16384`; khóa theo `customer_field_defs.key`, kiểm ở server (quyết định 28) |
| `merged_into_id` | uuid | S3-03. FK tổng hợp tự tham chiếu `(tenant_id, merged_into_id)` → `customers (tenant_id, id)`; CHECK `merged_into_id <> id` |
| `merged_at` | timestamptz | S3-03. CHECK `(merged_into_id IS NULL) = (merged_at IS NULL)` |
| `version` | integer not null default 1 | S3-03. Khóa lạc quan (CHECK `>= 1`); mọi sửa hồ sơ `WHERE version = :v`, 0 dòng → 409 |
| `name_fold` | text GENERATED ALWAYS STORED | Migration 0044. `customer_name_fold(coalesce(full_name, display_name))`; không cấp UPDATE, tính lại khi tên đổi |
| `nickname_fold` | text GENERATED ALWAYS STORED | Migration 0125–0129. `customer_name_fold` của `nickname` sau khi cắt mọi dãy từ 7 chữ số kể cả ngắt quãng, nối thêm mã khách đầu tiên (2–3 chữ hoa + tối đa 4 chữ số, kiểu KH3682); không bao giờ tìm được quá 4 chữ số của một số (không tìm ra SĐT bị che qua tên gợi nhớ), gộp khoảng trắng; index `customers_nickname_idx (tenant_id, nickname_fold text_pattern_ops) WHERE merged_into_id IS NULL` |
| `provisional` | boolean not null default false | S15-14a, migration 0098; quyết định 87 (M15): hồ sơ ingest tạo khi chưa có `globalId`; `spa_app` INSERT (mức bảng) và UPDATE cột |
| `created_at`, `updated_at` | timestamptz | |

Cột `primary_branch_id` (FK `(tenant_id, primary_branch_id)` → `branches`; S2 = cơ sở của tài khoản nhận tin đầu tiên; S15-06 bỏ NOT NULL ở migration 0095 và thôi đọc/ghi) **đã xóa ở S15-07, migration 0100** cùng FK `customers_primary_branch_fk`, `customers_primary_branch_idx`, `customers_branch_recent_idx` và quyền UPDATE trên cột (M19: khách thuộc tenant, không thuộc cơ sở).

Migration 0044 thêm: `customers_recent_idx (tenant_id, created_at desc, id desc) WHERE merged_into_id IS NULL` (toàn tenant, cursor); `customers_name_idx (tenant_id, name_fold text_pattern_ops) WHERE merged_into_id IS NULL` (tiền tố); `customers_tier_idx (tenant_id, tier)`, `customers_stage_idx (tenant_id, stage)`, cùng `WHERE merged_into_id IS NULL` (lọc); `customers_merged_into_idx (tenant_id, merged_into_id) WHERE merged_into_id IS NOT NULL` (FK, đọc hợp chuỗi gộp). Hàm `customer_name_fold` dùng SQL thuần không extension: NFD, bỏ dấu kết hợp, `lower`, `đ`→`d`. Tìm tiền tố dưới RLS dùng điều kiện leakproof trên cột lưu sẵn, ví dụ `name_fold ~>=~ 'nguyen' AND name_fold ~<~ 'nguyeo'`; gọi hàm hoặc `LIKE` trong điều kiện không tạo được điều kiện index dưới RLS. Tìm theo từ ở mọi vị trí (tên gọi tiếng Việt nằm cuối) dùng bộ lọc trong tenant trên `name_fold`, ví dụ `LIKE '% hong%' OR LIKE 'hong%'` ở S3-10, không dùng index. Không tạo GIN theo từ vì toán tử mảng `@>` không leakproof, nên dưới RLS planner không dùng làm điều kiện index. Khi nâng major Postgres, cần tính lại `name_fold` rồi `REINDEX` vì bảng Unicode/collation có thể đổi. Thêm hai cột STORED viết lại bảng `customers`, `customer_identities` cỡ pilot dưới khóa ACCESS EXCLUSIVE; không có backfill dữ liệu bằng UPDATE trong migration. Tìm theo SĐT: đủ số qua `value_bidx`, đuôi số qua `customer_identities.value` (mục dưới).

**Gộp (S3-11, quyết định 29):** hồ sơ có `merged_into_id` khác null ẩn khỏi danh sách, tìm kiếm; mở id cũ trả chuyển hướng tới hồ sơ giữ lại (nếu trong phạm vi, không thì 404). Trigger `merge_guard` (`customers_merge_guard()`): `merged_into_id` chỉ đặt từ null, hoặc đổi từ B sang A khi `B.merged_into_id = A` (làm phẳng chuỗi trong cùng transaction); không gộp vào khách đã gộp; không bỏ gộp. Hai lần đọc đích trong guard dùng `FOR SHARE` để hai giao dịch gộp chéo không cùng vượt qua; bên bị deadlock phải rollback. Một transaction, khóa hai dòng `customers` theo thứ tự id (`FOR UPDATE`; người thứ hai thấy đã gộp → 409): đặt `merged_into_id`, `merged_at`, tăng `version` của khách bị gộp; UPDATE `customer_identities.customer_id`, `conversations.customer_id`, `customer_accounts.customer_id` (S11-02a, migration 0102: tài khoản app khách đi theo hồ sơ giữ lại; hồ sơ tạm có tài khoản không được gộp tự động); INSERT `customer_assignees`, `customer_tags` cho khách giữ lại `ON CONFLICT DO NOTHING` rồi DELETE dòng cũ; làm phẳng khách đã gộp vào khách bị gộp; INSERT `customer_merges`; audit `customer.merged`. Trigger `merge_guard`, `customer_follows_merge` buộc thứ tự này. DB không chặn tạo hội thoại cho khách đã gộp để worker tin vào không dead letter (bất biến 4); S3-11 đi theo `merged_into_id`. Bảng append-only hoặc chỉ ghi thêm (`customer_notes`, `customer_assignee_events`, `consents`, ba bảng da/sức khỏe) **giữ `customer_id` gốc**: hồ sơ giữ lại đọc `customer_id IN (kept, các khách có merged_into_id = kept)`; đồng ý hiệu lực xét bản ghi mới nhất trên cả tập đó; hồ sơ da của khách bị gộp hiện chỉ đọc cạnh hồ sơ da của khách giữ lại. Không hoàn tác gộp ở S3.

S11-02b (0103): `customer_verification_codes` **giữ `customer_id` gốc khi gộp**, vì đây là binding bất biến của proof; đăng ký `lineage` trong `CUSTOMER_LINKS`, không nằm trong `HANDLED`. Hồ sơ tạm có mã tại quầy không được gộp tự động; ticket kế thừa hồ sơ gốc qua mã.

### `customer_identities`

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | |
| `customer_id` | uuid not null | FK `(tenant_id, customer_id)` → `customers`; index |
| `kind` | text not null | `zalo_uid` \| `phone` (CHECK) |
| `channel_account_id` | uuid | FK `(tenant_id, channel_account_id)` → `channel_accounts`; `CHECK (kind = 'zalo_uid') = (channel_account_id IS NOT NULL)` |
| `value` | text not null | `zalo_uid`: uid dạng chuỗi (CHECK 1–128 ký tự); `phone`: E.164 (`CHECK value ~ '^\+[1-9][0-9]{6,14}$'` khi `kind = 'phone'`) |
| `value_bidx` | bytea | `CHECK (kind = 'phone') = (value_bidx IS NOT NULL)`, CHECK `octet_length(value_bidx) = 32` |
| `display_name` | text | tên Zalo theo tài khoản này (CHECK 1–2000 ký tự khi khác null; khách đổi tên thì cập nhật ở S3) |
| `created_at`, `updated_at` | timestamptz | |

Unique index `customer_identities_zalo_uid_key (tenant_id, channel_account_id, value) WHERE kind = 'zalo_uid'` (Q-07: cùng uid ở hai tài khoản → hai khách); `customer_identities_phone_key (tenant_id, value_bidx) WHERE kind = 'phone'`; index `customer_identities_customer_idx (tenant_id, customer_id)`. S2 chỉ ghi `zalo_uid` (quyết định 12). Không log `value`. S3-03: ghi `phone` khi nhân viên thêm SĐT (`customer.edit`; trùng → 409 `PHONE_EXISTS` + gợi ý gộp); `value` giữ plain E.164 (quyết định 12); index `customer_identities_phone_tail_idx (tenant_id, phone_tail) WHERE phone_tail IS NOT NULL` cho tìm đuôi bằng `phone_tail = '1234'` dưới RLS. `phone_tail` là cột text GENERATED ALWAYS STORED: `CASE WHEN kind = 'phone' THEN right(value, 4) END`, không cấp UPDATE; `kind` là text nên biểu thức không cần ép enum không immutable. Khách đổi tên Zalo thì UPDATE `display_name`. Gỡ/đổi SĐT (US-CUS-04, migration 0044) = DELETE dòng `phone` + INSERT dòng mới; trigger `delete_guard` chặn xóa `zalo_uid`, không cấp UPDATE `value`/`value_bidx`.

Q-07 đã kiểm: S15-14 khớp hai tài khoản qua `customer_global_ids` (mục 19), không qua `value` của `zalo_uid`.

### Tra hồ sơ và xung đột định danh (S15-09a, migration 0096)

`zalo_profile_lookups` giữ trạng thái tra theo PK `(tenant_id, channel_account_id, uid)`: FK tài khoản cùng tenant, `uid` text 1–128 ký tự, `status` `pending|done|missing|failed` mặc định `pending`, `attempts` integer 0–1000 mặc định 0, `next_attempt_at` mặc định now(), `last_error` chỉ mã `^[a-z_]{1,40}$` hoặc NULL, `created_at`/`updated_at` mặc định now(). Index `zalo_profile_lookups_due_idx (tenant_id, next_attempt_at) WHERE status = 'pending'`.

`customer_identity_conflicts` chỉ giữ cặp tham chiếu, không SĐT, uid hay globalId: `id` UUID v7 PK, `tenant_id`, `kind` `global_id|phone|uid`, hai FK khách cùng tenant `customer_id`/`other_customer_id` (CHECK khác nhau), `channel_account_id` nullable (FK cùng tenant), `status` `open|resolved` mặc định `open`, `created_at`/`updated_at` mặc định now(), `resolved_at` nullable và `resolved_by` nullable (FK cùng tenant tới `users`). CHECK `(status = 'resolved') = (resolved_at IS NOT NULL)`; UNIQUE `(tenant_id, id)`; unique index `customer_identity_conflicts_open_key (tenant_id, kind, customer_id, other_customer_id) WHERE status = 'open'`; index `customer_identity_conflicts_other_customer_idx (tenant_id, other_customer_id)`.

Cả hai ENABLE + FORCE RLS, policy `tenant_isolation`; quyền cột tại §2.1. Chi tiết luồng ADR 0003 M14/M16 tại mục 19.

### `customer_assignees`

`tenant_id`, `customer_id` (FK → `customers`), `user_id` (FK `(tenant_id, user_id)` → `users`), `kind` (`sale` \| `technician` \| `doctor`, CHECK), `assigned_by` (uuid null, FK → `users`; null = tự gán của hệ thống ở S3), `created_at`, `updated_at`. PK `(tenant_id, customer_id, user_id)`; index `customer_assignees_user_idx (tenant_id, user_id, customer_id)` (phạm vi `assigned`: "khách của tôi"). Nhiều người phụ trách mỗi khách (`permissions.md` §7.1 mục 1). Phạm vi `assigned` = có dòng cho user, không phân biệt `kind`; "chưa phân công" = khách chưa có dòng `kind = 'sale'` (quyết định chủ dự án ngày 02/11/2026 (a), quyết định 11), nên chỉ có `technician`/`doctor` vẫn thuộc hàng chờ Sale. **S2 chỉ SELECT**; INSERT/DELETE cấp ở migration 0042 (S3-02a); S3 cấp INSERT/DELETE cho tự gán khi sale nhắn trả lời đầu tiên (gán có điều kiện, chỉ một người thắng: khóa dòng `customers` rồi `INSERT … WHERE NOT EXISTS` người phụ trách `sale`) và cho Quản lý đổi người phụ trách (`chat.assign`), kèm audit. Không có nút "Nhận" (chủ dự án, 02/11).

Quy tắc ghi S3 (S3-01 bổ sung; S3-02a cấp quyền ở migration 0042, quyết định 21, 22):

- **Tự gán** (Sale nhắn trả lời đầu tiên, luôn `kind = 'sale'`): trong **cùng transaction** với dòng tin `queued`, `SELECT … FROM customers WHERE tenant_id = … AND id = … FOR NO KEY UPDATE` (không `FOR UPDATE`: không chặn `FOR KEY SHARE` của FK từ ingest), trước khóa `conversations`, rồi `INSERT INTO customer_assignees (…, assigned_by) SELECT …, NULL WHERE NOT EXISTS (SELECT 1 FROM customer_assignees WHERE tenant_id = … AND customer_id = … AND kind = 'sale') ON CONFLICT (tenant_id, customer_id, user_id) DO NOTHING` (người gửi đã là người phụ trách loại khác thì không đổi, không lỗi); 1 dòng = thắng (ghi `customer_assignee_events` `source = 'self_first_reply'`, `actor_user_id` = người gửi, + audit `customer.assignee_added` cùng transaction), 0 dòng = đã có Sale, không lỗi. `assigned_by` null = tự gán.
- **Quản lý chuyển/gỡ** (`chat.assign`): cũng khóa dòng `customers` trước; chuyển = DELETE dòng cũ + INSERT dòng mới; không UPDATE. Mỗi dòng thêm/gỡ ghi một sự kiện `source = 'manager'`.
- **Không** có unique một-`sale`-mỗi-khách: Quản lý gán được nhiều Sale cho một khách (quyết định 21).

### `customer_assignee_events` (S3-02a, migration 0042, append-only)

`id`, `tenant_id`, `customer_id` (FK `(tenant_id, customer_id)` → `customers`), `user_id` (FK `(tenant_id, user_id)` → `users`), `kind` (`sale` \| `technician` \| `doctor`, CHECK), `action` (`assigned` \| `unassigned`, CHECK), `source` (`self_first_reply` \| `manager` \| `system`, CHECK), `actor_user_id` (FK `(tenant_id, actor_user_id)` → `users`; null = hệ thống; CHECK `source <> 'manager' OR actor_user_id IS NOT NULL`), `conversation_id` (null được; FK `(tenant_id, conversation_id)` → `conversations`; hội thoại gây ra tự gán), `created_at` (server đặt; `spa_app` INSERT theo cột, không `created_at`). Không `updated_at`. `UNIQUE (tenant_id, id)`; index `(tenant_id, customer_id, created_at desc)` (lịch sử trên hồ sơ khách), `(tenant_id, user_id)` (FK). ENABLE + FORCE RLS + `tenant_isolation` cùng migration; trigger `append_only` (hàm dùng chung `refuse_update_delete()`, migration 0042; UPDATE/DELETE luôn từ chối) + `refuse_truncate()`. Không chứa tên, SĐT hay nội dung.

Các bảng S3-03 dưới đây: `id uuid` (UUID v7) trừ bảng PK tổng hợp, `tenant_id uuid not null`, `UNIQUE (tenant_id, id)`, mọi FK là FK tổng hợp `(tenant_id, …)`, ENABLE + FORCE RLS + policy `tenant_isolation` + GRANT cùng migration, `refuse_truncate()`; quyền ở mục 2.1 (`spa_gateway`, `spa_platform`, `spa_relay` không quyền).

### `customer_notes` (S3-03b, migration 0045)

Ghi chú khách thường (sở thích, lưu ý chăm sóc), **không** phải dữ liệu da/sức khỏe: nội dung da/sức khỏe cấm nhập ở đây, giao diện nhắc dùng mục "Chăm sóc chuyên môn" (mục 13). `id`, `tenant_id`, `customer_id` (FK `(tenant_id, customer_id)` → `customers`), `author_user_id` (FK `(tenant_id, author_user_id)` → `users`), `body` text not null (CHECK 1–4000 ký tự; trigger chặn UPDATE `body`, kể cả chủ bảng), `deleted_at` (xóa mềm, `keep_once_set`; DTO ẩn `body`), `created_at` (server đặt), `updated_at`. Không sửa nội dung. Index `(tenant_id, customer_id, created_at desc, id desc)`, `(tenant_id, author_user_id)`. Quyền như `internal_notes`. Nội dung không vào log, audit, outbox.

### `customer_tag_defs` (S3-03b, migration 0045)

`id`, `tenant_id`, `name` text not null (CHECK 1–40 ký tự), `color` text not null (CHECK thuộc danh sách cố định `rose`, `amber`, `emerald`, `sky`, `violet`, `slate`, `orange`, `teal`), `archived_at` timestamptz, `created_at`, `updated_at`. Unique index `customer_tag_defs_name_key (tenant_id, lower(name))`. Tối đa 100 mỗi tenant (kiểm ở service dưới khóa `tenants` `FOR UPDATE`). Lưu trữ thay vì xóa: nhãn lưu trữ không gắn mới, vẫn hiện trên khách đã gắn. Sửa danh mục: `tenant.settings`.

### `customer_tags` (S3-03b, migration 0045)

`tenant_id`, `customer_id` (FK `(tenant_id, customer_id)` → `customers`), `tag_id` (FK `(tenant_id, tag_id)` → `customer_tag_defs`), `created_by` (FK `(tenant_id, created_by)` → `users`), `created_at`. PK `(tenant_id, customer_id, tag_id)`; index `(tenant_id, tag_id, customer_id)` (lọc theo nhãn), `(tenant_id, created_by)`. Gắn/gỡ cần `customer.edit` trong phạm vi.

### `customer_field_defs` (S3-03b, migration 0045)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `key` | text not null | CHECK `key ~ '^[a-z][a-z0-9_]{1,39}$'`; bất biến (không có quyền UPDATE); `UNIQUE (tenant_id, key)` |
| `label` | text not null | CHECK 1–60 ký tự |
| `type` | text not null | `text` \| `number` \| `date` \| `select` \| `boolean` (CHECK); bất biến |
| `options` | jsonb | mảng lựa chọn; CHECK `(type = 'select') = (options IS NOT NULL)` và `jsonb_typeof(options) = 'array'` khi khác null |
| `sort_order` | integer not null default 0 | |
| `archived_at` | timestamptz | trường lưu trữ ẩn khỏi form, giá trị trong `custom_fields` vẫn giữ |
| `version` | integer not null default 1 | khóa lạc quan |
| `created_at`, `updated_at` | timestamptz | |

Ràng buộc `customer_field_defs_key`, `customer_field_defs_key_format`, `customer_field_defs_label_length`, `customer_field_defs_type`, `customer_field_defs_options_match_type`, `customer_field_defs_options_array`, `customer_field_defs_version_positive`. Trigger `definition_final` (`refuse_column_change('key','type')`) chặn đổi cả với chủ bảng.

Tối đa 30 mỗi tenant (service). Giá trị nằm ở `customers.custom_fields[key]`, server kiểm theo `type`/`options`; khóa không có định nghĩa bị từ chối. Không lưu dữ liệu da/sức khỏe ở đây (giao diện cấm). Sửa: `tenant.settings`.

### `customer_merges` (S3-03a, migration 0044, append-only)

`id`, `tenant_id`, `kept_customer_id`, `merged_customer_id` (cả hai FK `(tenant_id, …)` → `customers`; CHECK `customer_merges_distinct` khác nhau), `actor_kind` text not null default `'user'` (S15-14a, migration 0098; CHECK `customer_merges_actor_kind` `IN ('user','system')`; `system` = gộp theo `globalId`), `actor_user_id` uuid (NOT NULL tới migration 0098; CHECK `customer_merges_actor_kind_pair`: `(actor_kind = 'system') = (actor_user_id IS NULL)`; FK `(tenant_id, actor_user_id)` → `users`), `moved` jsonb not null (chỉ số đếm: `identities`, `global_ids` (từ S15-14a), `conversations`, `assignees`, `tags`, `merged_children`; CHECK `customer_merges_moved_object`: `jsonb_typeof = 'object'`), `created_at` (server đặt). `customer_merges_tenant_id_id_key` UNIQUE `(tenant_id, id)`; `customer_merges_merged_once` UNIQUE `(tenant_id, merged_customer_id)` (một khách chỉ bị gộp một lần). FK `customer_merges_kept_fk`, `customer_merges_merged_fk`, `customer_merges_actor_fk`; PK `customer_merges_pkey`. Index `customer_merges_kept_recent_idx (tenant_id, kept_customer_id, created_at desc)`. Trigger `append_only` + `refuse_truncate()`. Không chứa tên, SĐT hay nội dung; timeline hồ sơ đọc bảng này.

### `customer_phone_claims` (S3-11a, migration 0050, append-only, quyết định 33)

`tenant_id`, `customer_id` (FK `customer_phone_claims_customer_fk` `(tenant_id, customer_id)` → `customers`), `value_bidx` bytea not null (blind index HMAC của SĐT E.164, cùng khóa với `customer_identities.value_bidx`; CHECK `customer_phone_claims_bidx_length`: `octet_length = 32`), `created_by` uuid not null (FK `customer_phone_claims_created_by_fk` `(tenant_id, created_by)` → `users`), `created_at` (server đặt). PK `customer_phone_claims_pkey (tenant_id, customer_id, value_bidx)` (ghi lại cùng cặp: `ON CONFLICT DO NOTHING`). Index `customer_phone_claims_bidx_idx (tenant_id, value_bidx)`. Trigger `append_only` + `no_truncate`. Ý nghĩa: hồ sơ `customer_id` đã được nhân viên nhập SĐT có blind index `value_bidx` đang thuộc hồ sơ khác; cặp trùng = (`customer_id`, chủ hiện tại của `value_bidx` trong `customer_identities`) tính lúc đọc; không lưu SĐT. Gộp: INSERT cho khách giữ lại, dòng cũ giữ nguyên.

### `customer_imports` (S7-02b)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `id` | uuid | | Mã lần nhập, PK UUID v7; `UNIQUE (tenant_id, id)` |
| `tenant_id` | uuid not null | | Lần nhập cấp tenant, không có `branch_id` |
| `created_by` | uuid not null | | FK `(tenant_id, created_by)` → `users (tenant_id, id)` |
| `confirmed_by` | uuid | = | FK `(tenant_id, confirmed_by)` → `users (tenant_id, id)`; chỉ người tạo xác nhận; actor audit là người xác nhận |
| `confirmed_at` | timestamptz | = | CHECK `(confirmed_by IS NULL) = (confirmed_at IS NULL)` |
| `status` | text not null default `previewed` | = | CHECK `IN ('previewed','running','completed','failed','expired')` |
| `file_key` | text not null | | CHECK `starts_with(file_key, 'tenants/' \|\| tenant_id \|\| '/imports/')` |
| `branch_ids` | uuid[] not null | | Cơ sở của các dòng hợp lệ lúc xem trước; CHECK `cardinality(branch_ids) <= 200` và không phần tử null |
| `file_bytes` | integer not null | | CHECK `BETWEEN 1 AND 5242880` (5 MiB) |
| `row_count` | integer not null | | CHECK `BETWEEN 0 AND 5000` |
| `preview_valid`, `preview_duplicate`, `preview_invalid` | integer not null | | Số đếm xem trước; mỗi giá trị CHECK `>= 0` |
| `processed_rows`, `created_count`, `duplicate_count`, `invalid_count` | integer not null default 0 | = | Mỗi giá trị CHECK `>= 0`; tiến độ và số đếm cập nhật cùng transaction của lô (quyết định 53) |
| `errors` | jsonb not null default `'[]'` | = | CHECK `jsonb_typeof(errors) = 'array'` và `octet_length(errors::text) <= 262144`; mảng `{row, code}`, chỉ số dòng + mã, không giá trị nhập |
| `failure_code` | text | = | CHECK mã `~ '^[a-z][a-z0-9_]{0,63}$'` |
| `file_expires_at` | timestamptz not null | | Sau `created_at` và không quá 168 giờ sau khi tạo, 720 giờ khi có `segment_id` (CHECK `customer_imports_file_expiry`) |
| `file_deleted_at` | timestamptz | = | Null tới khi purge xóa file |
| `completed_at` | timestamptz | = | CHECK `(status IN ('completed','failed')) = (completed_at IS NOT NULL)` |
| `version` | integer not null default 1 | = | Khóa lạc quan, CHECK `>= 1` |
| `created_at`, `updated_at` | timestamptz not null | = (`updated_at`) | Server đặt, UTC |

Unique index **`customer_imports_one_running (tenant_id) WHERE status = 'running'`**; index `(tenant_id, created_at)`, `(tenant_id, created_by, created_at)`.

CHECK có tên (mọi tên bắt đầu bằng `customer_imports_`): `customer_imports_branch_ids` (`cardinality(branch_ids) <= 200 AND array_position(branch_ids, NULL) IS NULL`); `customer_imports_confirmed_by_creator` (`confirmed_by IS NULL OR confirmed_by = created_by`); `customer_imports_confirmed_state` (`(status IN ('running','completed','failed')) = (confirmed_by IS NOT NULL)`); `customer_imports_failure_code_state` (`(status = 'failed') = (failure_code IS NOT NULL)`); `customer_imports_file_deleted_state` (`file_deleted_at IS NULL OR status IN ('completed','failed','expired')`); `customer_imports_expired_deleted` (`status <> 'expired' OR file_deleted_at IS NOT NULL`); `customer_imports_file_expiry` (`file_expires_at > created_at AND file_expires_at <= created_at + interval '168 hours'`). Giữ CHECK `completed_at` như trên.

`segment_id`, `lookup_account_id`, `lookup_status` (migration 0145): quyết định 106; `spa_app` được UPDATE ba cột này và `file_expires_at`.

### `customer_import_rows` (migration 0143, [thiết kế](customer-import-match-spec.md))

`customer_imports` thêm `kind` text not null default `'create'` (CHECK `IN ('create','match')`, không UPDATE). Với `match`, `preview_valid` là số dòng ghép được và `preview_invalid` là số dòng chưa ghép lúc xem trước; các cột đếm khi chạy giữ 0, số thật đếm từ bảng này.

Mỗi dòng file của một lần ghép là một dòng: `tenant_id`, `import_id` (FK → `customer_imports`), `row_number` (2–1048576), PK `(tenant_id, import_id, row_number)`; `outcome` (`matched`/`unmatched`); `matched_by` (`phone_name`, `code_name`, `unique_name`) và `customer_id` chỉ khi đã ghép; `reason` chỉ khi chưa ghép; `hint_customer_id` là khách gợi ý; `filled_fields`, `kept_fields` là mảng **tên trường**; `warning` (`phone_invalid`, `field_invalid`, `phone_taken`); `applied_at` ghi cùng transaction với hồ sơ; `created_at`, `updated_at`. `customer_id`, `hint_customer_id` có FK `(tenant_id, …)` → `customers`. Không lưu tên, SĐT, mã, địa chỉ: đọc lại từ file, file xóa sau 7 ngày. Index `(tenant_id, import_id, outcome, row_number)` và index một phần theo hai cột khách.

### `customer_exports` (S7-02b)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `id`, `tenant_id` | uuid | | `id` PK UUID v7, `tenant_id NOT NULL`; `UNIQUE (tenant_id, id)` |
| `created_by` | uuid not null | | FK `(tenant_id, created_by)` → `users (tenant_id, id)` |
| `status` | text not null default `pending` | = | CHECK `IN ('pending','running','ready','failed','expired')` |
| `format` | text not null | | CHECK `format = 'xlsx'` |
| `filter` | jsonb not null | | Bộ lọc danh sách US-CUS-01, **không có ô tìm tự do `q`**; CHECK `jsonb_typeof(filter) = 'object'`, `octet_length(filter::text) <= 4096`, `NOT (filter ? 'q')` |
| `branch_ids` | uuid[] not null | | Phạm vi cơ sở chụp lúc yêu cầu, theo giao quyền ở `permissions.md` §7.8; CHECK `cardinality(branch_ids) BETWEEN 1 AND 200` và không phần tử null; không có `branch_id` đơn |
| `full_phone` | boolean not null default false | | CHECK `full_phone = false`; file chỉ có SĐT che |
| `row_count` | integer not null | | CHECK `BETWEEN 0 AND 20000`; đếm đồng bộ khi tạo yêu cầu, bất biến |
| `file_key` | text | = | CHECK `starts_with(file_key, 'tenants/' \|\| tenant_id \|\| '/exports/')` khi khác null |
| `file_expires_at` | timestamptz | = | Khi `running`, mốc ghi trước khi tải lên; khi `ready`, bằng `completed_at + interval '24 hours'` (24 giờ từ lúc file sẵn sàng) |
| `file_deleted_at` | timestamptz | = | Null tới khi purge xóa file |
| `failure_code` | text | = | CHECK mã `~ '^[a-z][a-z0-9_]{0,63}$'` khi khác null; có giá trị đúng khi `status = 'failed'` |
| `completed_at` | timestamptz | = | Có giá trị khi `status IN ('ready','failed','expired')` |
| `version` | integer not null default 1 | = | Khóa lạc quan, CHECK `>= 1` |
| `created_at`, `updated_at` | timestamptz not null | = (`updated_at`) | Server đặt, UTC |

Index `(tenant_id, created_by, created_at)`. Giữ `branch_ids` để chụp phạm vi nhiều cơ sở; lần xuất thuộc tenant, không thêm `branch_id`.

CHECK có tên (mọi tên bắt đầu bằng `customer_exports_`): `customer_exports_branch_ids` (`cardinality(branch_ids) BETWEEN 1 AND 200 AND array_position(branch_ids, NULL) IS NULL`); `customer_exports_file_pair` (`(file_key IS NULL) = (file_expires_at IS NULL)`); `customer_exports_file_state` (`(status <> 'pending' OR file_key IS NULL) AND (status NOT IN ('ready','expired') OR file_key IS NOT NULL)`); `customer_exports_completed_at` (`(status IN ('ready','failed','expired')) = (completed_at IS NOT NULL)`); `customer_exports_failure_code_state` (`(status = 'failed') = (failure_code IS NOT NULL)`); `customer_exports_ready_expiry` (`status NOT IN ('ready','expired') OR (file_expires_at > completed_at AND file_expires_at <= completed_at + interval '24 hours')`); `customer_exports_file_deleted_state` (`file_deleted_at IS NULL OR (file_key IS NOT NULL AND status IN ('failed','expired'))`); `customer_exports_expired_deleted` (`status <> 'expired' OR file_deleted_at IS NOT NULL`).

**Cả hai bảng S7-02b:** `tenant_id uuid not null`; FK tổng hợp bắt đầu bằng `tenant_id`; ENABLE + FORCE ROW LEVEL SECURITY, policy `tenant_isolation` (`USING` và `WITH CHECK` theo `app.tenant_id`), GRANT tường minh cho `spa_app`: SELECT, INSERT; UPDATE chỉ cột `=` ở bảng trên, không DELETE; trigger `refuse_truncate()` **trong cùng migration S7-02b**. Mọi query/job qua `withTenant`; không thêm quyền cho `spa_platform`, `spa_gateway`, `spa_relay`. RLS cách ly tenant; API còn kiểm chỉ người tạo xem/tải và kiểm lại quyền lúc tải (`permissions.md` §7.8).

## 10. Chat (S2-04, S2-05, S2-09, S2-10; S3-01 bổ sung cột SLA)

Brief §6, §12, §13; US-INB-01…08; `architecture.md` §2.1, §2.2, §6.

### `conversations` (S2-04)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `channel_account_id`, `branch_id` | uuid not null | FK `(tenant_id, channel_account_id, branch_id)` → `channel_accounts (tenant_id, id, branch_id)` (quyết định 10). S15 (quyết định 82): `branch_id` là cơ sở tạo; sau S15-04 không dùng cho phạm vi, người nhận, hàng chờ, báo cáo |
| `thread_type` | text not null | `user` \| `group` (CHECK, `threadTypeSchema`) |
| `thread_id` | text not null | id thread của Zalo (uid khách hoặc id nhóm; CHECK 1–128 ký tự); chỉ có nghĩa kèm `channel_account_id` |
| `customer_id` | uuid | FK `(tenant_id, customer_id)` → `customers`; `CHECK (thread_type = 'user') = (customer_id IS NOT NULL)` (nhóm không có khách, Q-22 (b)) |
| `title` | text | tên nhóm; CHECK 1–2000 ký tự khi khác null; CHECK `thread_type = 'group' OR title IS NULL` (1–1 lấy tên khách) |
| `status` | text not null default `new` | `new` \| `open` \| `waiting` \| `done` (US-INB-08) |
| `status_at` | timestamptz not null | `sent_at` của tin đã đặt trạng thái hiện tại (hoặc lúc bấm "Xong"); trạng thái tự động chỉ đổi khi tin mới hơn mốc này |
| `last_message_at` | timestamptz not null | `max(sent_at)` của tin hiển thị; chỉ tiến |
| `last_message_id` | uuid | không FK (bảng phân vùng; quyết định 8) |
| `last_message_preview` | text | CHECK `char_length(last_message_preview) <= 100`; tin thu hồi → null (giao diện hiện "Tin đã thu hồi"); chỉ xem trước tin chữ; media → null (S2-13 lấy nhãn loại từ `content_kind` của tin cuối) |
| `last_message_direction` | text | `inbound` \| `outbound` (CHECK) |
| `last_inbound_at` | timestamptz | tin khách cuối (quy tắc 24h của campaign S6) |
| `awaiting_reply_since` | timestamptz | S3-02. `sent_at` của tin khách **đầu tiên** chưa được spa trả lời; null khi đã trả lời, `done`, hoặc `thread_type = 'group'` (CHECK `thread_type = 'user' OR awaiting_reply_since IS NULL`). Quy tắc ở dưới bảng (quyết định 23) |
| `sla_notified_since` | timestamptz | S3-02. Giá trị `awaiting_reply_since` đã gửi cảnh báo SLA (idempotency: chỉ báo khi `sla_notified_since IS DISTINCT FROM awaiting_reply_since`) |
| `created_at`, `updated_at` | timestamptz | |

Unique `(tenant_id, channel_account_id, thread_type, thread_id)`. Migration 0035 thêm unique index `conversations_message_account_key (tenant_id, id, channel_account_id)` làm đích FK tin → hội thoại, buộc cùng tài khoản. Index: `conversations_branch_recent_idx (tenant_id, branch_id, last_message_at desc, id desc)` (danh sách theo cơ sở, cursor `(last_message_at, id)`), `conversations_recent_idx (tenant_id, last_message_at desc, id desc)` (phạm vi `all`), `conversations_customer_idx (tenant_id, customer_id)` (phạm vi `assigned`), `conversations_account_recent_idx (tenant_id, channel_account_id, last_message_at desc, id desc)` (lọc theo tài khoản). Các khóa thời gian/id dùng `DESC` thường (mặc định `NULLS FIRST`), khớp truy vấn `desc()`. Tạo cùng tin đầu tiên của thread (worker S2-08b).

S3-02a thêm (migration 0042): CHECK `conversations_awaiting_user_only` (`thread_type = 'user' OR awaiting_reply_since IS NULL`); unique index `conversations_branch_key (tenant_id, id, branch_id)` (đích FK của `internal_notes`, `conversation_response_events`, buộc cùng cơ sở); index `conversations_awaiting_idx (tenant_id, branch_id, awaiting_reply_since) WHERE awaiting_reply_since IS NOT NULL` (job SLA, lọc "quá hạn"). **SLA** (US-INB-14, quyết định 23): tin `customer` đặt `awaiting_reply_since = COALESCE(awaiting_reply_since, sent_at)` (giữ mốc đầu); tin `staff` hoặc `other_device` mới hơn mốc xóa về null và ghi một dòng `conversation_response_events` cùng transaction; bấm "Xong" xóa về null; `campaign` không đổi. Tin lấy bù có `sent_at` cũ hơn ngưỡng tính từ lúc lưu không đặt mốc. Không lưu cờ `sla_breached_at`: quá hạn = `awaiting_reply_since < now() - ngưỡng`, ngưỡng là `tenants.settings.inbox.slaMinutes` (mục 12). S3-16b: tin lấy bù đặt mốc và đánh dấu đã báo (`sla_notified_since`) thay vì bỏ qua; S3-16c: job `sla.check` trên hàng `reminder`, id UUID v5 theo (hội thoại, mốc), CAS chống báo trùng; tin staff tính lúc xếp hàng gửi.

Trạng thái tự động chỉ đổi khi `sent_at > status_at`: `customer` đưa `done`/chưa có về `new`, `waiting` về `open` (giữ `new`/`open`); `staff` và `other_device` đưa về `waiting`; `campaign` không đổi trạng thái. Hội thoại mới do tin đi tạo bắt đầu ở `waiting`. Tin có `ts` ngoài cửa sổ của quyết định 17 vẫn lưu với `sent_at = received_at`, giữ `provider_ts` gốc, nhưng không đổi tin cuối (`last_message_at/id/preview/direction`), `last_inbound_at`, `status` hay `status_at` của hội thoại đã tồn tại. Nếu chưa có hội thoại, vẫn tạo bằng `received_at` như bình thường.

### `conversation_reads` (S2-04)

`tenant_id`, `conversation_id` (FK → `conversations`), `user_id` (FK → `users`), `last_read_at timestamptz not null` (mốc `sent_at` của tin cuối user đã thấy; upsert bằng `GREATEST`, không lùi), `created_at`, `updated_at`. PK `(tenant_id, conversation_id, user_id)`; index `conversation_reads_user_idx (tenant_id, user_id)`. Chỉ user tự đánh dấu cho mình (`POST /api/conversations/:id/read`). Số chưa đọc: quyết định 20.

Không trigger chỉ tiến: điều kiện nằm trong câu UPDATE (quyết định 17, 20) của S2-08/S2-13 cho `last_message_at`, `status_at`, `last_read_at`; các bảng migration 0033 chỉ có trigger `no_truncate` gọi `refuse_truncate()`.

### `messages` (S2-05b, migration 0035, phân vùng RANGE theo tháng của `sent_at`)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | PK `messages_pkey (tenant_id, id, sent_at)` (khóa phân vùng phải có trong PK) |
| `sent_at` | timestamptz not null | khóa phân vùng, bất biến (quyết định 17) |
| `conversation_id` | uuid not null | FK `messages_conversation_fk (tenant_id, conversation_id, channel_account_id)` → `conversations (tenant_id, id, channel_account_id)` |
| `channel_account_id` | uuid not null | FK → `channel_accounts`; trùng với hội thoại (FK `messages_conversation_fk` cưỡng chế) |
| `direction` | text not null | `inbound` \| `outbound` |
| `origin` | text not null | `customer` \| `other_device` \| `staff` \| `campaign` \| `system` (`MESSAGE_ORIGINS`); `CHECK (direction = 'inbound') = (origin = 'customer')`; không ai UPDATE được (quyết định 9). `system`: tin tự động (S4-10), không có người gửi |
| `msg_type` | text not null | `msgType` gốc (`webchat`, `chat.photo`, …, `unknown`) |
| `content_kind` | text not null | chuẩn hóa: `text` \| `sticker` \| `photo` \| `video` \| `file` \| `voice` \| `unsupported` (US-INB-03) |
| `text` | text | ≤ 20000 ký tự vào, ≤ 4000 ký tự gửi; nhóm cũng lưu đủ chữ (Q-22 (b)); không log |
| `quote_msg_id` | text | `quoteMsgId` (id Zalo của tin được trích) |
| `sender_uid`, `sender_name` | text | người gửi theo Zalo; bắt buộc với tin vào trong nhóm (thành viên nhóm không có hồ sơ khách) |
| `zalo_msg_id`, `cli_msg_id` | text | bản sao để hiển thị/đối chiếu; chống trùng ở `message_keys`; tin `queued` chưa có; chỉ NULL → giá trị hoặc ghi lại cùng giá trị; trigger `provider_ids_final` từ chối đổi/xóa (23514) |
| `external_message_id` | uuid | tin đi từ lõi: idempotency do client sinh (US-INB-06); `CHECK origin IN ('staff', 'campaign', 'system') = (external_message_id IS NOT NULL)` |
| `send_status` | text | `queued` \| `sent` \| `failed` \| `unknown`; `CHECK (external_message_id IS NULL) = (send_status IS NULL)` |
| `send_error` | text | mã `SendErrorCode` hoặc `channel_removed` |
| `send_sdk_code` | integer null | mã lỗi số của SDK Zalo ở lần gửi lỗi gần nhất (S35-02, 0148); không lưu nội dung lỗi; xóa khi thử lại hoặc echo xác nhận đã gửi |
| `send_attempts` | smallint not null default 0 | |
| `sent_by_user_id` | uuid | FK `(tenant_id, sent_by_user_id)` → `users`; `CHECK (origin = 'staff') = (sent_by_user_id IS NOT NULL)` (hai chiều) |
| `provider_ts` | timestamptz | `ts` của Zalo khi có |
| `received_at` | timestamptz not null | lúc gateway nhận (tin vào) hoặc lúc API ghi (tin đi) |
| `recalled_at` | timestamptz | đặt một lần (trigger `keep_once_set`); nội dung gốc giữ nhưng S2 không trả (Q-10) |
| `merged_into_id` | uuid | dòng tạm `other_device` đã ghép vào dòng chuẩn (quyết định 9); đặt một lần; chỉ dòng `other_device`, không tự trỏ (CHECK `messages_merge_other_device`); trigger `merged_final` gọi `keep_once_set('merged_into_id', 'merged_into_sent_at')` |
| `merged_into_sent_at` | timestamptz | cùng null/cùng có với `merged_into_id` (`messages_merge_target_pair`); FK `messages_merged_into_fk (tenant_id, merged_into_id, merged_into_sent_at, channel_account_id, conversation_id)` → `messages (tenant_id, id, sent_at, channel_account_id, conversation_id)` qua `messages_conversation_target_key`, deferred tới COMMIT; đích phải tồn tại cùng tenant, tài khoản và hội thoại |
| `created_at`, `updated_at` | timestamptz | |

Index (trên bảng cha, tự áp mọi phân vùng): `(tenant_id, conversation_id, sent_at DESC, id DESC) WHERE merged_into_id IS NULL` (50 tin mới nhất, cursor; chưa đọc), `(tenant_id, conversation_id, sent_at) WHERE send_status = 'queued'` (tin chờ). Không phân vùng DEFAULT; bảo trì tạo tháng trước để lấy bù và tháng hiện tại + 3 theo mẫu `audit_logs_maintenance()`; trigger/policy phải có trên mọi phân vùng (hàm bảo trì kiểm như `audit_logs_ensure_partitions`). Outbox `message.received`, `message.status_changed`, `conversation.updated` cùng transaction.

S2-13: trang đầu luôn chặn `sent_at <= conversations.last_message_at` để prune phân vùng tương lai; cursor `(sent_at, id)` giảm dần và luôn lọc `merged_into_id IS NULL`. Giới hạn theo `packages/shared/src/messaging.ts`: chữ vào ≤ 20000, chữ gửi `staff`/`campaign`/`system` ≤ 4000, `msg_type` và tên 1–2000, id nhà cung cấp 1–128 ký tự. `customer` luôn có `zalo_msg_id`; `other_device` có `zalo_msg_id` hoặc `cli_msg_id` (quyết định 110). `sent_by_user_id` chỉ có và bắt buộc với `staff`. `send_error`: `not_connected`, `rate_limited`, `blocked`, `invalid_recipient`, `temporary`, `unknown`, `quote_unsupported`, `invalid_command`, `channel_removed`; chỉ tin có `external_message_id` được có lỗi. `send_attempts >= 0`.

Trigger `provider_ids_final` gọi `messages_provider_ids_final()` (SECURITY INVOKER, chỉ cho đặt Zalo ID/CLI ID một lần). Trigger `recalled_final` và `merged_final` gọi `keep_once_set` (giữ giá trị đầu, clone xuống mọi phân vùng); `no_truncate` gọi `refuse_truncate`. Không DELETE; `origin`, `text`, `sent_at` không có quyền UPDATE của `spa_app`.

Unique `messages_account_target_key (tenant_id, id, sent_at, channel_account_id)` và `messages_conversation_target_key (tenant_id, id, sent_at, channel_account_id, conversation_id)` chứa khóa phân vùng, làm đích FK chống trùng có kiểm tài khoản/hội thoại. Tên CHECK: `messages_merge_target_pair`, `messages_direction`, `messages_origin`, `messages_content_kind`, `messages_send_status`, `messages_send_error`, `messages_direction_matches_origin`, `messages_msg_type_length`, `messages_text_length`, `messages_send_text_length`, `messages_quote_msg_id_length`, `messages_sender_uid_length`, `messages_zalo_msg_id_length`, `messages_cli_msg_id_length`, `messages_sender_name_length`, `messages_provider_has_zalo_id`, `messages_external_id_matches_origin`, `messages_send_status_matches_external`, `messages_send_error_outbound`, `messages_send_attempts`, `messages_staff_has_user`, `messages_merge_other_device`. FK: `messages_merged_into_fk`, `messages_conversation_fk`, `messages_channel_account_fk`, `messages_sent_by_user_fk`. Index: `messages_conversation_recent_idx`, `messages_queued_idx`.

### `message_keys` (S2-05b, migration 0035, không phân vùng)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | |
| `channel_account_id` | uuid not null | FK → `channel_accounts` |
| `kind` | text not null | `zalo_msg_id` \| `external_message_id` \| `cli_msg_id` |
| `conversation_id` | uuid | chỉ với `cli_msg_id` (= `(channel_account_id, thread, cliMsgId)` của S0-10g); `CHECK (kind = 'cli_msg_id') = (conversation_id IS NOT NULL)`; FK `message_keys_conversation_fk (tenant_id, conversation_id, channel_account_id)` → `conversations (tenant_id, id, channel_account_id)` qua `conversations_message_account_key`; kiểm cùng tài khoản cả khi giữ chỗ thu hồi (`message_id` null) |
| `key` | text not null | 1–128 ký tự (uuid dạng chuỗi với `external_message_id`) |
| `message_id`, `message_sent_at` | uuid, timestamptz | trỏ dòng tin (FK `message_keys_message_fk (tenant_id, message_id, message_sent_at, channel_account_id)` → `messages (tenant_id, id, sent_at, channel_account_id)`); cả hai null = dòng giữ chỗ thu hồi (quyết định 18), `CHECK (message_id IS NULL) = (message_sent_at IS NULL)`, `CHECK message_id IS NOT NULL OR pending_recall_at IS NOT NULL` |
| `pending_recall_at` | timestamptz | lệnh thu hồi tới trước tin gốc |
| `created_at`, `updated_at` | timestamptz | |

`UNIQUE NULLS NOT DISTINCT (tenant_id, channel_account_id, kind, conversation_id, key)`; index `(tenant_id, message_id)`. Repoint khóa khi ghép (quyết định 9) là UPDATE `message_id`, `message_sent_at`. Không xóa (sống cùng `messages`).

Tên constraint: `message_keys_pkey`, `message_keys_key`, `message_keys_kind`, `message_keys_conversation_for_cli`, `message_keys_key_length`, `message_keys_external_id_uuid`, `message_keys_target_pair`, `message_keys_target_or_recall`, `message_keys_channel_account_fk`, `message_keys_conversation_fk`, `message_keys_message_fk`, `message_keys_message_conversation_fk`. Hai FK đích `DEFERRABLE INITIALLY DEFERRED`: kiểm khi COMMIT, cho đặt khóa với đích dự kiến trước tin. FK thứ hai thêm `conversation_id` ở cả hai phía (MATCH SIMPLE: chỉ kiểm khi `cli_msg_id` có hội thoại), nên không thể trỏ khóa tới tin khác tài khoản/hội thoại. `message_keys_external_id_uuid` bắt UUID chữ thường theo mẫu `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`. Index `message_keys_message_idx`. Trigger `pending_recall_final` gọi `keep_once_set('pending_recall_at')`; `no_truncate` gọi `refuse_truncate()`.

FK tham chiếu bảng phân vùng (`message_keys_message_fk` → `messages`) tạo thêm constraint con cho từng phân vùng trên **bảng tham chiếu** với tên tự sinh, `conparentid <> 0`. Test liệt kê constraint gốc phải lọc `conparentid = 0` (bao gồm `attachments`, migration 0036).

### `attachments` (S2-05 schema, S2-09 ghi)

Migration 0036 (S2-05c); S2-09 ghi sau khi tải ngay media, kiểm MIME bằng magic bytes, lưu khóa `tenants/<tenant_id>/media/<yyyy>/<mm>/<message_id>/…`. Không trả CDN cho trình duyệt; URL ký sẵn ≤ 5 phút.

S2-09c: khóa gốc `tenants/<tenant_id>/media/<yyyy>/<mm>/<message_id>/<attachment_id>`, thumbnail thêm `.thumb.webp`; khóa tất định nên chạy lại ghi đè cùng object. Theo kế hoạch MIME lấy từ byte đầu, loại lạ dùng `application/octet-stream`; phase b hiện ưu tiên MIME an toàn từ bộ tải, chỉ sniff khi octet-stream (cần đối chiếu). Kế hoạch S2-09 đặt `MEDIA_MAX_ATTEMPTS = 5`, lỗi vĩnh viễn gồm `invalid_ref`, `invalid_options`, `host_not_allowed`, `address_not_allowed`, `redirect_refused`, `too_large`, `scope_mismatch`, `invalid_key`; triển khai phase b hiện dùng 8 lượt BullMQ, lỗi cuối `job_exhausted` (cần đối chiếu kế hoạch). Thumbnail chỉ cho JPEG/PNG/GIF/WebP, khung đầu, giới hạn đầu vào 40 triệu pixel, xoay EXIF, WebP cạnh dài ≤ 320 px, không phóng to; lỗi tạo/ghi thumbnail vẫn giữ `stored`, thumbnail và kích thước NULL, log mã `thumbnail_failed`. URL đọc ký bằng endpoint công khai có hạn 300 giây, ép MIME và disposition `inline` cho image/video/audio, `attachment` cho loại khác; chỉ cấp khi `stored`. `source_url` được xóa khi `stored`/`failed`, không vào DTO.

`id` UUID PK, `tenant_id`, `message_id`, `message_sent_at` NOT NULL; FK `attachments_message_fk (tenant_id, message_id, message_sent_at)` → `messages (tenant_id, id, sent_at)`. `attachments_message_position_key` UNIQUE `(tenant_id, message_id, position)`. `position` smallint mặc định 0; `attempts` smallint mặc định 0; `status` mặc định `pending`; `created_at`, `updated_at` timestamptz mặc định now(). Các trường media tùy chọn: `source_url`, `storage_key`, `thumbnail_key`, `mime_type`, `size_bytes bigint`, `file_name`, `width`, `height`, `duration_ms`, `stored_at`, `error_code`.

CHECK (tiền tố tên `attachments_`):
- `kind`: `photo|video|file|voice|sticker`; `status`: `pending|stored|failed`.
- `position`: 0–99; `attempts`: 0–100; `error_code`: `^[a-z0-9_]{1,64}$`; `failed_has_error`: failed ⇒ error_code khác NULL.
- `source_url`: `source_url ~* '^https://'` (không phân biệt hoa thường), dài 1–2000; `source_cleared`: stored ⇒ source_url NULL. **source_url không bao giờ vào DTO**.
- `stored_has_key`, `stored_at`: stored ⇔ storage_key khác NULL ⇔ stored_at khác NULL.
- `storage_key_prefix`: tiền tố `tenants/` || tenant_id::text || `/media/` hoặc `/campaign/` (0146); `thumbnail_key_prefix`: chỉ `/media/`; không có `..`, dài ≤ 1024; `thumbnail_needs_storage`: thumbnail chỉ có khi có storage_key.
- `mime_type`: `^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$`.
- `size`: 0–52428800 (= `DEFAULT_MEDIA_MAX_BYTES`, 50 MiB); `file_name_length`: 1–2000; `dimensions`: width và height ≥ 0; `duration`: duration_ms ≥ 0. Trường tùy chọn có thể NULL.

Index `attachments_pending_idx (tenant_id, status, created_at) WHERE status = 'pending'`. ENABLE + FORCE RLS, policy `tenant_isolation`; trigger `no_truncate` → `refuse_truncate()`. spa_app SELECT, INSERT; UPDATE chỉ `attempts`, `duration_ms`, `error_code`, `height`, `mime_type`, `size_bytes`, `source_url`, `status`, `storage_key`, `stored_at`, `thumbnail_key`, `updated_at`, `width`; không DELETE. spa_platform, spa_relay, PUBLIC không có quyền.

Trigger `media_final` BEFORE UPDATE gọi `attachments_final()` bằng quyền người gọi (SECURITY INVOKER), `search_path=pg_catalog`, không cấp EXECUTE cho PUBLIC. Khi OLD.status là `stored`, không được đổi `status`, `storage_key`, `stored_at` (kể cả xóa về NULL); ghi lại cùng giá trị vẫn được. `thumbnail_key` được đặt một lần từ NULL, sau đó không đổi/xóa. `failed → pending` chỉ được khi `attempts` tăng. Mọi vi phạm trả SQLSTATE 23514; không bỏ qua hoặc tự sửa giá trị.

Ingest S2-09 phải đặt `source_url=NULL`, tạo dòng `failed` kèm `error_code` khi `href` không hợp lệ, để không rollback cả tin nhắn. CHECK chỉ kiểm tiền tố https và độ dài; bộ kiểm URL/host của S2-09 vẫn bắt buộc.

### `channel_events_raw` (S2-05, phân vùng RANGE theo tháng của `stream_at`, append-only)

`id`, `tenant_id`, `channel_account_id` (FK → `channel_accounts`), `stream_id text not null` (id entry Redis Stream), `stream_at timestamptz not null` (suy từ phần mili giây của `stream_id`; khóa phân vùng, quyết định 16), `event_type text` (`message`, `recall`, `status`, `reaction`, `seen`, … như entry; sự kiện phụ chỉ có ở đây, US-INB-03), `external_event_id text`, `payload jsonb not null` (thô, gồm nội dung tin và Zalo ID; không log), `created_at`. PK `(tenant_id, id, stream_at)`; `UNIQUE (tenant_id, channel_account_id, stream_id, stream_at)` (ghi raw idempotent khi chạy lại). Index `(tenant_id, channel_account_id, external_event_id)` (điều tra, chạy lại). Không `updated_at`; trigger `append_only` chặn UPDATE/DELETE kể cả chủ bảng, `no_truncate` gọi `refuse_truncate()` trên cha và mọi phân vùng. CHECK: `stream_id` khớp `^[0-9]{1,15}-[0-9]{1,20}$`; `extract(epoch FROM stream_at) * 1000` bằng phần mili giây của id (quyết định 16 được cưỡng chế ở DB); mã `event_type` khớp `^[a-z][a-z0-9_.]{0,63}$`; `external_event_id` nếu có dài 1–128 ký tự; `payload` là object, không giới hạn kích thước (bất biến 4). Giữ 30 ngày (Q-23 (a)): `tenant_partitions_drop_expired` (migration 0038, `spa_migrator`) gỡ phân vùng khi cận trên ≤ `now() - raw_retention_days` **và** ≤ đầu tháng UTC trước; `raw_retention_days` 30–90 ngày, mặc định 30; không đụng `messages`.

**Bảo trì phân vùng (S2-05a, migration 0034; S2-10, migration 0038).** `tenant_partitioned_tables()` trả danh sách đóng (`channel_events_raw`, `messages` từ migration 0035; không gồm `audit_logs`). `tenant_partitions_ensure(parent, anchor)` kiểm người gọi là owner của bảng cha trước khóa/DDL, tạo tháng UTC hiện tại + 3 và thêm tháng trước cho cả raw và messages để nhận backlog/lấy bù (0035 thay hàm ensure; không sửa 0034); runway chỉ đếm từ tháng hiện tại, vẫn là 3; `tenant_partitions_runway(parent, at)` đếm tháng liên tục còn lại (-1 nếu thiếu tháng hiện tại); `tenant_partitions_maintenance(min_months, check_only, raw_retention_days)` tạo, gỡ raw hết hạn qua `tenant_partitions_drop_expired(parent, retention_days, at)` (chỉ khi không check-only), rồi kiểm runway cho từng bảng, cảnh báo khi timeout khóa, báo lỗi khi dưới ngưỡng. Cả năm hàm dùng quyền người gọi, chỉ `spa_migrator` được chạy. Giống 0005: bảng rời được bảo vệ bằng ENABLE + FORCE RLS, policy tenant, không quyền ngoài chủ bảng, chặn TRUNCATE trước ATTACH; thu SELECT của chủ bảng trong ATTACH để kiểm FK trên bảng rỗng không cần tenant; advisory lock dưới 5 phút rồi khóa DDL tối đa 3 giây; từ chối phân vùng mặc định và kiểm hình dạng phân vùng cũ. Từ 0035, kiểm cả UNIQUE và bỏ qua constraint con phát sinh ở phía tham chiếu của FK tự trỏ khi đếm constraint gốc. Khác 0005: danh sách bảng đóng, tên `<table>_yYYYYmMM`, kiểm trigger clone qua `tgparentid`; dùng lại `audit_logs_month_bound`, không đổi các hàm audit.

`make migrate`, `test-db`, `make audit-partitions(-check)` gọi cả hai nhóm qua macro chung `AUDIT_MAINTENANCE`; systemd dùng hai cặp service/timer độc lập (`spamkt-audit-partitions` và `spamkt-tenant-partitions`), mỗi unit failed là một cảnh báo riêng; audit lỗi không chặn tenant (xem `deploy/server/README.md`). Make kiểm/gọi audit trước khi kiểm hàm tenant, nên thiếu 0038 không chặn audit gia hạn. Mỗi hàm có sẵn vẫn chạy; mã tổng hợp lấy giá trị lớn nhất: 0 ổn, 2 mất kết nối, 3 runway dưới ngưỡng, 4 lỗi đăng nhập, 5 thiếu migration 0005/0038, 6 lỗi bảo trì khác. Thiếu 0038 trả mã 5; check-only không gỡ phân vùng.

**Đã chốt (Q-23 (a), 02/11):** gỡ theo phân vùng tháng, thời gian lưu từ 30 tới khoảng 62 ngày; nếu pháp lý đòi trần cứng 30 ngày thì đổi raw sang phân vùng ngày (cùng khóa, chỉ đổi hàm bảo trì).

## 11. Truy vết story S2, S3 → bảng / wireframe

| Story | Bảng (mục) | Wireframe |
| --- | --- | --- |
| US-CH-01 kết nối QR | `channel_accounts` (8) | `channel-accounts.md` (kết nối, QR) |
| US-CH-02 phiên mã hóa | `channel_accounts.session_enc`, `spa_gateway` (2.1, 8) | `channel-accounts.md` (chú thích 6) |
| US-CH-03 tự phục hồi, lấy bù | `channel_accounts`, `channel_account_status_events` (8), `message_keys` (10) | `channel-accounts.md` (bảng sức khỏe) |
| US-CH-04 quét QR lại | `channel_accounts.self_uid` (8) | `channel-accounts.md` (quét lại) |
| US-CH-05 gỡ | `channel_accounts.lifecycle` (8) | `channel-accounts.md` (gỡ) |
| US-CH-06 bảng sức khỏe | `channel_account_status_events` (8) | `channel-accounts.md` (bảng sức khỏe) |
| US-CH-07 cảnh báo phiên rớt | outbox `channel_account.status_changed` (8) | `channel-accounts.md` (thanh cảnh báo), `inbox.md` (banner) |
| US-INB-01 không mất tin | `channel_events_raw`, `message_keys`, `messages` (10) | — (luồng nền; `architecture.md` §2.1) |
| US-INB-02 bù tin, thiết bị khác | `messages.origin`, `merged_into_id` (10) | `inbox.md` (nhãn "Gửi từ thiết bị khác") |
| US-INB-03 loại tin, media, thu hồi | `messages.content_kind`, `attachments`, `message_keys.pending_recall_at` (10) | `inbox.md` (media, thu hồi, loại chưa hỗ trợ) |
| US-INB-04 danh sách theo quyền | `conversations`, `customer_assignees` (9, 10), quyết định 11 | `inbox.md` (danh sách, tab) |
| US-INB-05 xem hội thoại | `messages`, `conversation_reads` (10) | `inbox.md` (khung hội thoại, panel khách) |
| US-INB-06 gửi tin | `messages.send_status`, `external_message_id` (10) | `inbox.md` (ô soạn, trạng thái gửi) |
| US-INB-07 realtime | — (Socket.IO, outbox) | `inbox.md` (mất kết nối realtime) |
| US-INB-08 trạng thái hội thoại | `conversations.status`, `status_at` (10) | `inbox.md` (bộ lọc, nút "Xong") |
| US-ADM-07 sức khỏe toàn nền tảng | `platform_channel_health` (8) | `admin-channel-health.md` |
| US-INB-09 tự gán khi trả lời đầu tiên | `customer_assignees`, `customer_assignee_events` (9), quyết định 21, 22 | `inbox.md` (S3: ô soạn trong hàng chờ) |
| US-INB-10 chỉ định, chuyển người phụ trách | `customer_assignees`, `customer_assignee_events` (9), `notifications` (12) | `inbox.md` (S3: người phụ trách), `customer-profile.md` (chú thích 10) |
| US-INB-11 ghi chú nội bộ | `internal_notes` (12), quyết định 26 | `inbox.md` (S3: chế độ Nội bộ) |
| US-INB-12 @mention | `internal_note_mentions`, `notifications` (12) | `inbox.md` (S3: @mention, chuông) |
| US-INB-13 tin mẫu có biến | `quick_replies` (12) | `inbox.md` (S3: Tin mẫu) |
| US-INB-14 cảnh báo SLA | `conversations.awaiting_reply_since`, `sla_notified_since` (10), `notifications`, `tenants.settings` (12), quyết định 23 | `inbox.md` (S3: nhãn "Quá hạn trả lời") |
| US-INB-15 báo cáo thời gian phản hồi | `conversation_response_events` (12) | chưa vẽ (màn báo cáo, Q-30) |
| US-INB-16 xem nội dung gốc tin thu hồi | không có bảng mới: `messages.text`, `recalled_at` (10); Q-10 đã trả lời 08/11, quyền nhạy cảm chưa vào danh mục | `inbox.md` (chú thích 12) |
| US-INB-17 lọc, panel khách S3 | `customer_tags` (9), `customer_assignees` (9), `conversations` (10) | `inbox.md` (S3: lọc, panel khách) |
| US-PUSH-01 onboarding theo nền tảng | `push_subscriptions` (12) | `push-onboarding.md` (6 tình huống) |
| US-PUSH-02 nhiều thiết bị, gỡ khi đăng xuất | `push_subscriptions` (12), `user_sessions` (4) | `push-onboarding.md` (danh sách thiết bị) |
| US-PUSH-03 push theo quyền | `push_subscriptions`, `notifications`, `user_notification_settings` (12) | `push-onboarding.md` (màn hình khóa) |
| US-PUSH-04 push khách lạ | `push_subscriptions` (12), `customer_assignees` (9) | `push-onboarding.md` (loại `queue`) |
| US-PUSH-05 chống bão, chỉ tin live | — (cooldown, trần ở Redis; `messages.sent_at` (10)) | không có màn (luồng server) |
| US-PUSH-06 riêng tư màn hình khóa | `tenants.settings` `push.privacyMode` (12) | `push-onboarding.md` (riêng tư, màn hình khóa) |
| US-PUSH-07 bấm mở đúng chỗ | — (Service Worker dựng URL từ `kind` + id) | `inbox.md` (S3: chuông, 404) |
| US-PUSH-08 giờ im lặng | `user_notification_settings` (12) | `push-onboarding.md` (giờ im lặng) |
| US-PUSH-09 kiểm tra push | `push_subscriptions.last_success_at` (12) | `push-onboarding.md` (gửi thử) |
| US-CUS-01 danh sách, tìm khách | `customers`, `customer_identities`, `customer_tags` (9) | `customer-profile.md` (danh sách) |
| US-CUS-02 xem hồ sơ | `customers` (9) | `customer-profile.md` (Tổng quan) |
| US-CUS-03 sửa hồ sơ, nhãn, trường tuỳ biến | `customers.version`, `customer_tag_defs`, `customer_tags`, `customer_field_defs`, `customer_notes` (9) | `customer-profile.md` (chú thích 7, 8) |
| US-CUS-04 che SĐT, xem đầy đủ | `customer_identities.value_bidx` (9), audit `customer.phone_viewed` (7) | `customer-profile.md` (chú thích 5) |
| US-CUS-05 định danh | `customer_identities` (9), quyết định 12 | `customer-profile.md` (chú thích 9) |
| US-CUS-06 gộp hồ sơ | `customers.merged_into_id`, `customer_merges` (9), quyết định 29, 32 | `customer-profile.md` (chú thích 2, 11) |
| US-CUS-07 timeline | `customer_notes`, `customer_assignee_events`, `customer_merges` (9), `messages` (10, nhóm theo hội thoại và ngày), `internal_notes` (12), `audit_logs` (6, chỉ đọc `customer.tag_added`/`customer.tag_removed` và `customer.updated` có `tier`/`stage`), `consents`, `customer_clinical_notes`, `customer_clinical_photos`, `customer_clinical_profiles` (13, ba bảng da/sức khỏe chỉ đọc `id` + mốc thời gian); S33-06d: `customer_order_returns` (mục `order_return`), `customer_package_usages` (mục `package_conversion`, cần gói cước có `customer_app`), đều theo `customer.view` | `customer-profile.md` (Lịch sử) |
| US-CUS-08 đồng ý | `consents` (13), quyết định 30 | `customer-profile.md` (Đồng ý) |
| US-CUS-09 xem da/sức khỏe có log | `customer_clinical_profiles` (13), quyết định 27 | `customer-profile.md` (Hồ sơ da & sức khỏe) |
| US-CUS-10 ghi chú chuyên môn, ảnh | `customer_clinical_notes`, `customer_clinical_photos` (13), quyết định 31 | `customer-profile.md` (chú thích 15, 16) |
| US-CUS-11 khách tạo từ Zalo | `customers`, `customer_identities` (9) | không có màn (luồng nền S2) |

### Truy vết story S4 (US-BKG-01…18) → bảng / wireframe

| Story | Bảng (mục 14) | Wireframe (PR sau) |
| --- | --- | --- |
| US-BKG-01 danh mục dịch vụ | `services`, `branch_services` | `booking-settings.md` |
| US-BKG-02 phòng/giường, giờ mở cửa | `resources`, `branch_opening_hours`, `branch_closures`, `branch_booking_settings` | `booking-settings.md` |
| US-BKG-03 người làm làm được dịch vụ nào | `branch_performers`, `staff_skills` | `booking-settings.md` |
| US-BKG-04 khung giờ còn trống | tính lúc đọc từ các bảng cấu hình + `appointments`, `appointment_holds` (mô hình chiếm chỗ), `tenants.settings` `booking.startMode` (S18, dự kiến) | `appointments.md`, `booking-public.md` |
| US-BKG-05 gửi link từ hội thoại | `booking_links`, `tenants.settings` `booking.publicEnabled` | `inbox.md` |
| US-BKG-06 khách mở link | `booking_links`, `tenants.settings` `booking.consentTextVersion` | `booking-public.md` |
| US-BKG-07 giữ chỗ, gửi yêu cầu | `appointment_holds`, `appointments` (`contact_*`, `consent_*`, `idempotency_key`, unique mỗi token một lịch mở) | `booking-public.md` |
| US-BKG-08 nhân viên tạo lịch | `appointments` (`source = 'staff'`, `created_by`) | `appointments.md`, `inbox.md`, `customer-profile.md` |
| US-BKG-09 duyệt, gán người làm | `appointments.version`, `performer_user_id`, `appointment_status_history` | `appointments.md` |
| US-BKG-10 đề xuất giờ khác | `appointments.proposed_*`, `appointment_holds` (`proposal`), `booking_links` (`proposal`) | `appointments.md`, `booking-public.md` |
| US-BKG-11 từ chối kèm lý do | `appointment_status_history.reason_code`, `reason` | `appointments.md` |
| US-BKG-12 tin Zalo tự động | `tenants.settings` `booking.messageTemplates`, `appointments.customer_not_notified` | `booking-settings.md`, `inbox.md` |
| US-BKG-13 thông báo người duyệt, người làm | không bảng mới: `notifications.kind` thêm 4 kind, migration 0057 (S4-03c, mục 12) | `appointments.md` |
| US-BKG-14 trạng thái tại spa | `appointments.status`, `appointment_status_history`, `customer_clinical_notes.appointment_id` (FK migration 0057, S4-03c, mục 13) | `appointments.md` |
| US-BKG-15 trang Lịch hẹn | `appointments` (index theo ngày/cơ sở/người làm/trạng thái) | `appointments.md` |
| US-BKG-16 lịch hẹn trên hồ sơ, hộp chat | `appointments` (`appointments_customer_idx`) | `inbox.md`, `customer-profile.md` |
| US-BKG-17 sửa, dời lịch | `appointments.version`, `starts_at`, `performer_user_id`, `resource_id` | `appointments.md` |
| US-BKG-18 tự duyệt (tắt) | `branch_booking_settings.auto_approve` (CHECK `= false`) | `booking-settings.md` (không có công tắc) |

### Truy vết story S5 → bảng / wireframe

| Story | Bảng / nguồn tính (mục) | Wireframe (dự kiến S5-01b) |
| --- | --- | --- |
| US-SHF-01 mẫu ca | `shift_templates`, `shift_template_segments` (15) | `shifts.md` (mẫu ca) |
| US-SHF-02 xếp ca tuần, lặp lại | `shifts`, `shift_templates` (15), `branch_performers` (14) | `shifts.md` (xếp ca) |
| US-SHF-03 bật khả dụng theo ca | `branch_booking_settings.use_shifts`, `shifts` (15) | `shifts.md` (công tắc, cảnh báo thiếu ca) |
| US-SHF-04 xin nghỉ | `time_off_requests`, `time_off_request_history` (15) | `shifts.md` (xin nghỉ) |
| US-SHF-05 duyệt nghỉ | `time_off_requests`, `time_off_request_history` (15), `appointments` (14) | `shifts.md` (duyệt, lịch bị ảnh hưởng) |
| US-SHF-06 xin đổi toàn bộ ca ngày của mình | `shift_swap_requests.source_work_date`, `target_work_date`, `target_template_id`, `shift_swap_request_history`, `shifts` (15); duyệt xóa mọi đoạn ngày nguồn và thêm các đoạn mẫu đích cùng transaction | `shifts.md` (đổi ca cả ngày) |
| US-SHF-07 khả dụng trừ ca/nghỉ | `shifts`, `time_off_requests` (15), `appointments`, `appointment_holds` (14); quyết định 40, 41 | `shifts.md`, `appointments.md` |
| US-SHF-08 lưới và kéo-thả | `shifts`, `time_off_requests` (15), `appointments.version`, `resources` (14) | `shifts.md` (ngày/tuần/người, danh sách điện thoại) |
| US-SHF-09 thông báo ca/nghỉ | `shifts`, các yêu cầu/lịch sử (15), `notifications`, `user_notification_settings`, `push_subscriptions` (12), outbox (6) | `shifts.md`, `my-day.md` |
| US-SHF-10 theo dõi số khách, giờ làm, vắng | tổng hợp `shifts` (15), `appointments`, `appointment_status_history` (14); không bảng báo cáo mới | `dashboard.md` (Báo cáo, không doanh thu/kho) |
| US-SHF-11 Tổng quan rút gọn | `appointments` (14, 15), `time_off_requests`, `shifts` (15), `conversations` (10), `customers` (9), `channel_accounts` (8); tính theo quyền khi đọc | `dashboard.md` (Tổng quan, Q-29 (a)) |
| US-SHF-12 lịch của tôi hôm nay | `shifts`, `time_off_requests`, `appointments.performer_ack_at`, `appointments.performer_ack_by` (15), `appointments` (14) | `my-day.md` |
| US-BKG-19 nhắc lịch 24h/2h | `appointment_reminders` (15), `appointments` (14), `tenants.settings` (mẫu/cờ nhắc; dùng quyền settings hiện có) | `booking-settings.md`, `appointments.md` (kết quả nhắc) |
| US-BKG-20 Đã nhận | `appointments.performer_ack_at`, `appointments.performer_ack_by` (15) | `my-day.md`, `appointments.md`, `dashboard.md` |
| US-BKG-21 lịch bị ảnh hưởng | truy vấn `shifts`, `time_off_requests`, `branch_booking_settings.use_shifts` (15) + `appointments` (14); quyết định 41, không bảng trạng thái | `appointments.md` (Cần xử lý), `dashboard.md` |
| US-BKG-22 trùng lịch | `tenants.settings` `booking.overlapPolicy`, audit `appointment.overlap_override` (S18, dự kiến) | `booking-settings.md`, `appointments.md` |

### Truy vết story S6 (US-CMP-01…16) → bảng / endpoint / wireframe

Endpoint và tên job là dự kiến cho S6-05…; số mục trong ngoặc là mục của file này. Wireframe là `campaigns.md` trừ khi ghi khác; "Người nhận" là tab của mục Chi tiết, máy trạng thái ở mục 16.

| Story | Bảng (mục) | Endpoint / job | Wireframe |
| --- | --- | --- | --- |
| US-CMP-01 segment động | `segments` (16), `customers`, `customer_tags`, `customer_assignees` (9), `appointments` (14); S18: v2 include/exclude `includeCustomerIds`/`excludeCustomerIds` | `GET/POST/PATCH /api/segments`, `POST /api/segments/preview` | Segment |
| US-CMP-31 khách chọn tay | `segments.filter` v2 `includeCustomerIds`/`excludeCustomerIds` (16), `campaigns.filter_snapshot` (S18) | `GET/POST/PATCH /api/segments`, `POST /api/segments/preview` | Segment |
| US-CMP-02 danh sách và chi tiết | `campaigns`, `campaign_status_history`, `campaign_recipients` (16), `channel_accounts` (8) | `GET /api/campaigns`, `GET /api/campaigns/:id` | Danh sách, Chi tiết; `app-shell.md` (mục Campaign chăm sóc) |
| US-CMP-03 tạo broadcast | `campaigns`, `segments`, `booking_links.campaign_id` (16), `channel_accounts` (8), `plans.features` (3) | `POST /api/campaigns`, `PATCH /api/campaigns/:id`, `POST /api/campaigns/:id/submit` | Tạo campaign |
| US-CMP-04 duyệt | `campaigns.filter_snapshot`, `rules_snapshot`, `approved_by`, `rejection_reason`, `campaign_status_history` (16); quyết định 45 | `POST /api/campaigns/:id/approve`, `/:id/reject` | Chi tiết, máy trạng thái (16) |
| US-CMP-05 khung giờ | `tenants.settings.campaign`, `campaigns.rules_snapshot`, `starts_at` (16) | job `campaign.dispatch`, `campaign.send` | Tạo campaign, Cài đặt → Campaign |
| US-CMP-06 tần suất | `campaign_recipients.queued_at`, `status` (16), `customers` (9); quyết định 42 | job `campaign.dispatch` | Người nhận |
| US-CMP-07 opt-out | `opt_outs`, `opt_out_events` (16), `messages` (10), outbox `message.received` (6); quyết định 44 | `POST /api/customers/:id/opt-out`, `/api/customers/:id/opt-in`; tiêu thụ `message.received` | Hồ sơ khách và hộp chat, Người nhận |
| US-CMP-08 bỏ qua chăm sóc tay | `conversations`, `messages` (10), `campaign_recipients.reason_code` (16) | job `campaign.dispatch`, `campaign.send` (kiểm lại) | Người nhận |
| US-CMP-09 chỉ khách CRM | `campaign_recipients.conversation_id` (16), `conversations` (10), `customers` (9) | job `campaign.dispatch` | Tạo campaign, Người nhận |
| US-CMP-10 hàng đợi theo tài khoản | `campaign_recipients` (16), `messages` `origin = 'campaign'` (10); quyết định 42, 43 | job `campaign.dispatch`, `campaign.send` (`send-<channel_account_id>`, ưu tiên `campaign`) | Chi tiết |
| US-CMP-11 tự tạm dừng | `campaigns.pause_reason`, `campaign_status_history`, `campaign_recipients` (16), `channel_accounts` (8), `tenants` (3) | job `campaign.dispatch`, `campaign.send`; `POST /api/campaigns/:id/resume` | Danh sách, Chi tiết, máy trạng thái (16) |
| US-CMP-12 tạm dừng, tiếp tục, hủy | `campaigns.version`, `edited_since_approval`, `campaign_status_history` (16) | `POST /api/campaigns/:id/pause`, `/:id/resume`, `/:id/cancel` | Chi tiết, máy trạng thái (16) |
| US-CMP-13 kết quả người nhận | `campaign_recipients` (16), `messages.send_status` (10); quyết định 46 | `GET /api/campaigns/:id/recipients` | Người nhận |
| US-CMP-14 khách trả lời | `conversations`, `messages` (10), `customer_assignees` (9); không bảng mới | luồng tin vào sẵn có; tiêu thụ `message.received` cho opt-out | Hồ sơ khách và hộp chat |
| US-CMP-15 cài đặt campaign | `tenants.settings.campaign` (16), `plans.features` (3); quyết định 45, 48 | `GET/PATCH /api/tenant/settings/campaign` | Cài đặt → Campaign |
| US-CMP-16 thông báo, realtime | `notifications`, `user_notification_settings`, `push_subscriptions` (12), outbox (6), `campaigns` (16) | outbox → thông báo/Web Push; realtime phòng campaign | Danh sách, Chi tiết; `app-shell.md` |

### Truy vết story S7 (US-CMP-17…28, US-CUS-12…14)

Endpoint/job dự kiến S7; số trong ngoặc là mục của file này. `POST /api/campaigns`, `PATCH /api/campaigns/:id` thêm `kind`, `trigger`, `steps`, `endsAt` theo loại (khi tạo chọn `kind`, khi sửa không đổi loại). Wireframe campaign là các mục S7 của `campaigns.md`; phạm vi/lỗi theo `permissions.md` §7.8/§7.9.

| Story | Bảng (mục) | Endpoint / job | Wireframe |
| --- | --- | --- | --- |
| US-CMP-17 lịch hoàn thành | `campaigns.trigger`, `steps`, `campaign_enrollments`, `campaign_recipients` (16), `appointments`, `appointment_status_history` (14) | `POST /api/campaigns`, `PATCH /api/campaigns/:id`; consumer outbox `appointment.completed`; job `campaign.tick`, `campaign.dispatch`, `campaign.send` | `campaigns.md` S7: Tạo campaign, Lượt |
| US-CMP-18 sinh nhật, khách mới | `customers.birth_date`, `source` (9), `campaigns`, `campaign_enrollments` (16), outbox (6) | consumer outbox `customer.created` (không phát cho import); job `campaign.tick`, `campaign.dispatch`, `campaign.send` | `campaigns.md` S7: Tạo campaign, Lượt |
| US-CMP-19 drip | `campaigns.steps`, `trigger`, `campaign_enrollments`, `campaign_recipients` (16); quyết định 50–52 | `POST /api/campaigns/eligibility-preview`; job `campaign.tick`, `campaign.dispatch`, `campaign.send` | `campaigns.md` S7: Danh sách, Tạo campaign, Chi tiết và báo cáo |
| US-CMP-20 tái kích hoạt | `appointments` (14), `customers` (9), `campaigns`, `campaign_enrollments` (16) | `POST /api/campaigns/eligibility-preview`; job `campaign.tick`, `campaign.dispatch`, `campaign.send` | `campaigns.md` S7: Tạo campaign, Lượt |
| US-CMP-21 lượt, vòng đời | `campaigns.ends_at`, `last_tick_at`, `campaign_enrollments`, `campaign_recipients` (16); quyết định 42, 43, 50–52 | `GET /api/campaigns/:id/enrollments`, `GET /api/campaigns/:id/recipients?step=`; `POST /api/campaigns/:id/pause`, `/:id/resume`, `/:id/cancel`; job `campaign.tick` | `campaigns.md` S7: Lượt, Chi tiết và báo cáo |
| US-CMP-22 lịch phát sinh qua link | `booking_links.campaign_id` (16), `appointments.booking_link_id` (14), `campaign_recipients.message_sent_at` (16) | job `campaign.send` (mọi loại); `GET /api/campaigns/:id/report` | `campaigns.md` S7: Chi tiết và báo cáo |
| US-CMP-23 báo cáo campaign | `campaign_recipients.replied_at`, `campaign_enrollments` (16), `messages` (10), `booking_links`, `appointments` (14) | `GET /api/campaigns/:id/report`; `campaignBookings` ở `GET /api/dashboard`, `GET /api/reports/appointments` (Tổng quan/Báo cáo) | `campaigns.md` S7: Chi tiết và báo cáo; `dashboard.md` ô Lịch từ campaign |
| US-CMP-24 trình tạo | `campaigns.kind`, `trigger`, `steps`, `ends_at`, `segments` (16), `channel_accounts` (8) | `POST /api/campaigns`, `PATCH /api/campaigns/:id`, `POST /api/campaigns/eligibility-preview` | `campaigns.md` S7: Tạo campaign |
| US-CMP-25 thông báo | `campaigns.ends_at` (16), `notifications`, `push_subscriptions`, `user_notification_settings` (12), outbox (6) | job `campaign.tick`; `campaign_ending`, `campaign_ended` → thông báo/Web Push theo phạm vi | `campaigns.md` S7: Trạng thái, thông báo, quyền |
| US-CMP-26 ảnh | Hoãn, chờ PoC (Q-56); chưa mở rộng bảng | Hoãn, chờ PoC | `campaigns.md` S7: Tạo campaign (chỉ chữ) |
| US-CMP-27 kết bạn, khách chưa chat | Hoãn, chờ PoC (Q-49, Q-50); giữ dữ liệu S6 | Hoãn, chờ PoC | `campaigns.md` S7: Tạo campaign (giữ yêu cầu có chat) |
| US-CMP-28 cổng giai đoạn 4 | `platform_channel_health` (8), không bảng mới (Q-70 (a)) | Sức khỏe kênh Super Admin hiện có; số campaign tự tạm dừng xem tại tenant pilot; kết luận cổng do chủ dự án (Q-68 (a)) | Sức khỏe kênh hiện có; `campaigns.md` S7: Chi tiết và báo cáo tại tenant pilot |
| US-CUS-12 nhập khách | `customer_imports`, `customers.source`, `customer_identities` (9), outbox/audit (6) | `GET /api/customers/imports/template`, `POST /api/customers/imports`, `GET /api/customers/imports/:id`, `POST /api/customers/imports/:id/confirm`; job `customer.import`, `customer.file_purge` | `customer-profile.md` S7: Hộp thoại nhập khách từ Excel |
| US-CUS-13 xuất khách | `customer_exports`, `customers`, `customer_identities`, `customer_tags`, `customer_assignees` (9), outbox/audit (6) | `POST /api/customers/exports`, `GET /api/customers/exports/:id`, `GET /api/customers/exports/:id/download`; job `customer.export`, `customer.file_purge` | `customer-profile.md` S7: Hộp thoại xuất danh sách khách |
| US-CUS-14 timeline campaign | `campaign_recipients`, `campaigns` (16), `messages` (10), chuỗi gộp `customers` (9) | `GET /api/customers/:id/timeline` (nguồn mục Campaign) | `customer-profile.md` thẻ Lịch sử, bộ lọc Campaign |

### Truy vết story S8 (US-INV-01…14)

Endpoint/job S8; route viết tắt bỏ tiền tố `/api/inventory`; số trong ngoặc là mục của file này. Phạm vi, audit, mã lỗi theo `permissions.md` §7.10/§7.11. Wireframe là mục của `wireframes/inventory.md`. Cột test ghi đường dẫn tương đối với `apps/api/test/inventory/`, trừ khi có tiền tố `db/` (= `apps/api/test/db/`), `push/` (= `apps/api/test/push/`), `shared/` (= `packages/shared/src/`) hoặc `web/` (= `apps/web/test/`). Đây là ánh xạ bằng chứng, không phải xác nhận các lệnh đã xanh; catalog chạy cùng `make migrate`, toàn bộ SQL thuộc cổng sprint. Browser S8-10c ở `scripts/e2e-zalo/s8-inventory-flow.spec.mjs` vẫn **chờ thực thi/kiểm chứng**.

Browser S8-10c dự kiến kiểm US-INV-02/03/06/08/09/10/11…14: tạo danh mục/kho mặc định/định mức 2, bật tự trừ và mức tối thiểu 4 qua UI; đặt 8, nhận 5 (còn 3); KTV được gán ghi thêm 1 rồi hoàn thành lịch qua UI; chờ worker thật trừ đủ định mức 2 đúng một lần, tồn 2 và Tổng quan cảnh báo. Gửi kép và replay cùng khóa không tạo thêm phiếu; Sale/KTV không thấy menu/tab kho, KTV khác đọc lịch tiêu hao trả 404. Fixture chỉ tạo điều kiện lịch đang làm, không có tồn/phiếu nhập/sự kiện hoàn thành/kết quả tự trừ. Ma trận tenant/cơ sở, thu hồi quyền/push tiếp tục theo các test API bên dưới. Mọi bằng chứng browser này **chờ chạy thực tế**, không suy ra từ contract harness; Q-71/Q-73/Q-75…Q-77 vẫn tạm theo đề xuất.

| Story | Bảng (mục) | Endpoint / job | Wireframe | Tiêu chí → test cụ thể |
| --- | --- | --- | --- | --- |
| US-INV-01 bật kho theo gói, quyền | `plans.features` giá trị `inventory` (17, 3), `role_permissions` (4); quyết định 60 | 403 `INVENTORY_DISABLED` trên mọi route kho; quyền `inventory.manage` ở `permissions.md` §2/§3.7 (S8-02) | `inventory.md`: Tổng quan, Cài đặt kho | Gói/mặc định tắt → `shared/inventory-plan.test.ts`; grant tenant cũ/mới, custom role, revision cache → `db/inventory-manage-grant.test.sql`, `db/platform-provisioning.test.ts`; chống leo thang dùng chung → `apps/api/test/rbac/roles-create.test.ts`; toàn route, 5 role, thứ tự quyền/gói, tenant → `inventory-permission-matrix.test.ts`, `inventory-openapi.test.ts`; đổi gói giữ dữ liệu/cache thu hồi → `stock-ledger-seeded.test.ts` |
| US-INV-02 sản phẩm, quy đổi | `products`, `product_units` (17); quyết định 56 | `GET`, `POST /products`; `GET`, `PATCH /products/:id`; `POST /products/:id/archive`, `/restore` | `inventory.md`: Sản phẩm | Trường, mã duy nhất, tenant → `db/inventory-catalog-products.test.sql`, `products-http.test.ts`; quy đổi, đơn vị gốc/hệ số và phiếu cũ → `shared/inventory.test.ts`, `stock-documents-http.test.ts`; lưu trữ, quyền, version, cursor, 2.000 sản phẩm p95 <300ms → `products-http.test.ts` |
| US-INV-03 kho, nhà cung cấp | `warehouses`, `suppliers` (17), `branches` (3); quyết định 60 | `GET`, `POST /warehouses`; `PATCH /warehouses/:id`; `POST /warehouses/:id/archive`, `/restore`; `GET`, `POST /suppliers`; `GET`, `PATCH /suppliers/:id`; `POST /suppliers/:id/archive`, `/restore` | `inventory.md`: Kho, Nhà cung cấp | FK/cơ sở bất biến → `db/inventory-catalog-warehouses.test.sql`; phạm vi cơ sở/kho tổng, lưu trữ/còn tồn/tenant → `warehouses-http.test.ts`, `stock-documents-http.test.ts`; danh mục nhà cung cấp và liên hệ được phép đọc → `suppliers-http.test.ts`; log/audit/outbox không liên hệ → `inventory-data-leaks.test.ts` |
| US-INV-04 ghi sổ kho | `stock_documents`, `stock_movements`, `stock_lots`, `stock_balances` (17); quyết định 54–58 | `POST /documents` (kind `receipt`, `stocktake`, `disposal`, `transfer`; `Idempotency-Key`); `POST /documents/:id/reversal` | `inventory.md`: Phiếu kho | Cột/dấu, append-only/quyền ghi tồn → `db/inventory-stock-movements.test.sql`, `db/inventory-stock-documents.test.sql`, `db/inventory-stock-balances.test.sql`, `db/catalog-gate.test.ts`; quy đổi → `shared/inventory.test.ts`; lô/hạn, kiểm kê/chuyển/đảo, không âm, idempotency/audit/rollback → `stock-documents-http.test.ts`; tổng sổ = tồn = mô hình sau từng bước → `stock-ledger-seeded.test.ts` (0x810a/0x810b); đua → `stock-ledger-race.test.ts`, `stock-documents-http.test.ts` (concurrent disposals); không route ghi tồn/xuất bán → `inventory-openapi.test.ts` |
| US-INV-05 xem tồn, sổ | `stock_balances`, `stock_lots`, `stock_movements`, `stock_documents` (17); quyết định 60 | `GET /balances`, `/movements`, `/documents`, `/documents/:id` | `inventory.md`: Tồn kho, Phiếu kho | Quyền, lọc/cursor, branch/kho tổng, tenant → `stock-reads-http.test.ts`; p95 → `stock-reads-perf.test.ts`; không dữ liệu khách → `stock-reads-http.test.ts`, `inventory-data-leaks.test.ts` |
| US-INV-06 định mức dịch vụ | `service_material_norm_sets`, `service_material_norms` (17), `services` (14) | `GET`, `PUT /services/:serviceId/norms` | `inventory.md`: Dịch vụ & định mức | FK/một dòng mỗi sản phẩm → `db/inventory-catalog-warehouses.test.sql`; lượng → `shared/inventory.test.ts`; đọc/thay bộ, sai dịch vụ/sản phẩm, quyền/version/audit → `norms-http.test.ts`; rỗng → `stock-ledger-seeded.test.ts`, `auto-deduct.test.ts` |
| US-INV-07 xuất vật tư buổi làm | `stock_documents` kind `consumption`, `stock_movements` (17), `appointments` (14) | `POST /documents` kind `consumption` (`appointmentId` tùy chọn) | `inventory.md`: Phiếu kho, Xuất vật tư từ lịch hẹn | Assigned/branch/all, định mức/kho/lô không số tồn → `consumption-options-http.test.ts`, `consumption-extra-options-http.test.ts`; posting cùng sổ, đủ 4 ca, idempotency/audit, lịch không đổi → `consumption-post-http.test.ts`; phần dùng thêm + đủ BOM một lần, version ổn định → `stock-ledger-seeded.test.ts` |
| US-INV-08 đơn đặt hàng | `purchase_orders`, `purchase_order_lines`, `stock_movements.purchase_order_line_id` (17); quyết định 61 | `GET`, `POST /purchase-orders`; `GET`, `PATCH /purchase-orders/:id`; `POST /purchase-orders/:id/approve`, `/cancel`, `/close`; `POST /purchase-orders/:id/receipts` (`Idempotency-Key`, `request_hash`, ≥ 1 dòng) | `inventory.md`: Đơn đặt hàng | Bảng/FK liên kết dòng nhập → `db/inventory-purchase-orders.test.sql`; nháp/phạm vi/tenant → `purchase-orders-http.test.ts`; duyệt/hủy/đóng thiếu, người duyệt thứ hai → `purchase-orders-transitions-http.test.ts`; nhận một phần/đủ, vượt số đặt, replay, rollback và audit → `purchase-orders-receipts-http.test.ts`, `stock-ledger-seeded.test.ts`; đua → `purchase-orders-receipts-race.test.ts`; tra lô → `purchase-orders-receipt-lot-http.test.ts` |
| US-INV-09 tự trừ khi hoàn thành | `inventory_settings`, `stock_auto_deduction_claims`, `stock_documents` `auto_deduct`/`auto_retry`, `stock_pending_issues`, `stock_pending_issue_resolutions` (17), `appointment_status_history` (14); quyết định 55, 62, 63 | consumer outbox `appointment.completed` v1 và job `inventory.reconcile` dùng chung claim lịch; `GET /pending-issues`; `POST /pending-issues/:id/retry`, `/dismiss`; `GET /appointments/:appointmentId/deduction` | `inventory.md`: Cảnh báo, Xuất vật tư từ lịch hẹn | Bật/tắt/mốc bật → `inventory-settings-http.test.ts`; hợp đồng trạng thái → `consumption-deduction-http.test.ts`; FEFO → `shared/inventory-fefo.test.ts`; idempotency/thiếu hàng/gói tắt/tenant/version → `auto-deduct.test.ts`, `auto-deduct-cap.test.ts`, `stock-ledger-seeded.test.ts` (gói thiếu kho có thể claim nhưng không movement); retry/bỏ qua → `pending-issues-http.test.ts`; đối soát 48h/bù worker tắt → `inventory-reconcile.test.ts`; cô lập lỗi handler, giữ campaign → `auto-deduct-worker-isolation.test.ts` |
| US-INV-10 cảnh báo tồn, hạn | `stock_min_levels`, `stock_balances`, `stock_lots`, `inventory_settings.expiry_alert_days` (17), `notifications` kind `inventory_alert`, `push_subscriptions` (12); quyết định 64 | `GET`, `PUT /min-levels`; `GET /alerts`; job `inventory.alert`; `inventory.lowStock`, `inventory.expiring` ở `GET /api/dashboard` | `inventory.md`: Cảnh báo, Tổng quan | Mức tối thiểu/ngưỡng → `min-levels-http.test.ts`, `inventory-settings-http.test.ts`; danh sách/Tổng quan theo phạm vi → `alerts-http.test.ts`; 08:00 VN/đổi ngày UTC → `shared/inventory-alerts.test.ts`, `inventory-alert-schedule.test.ts`; job tenant/idempotent/khôi phục chuỗi → `inventory-alert.test.ts`, `inventory-alert-arming.test.ts`; recipient/quyền thu hồi/riêng tư và quét payload thật → `push/push-inventory.test.ts`; Tổng quan component → `web/dashboard-page.test.tsx` |
| US-INV-11 giao diện danh mục | `products`, `product_units`, `suppliers`, `warehouses` (17) | route của US-INV-02, US-INV-03 | `inventory.md`: Sản phẩm, Nhà cung cấp, Kho | Menu/tab/gói/quyền → `web/inventory-nav.test.ts`, `web/inventory-access.test.ts`, `web/inventory-gate.test.tsx`, `web/inventory-tabs.test.tsx`; danh mục/nút/lỗi → `web/inventory-products.test.tsx`, `web/inventory-suppliers.test.tsx`, `web/inventory-warehouses.test.tsx`, `web/inventory-errors.test.ts`; cài đặt/mức tối thiểu → `web/inventory-settings.test.tsx`, `web/inventory-min-levels.test.tsx`; browser S8-10c và ảnh S8-18 **chờ kiểm chứng** |
| US-INV-12 giao diện tồn, phiếu | `stock_balances`, `stock_lots`, `stock_documents`, `stock_movements` (17) | route của US-INV-04, US-INV-05 | `inventory.md`: Tồn kho, Phiếu kho | Tồn/cursor → `web/inventory-stock.test.tsx`; form/quy đổi/gửi kép/idempotency/lỗi từng dòng → `web/inventory-document-form.test.tsx`; lịch sử/chi tiết/đảo/không bán hàng → `web/inventory-documents.test.tsx`; browser S8-10c và ảnh S8-18 **chờ kiểm chứng** |
| US-INV-13 giao diện định mức, đơn | `service_material_norms`, `purchase_orders`, `purchase_order_lines`, `inventory_settings` (17) | route của US-INV-06, US-INV-08; `GET`, `PUT /settings` | `inventory.md`: Dịch vụ & định mức, Đơn đặt hàng, Cài đặt kho | Định mức → `web/inventory-norms.test.tsx`; nháp/quy trình/nhận hàng → `web/inventory-purchase-order-drafts.test.tsx`, `web/inventory-purchase-orders.test.tsx`; cảnh báo/tạo đơn điền sẵn → `web/inventory-alerts.test.tsx`, `web/inventory-alert-purchase.test.tsx`, `web/inventory-purchase-prefill.test.ts`; retry/bỏ qua → `web/inventory-pending-issues.test.tsx`; cài đặt → `web/inventory-settings.test.tsx`; browser S8-10c và ảnh S8-18 **chờ kiểm chứng** |
| US-INV-14 KTV ghi vật tư từ lịch | `stock_documents`, `stock_movements`, `service_material_norms` (17), `appointments` (14) | `GET /appointments/:appointmentId/consumption-options`; `POST /appointments/:appointmentId/consumption`; `GET /appointments/:appointmentId/deduction` | `inventory.md`: Xuất vật tư từ lịch hẹn | Server assigned/404/không số tồn → `consumption-options-http.test.ts`, `consumption-post-http.test.ts`, `consumption-deduction-http.test.ts`, `consumption-availability-http.test.ts`; chi tiết lịch/dialog/trạng thái tự trừ → `web/appointment-consumption-detail.test.tsx`, `web/appointment-consumption-dialog.test.tsx`; Lịch của tôi → `web/my-day-consumption.test.tsx`; ẩn menu kho → `web/inventory-nav.test.ts`; browser KTV/Sale S8-10c và ảnh S8-18 **chờ kiểm chứng** |

### Truy vết story S15

| Story | Bảng | Wireframe |
| --- | --- | --- |
| US-CH-08 | `channel_account_branches` | `channel-accounts.md` |
| US-CH-09 | `channel_accounts`, `audit_logs` | `channel-accounts.md` |
| US-CH-10 | — (chỉ giao diện) | `channel-accounts.md` |
| US-INB-18, US-INB-19 | `conversations`, `channel_account_branches` | `inbox.md` |
| US-INB-20 | `booking_links`, `appointments.customer_not_notified` | `inbox.md` |
| US-CUS-15 | `customers` | `customer-profile.md` |
| US-CUS-16 | `customer_global_ids`, `zalo_profile_lookups`, `customer_identities`, `customers.provisional` | `customer-profile.md` |
| US-CUS-17 | `customer_identity_conflicts` | `customer-profile.md` |
| US-CMP-29, US-CMP-30 | `campaign_channel_accounts`, `campaign_recipients` | `campaigns.md` |

## 12. Chat S3 + push (S3-01; chat: migration 0042 (S3-02a), 0043 (S3-02b); push: migration 0048 (S3-05a))

US-INB-09…17, US-PUSH-01…09; `permissions.md` §7.1. Mọi bảng dưới đây: `id uuid` (UUID v7) trừ bảng có PK tổng hợp, `tenant_id uuid not null`, `UNIQUE (tenant_id, id)`, mọi FK là FK tổng hợp `(tenant_id, …)`, ENABLE + FORCE RLS + policy `tenant_isolation` theo `app.tenant_id` + GRANT trong cùng migration, trigger `refuse_truncate()`; quyền theo role ở mục 2.1 (`spa_gateway`, `spa_platform`, `spa_relay` không quyền). Nội dung ghi chú, tin mẫu, endpoint push không vào log, audit, outbox (chỉ id + mã).

### `internal_notes` (S3-02b, migration 0043)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `conversation_id`, `branch_id` | uuid not null | FK `(tenant_id, conversation_id, branch_id)` → `conversations (tenant_id, id, branch_id)` (unique `conversations_branch_key`, mục 10); `branch_id` cho lọc phạm vi `branch` không join |
| `author_user_id` | uuid not null | FK `(tenant_id, author_user_id)` → `users` |
| `body` | text not null | CHECK `char_length(body) BETWEEN 1 AND 4000`; trigger `body_final` (hàm dùng chung `refuse_column_change('body')`) chặn UPDATE kể cả chủ bảng |
| `deleted_at` | timestamptz | xóa mềm, chỉ tác giả, trong 15 phút từ `created_at` (kiểm ở server); giữ giá trị đầu (trigger `deleted_at_final`, `keep_once_set`); DTO ẩn `body` khi đã xóa |
| `created_at`, `updated_at` | timestamptz | `created_at` server đặt |

INSERT không `created_at`, `deleted_at`, `updated_at`. Index `(tenant_id, conversation_id, created_at desc, id desc)` (cursor trong khung hội thoại), `(tenant_id, author_user_id)` (FK). Không bao giờ vào `messages`, hàng đợi gửi hay realtime tới khách (quyết định 26); realtime riêng chỉ tới user có quyền xem hội thoại.

### `internal_note_mentions` (S3-02b, migration 0043)

`tenant_id`, `note_id` (FK `(tenant_id, note_id)` → `internal_notes`), `user_id` (FK `(tenant_id, user_id)` → `users`), `created_at`. PK `(tenant_id, note_id, user_id)`; index `(tenant_id, user_id)`. Tối đa 10 mỗi ghi chú (kiểm ở service trong cùng transaction tạo ghi chú); người được nhắc phải xem được hội thoại lúc lưu, nếu không 422 `MENTION_NOT_ALLOWED` và ghi chú không lưu (US-INB-12, `permissions.md` 2g). Mỗi mention sinh một `notifications` `kind = 'mention'`.

### `quick_replies` (S3-02b, migration 0043)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `branch_id` | uuid | null = toàn spa; khác null: FK `(tenant_id, branch_id)` → `branches`; bất biến (trigger `branch_final`, `refuse_column_change('branch_id')`) |
| `title` | text not null | CHECK 1–100 ký tự |
| `body` | text not null | CHECK 1–2000 ký tự; biến `{ten_khach}`, `{gio_hen}` thay lúc chèn (server/client), không lưu giá trị |
| `created_by` | uuid not null | FK `(tenant_id, created_by)` → `users` |
| `version` | integer not null default 1 | khóa lạc quan, CHECK `>= 1` |
| `created_at`, `updated_at` | timestamptz | |

Unique index biểu thức `quick_replies_title_key (tenant_id, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(title))`; index `(tenant_id, branch_id)`, `(tenant_id, created_by)`. Tối đa 200 mẫu mỗi tenant (kiểm ở service). Quyền sửa: toàn spa qua `tenant.settings`, cơ sở qua `chat.assign` (đề xuất của kế hoạch S3-01, chờ chủ dự án xác nhận); audit `quick_reply.changed`.

### `notifications` (S3-02b, migration 0043; kind lịch hẹn: migration 0057, S4-03c)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `user_id` | uuid not null | FK `(tenant_id, user_id)` → `users`; người nhận |
| `kind` | text not null | CHECK `notifications_kind`, 17 giá trị (migration 0076, S7-03b thêm 2 kind kết thúc chiến dịch): chat `mention` \| `assigned` \| `queue` \| `sla`; lịch hẹn (migration 0057, S4-03c; S4-11 ghi) `appointment_pending` \| `appointment_pending_overdue` \| `appointment_assigned` \| `appointment_proposal_failed`, với `conversation_id` null và `ref_id` = id lịch hẹn; ca làm (migration 0065, S5-10a) `time_off_requested` \| `time_off_decided` \| `shift_changed` \| `appointments_affected`, với `conversation_id` null và `ref_id` = id yêu cầu nghỉ (hai kind đầu) hoặc id cơ sở; chiến dịch (migration 0072, 0076) `campaign_pending_approval` \| `campaign_decided` \| `campaign_auto_paused` \| `campaign_ending` \| `campaign_ended`, với `conversation_id` null và `ref_id` = id chiến dịch. CHECK `user_notification_settings.kinds_disabled` nhận 5 kind chat, 4 kind ca và 5 kind chiến dịch (14 giá trị); S7-03b chỉ mở rộng DB/schema, payload push và giao diện cài đặt bổ sung ở task sau. S4 không có công tắc tắt riêng từng kind lịch hẹn. Push lịch hẹn (S4-11c) lọc bằng `push_enabled` và giờ im lặng |
| `conversation_id` | uuid | FK `(tenant_id, conversation_id)` → `conversations`; null được |
| `ref_id` | uuid | id ghi chú / bản ghi liên quan; không FK (nhiều loại đích) |
| `dedupe_key` | text not null | CHECK 1–200 ký tự; ví dụ SLA `sla:<conversation_id>:<awaiting_reply_since>`, mention `mention:<note_id>` |
| `read_at` | timestamptz | |
| `created_at`, `updated_at` | timestamptz | |

Unique `(tenant_id, user_id, dedupe_key)` (idempotent: `INSERT … ON CONFLICT DO NOTHING`). Index `(tenant_id, user_id, read_at, created_at desc)` (chuông, đếm chưa đọc), `(tenant_id, conversation_id)` (FK). Không chép nội dung, tên khách hay SĐT (quyết định 24). Mở thông báo luôn kiểm lại phạm vi hội thoại hiện tại (mất quyền → 404). Job `spa_app` trong `withTenant` xóa dòng > 90 ngày.

### `conversation_response_events` (S3-02a, migration 0042, append-only)

`id`, `tenant_id`, `conversation_id` + `branch_id` (FK `(tenant_id, conversation_id, branch_id)` → `conversations (tenant_id, id, branch_id)`), `inbound_at` timestamptz not null (= `awaiting_reply_since` lúc trả lời), `responded_at` timestamptz not null (`sent_at` của tin trả lời; CHECK `>= inbound_at`), `responder_user_id` (FK `(tenant_id, responder_user_id)` → `users`; null khi `other_device`), `origin` (`staff` \| `other_device`, CHECK; CHECK `origin = 'staff' OR responder_user_id IS NULL`), `response_seconds` int not null (CHECK `>= 0`), `created_at` (server đặt). Unique `(tenant_id, conversation_id, inbound_at)` (chạy lại không đếm đôi). Index `(tenant_id, branch_id, responded_at)`, `(tenant_id, responder_user_id, responded_at)`. Trigger `append_only` (UPDATE/DELETE từ chối). Không tên, SĐT, nội dung.

### `push_subscriptions` (S3-05a, migration 0048)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `user_id` | uuid not null | FK `(tenant_id, user_id)` → `users` |
| `session_id` | uuid not null | FK tổng hợp `(tenant_id, session_id, user_id)` → `user_sessions (tenant_id, id, user_id)` `ON DELETE CASCADE` (`push_subscriptions_session_fk`; phiên phải của đúng user, kể cả khi upsert đổi `user_id` + `session_id`); thu hồi phiên xóa subscription qua consumer `user.sessions_revoked` (mục 4), xóa dòng phiên (đã thu hồi/hết hạn) kéo theo subscription |
| `platform` | text not null | `android` \| `ios` \| `desktop` \| `other` (CHECK `push_subscriptions_platform`) |
| `device_label` | text | 1–60 ký tự (CHECK), server suy từ User-Agent; không lưu UA đầy đủ |
| `endpoint_enc`, `p256dh_enc`, `auth_enc` | bytea not null | envelope AES-256-GCM (`platform/crypto`, DEK tenant, AAD gắn `tenant_id` + `id`); CHECK độ dài envelope 33–16416 byte như mục 13 |
| `key_version` | integer not null | phiên bản DEK, CHECK `>= 1`; chung cho cả ba cột `_enc` |
| `endpoint_bidx` | bytea not null | `blindIndex('push_endpoint', endpoint)`, CHECK `octet_length = 32` |
| `last_success_at`, `last_failure_at` | timestamptz | |
| `failure_count` | integer not null default 0 | CHECK `>= 0`; 404/410 từ dịch vụ push → xóa dòng |
| `created_at`, `updated_at` | timestamptz | |

Unique `push_subscriptions_endpoint_key (tenant_id, endpoint_bidx)`: cùng thiết bị đăng ký lại = upsert (đổi `user_id`/`session_id` khi người khác đăng nhập trên thiết bị đó). Index `push_subscriptions_user_idx (tenant_id, user_id)`, `push_subscriptions_session_idx (tenant_id, session_id)`; FK `(tenant_id, user_id)` → `users`; trigger `no_truncate` (`refuse_truncate()`). Tối đa 10 mỗi user (thay cái cũ nhất, kiểm ở service). Endpoint/khóa không bao giờ vào log, audit, DTO (quyết định 25); audit `push.subscription_changed` chỉ id.

### `user_notification_settings` (S3-05a, migration 0048)

`tenant_id`, `user_id` (PK `(tenant_id, user_id)`, FK `(tenant_id, user_id)` → `users`), `push_enabled` bool not null default true, `kinds_disabled` text[] not null default `'{}'` (CHECK `user_notification_settings_kinds_disabled`: `kinds_disabled <@ ARRAY['message','queue','mention','assigned','sla','time_off_requested','time_off_decided','shift_changed','appointments_affected','campaign_pending_approval','campaign_decided','campaign_auto_paused','campaign_ending','campaign_ended']::text[]` từ migration 0076, S7-03b (0072 thêm 3 kind chiến dịch, 0065 thêm 4 kind ca); phần tử NULL bị từ chối), `quiet_enabled` bool not null default false (đề xuất Q-06: tắt mặc định, chưa chốt), `quiet_start`, `quiet_end` time (giờ treo tường `Asia/Ho_Chi_Minh` cố định, không có cột múi giờ; qua nửa đêm được; CHECK `user_notification_settings_quiet_window`: `NOT quiet_enabled OR (quiet_start IS NOT NULL AND quiet_end IS NOT NULL AND quiet_start <> quiet_end)`), `quiet_mode` text not null default `'custom'` (CHECK `'custom'` \| `'shift'`; `shift` dành cho S5, S3 chỉ ghi `custom`), `created_at`, `updated_at`. Không có dòng = mặc định. Trigger `no_truncate` (`refuse_truncate()`); không DELETE. Audit `notification_settings.changed`.

### `tenants.settings` (khóa S3, zod; `spa_app` đã có UPDATE cột `settings`)

- `inbox.slaMinutes`: int 5–240 hoặc null (null = tắt cảnh báo SLA); mặc định 15 theo đề xuất mặc định Q-06, chưa chốt. Ghi qua `PATCH /api/tenant` (S3-16a); báo cáo `GET /api/reports/response-times` (S3-16e) dùng ngưỡng này.
- `push.privacyMode`: bool, mặc định **true** theo đề xuất mặc định Q-13, chưa chốt. Khi tenant tắt: tên khách + "Tin nhắn mới", không nội dung (đề xuất Q-13 (b), chưa chốt); không có khóa `push.nonPrivacyBody`.
- `clinical.consentTextVersion`: nhãn phiên bản văn bản đồng ý dữ liệu da/sức khỏe mà spa đang dùng (S3-12b, Q-28 (1a)), khớp `^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$` (nhãn, không phải nội dung văn bản; an toàn để ghi audit). Thiếu hoặc sai mẫu = chưa cấu hình (`null`); bắt buộc có trước khi ghi nhận đồng ý (`consents`). Chỉ người có `tenant.settings` đặt/đổi qua `PATCH /api/tenant`, không xóa được (gửi `null` → 400); giữ các khóa khác của `clinical`. Audit `tenant.settings_changed` (`settingKeys: ['consent_text_version']`, before/after `consentTextVersion`; lần đặt đầu không có before).

Quyền sửa: `tenant.settings` (Chủ sở hữu); audit `tenant.settings_changed`.

## 13. Dữ liệu da/sức khỏe và đồng ý (S3-04; migration 0046 (S3-04a), 0047 (S3-04b); S3-12: migration 0051 (S3-12a))

Brief §7, §13; bất biến 7, 8; US-CUS-08…10; Q-28 (đã chốt 12/11/2026: (1a) + (3a)). Mọi bảng dưới đây: `id uuid` (UUID v7), `tenant_id uuid not null`, `UNIQUE (tenant_id, id)`, mọi FK là FK tổng hợp `(tenant_id, …)`, ENABLE + FORCE RLS + policy `tenant_isolation` + GRANT cùng migration, `refuse_truncate()`. **Chỉ `spa_app`** có quyền (mục 2.1); `spa_gateway`, `spa_platform`, `spa_relay` không quyền nào (test catalog âm; `spa_platform` SELECT → 42501). Quyền chức năng `customer.clinical.view` / `customer.clinical.note` theo phạm vi (`permissions.md`). Mọi cột `_enc` có CHECK độ dài envelope 33-16416 byte (32 byte phiên bản + nonce + tag, ≥ 1 byte và ≤ 16 KiB bản rõ). Nội dung (kể cả đã giải mã) không vào log, audit, outbox, realtime hay push; audit chỉ id + mục.

Đồng ý (Q-28 đã chốt 12/11/2026: (1a) + (3a)): không có đồng ý `clinical_data` hiệu lực (`granted`) thì API từ chối cả xem lẫn ghi (409 `CONSENT_REQUIRED`). Rút đồng ý: thêm bản ghi `withdrawn`; dữ liệu cũ giữ nguyên nhưng không xem, không ghi mới; xóa theo yêu cầu khách là việc riêng, không làm ở S3.

Chặn ở DB (S3-12a, migration 0051): trigger `consent_guard` (hàm `clinical_consent_guard()`, SECURITY INVOKER nên RLS của người gọi vẫn áp, `search_path = pg_catalog`, chủ sở hữu `spa_migrator`, không role nào khác có `EXECUTE`, không quyền mới) `BEFORE INSERT` trên `customer_clinical_notes`, `customer_clinical_photos` và `BEFORE INSERT OR UPDATE OF skin_condition_enc, allergies_enc, contraindications_enc` trên `customer_clinical_profiles`. DB từ chối INSERT/UPDATE nội dung khi không có đồng ý hiệu lực hoặc khách đã gộp (S3-12a): khách có `merged_into_id` → 23514; đồng ý hiệu lực = dòng `consents` mới nhất (`kind = 'clinical_data'`, `created_at desc, id desc`) trên chuỗi gộp của khách (khách đó + các khách có `merged_into_id` trỏ tới nó, cùng `tenant_id` của dòng mới), khác `granted` (kể cả không có) → 23514. Khách không thấy được (không có dòng) thì để FK/RLS từ chối. UPDATE cột khác (ví dụ `updated_at`) không bị chặn. DELETE không bị chặn (luồng xóa theo yêu cầu khách sau này).

Trigger `consent_guard` thứ tư (S13-03a, migration 0109): `BEFORE INSERT OR UPDATE OF metrics_enc` trên `customer_clinical_session_metrics`, cùng hàm; UPDATE cột khác (`version`, `updated_at`) không bị chặn. Hàm được `CREATE OR REPLACE` ở migration 0109 (rollback 0109 phải khôi phục định nghĩa của migration 0051). Chỉ số của khách đã gộp: dòng giữ `customer_id` gốc; UPDATE `metrics_enc` trên dòng đó chỉ qua hồ sơ giữ lại (khóa `FOR SHARE` khách bị gộp rồi khách giữ lại; khách giữ lại thiếu hoặc chính nó đã gộp → 23514), đồng ý `clinical_data` mới nhất trên chuỗi gộp của khách giữ lại (khách giữ lại + các khách có `merged_into_id` trỏ tới nó) phải là `granted`, nếu không 23514; INSERT dòng mới cho khách đã gộp vẫn 23514 (dòng mới dùng `customer_id` của hồ sơ giữ lại), và mọi ghi trên ghi chú, ảnh, hồ sơ da giữ quy tắc cũ. Đồng ý `portal_clinical_view` (ghi bởi app của khách, `method = 'customer_app'`, `recorded_by` null) **không** tính: hàm chỉ đọc `kind = 'clinical_data'`, nên đồng ý trong app không mở quyền ghi cho nhân viên. `consents` thêm hai CHECK ghép đôi `consents_customer_app_recorder` và `consents_portal_view_method` (xem §18). `customer_clinical_photos.appointment_id` (nullable, FK tổng hợp `customer_clinical_photos_appointment_fk` → `appointments`) có trigger `appointment_guard` (`clinical_appointment_guard()`, INVOKER, `search_path = pg_catalog`): lịch phải thuộc khách hoặc khách đã gộp vào nó, nếu không 23514.

Audit: mỗi lần đọc hồ sơ da, ghi chú chuyên môn hoặc cấp URL ảnh ghi `customer.clinical_viewed` (mục + id) **cùng transaction**, lỗi audit thì không trả dữ liệu; thêm/sửa/xóa: `customer.clinical_changed`; ghi nhận/rút đồng ý: `customer.consent_changed` (mã ở mục 7).

### `consents` (S3-04a, migration 0046, append-only)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `customer_id` | uuid not null | FK `(tenant_id, customer_id)` → `customers` |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches`; cơ sở ghi nhận |
| `kind` | text not null | CHECK `kind IN ('clinical_data')` (`consents_kind`); đồng ý marketing là `opt_outs` (S6), không làm ở đây |
| `status` | text not null | `granted` \| `withdrawn` (CHECK `consents_status`) |
| `text_version` | text not null | phiên bản văn bản đồng ý; CHECK `consents_text_version_length` 1–40 ký tự |
| `method` | text not null | `staff_attested` \| `customer_link` \| `paper` (CHECK `consents_method`); S3 chỉ ghi `staff_attested` (Q-28 đã chốt 12/11/2026: (1a) + (3a)) |
| `recorded_by` | uuid not null | FK `(tenant_id, recorded_by)` → `users` |
| `created_at` | timestamptz not null | mặc định `clock_timestamp()` tại lúc ghi, không phải lúc bắt đầu transaction (`spa_app` INSERT theo cột, không `created_at`); không `updated_at` |

Hiệu lực = dòng mới nhất theo `(customer_id, kind)`: index `consents_latest_idx (tenant_id, customer_id, kind, created_at desc, id desc)`; index `consents_recorded_by_idx (tenant_id, recorded_by)`, `consents_branch_idx (tenant_id, branch_id)` (FK). Trigger `append_only` dùng `refuse_update_delete()` chặn UPDATE/DELETE, `no_truncate` dùng `refuse_truncate()` chặn TRUNCATE với mọi role, cả chủ bảng. Ghi đồng ý khóa dòng `customers` `FOR UPDATE` để hai lần ghi cùng lúc có thứ tự rõ.

### `customer_clinical_profiles` (S3-04b, migration 0047)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `customer_id` | uuid not null | FK `(tenant_id, customer_id)` → `customers`; `UNIQUE (tenant_id, customer_id)` (`customer_clinical_profiles_customer_key`, một dòng mỗi khách) |
| `skin_condition_enc`, `allergies_enc`, `contraindications_enc` | bytea | envelope AES-256-GCM (`platform/crypto`, DEK tenant, AAD `customer_clinical_profiles.<cột>:<id>`); mỗi cột nullable (chưa ghi = null); CHECK `customer_clinical_profiles_skin_condition_envelope`, `_allergies_envelope`, `_contraindications_envelope`: null hoặc 33-16416 byte |
| `key_version` | integer not null | phiên bản DEK đã dùng cho mọi cột `_enc` của dòng (ghi lại cả ba khi xoay khóa); CHECK `customer_clinical_profiles_key_version_positive` (`>= 1`) |
| `version` | integer not null default 1 | khóa lạc quan; sửa `WHERE version = :v`, 0 dòng → 409; CHECK `customer_clinical_profiles_version_positive` (`>= 1`) |
| `updated_by` | uuid not null | FK `(tenant_id, updated_by)` → `users` |
| `created_at`, `updated_at` | timestamptz | |

`spa_app` INSERT theo cột (không `version`, `created_at`, `updated_at`: server đặt). Không DELETE. Index `customer_clinical_profiles_updated_by_idx (tenant_id, updated_by)` (FK). Quyết định 27, 31.

### `customer_clinical_notes` (S3-04a, migration 0046, append-only)

`id`, `tenant_id`, `customer_id` (FK `(tenant_id, customer_id)` → `customers`), `branch_id` (FK `(tenant_id, branch_id)` → `branches`; lọc phạm vi `branch`), `kind` (`doctor_note` \| `session_note`, CHECK), `body_enc` bytea not null (envelope, AAD `customer_clinical_notes.body_enc:<id>`; CHECK `customer_clinical_notes_body_envelope`: `octet_length(body_enc) BETWEEN 33 AND 16416`), `key_version` integer not null (CHECK `customer_clinical_notes_key_version_positive`: `key_version >= 1`), `author_user_id` (FK `(tenant_id, author_user_id)` → `users`), `appointment_id uuid null` (FK `customer_clinical_notes_appointment_fk (tenant_id, appointment_id)` → `appointments (tenant_id, id)`, migration 0057 (S4-03c); dòng cũ đều null nên FK hợp lệ không cần sửa dữ liệu), `created_at` (mặc định `clock_timestamp()` tại lúc ghi, không phải lúc bắt đầu transaction). Không `updated_at`. Index `customer_clinical_notes_customer_recent_idx (tenant_id, customer_id, created_at desc, id desc)`, `customer_clinical_notes_author_idx (tenant_id, author_user_id)`, `customer_clinical_notes_branch_idx (tenant_id, branch_id)`, `customer_clinical_notes_appointment_idx (tenant_id, appointment_id) WHERE appointment_id IS NOT NULL` (0057). Trigger `append_only` dùng `refuse_update_delete()` (UPDATE/DELETE từ chối) + `no_truncate` dùng `refuse_truncate()`; ghi sai thì thêm ghi chú đính chính.

### `customer_clinical_photos` (S3-04b, migration 0047)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `customer_id` | uuid not null | FK `(tenant_id, customer_id)` → `customers` |
| `kind` | text not null | `before` \| `after` (CHECK) |
| `storage_key` | text not null | CHECK `customer_clinical_photos_storage_key_prefix`: bắt đầu bằng `tenants/<tenant_id>/clinical/<customer_id>/`, ≤ 1024 ký tự, không chứa `..`; `UNIQUE (tenant_id, storage_key)` (`customer_clinical_photos_storage_key`); không lưu URL |
| `mime_type` | text not null | `image/jpeg` \| `image/png` \| `image/heic` (CHECK) |
| `size_bytes` | integer not null | CHECK `BETWEEN 1 AND 15728640` (≤ 15 MB) |
| `taken_on` | date | null được |
| `uploaded_by` | uuid not null | FK `(tenant_id, uploaded_by)` → `users` |
| `created_at` | timestamptz not null | server đặt; không `updated_at` |

Metadata không nhạy cảm (ảnh là phần nhạy cảm, nằm ở object storage tại Việt Nam). **Không** thumbnail công khai; chỉ cấp URL ký ≤ 5 phút qua API có kiểm quyền + đồng ý, mỗi lần cấp ghi `customer.clinical_viewed`. Tối đa 50 ảnh mỗi khách (service, khóa `customers` `FOR UPDATE`). Index `customer_clinical_photos_customer_recent_idx (tenant_id, customer_id, created_at desc, id desc)`, `customer_clinical_photos_uploaded_by_idx (tenant_id, uploaded_by)`. Tải lên (S3-12h): `POST …/clinical/photos/uploads` cấp presigned POST cho đúng một key do server chọn `tenants/<tenant_id>/clinical/<customer_id>/incoming/<uploadId>` (≤ 5 phút, 1 byte–15 MB); key này **không bao giờ** lưu vào DB, không bao giờ được cấp URL đọc, và luôn bị xóa sau bước xác nhận (thành công hay lỗi). `POST …/clinical/photos` đọc object tải lên ngoài transaction, xác định loại theo nội dung, bỏ EXIF/XMP, ghi ảnh ở key cuối `…/<customer_id>/<photo_id>.<jpg|png|heic>`, rồi INSERT dòng + audit `customer.clinical_changed` trong một transaction (kiểm lại quyền, đồng ý, trần 50 với khóa `customers` `FOR UPDATE`); transaction lỗi thì xóa object cuối. Object chỉ được gọi khi không có transaction mở, trừ việc ký URL đọc (offline). Xóa: DELETE dòng + audit `customer.clinical_changed` cùng transaction, đối tượng trên storage xóa **best effort sau COMMIT** (idempotent; lỗi bỏ qua, không log key), theo khuôn logo branding, không qua outbox vì pub/sub outbox không bền; object mồ côi khi xóa lỗi không còn dòng nên không cấp URL được (dọn định kỳ là việc sau).

## 14. Dịch vụ & lịch (S4-01a; migration từ 0052: S4-02a, S4-02b, S4-03a, S4-03b, S4-03c, S4-05b)

Brief §8, §9, §12; US-BKG-01…18; Q-37…Q-44 (đã chốt 14/11/2026, dẫn theo mã); `permissions.md` §7.2 (PR S4-01b). Mười hai bảng mới và ba khóa `tenants.settings`. Không có ca làm, nghỉ (S5) (xem mục 15), liệu trình (Q-35), link chung không token (Q-38 (a)). Mọi bảng dưới đây: `tenant_id uuid not null`, `created_at`, `updated_at` (trừ bảng append-only: không `updated_at`), `UNIQUE (tenant_id, id)` trừ bảng PK tổng hợp, mọi FK là FK tổng hợp bắt đầu bằng `tenant_id`, ENABLE + FORCE RLS + policy `tenant_isolation` + GRANT cho `spa_app` trong cùng migration, trigger `refuse_truncate()`. Quyền theo role ở mục 2.2: `spa_platform`, `spa_gateway`, `spa_relay` không có quyền nào; **không có ngoại lệ RLS mới, không có hàm `SECURITY DEFINER` nào cho phần này** (trang công khai chạy `spa_app` + `withTenant(tenant từ Host)`). Thời gian lưu `timestamptz` UTC; giờ mở cửa là giờ treo tường `Asia/Ho_Chi_Minh`. Ghi chú tự do (`reason`, `internal_note`, `customer_note`, `reason` của ngày đóng cửa) và SĐT/tên liên hệ không vào log, audit, outbox, push (chỉ id + mã).

### `services` (S4-02a)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `name` | text not null | CHECK 1-120 ký tự; unique index `services_name_key (tenant_id, lower(name)) WHERE status = 'active'` |
| `category` | text | nhóm hiển thị, CHECK 1-60 khi khác null (story US-BKG-01; cook thêm, chỉ để gom nhóm) |
| `description` | text | CHECK ≤ 500 ký tự |
| `duration_minutes` | integer not null | CHECK `BETWEEN 5 AND 600 AND duration_minutes % 5 = 0` |
| `cleanup_minutes` | integer not null default 0 | CHECK `BETWEEN 0 AND 120` |
| `price_vnd` | integer | null được; CHECK `>= 0`; giá tham khảo chỉ để hiển thị (Q-42 (3a)), không tính tiền |
| `requires_doctor` | boolean not null default false | dịch vụ cần bác sỹ |
| `resource_kind` | text | null = không cần tài nguyên; `room` \| `bed` \| `machine` (CHECK) |
| `sort_order` | integer not null default 0 | |
| `status`, `archived_at` | text, timestamptz | `active` \| `archived` (CHECK); `CHECK (status = 'archived') = (archived_at IS NOT NULL)`. Không xóa cứng |
| `version` | integer not null default 1 | khóa lạc quan (`UPDATE … WHERE version = :v`, 0 dòng → 409 `VERSION_CONFLICT`); CHECK `services_version_positive` (`>= 1`). Migration 0059 (S4-05b) |
| `sample_key` | text | null = dịch vụ spa tự tạo; khác null = dịch vụ mẫu của khung mặc định (S16-02a, migration 0088): `facial_basic`, `head_spa`. CHECK `services_sample_key_format` (`~ '^[a-z][a-z0-9_]{0,39}$'`); unique index `services_sample_key (tenant_id, sample_key) WHERE sample_key IS NOT NULL` (kể cả bản đã lưu trữ). `spa_app` INSERT được (grant bảng) nhưng **không** UPDATE (không có trong quyền cột). **Link đặt lịch công khai (S16-11a)**: dịch vụ mẫu chỉ hiện và đặt được khi chủ spa đã sửa (`version > 1`) hoặc bật/đổi dòng ở cơ sở (`branch_services.updated_at > created_at`); xem `branch_services`. |
| `image_key` | text | null = chưa có ảnh; ảnh dịch vụ trên cổng khách (S28-02, migration 0122): `tenants/<tenant_id>/portal/<uuid>.<png\|jpg\|webp>`; CHECK `services_image_key_format` (khuôn `service_packages.image_key`, quyết định 97); GRANT UPDATE cột |

GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `name`, `category`, `description`, `duration_minutes`, `cleanup_minutes`, `price_vnd`, `requires_doctor`, `resource_kind`, `sort_order`, `status`, `archived_at`, `version`, `image_key` (S28-02), `updated_at`; không DELETE. Trần 300 dịch vụ mỗi tenant (service). Lịch cũ giữ `service_id` nên vẫn hiện đúng tên khi dịch vụ `archived`. Migration S4-02a; `version` migration 0059 (S4-05b).

### `branch_services` (S4-02a)

PK `(tenant_id, branch_id, service_id)`; FK `(tenant_id, branch_id)` → `branches`, `(tenant_id, service_id)` → `services`; `enabled` boolean not null default true; `duration_minutes`, `cleanup_minutes` integer null = theo dịch vụ (cùng CHECK miền như `services` khi khác null); `created_at`, `updated_at`. Dòng không có = cơ sở chưa bật dịch vụ; tắt = `enabled = false` (giữ ghi đè). Thời lượng hiệu lực = `coalesce(branch_services.duration_minutes, services.duration_minutes)`, tương tự dọn phòng; lịch lưu sẵn `ends_at`/`blocked_until` lúc tạo nên đổi cấu hình không dời lịch cũ. Unique index phụ để làm đích FK của `appointments` là chính PK. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `enabled`, `duration_minutes`, `cleanup_minutes`, `updated_at`; không DELETE. Index `(tenant_id, service_id)` (FK). Migration S4-02a. **Link đặt lịch công khai (S16-11a)**: dịch vụ mời khách đặt khi `s.status = 'active' AND bs.enabled AND (s.sample_key IS NULL OR s.version > 1 OR bs.updated_at > bs.created_at)` (`slots`, `hold`, `requests`, view đều theo luật này; trang nhân viên và app khách không đổi). Cảnh báo: backfill/migration chạm `branch_services.updated_at` hoặc `services.version` sẽ làm dịch vụ mẫu hiện trên link.

### `resources` (S4-02a)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` và `UNIQUE (tenant_id, branch_id, id)` (đích FK của `appointments`, `appointment_holds`) |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches`; bất biến (trigger `refuse_column_change('branch_id')`) |
| `name` | text not null | CHECK 1-100 ký tự; unique index `(tenant_id, branch_id, lower(name)) WHERE status = 'active'` |
| `kind` | text not null | `room` \| `bed` \| `machine` (CHECK) |
| `capacity` | integer not null default 1 | CHECK `BETWEEN 1 AND 20`; số lịch chồng nhau tối đa trên tài nguyên (1 = mỗi lúc một lịch, đúng US-BKG-02; lớn hơn dành cho phòng nhiều giường) |
| `status`, `archived_at` | text, timestamptz | như `services`. Không xóa cứng; lưu trữ khi còn lịch tương lai đang chiếm chỗ (`pending`, `confirmed`, `checked_in`, `in_progress`) hoặc giữ chỗ còn hạn (kể cả giữ giờ đề xuất của lịch `proposed`) → 409 `RESOURCE_IN_USE` (service, trong transaction đã khóa dòng `resources`, quyết định 34) |
| `version` | integer not null default 1 | khóa lạc quan như `services`; CHECK `resources_version_positive` (`>= 1`). Migration 0059 (S4-05b) |

GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `name`, `kind`, `capacity`, `status`, `archived_at`, `version`, `updated_at`; không DELETE. Trần 100 mỗi cơ sở (service). Migration S4-02a; `version` migration 0059 (S4-05b).

### `branch_opening_hours` (S4-02a)

PK `(tenant_id, branch_id, weekday, opens_at)`; FK `(tenant_id, branch_id)` → `branches`; `weekday` smallint (ISO 1 = thứ Hai … 7 = Chủ nhật, CHECK `BETWEEN 1 AND 7`); `opens_at`, `closes_at` time not null, CHECK `opens_at < closes_at` (không qua nửa đêm); `created_at`, `updated_at`. Nhiều khoảng một ngày được (US-BKG-02: tối đa 2, kiểm ở service); trigger `no_overlap` từ chối khoảng chồng khoảng khác cùng thứ của cơ sở (migration 0053 chọn mã 23P01, để tách với 23514 của các CHECK miền giá trị) và từ chối (P0002) khi cơ sở chưa có dòng `branch_booking_settings`, tuần tự hóa bằng khóa dòng `branch_booking_settings` của cơ sở (API tạo dòng mặc định trước khi ghi giờ). Ngày không có dòng = đóng cửa. GRANT `spa_app`: SELECT, INSERT, DELETE; UPDATE chỉ `closes_at`, `updated_at`. Migration 0053 (S4-02a2).

### `branch_closures` (S4-02a)

`id`, `tenant_id`, `branch_id` (FK `(tenant_id, branch_id)` → `branches`), `closed_on` date not null, `reason` text null (CHECK ≤ 200; không vào audit), `created_at`, `updated_at`. Unique `(tenant_id, branch_id, closed_on)`. GRANT `spa_app`: SELECT, INSERT, DELETE; UPDATE chỉ `reason`, `updated_at`. Migration 0053 (S4-02a2).

### `branch_booking_settings` (S4-02a)

PK `(tenant_id, branch_id)`, FK `(tenant_id, branch_id)` → `branches`; `min_lead_minutes` integer not null default 60 (CHECK `BETWEEN 0 AND 10080`); `max_advance_days` integer not null default 14 (CHECK `BETWEEN 1 AND 90`); `slot_step_minutes` integer not null default 15 (CHECK `IN (5, 10, 15, 30, 60)`); `auto_approve` boolean not null default false với **CHECK `auto_approve = false`** (US-BKG-18: thiết kế sẵn, tắt; bật cần chủ dự án quyết và một migration bỏ CHECK); CHECK `min_lead_minutes < max_advance_days * 1440`; `version` integer not null default 1 (khóa lạc quan, CHECK `branch_booking_settings_version_positive` `>= 1`, migration 0059 S4-05b): **một `version` dùng chung cho cấu hình đặt lịch, giờ mở cửa (`branch_opening_hours`) và ngày đóng cửa (`branch_closures`) của cơ sở** (một lần PUT ghi cả ba, tăng `version` của dòng này; API trả `version` 0 khi cơ sở chưa có dòng); `created_at`, `updated_at`. Cơ sở chưa có dòng = dùng mặc định trên (API tạo dòng khi ghi cấu hình lần đầu). GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `min_lead_minutes`, `max_advance_days`, `slot_step_minutes`, `version`, `updated_at` (không `auto_approve`); không DELETE. **Vì sao bảng riêng (quyết định 35):** quyền ghi là `booking.settings`, khác quyền sửa cơ sở; GRANT cột của `spa_app` trên `branches` giữ gọn như hiện nay; tránh đụng `branches` mà RBAC (mục 4) khóa theo thứ tự riêng. Phương án loại: thêm cột vào `branches`. Migration 0053 (S4-02a2).

### `branch_performers` (S4-02b)

PK `(tenant_id, branch_id, user_id)`; FK `(tenant_id, branch_id)` → `branches`, `(tenant_id, user_id)` → `users`; `is_doctor` boolean not null default false; `status` text not null default `active` (`active` \| `inactive`, CHECK); `created_at`, `updated_at`. Là **điểm khóa chống trùng** (quyết định 34) và cha của `staff_skills`. Người làm **khả dụng** khi `branch_performers.status = 'active'` **và** `users.status = 'active'` **và** còn gán role ở cơ sở (`user_branch_roles`, gồm role toàn chuỗi `branch_id` null); điều kiện đọc lúc truy vấn, không sao chép vào bảng này nên khóa/gỡ người không cần job đồng bộ. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `is_doctor`, `status`, `updated_at`; không DELETE. Trigger: đổi `is_doctor` true → false khi còn `staff_skills` của dịch vụ `requires_doctor` → 23514 (`PERFORMER_NOT_QUALIFIED`). Index `(tenant_id, user_id)` (FK). Migration S4-02b.

### `staff_skills` (S4-02b)

PK `(tenant_id, branch_id, user_id, service_id)`; FK tổng hợp `(tenant_id, branch_id, user_id)` → `branch_performers`, `(tenant_id, service_id)` → `services`; `created_at`, `updated_at`. Trigger `doctor_only` (BEFORE INSERT): dịch vụ `requires_doctor` chỉ nhận người `is_doctor` (23514 → 422 `PERFORMER_NOT_QUALIFIED`); trigger phụ trên `services` chặn đổi `requires_doctor` false → true khi còn kỹ năng của người không phải bác sỹ. Chống đua (cả ba trigger SECURITY INVOKER): INSERT kỹ năng đọc `services` rồi `branch_performers` bằng `FOR SHARE` (FK chỉ lấy KEY SHARE, không chặn đổi cờ); hai trigger đổi cờ tự khóa dòng của mình `FOR NO KEY UPDATE` trước rồi mới kiểm, trigger trên `services` còn khóa `FOR SHARE` các `branch_performers` đang giữ dịch vụ đó; thứ tự khóa luôn `services` → `branch_performers` nên không deadlock. GRANT `spa_app`: SELECT, INSERT, DELETE; không UPDATE. Index `(tenant_id, service_id)` (tìm người làm được dịch vụ). Migration S4-02b.

### `appointments` (S4-03a)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` và `UNIQUE (tenant_id, id, branch_id)` (đích FK giữ chỗ `proposal` cùng cơ sở, S4-03b) |
| `customer_id` | uuid not null | FK `(tenant_id, customer_id)` → `customers`; bất biến |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches`; bất biến |
| `service_id` | uuid not null | FK `(tenant_id, branch_id, service_id)` → `branch_services`; bất biến (đổi dịch vụ = hủy rồi tạo mới) |
| `performer_user_id` | uuid | FK `(tenant_id, branch_id, performer_user_id)` → `branch_performers`; CHECK `status IN ('rejected','cancelled') OR performer_user_id IS NOT NULL` (mọi lịch còn hiệu lực đều có người làm; chỉ `rejected`/`cancelled` được null). Lịch `pending` mới: server ghi người mong muốn, không có thì người gợi ý (trước khi khóa); người duyệt đổi được |
| `preferred_performer_user_id` | uuid | người khách chọn lúc đặt (cùng FK kiểu trên); chỉ để người duyệt thấy |
| `resource_id` | uuid | FK `(tenant_id, branch_id, resource_id)` → `resources (tenant_id, branch_id, id)`; loại khớp `services.resource_kind` do service kiểm trong transaction đã khóa |
| `starts_at`, `ends_at`, `blocked_until` | timestamptz not null | CHECK `starts_at < ends_at AND ends_at <= blocked_until`; `blocked_until` = `ends_at` + dọn phòng |
| `proposed_starts_at`, `proposed_ends_at`, `proposed_expires_at` | timestamptz | CHECK ba cột cùng null hoặc cùng có; `status = 'proposed'` thì phải có; có thì `proposed_starts_at < proposed_ends_at`. Khi khách xác nhận, server chép vào `starts_at`/`ends_at`/`blocked_until` rồi đặt ba cột về null (giờ gốc không giữ lại ở bảng này) |
| `status` | text not null | CHECK 9 mã: `pending`, `proposed`, `confirmed`, `rejected`, `checked_in`, `in_progress`, `completed`, `cancelled`, `no_show` (Q-37 (a); cạnh chuyển là dữ liệu của hàm thuần S4-04) |
| `source` | text not null | `booking_link` \| `staff` \| `customer_app` \| `walk_in` (CHECK `appointments_source`; `customer_app` thêm ở migration 0107, S12-01a, `booking_link_id` và `created_by` đều null theo `appointments_source_link`, `appointments_source_creator`; `walk_in` thêm ở migration 0139, S30-01a: lịch tạo tại quầy, bắt buộc `created_by`, `booking_link_id` null; quyết định 102) |
| `booking_link_id` | uuid | cột tạo ở S4-03a; **FK `appointments_booking_link_fk (tenant_id, booking_link_id, branch_id)` → `booking_links (tenant_id, id, branch_id)` thêm ở migration 0056 (S4-03b)** (gồm `branch_id`: lịch tạo từ link luôn ở đúng cơ sở của link; index `appointments_booking_link_idx (tenant_id, booking_link_id) WHERE booking_link_id IS NOT NULL`); `CHECK (source = 'booking_link') = (booking_link_id IS NOT NULL)`; là link mục đích `booking` đã tạo lịch |
| `created_by` | uuid | FK `(tenant_id, created_by)` → `users`; `CHECK (source IN ('staff','walk_in')) = (created_by IS NOT NULL)` (migration 0139; null khi khách tự đặt qua link hoặc app) |
| `customer_package_item_id` | uuid null | dòng gói nhân viên chọn, ưu tiên khi tự trừ (quyết định 102). FK `appointments_package_item_fk (tenant_id, customer_package_item_id)` → `customer_package_items (tenant_id, id)` `ON DELETE SET NULL (customer_package_item_id)`; CHECK `appointments_package_item_source`: `customer_package_item_id IS NULL OR source = 'walk_in'`; `spa_app` chỉ đặt được lúc INSERT (không UPDATE). Migration 0139 (S30-01a) |
| `customer_note` | text | CHECK ≤ 500 ký tự |
| `internal_note` | text | CHECK ≤ 1000 ký tự |
| `contact_name`, `contact_phone_e164` | text | tên/SĐT khách sửa trên form, **chỉ lưu kèm lịch**, không ghi `customers`/`customer_identities` (Q-42 (2a)). `contact_name` CHECK 1-200; `contact_phone_e164` CHECK `~ '^\+[1-9][0-9]{6,14}$'`. Lưu E.164 plain như `customer_identities.value` (quyết định 12), không tra cứu nên không cần `value_bidx`; DTO che `09xx xxx 123` khi thiếu `customer.phone.full` phủ khách; không log |
| `consent_text_version`, `consented_at` | text, timestamptz | Q-42 (4); cùng null hoặc cùng có; bắt buộc khi `source = 'booking_link'` (CHECK); `consent_text_version` khớp `^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$`; không phải đồng ý da/sức khỏe (Q-28) |
| `customer_not_notified` | boolean not null default false | "Chưa báo khách" (Q-41 (4)) |
| `idempotency_key` | text | CHECK 8-64 ký tự khi khác null; gửi lặp cùng khóa → một lịch (US-BKG-07; cook thêm) |
| `version` | integer not null default 1 | khóa lạc quan, CHECK `>= 1`; sửa/dời/duyệt `WHERE version = :v`, 0 dòng → 409 `VERSION_CONFLICT` |
| `created_at`, `updated_at` | timestamptz | |

Unique: `(tenant_id, booking_link_id) WHERE status IN ('pending','proposed') AND booking_link_id IS NOT NULL` (mỗi token một lịch đang mở → 409 `BOOKING_ALREADY_OPEN`); `(tenant_id, booking_link_id, idempotency_key) WHERE idempotency_key IS NOT NULL`. Index: `appointments_branch_day_idx (tenant_id, branch_id, starts_at)`, `appointments_performer_idx (tenant_id, performer_user_id, starts_at) WHERE performer_user_id IS NOT NULL`, `appointments_resource_idx (tenant_id, resource_id, starts_at) WHERE resource_id IS NOT NULL`, `appointments_customer_idx (tenant_id, customer_id, starts_at desc)`, `appointments_open_idx (tenant_id, branch_id, created_at) WHERE status IN ('pending','proposed')` (tab chờ duyệt, job SLA/hết hạn), `appointments_proposal_expiry_idx (tenant_id, proposed_expires_at) WHERE status = 'proposed'`, cùng index cho mọi FK còn lại (`service_id`, `preferred_performer_user_id`, `created_by`). GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `performer_user_id`, `preferred_performer_user_id`, `resource_id`, `starts_at`, `ends_at`, `blocked_until`, `proposed_starts_at`, `proposed_ends_at`, `proposed_expires_at`, `status`, `internal_note`, `customer_not_notified`, `version`, `updated_at` (không `tenant_id`, `branch_id`, `customer_id`, `service_id`, `source`, `booking_link_id`, `created_by`, `customer_note`, `contact_*`, `consent_*`, `idempotency_key`); không DELETE. Trigger `keys_final` (BEFORE UPDATE, `refuse_column_change('customer_id','branch_id','service_id','source','booking_link_id','created_by')`, 42501) giữ các cột bất biến cho mọi role, kể cả chủ bảng. Khung chiếm chỗ xem "Mô hình chiếm chỗ" dưới đây. Migration 0055 (S4-03a); FK `booking_link_id` (có `branch_id`) và index của nó: migration 0056 (S4-03b). Thêm migration 0107 (S12-01a): `appointments_customer_app_idempotency_key (tenant_id, customer_id, idempotency_key) WHERE source = 'customer_app' AND idempotency_key IS NOT NULL` (gửi lặp cùng khóa từ app → một lịch). Thêm migration 0139 (S30-01a): `appointments_package_item_idx (tenant_id, customer_package_item_id) WHERE customer_package_item_id IS NOT NULL`; cột `customer_package_item_id` không có quyền UPDATE và không nằm trong `keys_final` (hành động `SET NULL` của FK phải sửa được cột).

### `appointment_status_history` (S4-03a, append-only)

`id`, `tenant_id`, `appointment_id` (FK `(tenant_id, appointment_id)` → `appointments`), `from_status` text null (null ở dòng tạo lịch), `to_status` text not null (cùng 9 mã), `actor_kind` text not null (`user` \| `customer` \| `system`, CHECK), `actor_user_id` uuid null (FK `(tenant_id, actor_user_id)` → `users`; `CHECK (actor_kind = 'user') = (actor_user_id IS NOT NULL)`), `reason_code` text null (mã ASCII, CHECK `~ '^[a-z][a-z0-9_]{0,39}$'`; mã do hệ thống ghi: `proposal_expired`, `appointment_expired`, `appointment_auto_no_show` (Q-97)), `reason` text null (CHECK ≤ 300; lý do nhân viên nhập, không vào audit và không gửi khách), `created_at` timestamptz not null (mặc định `clock_timestamp()`, không `updated_at`). Index `(tenant_id, appointment_id, created_at, id)`, `(tenant_id, actor_user_id)` (FK). Mỗi chuyển trạng thái ghi một dòng trong cùng transaction (lịch nhân viên "xác nhận luôn" ghi hai dòng: tạo `pending`, rồi `confirmed`). GRANT `spa_app`: SELECT, INSERT theo cột (không `created_at`); `REVOKE UPDATE, DELETE`; trigger `append_only` (`refuse_update_delete()`) + `no_truncate` (`refuse_truncate()`) chặn mọi role kể cả chủ bảng. Migration 0055 (S4-03a).

### `appointment_holds` (S4-03b)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` |
| `kind` | text not null | `booking` (15 phút khi khách chọn giờ) \| `proposal` (giờ đề xuất) \| `portal` (15 phút, khách chọn giờ trong app; migration 0107, S12-01a) (CHECK `appointment_holds_kind`) |
| `customer_id` | uuid | chỉ có khi `kind = 'portal'`: CHECK `appointment_holds_kind_customer` `(kind = 'portal') = (customer_id IS NOT NULL)`; FK `appointment_holds_customer_fk (tenant_id, customer_id)` → `customers`. Hold `portal` không có `booking_link_id`/`appointment_id` (`appointment_holds_kind_booking_link`, `appointment_holds_kind_appointment`). `spa_app` được INSERT cột này (migration 0107) |
| `booking_link_id`, `appointment_id` | uuid | FK tổng hợp có `branch_id`: `appointment_holds_booking_link_fk (tenant_id, booking_link_id, branch_id)` → `booking_links (tenant_id, id, branch_id)`, `appointment_holds_appointment_fk (tenant_id, appointment_id, branch_id)` → `appointments (tenant_id, id, branch_id)` (giữ chỗ không lệch cơ sở của link/lịch, quyết định 37); CHECK `(kind = 'booking') = (booking_link_id IS NOT NULL)` và `(kind = 'proposal') = (appointment_id IS NOT NULL)` |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches` |
| `resource_id` | uuid | FK `(tenant_id, branch_id, resource_id)` → `resources` |
| `performer_user_id` | uuid not null | FK `(tenant_id, branch_id, performer_user_id)` → `branch_performers` |
| `starts_at`, `ends_at`, `blocked_until` | timestamptz not null | CHECK như `appointments` |
| `expires_at` | timestamptz not null | CHECK `appointment_holds_expiry_window`: `> created_at` và `<= created_at + 15 phút` (`booking`, `portal`) / `+ 24 giờ` (`proposal`). `booking` = lúc giữ + 15 phút; `proposal` = `min(lúc đề xuất + 24 giờ, giờ hẹn đề xuất)` (Q-43 (2)) |
| `released_at` | timestamptz | nhả sớm: đổi giờ, gửi yêu cầu, lịch rời `proposed`; giữ giá trị đầu (trigger `released_final` = `keep_once_set('released_at')`) |

Chiếm chỗ khi `released_at IS NULL AND expires_at > now()`. Unique `(tenant_id, booking_link_id) WHERE kind = 'booking' AND released_at IS NULL` (mỗi token một giữ chỗ), `(tenant_id, appointment_id) WHERE kind = 'proposal' AND released_at IS NULL`, `appointment_holds_open_customer_key (tenant_id, customer_id) WHERE kind = 'portal' AND released_at IS NULL` (mỗi khách một giữ chỗ portal đang sống; migration 0107). Index `(tenant_id, performer_user_id, starts_at)`, `(tenant_id, resource_id, starts_at) WHERE resource_id IS NOT NULL`, `(tenant_id, expires_at)` (job dọn), cùng index FK. **Dữ liệu tạm, không append-only** (quyết định 39): GRANT `spa_app` SELECT, INSERT theo cột (không `released_at`, `created_at`, `updated_at`), UPDATE chỉ `released_at`, `updated_at`, **DELETE**; trigger `delete_guard` = `refuse_live_delete('released_at', 'expires_at')` (migration 0018, mọi role) chỉ cho xóa dòng đã `released_at` hoặc đã hết hạn; `no_truncate`. Index thêm `appointment_holds_branch_idx (tenant_id, branch_id)`. `created_at` là `now()` của transaction: service tính `expires_at` bằng `now() + interval …` trong SQL, không bằng đồng hồ Node. Mọi thay đổi trạng thái đã có `appointment_status_history`. Migration 0056 (S4-03b).

### `booking_links` (S4-03b)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | `UNIQUE (tenant_id, id)` và `UNIQUE (tenant_id, id, branch_id)` (đích FK của giữ chỗ và lịch cùng cơ sở) |
| `customer_id` | uuid not null | FK `(tenant_id, customer_id)` → `customers` |
| `branch_id`, `conversation_id` | uuid not null | FK `(tenant_id, conversation_id)` → `conversations (tenant_id, id)` (migration 0094); `branch_id` = cơ sở của link, thuộc danh sách Zalo của tài khoản hội thoại, service kiểm lúc tạo (S15-05, M3, M10; trước S15-05 là FK tổng hợp có `branch_id`, quyết định 37); service kiểm thêm `conversations.customer_id = customer_id` và hội thoại 1-1 trong cùng transaction |
| `purpose` | text not null | `booking` \| `proposal` (CHECK) |
| `appointment_id` | uuid | FK `booking_links_appointment_fk (tenant_id, appointment_id, branch_id)` → `appointments (tenant_id, id, branch_id)` (link đề xuất cùng cơ sở với lịch, quyết định 37); `CHECK (purpose = 'proposal') = (appointment_id IS NOT NULL)` |
| `token_digest` | bytea not null | SHA-256 của token (≥ 32 byte ngẫu nhiên, chỉ hiện một lần trong nội dung tin); CHECK `octet_length = 32`; theo mẫu `user_credential_tokens` (mục 4). Không có cột chứa token thô |
| `expires_at` | timestamptz not null | CHECK `booking_links_expiry_window`: `> created_at` và `<= created_at + 7 ngày` (trần đời sống bearer token). `booking` = tạo + 7 ngày; `proposal` = `min(đề xuất + 24 giờ, giờ hẹn đề xuất)` (US-BKG-10) |
| `revoked_at` | timestamptz | thu hồi: tạo link `booking` thứ 4 (thu cái cũ nhất), hoặc `proposal` ngay khi lịch rời `proposed`; giữ giá trị đầu (trigger `revoked_final` = `keep_once_set('revoked_at')`) |
| `created_by` | uuid not null | FK `(tenant_id, created_by)` → `users` |
| `created_at`, `updated_at` | timestamptz | |

Unique `(tenant_id, token_digest)`; index `(tenant_id, customer_id, branch_id, purpose, created_at desc)` (đếm tối đa 3 link `booking` còn hạn), `(tenant_id, appointment_id) WHERE appointment_id IS NOT NULL`, `(tenant_id, conversation_id, branch_id)`, `(tenant_id, created_by)`. **Không xóa cứng** (quyết định 38): GRANT `spa_app` SELECT, INSERT (không `revoked_at`, `created_at`, `updated_at`), UPDATE chỉ `revoked_at`, `updated_at`, không DELETE; dòng hết hạn/thu hồi giữ làm bằng chứng nguồn lịch. Migration 0056 (S4-03b) cũng thêm FK `appointments_booking_link_fk (tenant_id, booking_link_id, branch_id)` → `booking_links (tenant_id, id, branch_id)` (cột đã có ở S4-03a). Tra theo token: `WHERE tenant_id = :tenant AND token_digest = :digest` trong `withTenant(tenant từ Host)`; token tenant khác, sai, hết hạn, thu hồi cho cùng một kết quả. `created_at` là `now()` của transaction: service tính `expires_at` bằng `now() + interval …` trong SQL. `no_truncate`. Migration 0056 (S4-03b).

### `tenants.settings` (khóa S4, zod, như mục 12; `spa_app` đã có UPDATE cột `settings`)

- `booking.publicEnabled`: bool, mặc định **false** khi thiếu khóa (Q-44 (a)); chỉ Chủ sở hữu hoặc `booking.settings` phạm vi `all` bật/tắt; audit `tenant.settings_changed`. Chỉ chặn link `booking`; link xác nhận đề xuất vẫn dùng được khi tắt (US-BKG-06).
- `booking.messageTemplates`: object bốn khóa `received`, `confirmed`, `proposed`, `rejected` (đã nhận yêu cầu, xác nhận, đề xuất, từ chối), mỗi mẫu ≤ 1000 ký tự; biến cho phép `{ten_khach}`, `{dich_vu}`, `{gio_hen}`, `{co_so}`, `{link}`, `{ly_do}` (biến khác bị từ chối); thiếu khóa = mẫu mặc định của nền tảng (Q-41 (1a)). Mẫu không chứa SĐT.
- `booking.consentTextVersion`: nhãn phiên bản văn bản ô đồng ý của trang công khai, khớp `^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$` như `clinical.consentTextVersion` (Q-42 (4)); nhãn, không phải nội dung; thiếu/sai = chưa cấu hình, trang công khai không nhận yêu cầu.
- `booking.startMode`: `step` hoặc `exact`, thiếu = `step`; PATCH `/api/tenant/booking` cần phạm vi `all`, audit `tenant.settings_changed` (`settingKeys` có `booking_start_mode`); chỉ ghi mã khóa, không ghi giá trị (S18, dự kiến).
- `booking.overlapPolicy`: `block` hoặc `staff_override`, thiếu = `block`; trang công khai luôn chống trùng; PATCH `/api/tenant/booking` cần phạm vi `all`, audit `tenant.settings_changed` (`settingKeys` có `booking_overlap_policy`); chỉ ghi mã khóa, không ghi giá trị (S18-02a).

### Mô hình chiếm chỗ (quyết định 36)

Một khung `[starts_at, blocked_until)` chiếm chỗ của **người làm** (`performer_user_id`) và, khi dịch vụ cần, của **tài nguyên** (`resource_id`, tối đa `capacity` lịch chồng nhau). Lịch `pending`, `confirmed`, `checked_in`, `in_progress` chiếm khung của chính nó; lịch `pending` chưa có người làm thì chiếm theo người làm mong muốn nếu có, ngược lại server gán người gợi ý (thứ tự xác định) trước khi khóa, nên lúc ghi luôn có đúng một người để khóa (khớp CHECK `performer_user_id` của `appointments`). Người làm bị chiếm chỗ **trên toàn tenant**: lịch ở cơ sở khác của cùng người làm cũng tính chồng lấn. Lịch `proposed` **nhả khung cũ** và chiếm khung đề xuất bằng một dòng `appointment_holds (kind = 'proposal')`; khi khách xác nhận hoặc lịch rời `proposed`, dòng giữ chỗ được nhả trong cùng transaction. Lịch `rejected`, `cancelled`, `no_show`, `completed` không chiếm chỗ. Lịch `pending` **không tự hết hạn** (Q-43 (1); ngoại lệ Q-97: qua hết ngày hẹn thì hệ thống tự đóng): chiếm khung cho tới khi có quyết định. Giữ chỗ `booking` còn hạn cũng chiếm chỗ. Kiểm chồng lấn là truy vấn `starts_at < :blocked_until AND blocked_until > :starts_at` trên lịch chiếm chỗ + giữ chỗ còn hạn, chạy sau khi đã khóa dòng (quyết định 34); không có ràng buộc DB tương đương.

### Rủi ro đã biết, chọn an toàn

Các điểm dưới đây cần chủ dự án quyết; chưa quyết thì làm theo phương án an toàn ghi ở đây, không tự trả lời thay.
- **Gộp khách (S3-11):** hồ sơ giữ lại đọc lịch hẹn theo `customer_id IN (kept, merged)` như mục 9 (lịch của hồ sơ đã gộp vẫn hiện, không đổi `customer_id` của lịch vì cột bất biến).
- **Token link nằm trong `messages.text`:** token là bearer có hạn (7 ngày với `booking`, tối đa 24 giờ với `proposal`) và thu hồi được (`revoked_at`); DB chỉ lưu digest; người đọc được hội thoại thấy token, nên rủi ro bị giới hạn bởi hạn và thu hồi.
- **Khóa chống trùng (follow-up S4-06):** FK chèn lịch/giữ chỗ lấy `KEY SHARE` trên `branch_performers`/`resources`; S4-06 khóa các dòng đó bằng `FOR NO KEY UPDATE` (không chặn `KEY SHARE` của FK, vẫn tuần tự hóa người ghi lịch; `spa_app` dưới RLS khóa được, đã chứng minh ở test S4-03b), thứ tự luôn `resources` → `branch_performers`.
- **`customer_note` có thể chứa SĐT do khách gõ:** hiển thị che SĐT khi thiếu `customer.phone.full` phủ khách (như `lastMessagePreview`, skill `tenant-data`); không log, không audit.

## 15. Ca làm, nghỉ, nhắc lịch (S5-01a; migration dự kiến 0061–0064: S5-02a, S5-02b, S5-03a, S5-03b; số thật kiểm trên origin/dev khi viết migration)

Cập nhật: 2026-12-09 (S16-06a: migration 0090, khóa người của ca/nghỉ/đổi ca theo users).

Brief §8, §9, §12; US-SHF-01…12, US-BKG-19…21. Mọi bảng mới dưới đây có `id uuid` khóa chính UUID v7, `tenant_id uuid not null`, `UNIQUE (tenant_id, id)`, `created_at`, `updated_at timestamptz not null default now()` (lịch sử append-only không có `updated_at`); mọi FK là FK tổng hợp bắt đầu bằng `tenant_id`, `ON DELETE RESTRICT`. ENABLE + FORCE RLS + policy `tenant_isolation` (USING + WITH CHECK theo `current_setting('app.tenant_id')::uuid`) + GRANT cho `spa_app` trong cùng migration, trigger `refuse_truncate()` trên từng bảng. Quyền theo role ở mục 2.2: `spa_platform`, `spa_gateway`, `spa_relay` **không có quyền nào**; không ngoại lệ RLS mới, không hàm `SECURITY DEFINER`. Truy cập qua `withTenant`, kiểm quyền + phạm vi ở server; thiếu quyền → 403, ngoài phạm vi hoặc tenant khác → 404. Thời gian `timestamptz` lưu UTC; ngày/giờ ca là giờ treo tường `Asia/Ho_Chi_Minh`, đổi sang UTC qua một hàm dùng chung, không cộng offset tay. Mọi ghi ca/nghỉ/lịch/giữ chỗ theo khóa của quyết định 40; audit/outbox cùng transaction, chỉ id + mã; ghi chú tự do (`reason`) không vào log, audit, outbox, push.

Phạm vi đã chốt: Q-45 (a) nhân viên xin đổi **ca của mình** sang mẫu/ngày khác, Quản lý duyệt, không cần đồng nghiệp; Q-46 (a) hoãn tự nhận lịch chưa gán, không thêm bảng/cột cho việc này. Q-47 nhắc 24h/2h trong 07:00–21:00 `Asia/Ho_Chi_Minh`, tôn trọng `opt_outs` khi bảng có; Q-48 (a) chỉ cảnh báo khi ca/nghỉ đổi, không tự hủy/đổi lịch, danh sách ảnh hưởng tính lúc truy vấn. Tổng quan rút gọn Q-29 (a) và Báo cáo Q-30 (a) dùng dữ liệu sẵn có, không doanh thu/kho, không bảng tổng hợp mới. Q-35 (liệu trình) và Q-27 (một Zalo nhiều cơ sở) **còn Mở**, chỉ dẫn chiếu `open-questions.md`.

### `shift_templates` (S5-02a)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | khóa và RLS theo quy tắc chung; thêm `UNIQUE (tenant_id, id, branch_id)` làm đích FK cùng cơ sở |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches (tenant_id, id)`; index `(tenant_id, branch_id)` |
| `name` | text not null | CHECK `char_length(name) BETWEEN 1 AND 60`; unique index `(tenant_id, branch_id, lower(name)) WHERE status = 'active'` |
| `preset_key` | text null | S16-04a, migration 0089: CHECK `shift_templates_preset_key_value` giới hạn `full_day`, `morning`, `afternoon`; unique index `shift_templates_preset_key (tenant_id, branch_id, preset_key) WHERE preset_key IS NOT NULL`, kể cả mẫu đã lưu trữ; `spa_app` chỉ INSERT, không UPDATE cột này |
| `status` | text not null default 'active' | CHECK `IN ('active','archived')`; mẫu đã dùng chỉ lưu trữ, ca đã xếp giữ nguyên giờ |
| `version` | integer not null default 1 | CHECK `>= 1`; khóa lạc quan, 0 dòng khi `WHERE version = :v` → 409 `VERSION_CONFLICT` |
| `created_at`, `updated_at` | timestamptz not null default now() | UTC |

GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `name`, `status`, `version`, `updated_at`; không DELETE. **C1** (S16-04a, thay B4 cho mẫu ca): `branch_booking_defaults_apply` tạo ba mẫu cho mỗi cơ sở mới: `full_day` — `Cả ngày` 08:00–20:00, `morning` — `Ca sáng` 08:00–14:00, `afternoon` — `Ca chiều` 14:00–20:00, mỗi mẫu một đoạn ở vị trí 1. Cả ngày khớp giờ B2; sáng + chiều phủ cả ngày. Không backfill cơ sở cũ; mẫu tự tạo có `preset_key` NULL. Đoạn ngoài giờ mở cửa chỉ cảnh báo. Audit `shift_template.changed` chỉ id + mã trường.

### `shift_template_segments` (S5-02a)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | `UNIQUE (tenant_id, id)` |
| `template_id`, `branch_id` | uuid not null | FK `(tenant_id, template_id, branch_id)` → `shift_templates (tenant_id, id, branch_id)`; index cùng bộ cột |
| `position` | smallint not null | CHECK `>= 1`; unique `(tenant_id, template_id, position)` cho thứ tự đoạn |
| `starts_local`, `ends_local` | time not null | giờ treo tường; CHECK `starts_local < ends_local`, mỗi đầu có `extract(second FROM …) = 0` và `extract(minute FROM …) % 5 = 0`, `ends_local < time '24:00'`; trong một ngày, không qua nửa đêm |
| `created_at`, `updated_at` | timestamptz not null default now() | UTC; dòng thay mới khi đổi đoạn |

Trigger `no_overlap` chặn các khoảng `[starts_local, ends_local)` chồng nhau cùng mẫu; tuần tự hóa bằng khóa dòng `shift_templates` cha trước khi kiểm. Service giữ khóa mẫu và thay đoạn (DELETE + INSERT) trong **cùng transaction** với tăng `shift_templates.version`, đảm bảo mẫu còn ít nhất một đoạn. GRANT `spa_app`: SELECT, INSERT, DELETE; không UPDATE.

Giới hạn `ends_local < time '24:00'` là có chủ đích: không cho ca kết thúc đúng 00:00 của ngày kế tiếp.

### `shifts` (S5-02b)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | `UNIQUE (tenant_id, id)`; mỗi dòng **một đoạn** ca |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches (tenant_id, id)` |
| `user_id` | uuid not null | FK `shifts_user_fk (tenant_id, user_id)` → `users (tenant_id, id)`; service chỉ nhận user `active` có role tại cơ sở hoặc role toàn chuỗi (C5, S16-06, như `staff_weekly_schedules`); người không phải người làm không vào khả dụng (quyết định 41 chỉ xét `branch_performers` active) |
| `template_id` | uuid null | FK `(tenant_id, template_id, branch_id)` → `shift_templates (tenant_id, id, branch_id)`; index cùng bộ cột khi khác null; mẫu nguồn, không đồng bộ giờ theo mẫu |
| `work_date` | date not null | ngày treo tường; CHECK `work_date = (starts_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date` và `work_date = (ends_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date` (cả hai đầu cùng ngày) |
| `starts_at`, `ends_at` | timestamptz not null | CHECK `starts_at < ends_at`; CHECK từng đầu `extract(epoch FROM …) % 300 = 0` (bước 5 phút, không giây lẻ); UTC từ đoạn giờ treo tường |
| `created_by` | uuid not null | FK `(tenant_id, created_by)` → `users (tenant_id, id)`; index `(tenant_id, created_by)` |
| `version` | integer not null default 1 | CHECK `>= 1`; sửa dùng khóa lạc quan |
| `created_at`, `updated_at` | timestamptz not null default now() | UTC |

Index `shifts_user_starts_idx (tenant_id, user_id, starts_at)` có tiền tố phục vụ FK `shifts_user_fk`, giữ `(tenant_id, branch_id, starts_at)`, `(tenant_id, branch_id, user_id)`. **Không exclusion constraint**: service kiểm chồng ca của cùng người trên toàn tenant dưới khóa quyết định 40, lỗi 409 `SHIFT_OVERLAP`. GRANT `spa_app`: SELECT, INSERT, DELETE (xóa ca hợp lệ vì ca là dữ liệu kế hoạch, qua service ghi audit `shift.changed`); UPDATE chỉ `starts_at`, `ends_at`, `version`, `updated_at`. UPDATE giờ chỉ trong cùng `work_date`, không cần và không cấp quyền cập nhật `work_date` cùng `starts_at`/`ends_at`; CHECK từ chối đầu giờ sang ngày khác. Đổi ngày/mẫu = thay dòng trong cùng transaction; sao chép/lặp tối đa 12 tuần bỏ ngày đã có ca, không ghi đè. Đổi/xóa ca vẫn lưu khi ảnh hưởng lịch cũ và trả id cảnh báo theo quyết định 41. Từ S16-05 dòng `shifts` là **ngoại lệ**: người có bất kỳ dòng `shifts` nào trong một ngày (ở bất kỳ cơ sở nào) thì lịch tuần mọi cơ sở của người đó ngày đó bị thay bằng các dòng này; xóa hết ca của ngày là trở về lịch tuần (quyết định 41, C3).

### `staff_weekly_schedules` (S16-04a, migration 0089)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | UUID v7; `staff_weekly_schedules_tenant_id_id_key UNIQUE (tenant_id, id)`; RLS theo tenant |
| `branch_id` | uuid not null | `staff_weekly_schedules_branch_fk (tenant_id, branch_id)` → `branches (tenant_id, id)` |
| `user_id` | uuid not null | `staff_weekly_schedules_user_fk (tenant_id, user_id)` → `users (tenant_id, id)`; index `staff_weekly_schedules_user_idx (tenant_id, user_id)` |
| `weekday` | smallint not null | CHECK `staff_weekly_schedules_weekday`: `BETWEEN 1 AND 7` (thứ Hai = 1, Chủ nhật = 7) |
| `template_id` | uuid null | NULL = nghỉ; `staff_weekly_schedules_template_fk (tenant_id, template_id, branch_id)` → `shift_templates (tenant_id, id, branch_id)`; index `staff_weekly_schedules_template_idx` cùng bộ cột khi khác NULL |
| `version` | integer not null default 1 | CHECK `staff_weekly_schedules_version_positive`: `>= 1`; khóa lạc quan |
| `created_at`, `updated_at` | timestamptz not null default now() | UTC |

`staff_weekly_schedules_day_key UNIQUE (tenant_id, branch_id, user_id, weekday)` đảm bảo một dòng mỗi ngày trong tuần của một nhân viên tại một cơ sở. **C2**: khi áp mặc định có 7 dòng cho mỗi cặp (cơ sở, nhân viên); ngày có `branch_opening_hours` dùng mẫu `full_day`, ngày đóng cửa có `template_id` NULL. Không có dòng nghĩa là chưa có lịch tuần, khác với dòng nghỉ. Role toàn chuỗi tính là có role ở mọi cơ sở đang hoạt động; role tại cơ sở khác không tính. FK trỏ tới `users`, không đòi `branch_performers`; xóa gán role vẫn giữ các dòng lịch tuần. Ở cơ sở `use_shifts = true` lịch tuần là khoảng được làm mặc định của người làm, tính lúc truy vấn từ đoạn mẫu hiện tại (kể cả mẫu đã lưu trữ), không sinh dòng `shifts` (S16-05, quyết định 41). Mọi API ghi lịch tuần sau này phải lấy khóa quyết định 40 trước khi ghi.

ENABLE + FORCE RLS, policy `tenant_isolation` chung và trigger `no_truncate` gọi `refuse_truncate()`. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `template_id`, `version`, `updated_at`; không DELETE. PUBLIC, `spa_platform`, `spa_gateway`, `spa_relay` không có quyền.

Hàm `public.staff_weekly_schedule_apply(p_branch_id uuid, p_user_id uuid) RETURNS integer` là **SECURITY INVOKER**, chủ `spa_migrator`, `search_path = pg_catalog, pg_temp`, chỉ `spa_app` có EXECUTE (PUBLIC và ba role còn lại không). Chạy dưới RLS của người gọi, không tự đặt context, không khối EXCEPTION. Thiếu/rỗng `app.tenant_id` → 42501 `STAFF_WEEKLY_CONTEXT_MISSING`; cơ sở không thấy hoặc không active → P0002 `STAFF_WEEKLY_BRANCH_UNKNOWN`; user không có role tại cơ sở hay toàn chuỗi → P0002 `STAFF_WEEKLY_ROLE_UNKNOWN`. Không có mẫu `full_day` đang active → trả 0, không ghi. Khi có mẫu, chèn ngày còn thiếu bằng `ON CONFLICT (tenant_id, branch_id, user_id, weekday) DO NOTHING`, trả số dòng đã chèn (0–7); không ghi đè lịch đã sửa, kể cả ngày nghỉ NULL.

### `branch_booking_settings.use_shifts` (S5-02b; bổ sung bảng mục 14)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `use_shifts` | boolean not null default false | thêm vào GRANT UPDATE cột của `spa_app`; cơ sở chưa có dòng cũng coi là false |

Quyền ghi `booking.settings` phủ cơ sở; dùng `version` hiện có, audit `branch.booking_settings_changed`. `false` không truyền tập ca/nghỉ vào `computeAvailableSlots`, kết quả khả dụng **y hệt S4**; `true` mới tính lịch tuần, ngoại lệ `shifts` và trừ nghỉ đã duyệt (quyết định 41). Bật/tắt chỉ cảnh báo, không đổi lịch cũ; xem quyết định 41. Cảnh báo thiếu ca (`shift-coverage`, mục checklist `no_shift`, `offToday = 'no_shift'`) coi người có lịch làm khi ngày đó có ca tại cơ sở hoặc không có ca ở đâu và lịch tuần khác NULL; `uncoveredDays` chỉ tính ngày cơ sở mở cửa (S16-05c).

### Khung mặc định của cơ sở mới (S16-02 / S16-04a / S27-03, migrations 0088 / 0089 / 0120)

Quyết định `docs/plan/decisions/2026-12-08-branch-defaults.md` (B1–B4), bổ sung C1/C2 ở S16-04a thay B4 cho mẫu ca và lịch tuần. Một định nghĩa duy nhất: hàm `public.branch_booking_defaults_apply(p_branch_id uuid, p_seed_services boolean) RETURNS void`, **SECURITY INVOKER** (`search_path = pg_catalog, pg_temp`, chủ `spa_migrator`, chỉ `spa_app` có `EXECUTE`; PUBLIC, `spa_platform`, `spa_relay`, `spa_gateway` không). Hàm chạy dưới RLS của người gọi, lấy tenant từ `app.tenant_id`, không `set_config`, không khối EXCEPTION, không savepoint.

- **B2** (luôn): dòng `branch_booking_settings` (đặt trước tối thiểu 60 phút, đặt xa tối đa 30 ngày, bước giờ 30 phút, `use_shifts` false, `auto_approve` false, `version` 1); 7 dòng `branch_opening_hours` 08:00–20:00 thứ 1..7; 2 `resources` `Giường 1`, `Giường 2` (kind `bed`, capacity 1).
- **B3** (khi `p_seed_services`): 2 dịch vụ mẫu của cả spa, `category` `Mẫu`, mô tả `Dịch vụ mẫu: sửa hoặc lưu trữ khi không dùng.`, không giá, không cần bác sỹ, `resource_kind` `bed`: `facial_basic` (`Mẫu - Chăm sóc da cơ bản`, 60 phút, thứ tự 1), `head_spa` (`Mẫu - Gội đầu dưỡng sinh`, 45 phút, thứ tự 2). Tenant đã có dịch vụ (kể cả đã lưu trữ) → 55000 `BOOKING_DEFAULTS_SERVICES_EXIST`.
- Luôn: khóa `FOR SHARE` các dịch vụ mẫu đang `active` rồi bật chúng cho cơ sở (`branch_services`, không ghi đè thời lượng). Dịch vụ mẫu đã lưu trữ không được bật ở cơ sở sau, không tạo trùng.
- **C1**: tạo ba `shift_templates` và ba `shift_template_segments` như mục mẫu ca ở trên; khóa preset cố định, tên tiếng Việt, id UUID v7.
- **C2**: sau khi tạo mẫu, gọi `staff_weekly_schedule_apply` một lần cho mỗi user có role toàn chuỗi hoặc tại cơ sở (DISTINCT user), tạo lịch tuần mặc định theo ngày mở cửa. Chủ sở hữu chuỗi đã được gán role trước lời gọi này trong `provision_tenant` (0088); 0089 không sửa hàm cấp tenant.
- **Kho** (S27-03, Q-96 (a), migration 0120; bước cuối của hàm, luôn chạy, kể cả khi gói không có tính năng kho): một dòng `warehouses` cho mỗi cơ sở mới: `name` `Kho chính`, `branch_id` = cơ sở, `is_default` true, `status` `active`, `version` 1, id UUID v7. Bỏ qua khi cơ sở đã có bất kỳ kho nào. Không bao giờ tạo kho tổng (`branch_id` null) và không đụng kho của cơ sở khác.
- Phần còn lại của **B4**: không tạo nhân viên, người thực hiện, kỹ năng hay ca cụ thể (`shifts`). Không ghi `portal_*` (không tự công bố lên app khách).
- Mã lỗi: thiếu/rỗng `app.tenant_id` → 42501 `BOOKING_DEFAULTS_CONTEXT_MISSING`; cơ sở không thấy dưới RLS hoặc không `active` → P0002 `BOOKING_DEFAULTS_BRANCH_UNKNOWN`; gọi lần hai cho một cơ sở → 23505 (khóa chính `branch_booking_settings`).
- Người gọi: `provision_tenant` (cơ sở đầu tiên, `true`, cùng transaction, trước audit `platform.tenant.created`); S16-02b: tạo cơ sở của `spa_app` (`false`, cùng transaction với audit `branch.created`). Mỗi lần chép (cả bộ mặc định, gồm kho `Kho chính`; không có action riêng cho kho) ghi một dòng audit riêng cùng transaction (S16-11b, migration 0091): `provision_tenant` → `platform.tenant.booking_defaults_applied` (actor `platform`, object `branch`, ngay sau khung, trước `platform.tenant.created`; ghi cả `platform_audit_logs`); tạo cơ sở của API → `branch.booking_defaults_applied` (actor `user`, object `branch`). Tenant mới vì vậy có 2 dòng audit nền tảng.
- **Không backfill** (B1; S27-03 cũng không tạo kho cho cơ sở cũ): cơ sở đã có giữ nguyên. Tenant tạo trước S16 thêm cơ sở mới thì có B2 nhưng không có dịch vụ mẫu (tenant đó không có `sample_key` nào).
- Test: `branch-booking-defaults.test.sql`, `staff-weekly-schedules.test.sql`, `platform-provisioning.test.ts`, `branch-lifecycle.test.ts`.

### `time_off_requests` (S5-03a)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | `UNIQUE (tenant_id, id)` |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches (tenant_id, id)`; cơ sở duyệt yêu cầu |
| `user_id` | uuid not null | FK `time_off_requests_user_fk (tenant_id, user_id)` → `users (tenant_id, id)`; service chỉ nhận user `active` có role tại cơ sở hoặc role toàn chuỗi (C5, S16-06, như `staff_weekly_schedules`); người không phải người làm không vào khả dụng (quyết định 41 chỉ xét `branch_performers` active) |
| `starts_at`, `ends_at` | timestamptz not null | CHECK `starts_at < ends_at`; service từ chối tạo trong quá khứ |
| `all_day` | boolean not null default false | cả ngày: service chuyển khoảng ngày địa phương thành `[00:00 ngày đầu, 00:00 sau ngày cuối)` UTC |
| `reason` | text null | CHECK `char_length(reason) <= 500`; ghi chú tự do, không đưa vào log/audit/outbox/push |
| `status` | text not null default 'pending' | CHECK `IN ('pending','approved','rejected','cancelled')`; tự hủy chỉ khi pending |
| `requested_by` | uuid not null | FK `(tenant_id, requested_by)` → `users (tenant_id, id)`; chính người xin hoặc Quản lý ghi nghỉ trực tiếp |
| `decided_by` | uuid null | FK `(tenant_id, decided_by)` → `users (tenant_id, id)` |
| `decided_at` | timestamptz null | CHECK cả hai cột quyết định cùng có khi `status IN ('approved','rejected')`, cùng null khi `pending` hoặc `cancelled` |
| `decision_reason` | text null | CHECK `char_length(decision_reason) <= 200`; CHECK `decision_reason IS NULL OR status = 'rejected'`; lý do từ chối tự do, không vào log/audit/outbox/push |
| `version` | integer not null default 1 | CHECK `>= 1`; duyệt cùng lúc chỉ một thắng; 409 `VERSION_CONFLICT` / `INVALID_TRANSITION` |
| `created_at`, `updated_at` | timestamptz not null default now() | UTC |

Index `(tenant_id, user_id, starts_at) WHERE status IN ('pending','approved')`, `(tenant_id, branch_id, status, starts_at)`, `(tenant_id, branch_id, user_id)`, `time_off_requests_user_idx (tenant_id, user_id)`, `(tenant_id, requested_by)`, `(tenant_id, decided_by) WHERE decided_by IS NOT NULL`. Chồng nghỉ còn hiệu lực (`pending|approved`) của một người **trên toàn tenant** kiểm ở service dưới khóa quyết định 40 → 409 `TIME_OFF_OVERLAP`; chỉ `approved` trừ khả dụng ở mọi cơ sở. `shift.register` chỉ tạo/hủy cho chính mình; `shift.manage` phủ cơ sở được duyệt/từ chối hoặc ghi nghỉ trực tiếp `approved`. Không tự đổi lịch khi duyệt; trả lịch bị ảnh hưởng. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `status`, `decided_by`, `decided_at`, `decision_reason`, `version`, `updated_at`; không DELETE. Lịch sử + audit `time_off.requested|decided|created_by_manager` cùng transaction, không chép `reason` hay `decision_reason`.

### `time_off_request_history` (S5-03a, append-only)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | `UNIQUE (tenant_id, id)` |
| `request_id` | uuid not null | FK `(tenant_id, request_id)` → `time_off_requests (tenant_id, id)` |
| `from_status` | text null | null ở dòng tạo; khi có CHECK `IN ('pending','approved','rejected','cancelled')` |
| `to_status` | text not null | CHECK cùng bốn mã trên |
| `actor_user_id` | uuid null | FK `(tenant_id, actor_user_id)` → `users (tenant_id, id)`; null khi hệ thống |
| `created_at` | timestamptz not null default clock_timestamp() | mốc server; **không `updated_at`** |

Index `(tenant_id, request_id, created_at, id)`, `(tenant_id, actor_user_id)`. Mỗi lần tạo/chuyển trạng thái ghi cùng transaction với yêu cầu. GRANT `spa_app`: SELECT, INSERT theo cột (không `created_at`); **REVOKE UPDATE, DELETE**; trigger `refuse_update_delete()` và `refuse_truncate()` chặn cả chủ bảng.

Bảng cố ý không có `branch_id`: phạm vi cơ sở được lọc bằng JOIN yêu cầu cha `time_off_requests`; lịch sử không chứa `decision_reason`.

### `shift_swap_requests` (S5-03a)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | `UNIQUE (tenant_id, id)` |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches (tenant_id, id)` |
| `user_id` | uuid not null | FK `shift_swap_requests_user_fk (tenant_id, user_id)` → `users (tenant_id, id)`; service chỉ nhận user `active` có role tại cơ sở hoặc role toàn chuỗi (C5, S16-06, như `staff_weekly_schedules`); người không phải người làm không vào khả dụng (quyết định 41 chỉ xét `branch_performers` active) |
| `source_work_date` | date not null | ngày nguồn treo tường `Asia/Ho_Chi_Minh`; yêu cầu cho toàn bộ ca của người xin tại cơ sở trong ngày này, không FK tới từng đoạn `shifts` |
| `target_work_date` | date not null | ngày đích theo `Asia/Ho_Chi_Minh` |
| `target_template_id` | uuid not null | FK `(tenant_id, target_template_id, branch_id)` → `shift_templates (tenant_id, id, branch_id)`; mẫu đích cùng cơ sở |
| `reason` | text null | CHECK `char_length(reason) <= 500`; ghi chú tự do, không vào log/audit/outbox/push |
| `status` | text not null default 'pending' | CHECK `IN ('pending','approved','rejected','cancelled')` |
| `decided_by` | uuid null | FK `(tenant_id, decided_by)` → `users (tenant_id, id)` |
| `decided_at` | timestamptz null | CHECK như nghỉ: hai cột quyết định cùng có khi `approved` hoặc `rejected`, cùng null khi `pending` hoặc `cancelled` |
| `decision_reason` | text null | CHECK `char_length(decision_reason) <= 200`; CHECK `decision_reason IS NULL OR status = 'rejected'`; lý do từ chối tự do, không vào log/audit/outbox/push |
| `version` | integer not null default 1 | CHECK `>= 1`; khóa lạc quan |
| `created_at`, `updated_at` | timestamptz not null default now() | UTC |

Index `(tenant_id, branch_id, user_id, source_work_date)`, `shift_swap_requests_user_idx (tenant_id, user_id)`, `(tenant_id, target_template_id, branch_id)`, `(tenant_id, branch_id, status, target_work_date)`, `(tenant_id, decided_by) WHERE decided_by IS NOT NULL`. Q-45 (a): người xin là `user_id`, đổi **toàn bộ ca ngày nguồn của chính mình tại cơ sở đó**, Quản lý phủ cơ sở duyệt, không có đồng nghiệp tham gia. Service kiểm người xin có ít nhất một dòng `shifts` cho `(branch_id, user_id, source_work_date)` cả lúc xin và lúc duyệt. Duyệt theo thứ tự: lấy khóa quyết định 40 → kiểm lại ca nguồn và mẫu đích đang active → DELETE mọi dòng `shifts` của người xin tại cơ sở trong `source_work_date` → INSERT các đoạn của `target_template_id` cho `target_work_date`, kiểm lại chồng ca trên toàn tenant → cập nhật trạng thái yêu cầu, lịch sử và audit. Tất cả trong **cùng transaction**; chồng → 409 `SHIFT_OVERLAP`, toàn bộ rollback, ca nguồn giữ nguyên và yêu cầu vẫn pending. Không tự đổi lịch hẹn; chỉ cảnh báo theo quyết định 41. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `status`, `decided_by`, `decided_at`, `decision_reason`, `version`, `updated_at`; không DELETE. Audit `shift_swap.requested|decided`, lịch sử và audit `shift.changed` cùng transaction; không chép `reason` hay `decision_reason`.

### `shift_swap_request_history` (S5-03a, append-only)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | `UNIQUE (tenant_id, id)` |
| `request_id` | uuid not null | FK `(tenant_id, request_id)` → `shift_swap_requests (tenant_id, id)` |
| `from_status` | text null | null ở dòng tạo; khi có CHECK `IN ('pending','approved','rejected','cancelled')` |
| `to_status` | text not null | CHECK cùng bốn mã trên |
| `actor_user_id` | uuid null | FK `(tenant_id, actor_user_id)` → `users (tenant_id, id)`; null khi hệ thống |
| `created_at` | timestamptz not null default clock_timestamp() | mốc server; **không `updated_at`** |

Index `(tenant_id, request_id, created_at, id)`, `(tenant_id, actor_user_id)`. GRANT `spa_app`: SELECT, INSERT theo cột (không `created_at`); **REVOKE UPDATE, DELETE**; trigger `refuse_update_delete()` và `refuse_truncate()` chặn cả chủ bảng. Ghi cùng transaction với mọi lần tạo/chuyển trạng thái, không chứa lý do tự do.

Bảng cố ý không có `branch_id`: phạm vi cơ sở được lọc bằng JOIN yêu cầu cha `shift_swap_requests`; lịch sử không chứa `decision_reason`.

### `appointment_reminders` (S5-03b)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | `UNIQUE (tenant_id, id)` |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches (tenant_id, id)` |
| `appointment_id` | uuid not null | FK `(tenant_id, appointment_id, branch_id)` → `appointments (tenant_id, id, branch_id)`; đích UNIQUE đã có ở mục 14 |
| `kind` | text not null | CHECK `IN ('reminder_24h','reminder_2h')` |
| `starts_at` | timestamptz not null | giờ hẹn lúc xếp nhắc, thành phần khóa idempotency |
| `due_at` | timestamptz not null | mốc gửi sau khi áp khung giờ Q-47 |
| `status` | text not null default 'queued' | CHECK `IN ('queued','sent','skipped','failed')`; luồng nhắc chỉ dùng `queued|skipped`, kết quả `sent|failed` suy từ `messages.send_status` |
| `reason_code` | text null | mã, không văn bản tự do; CHECK `~ '^[a-z][a-z0-9_]{0,39}$'` khi khác null |
| `sent_at` | timestamptz null | mốc gửi thành công |
| `outbound_message_id` | uuid null | tham chiếu mềm tới tin gửi, **không FK** vì `messages` partition |
| `created_at`, `updated_at` | timestamptz not null default now() | UTC |

**UNIQUE `(tenant_id, appointment_id, kind, starts_at)`**; index `(tenant_id, status, due_at)` (job quét), `(tenant_id, branch_id, due_at)`, `(tenant_id, appointment_id, branch_id)` (FK). GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `status`, `reason_code`, `sent_at`, `outbound_message_id`, `updated_at`; không DELETE. Chỉ nhắc lịch confirmed; kiểm lại trạng thái và giờ hẹn trước khi gửi, hủy/đổi trạng thái/dời giờ thì nhắc cũ không gửi; dời giờ tạo khóa giờ mới. Quay lại cùng giờ cũ dùng lại khóa hiện có, không tạo thêm tin trùng.

Cơ chế idempotency: job quét dùng `INSERT … ON CONFLICT (tenant_id, appointment_id, kind, starts_at) DO NOTHING`. Sender nhận một dòng đến hạn bằng `SELECT … FOR UPDATE SKIP LOCKED` trong transaction của `withTenant`; job BullMQ trên `send-<channel_account_id>` dùng `jobId` xác định `reminder:<reminder id>`, thêm trùng là no-op. Ghi `outbound_message_id` và `status` trong cùng transaction với enqueue. Khi retry sau crash, dòng có `status='queued'` được thêm lại bằng đúng `jobId` đó, không tạo tin trùng; chỉ chuyển status sang `skipped` khi không gửi.

Q-47: mốc 24h/2h, bỏ nhắc 24h đã qua; nhắc 2h chỉ khi còn ≥ 30 phút. Chỉ gửi 07:00–21:00 `Asia/Ho_Chi_Minh`; ngoài khung dời tới 07:00 tiếp theo nếu còn trước hẹn ≥ 30 phút, không thì skipped. Tôn trọng `opt_outs` khi bảng có (S5 không tạo bảng này); không có hội thoại trên tài khoản của cơ sở thì skipped, không tạo hội thoại. Mọi tin qua hàng đợi theo tài khoản `send-<channel_account_id>`, tuần tự, rate limit, ưu tiên tin giao dịch dưới chat tay và trên campaign; lỗi ghi failed, retry hữu hạn theo hàng đợi. Audit `appointment_reminder.queued|skipped` (actor system, chỉ id + mã); kết quả gửi `sent|failed` suy từ `messages.send_status` qua `outbound_message_id`, cột `status` chỉ dùng `queued|skipped`. Cờ bật/tắt từng loại và mẫu nhắc dùng `tenants.settings` cùng quyền UPDATE `settings` đã có, server yêu cầu `booking.settings` all, mặc định bật cả hai; không thêm bảng cấu hình mới.

### `appointments.performer_ack_at`, `appointments.performer_ack_by` (S5-03b; bổ sung bảng mục 14)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `performer_ack_at` | timestamptz null | mốc Đã nhận, UTC; bấm lại giữ mốc đầu |
| `performer_ack_by` | uuid null | FK `(tenant_id, performer_ack_by)` → `users (tenant_id, id)`; index `(tenant_id, performer_ack_by) WHERE performer_ack_by IS NOT NULL` |

CHECK `(performer_ack_at IS NULL) = (performer_ack_by IS NULL)`. Thêm **đúng hai cột này** vào GRANT UPDATE hiện có của `appointments`, giữ trigger `keys_final` và mọi cột bất biến ở mục 14. Server yêu cầu `appointment.view` phủ lịch và `performer_user_id = tôi`, người khác → 404; thao tác nhận idempotent. Server xóa **cả hai cột** trong cùng transaction khi đổi người làm hoặc dời giờ để nhận lại; audit `appointment.acknowledged` chỉ id, realtime chỉ người có quyền xem. Không thêm cơ chế tự nhận lịch chưa gán (Q-46 (a)).

## 16. Campaign (S6-01; migration từ 0066: S6-02, S6-03, S6-04)

Brief §10, §3, §6, §7; US-CMP-01…16; quyết định 42–48. Mọi bảng mới dưới đây có `id uuid` khóa chính UUID v7 (trừ `opt_outs`: PK `(tenant_id, customer_id)`, một dòng mỗi hồ sơ), `tenant_id uuid not null`, `UNIQUE (tenant_id, id)`, `created_at`, `updated_at timestamptz not null default now()` lưu UTC (lịch sử append-only không có `updated_at`, `created_at default clock_timestamp()`); mọi FK là FK tổng hợp bắt đầu bằng `tenant_id`, `ON DELETE RESTRICT`. ENABLE + FORCE RLS + policy `tenant_isolation` (USING + WITH CHECK theo `current_setting('app.tenant_id')::uuid`) + GRANT cho `spa_app` **trong cùng migration**, trigger `refuse_truncate()` trên từng bảng. Mọi cột mã lý do (`reason_code`) là mã, không văn bản tự do: CHECK `~ '^[a-z][a-z0-9_]{0,39}$'` khi khác null. Quyền theo role ở mục 2.3; cột `=` là cột `spa_app` có UPDATE (cùng `updated_at`), cột còn lại bất biến sau INSERT. Log, audit, outbox và payload job/realtime/push chỉ chứa id + mã: không tên khách, SĐT, nội dung mẫu, giá trị bộ lọc, lý do từ chối.

Phạm vi theo đề xuất của các câu Q-49…Q-57 (`open-questions.md`), cook không tự trả lời: theo đề xuất (b) của Q-49 cho S6 coi mọi khách là "chưa rõ kết bạn" (không cột kết bạn); theo đề xuất (a) của Q-50 người nhận cần hội thoại 1–1 trên đúng tài khoản gửi, không có thì `skipped` `no_thread`; theo đề xuất (1a), (2a), (3a), (4a) của Q-51 từ khóa opt-out cố định của nền tảng, không gửi tin xác nhận; theo đề xuất (a) của Q-52 cờ "Campaign cần duyệt" mặc định bật; theo đề xuất (a) của Q-53 ngưỡng tự tạm dừng; theo đề xuất (a) của Q-54 quy tắc chăm sóc tay; theo đề xuất (a) của Q-55 tenant chỉ siết; theo đề xuất (a) của Q-56 nội dung chỉ chữ + biến; theo đề xuất (a) của Q-57 bật theo gói (quyết định 48).

### `opt_outs` (S6-02)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `tenant_id`, `customer_id` | uuid not null | | **PK `(tenant_id, customer_id)`**; FK `(tenant_id, customer_id)` → `customers (tenant_id, id)` |
| `status` | text not null | = | CHECK `IN ('opted_out','opted_in')` |
| `source` | text not null | = | CHECK `IN ('customer_keyword','staff')` |
| `source_message_id`, `source_message_sent_at` | uuid, timestamptz null | = | cặp khóa tin khách gửi từ khóa; **không FK** (`messages` phân vùng theo `sent_at`); CHECK `(source_message_id IS NULL) = (source_message_sent_at IS NULL)`; CHECK `source <> 'customer_keyword' OR source_message_id IS NOT NULL` |
| `changed_by` | uuid null | = | FK `(tenant_id, changed_by)` → `users (tenant_id, id)`; null = hệ thống (từ khóa); CHECK `source <> 'staff' OR changed_by IS NOT NULL` |
| `changed_at` | timestamptz not null | = | mốc đổi trạng thái gần nhất |
| `created_at`, `updated_at` | timestamptz not null default now() | = (`updated_at`) | UTC |

Index `(tenant_id, changed_by) WHERE changed_by IS NOT NULL`. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ cột `=`; không DELETE. Ghi bằng `INSERT … ON CONFLICT (tenant_id, customer_id) DO UPDATE` dưới khóa `customers` `FOR NO KEY UPDATE` của hồ sơ (quyết định 42: `customers` → `opt_outs`), cùng transaction với `opt_out_events`, audit `customer.opt_out_changed` (id + mã) và outbox. Hiệu lực theo chuỗi gộp và nhận lại theo quyết định 44; hook `reminderOptedOut` của nhắc lịch (S5) đọc bảng này.

### `opt_out_events` (S6-02, append-only)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `id`, `tenant_id` | uuid not null | | `UNIQUE (tenant_id, id)` |
| `customer_id` | uuid not null | | FK `(tenant_id, customer_id)` → `customers (tenant_id, id)` |
| `action` | text not null | | CHECK `IN ('opted_out','opted_in')` |
| `source` | text not null | | CHECK `IN ('customer_keyword','staff')` |
| `reason_code` | text not null | | CHECK `IN ('keyword','customer_request','entered_by_mistake')`; CHECK `(source = 'customer_keyword') = (reason_code = 'keyword')` |
| `actor_user_id` | uuid null | | FK `(tenant_id, actor_user_id)` → `users (tenant_id, id)`; null = hệ thống; CHECK `(source = 'staff') = (actor_user_id IS NOT NULL)` |
| `source_message_id`, `source_message_sent_at` | uuid, timestamptz null | | như `opt_outs`; CHECK cặp; CHECK `(source = 'customer_keyword') = (source_message_id IS NOT NULL)` |
| `created_at` | timestamptz not null default clock_timestamp() | | **không `updated_at`** |

**UNIQUE `(tenant_id, source_message_id)` WHERE `source_message_id IS NOT NULL`** (bộ phát hiện từ khóa chạy lại sự kiện `message.received` không ghi trùng). Index `(tenant_id, customer_id, created_at, id)`, `(tenant_id, actor_user_id) WHERE actor_user_id IS NOT NULL`. GRANT `spa_app`: SELECT, INSERT theo cột (không `created_at`); **REVOKE UPDATE, DELETE**; trigger `refuse_update_delete()` + `refuse_truncate()` chặn cả chủ bảng.

### `segments` (S6-03)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `id`, `tenant_id` | uuid not null | | `UNIQUE (tenant_id, id)` |
| `branch_id` | uuid null | | FK `(tenant_id, branch_id)` → `branches (tenant_id, id)`; **null = toàn spa** (cần `campaign.create` `all`) |
| `name` | text not null | = | CHECK `char_length(name) BETWEEN 1 AND 120` |
| `filter` | jsonb not null | = | bộ lọc theo schema zod có phiên bản (chỉ id/mã/khoảng ngày, không văn bản tự do, không SĐT); CHECK `jsonb_typeof(filter) = 'object'` và `octet_length(filter::text) <= 32768` (migration 0105, S18-06a; trước đó 8192); v2 thêm `includeCustomerIds`/`excludeCustomerIds`/`onlyIncluded`, đọc được cả v1 và v2 |
| `filter_version` | smallint not null | = | CHECK `>= 1`; phiên bản schema của `filter` |
| `status` | text not null default 'active' | = | CHECK `IN ('active','archived')` |
| `archived_at` | timestamptz null | = | CHECK `(status = 'archived') = (archived_at IS NOT NULL)` |
| `created_by` | uuid not null | | FK `(tenant_id, created_by)` → `users (tenant_id, id)` |
| `version` | integer not null default 1 | = | CHECK `>= 1`; khóa lạc quan, 409 `VERSION_CONFLICT` |
| `created_at`, `updated_at` | timestamptz not null default now() | = (`updated_at`) | UTC |

**Unique index `(tenant_id, branch_id, name)` `NULLS NOT DISTINCT` WHERE `status = 'active'`** (PostgreSQL 16; hai segment toàn spa cùng tên cũng trùng). Index `(tenant_id, branch_id, status)`, `(tenant_id, created_by)`. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ cột `=`; không DELETE (đã dùng thì lưu trữ). Sửa segment đang được campaign `scheduled|running` dùng → 409 `SEGMENT_IN_USE` (kiểm ở service, campaign giữ `filter_snapshot`). Audit `segment.changed` (id, hành động, mã trường lọc đổi; không giá trị).

### `campaigns` (S6-03; S7-03a, migration 0075)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `id`, `tenant_id` | uuid not null | | `UNIQUE (tenant_id, id)`, **`UNIQUE (tenant_id, id, branch_id)`** (đích FK của `booking_links`), **`UNIQUE (tenant_id, id, channel_account_id)`** (đích FK của `campaign_recipients` tới migration 0097; nay không còn FK trỏ tới) |
| `branch_id`, `channel_account_id` | uuid not null | | FK `(tenant_id, channel_account_id)` → `channel_accounts (tenant_id, id)` (S15-08, migration 0097; trước đó gồm `branch_id`, mục 19 "FK đổi"): `channel_account_id` = Zalo chính, luôn thuộc `campaign_channel_accounts` (trigger `link_primary_account`); FK `(tenant_id, branch_id)` → `branches`; service chỉ nhận tài khoản `active` |
| `kind` | text not null default 'broadcast' | | CHECK `IN ('broadcast','event','drip','reactivation')` (S7-03a) |
| `name` | text not null | = | CHECK `char_length(name) BETWEEN 1 AND 120` |
| `status` | text not null default 'draft' | = | CHECK `IN ('draft','pending_approval','scheduled','running','paused','auto_paused','completed','cancelled','rejected')`; chuyển theo "Máy trạng thái" dưới đây |
| `segment_id` | uuid null | = | FK `(tenant_id, segment_id)` → `segments (tenant_id, id)`; segment cùng cơ sở hoặc toàn spa: **kiểm ở service**; CHECK `kind <> 'broadcast' OR segment_id IS NOT NULL`, `coalesce(trigger->>'type','') <> 'segment_entry' OR segment_id IS NOT NULL` |
| `template` | text null | = | CHECK `(kind = 'broadcast') = (template IS NOT NULL)`, `char_length(template) BETWEEN 1 AND 1000`; biến `{ten_khach}`, `{co_so}`, `{link_dat_lich}` (theo đề xuất (a) của Q-56); không log/audit nội dung |
| `trigger` | jsonb null | = | zod `campaignTriggerSchema` phân biệt theo `type` (bảng dưới); CHECK `(kind = 'broadcast') = (trigger IS NULL)`; khi khác null phải là object, `octet_length(trigger::text) <= 4096` |
| `steps` | jsonb null | = | mảng `{delayDays: integer 0..60, template: string 1..1000}`; CHECK `(kind = 'broadcast') = (steps IS NULL)`; khi khác null: mảng dài 1..5, `octet_length(steps::text) <= 16384`; `drip` ≥ 2 bước; `event`/`reactivation` đúng 1 bước với `delayDays = 0`; không log/audit nội dung mẫu |
| `filter_snapshot` | jsonb null | = | bản chụp `segments.filter` lúc duyệt/lên lịch (quyết định 45); CHECK object và `octet_length(filter_snapshot::text) <= 32768` khi khác null (migration 0105, S18-06a; trước đó 8192); bản chụp có thể chứa v2 với `includeCustomerIds`/`excludeCustomerIds`/`onlyIncluded` |
| `filter_version` | smallint null | = | phiên bản của `filter_snapshot`; CHECK `(filter_snapshot IS NULL) = (filter_version IS NULL)` |
| `rules_snapshot` | jsonb null | = | bản chụp `tenants.settings.campaign` lúc duyệt; CHECK object khi khác null |
| `starts_at` | timestamptz null | = | broadcast: giờ bắt đầu ở tương lai và trong khung gửi (service, 422 `OUTSIDE_SEND_WINDOW`); campaign liên tục: gửi duyệt ghi mốc tạm để thỏa CHECK, duyệt lần đầu thay bằng giờ kích hoạt, duyệt lại giữ giờ bắt đầu đã duyệt; CHECK `starts_at IS NOT NULL OR status IN ('draft','cancelled')` |
| `ends_at` | timestamptz null | = | CHECK `kind <> 'broadcast' OR ends_at IS NULL`, `kind = 'broadcast' OR ends_at IS NOT NULL OR status IN ('draft','rejected','cancelled')`, `ends_at > starts_at`; service giới hạn ≤ 90 ngày từ lúc kích hoạt; gia hạn = sửa → duyệt lại |
| `segment_baseline_at`, `last_tick_at` | timestamptz null | = | tick ghi, không tăng `version`; mỗi chuyển vào `running` đặt `segment_baseline_at` về null (quyết định 51) |
| `created_by` | uuid not null | | FK `(tenant_id, created_by)` → `users (tenant_id, id)` |
| `approved_by`, `approved_at` | uuid, timestamptz null | = | FK `(tenant_id, approved_by)` → `users`; người lên lịch khi tắt duyệt; CHECK cặp cùng null/khác null |
| `rejection_reason` | text null | = | CHECK `char_length <= 500`; CHECK `status <> 'rejected' OR rejection_reason IS NOT NULL`; chỉ người tạo và người duyệt thấy; **không vào log, audit, outbox** |
| `paused_by` | uuid null | = | FK `(tenant_id, paused_by)` → `users`; null = hệ thống |
| `pause_reason` | text null | = | CHECK `IN ('manual','error_rate','channel_down','tenant_suspended')`; CHECK `(status IN ('paused','auto_paused')) = (pause_reason IS NOT NULL)`, `status <> 'paused' OR pause_reason = 'manual'`, `status <> 'auto_paused' OR pause_reason <> 'manual'` |
| `paused_at` | timestamptz null | = | CHECK `(pause_reason IS NULL) = (paused_at IS NULL)` |
| `edited_since_approval` | boolean not null default false | = | sửa khi `paused|auto_paused` đặt true; tiếp tục thẳng chỉ khi false |
| `completed_at`, `cancelled_at` | timestamptz null | = | CHECK `(status = 'completed') = (completed_at IS NOT NULL)`, `(status = 'cancelled') = (cancelled_at IS NOT NULL)` |
| `link_origin` | text null | = | S6-09a (migration 0071): origin của request duyệt/lên lịch (`http(s)://host[:cổng]`, không path; không khớp thì null), CHECK `link_origin IS NULL OR link_origin ~ '^https?://[a-z0-9.-]+(:[0-9]{1,5})?$'`; worker S6-09c dùng để tạo link đặt lịch của campaign trên đúng tên miền tenant |
| `version` | integer not null default 1 | = | CHECK `>= 1`; mọi chuyển trạng thái/sửa dùng `WHERE version = :v` (409 `VERSION_CONFLICT`) |
| `created_at`, `updated_at` | timestamptz not null default now() | = (`updated_at`) | UTC |

`campaignTriggerSchema` (S7-03a): mỗi object có `type` tương ứng và các tham số sau; API kiểm biên bằng zod.

| `type` | Tham số |
| --- | --- |
| `appointment_completed` | `{serviceIds: uuid[1..50] \| null, delayMinutes: integer 60..43200}`; null = mọi dịch vụ |
| `birthday` | `{}` |
| `new_customer` | `{delayMinutes: integer 60..10080}` |
| `segment_entry` | `{}` |
| `reactivation` | `{inactiveDays: integer 30..365}`; mặc định 60 |

CHECK tương thích `kind`/`trigger.type`: `event` → `appointment_completed|birthday|new_customer`; `drip` → ba mã đó + `segment_entry`; `reactivation` → chỉ `reactivation`. `steps` JSONB **thay bảng `campaign_steps`**; sửa `steps`/`trigger` khi chạy → `pending_approval`, lượt dở theo bản duyệt lại (quyết định 50).

CHECK đã duyệt: `status NOT IN ('scheduled','running','paused','auto_paused','completed') OR (rules_snapshot IS NOT NULL AND approved_at IS NOT NULL AND (segment_id IS NULL OR filter_snapshot IS NOT NULL))`. Index `(tenant_id, branch_id, status)` (danh sách, đếm tối đa 5 campaign `scheduled|running` mỗi cơ sở), `(tenant_id, status, starts_at)` (job bắt đầu), `(tenant_id, segment_id)`, `(tenant_id, created_by)`, `(tenant_id, channel_account_id, status)` (tự tạm dừng theo tài khoản). GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ cột `=`; không DELETE. Trigger: `branch_id`, `channel_account_id`, `kind`, `created_by` bất biến (cột không có GRANT UPDATE; trigger chặn cả chủ bảng). Người duyệt khác người tạo khi bật duyệt (theo đề xuất (a) của Q-52): kiểm ở service. Audit `campaign.created`, `campaign.config_changed` (mã trường), `campaign.approved`, `campaign.rejected`, `campaign.stopped` (actor `system` khi tự tạm dừng).

### `campaign_status_history` (S6-03, append-only)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `id`, `tenant_id` | uuid not null | | `UNIQUE (tenant_id, id)` |
| `campaign_id` | uuid not null | | FK `(tenant_id, campaign_id)` → `campaigns (tenant_id, id)` |
| `from_status` | text null | | null ở dòng tạo; khi có CHECK cùng 9 mã của `campaigns.status` |
| `to_status` | text not null | | CHECK cùng 9 mã |
| `actor_user_id` | uuid null | | FK `(tenant_id, actor_user_id)` → `users (tenant_id, id)`; **null = hệ thống** |
| `reason_code` | text null | | mã (`manual`, `error_rate`, `channel_down`, `tenant_suspended`, `edited`, …), CHECK regex chung; không chứa lý do từ chối |
| `created_at` | timestamptz not null default clock_timestamp() | | **không `updated_at`** |

Index `(tenant_id, campaign_id, created_at, id)`, `(tenant_id, actor_user_id) WHERE actor_user_id IS NOT NULL`. Mỗi chuyển trạng thái ghi cùng transaction với `campaigns`. Cố ý không có `branch_id`: phạm vi lọc bằng JOIN `campaigns`. GRANT `spa_app`: SELECT, INSERT theo cột (không `created_at`); **REVOKE UPDATE, DELETE**; trigger `refuse_update_delete()` + `refuse_truncate()`.

### `campaign_recipients` (S6-04a, migration 0069; S7-03b, migration 0076; S7-03c, migration 0077)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `id`, `tenant_id` | uuid not null | | `UNIQUE (tenant_id, id)`; `id` là `recipientId` của job `campaign.send` |
| `campaign_id`, `channel_account_id` | uuid not null | | FK `(tenant_id, campaign_id)` → `campaigns (tenant_id, id)` và FK `(tenant_id, campaign_id, channel_account_id)` → `campaign_channel_accounts` (S15-08, migration 0097; trước đó → `campaigns (tenant_id, id, channel_account_id)`) |
| `customer_id` | uuid not null | | FK `(tenant_id, customer_id)` → `customers (tenant_id, id)`; hồ sơ giữ lại lúc điều phối |
| `enrollment_id` | uuid null | | null = broadcast; FK `campaign_recipients_enrollment_fk (tenant_id, enrollment_id, campaign_id)` → `campaign_enrollments (tenant_id, id, campaign_id)` |
| `step_no` | smallint not null default 1 | | CHECK `step_no BETWEEN 1 AND 5`, `enrollment_id IS NOT NULL OR step_no = 1` |
| `due_at` | timestamptz null | | CHECK `(enrollment_id IS NULL) = (due_at IS NULL)`; mốc bước, không dời khi bước trước bị bỏ |
| `conversation_id` | uuid null | = | FK `(tenant_id, conversation_id, channel_account_id)` → `conversations (tenant_id, id, channel_account_id)` (`conversations_message_account_key`): hội thoại 1–1 trên đúng tài khoản gửi; CHECK `status = 'skipped' OR conversation_id IS NOT NULL OR (status = 'pending' AND enrollment_id IS NOT NULL)` (S7-03b thay constraint, không sửa 0069); feeder ghi khi tới hạn, broadcast không đổi |
| `status` | text not null default 'pending' | = | CHECK `IN ('pending','queued','sent','failed','skipped')`; do lõi ghi (quyết định 46); `queued → pending` khi tạm dừng/ngoài khung giờ |
| `reason_code` | text null | = | mã (`frequency_cap`, `opted_out`, `open_conversation`, `recent_contact`, `no_thread`, `outside_window`, `campaign_cancelled`, `blocked`, …), CHECK regex chung; CHECK `status NOT IN ('skipped','failed') OR reason_code IS NOT NULL` |
| `message_id`, `message_sent_at` | uuid, timestamptz null | = | cặp khóa dòng `messages` tạo trong `campaign.send` (quyết định 43); **không FK** (`messages` phân vùng); CHECK cặp cùng null/khác null |
| `queued_at` | timestamptz null | = | mốc vào hàng đợi gần nhất (đếm trần tần suất, quyết định 42); CHECK `status NOT IN ('queued','sent') OR queued_at IS NOT NULL` |
| `decided_at` | timestamptz null | = | mốc kết quả cuối; CHECK `(status IN ('sent','failed','skipped')) = (decided_at IS NOT NULL)` |
| `replied_at` | timestamptz null | = | CHECK `replied_at IS NULL OR status = 'sent'` |
| `created_at`, `updated_at` | timestamptz not null default now() | = (`updated_at`) | UTC |

Chống trùng người nhận bằng hai unique index một phần của migration 0076 (quyết định 42); S7-03c (migration 0077) bỏ constraint toàn phần `campaign_recipients_campaign_customer_key`:

- `campaign_recipients_broadcast_key (tenant_id, campaign_id, customer_id) WHERE enrollment_id IS NULL`.
- `campaign_recipients_step_key (tenant_id, campaign_id, enrollment_id, step_no) WHERE enrollment_id IS NOT NULL`.

Broadcast dùng `ON CONFLICT (tenant_id, campaign_id, customer_id) WHERE enrollment_id IS NULL`; dạng không có predicate bị PostgreSQL từ chối với SQLSTATE `42P10`.

Các bước khác nhau của cùng enrollment và các enrollment khác nhau của cùng khách/campaign cùng tồn tại; trùng enrollment/bước vẫn bị chặn. Migration 0077 không backfill hay sửa dữ liệu: recipient S6 giữ nguyên id, `enrollment_id`/`due_at`/`replied_at` null, `step_no = 1`; danh tính tin broadcast theo UUID v5 không đổi. Chỉ khôi phục unique toàn phần khi không có nhóm `(tenant_id, campaign_id, customer_id)` nào có nhiều recipient, sau khi dừng ghi recipient. FK enrollment và FK hội thoại theo đúng tài khoản gửi, CHECK, RLS, ACL và hai unique index một phần được giữ nguyên. Migration 0076 cấp thêm UPDATE `conversation_id`, `replied_at`; `enrollment_id`, `step_no`, `due_at` vẫn bất biến với `spa_app`. Phase này chưa bật luồng ghi recipient chạy liên tục.

Index `(tenant_id, campaign_id, status)` (nạp dần, số liệu, danh sách), `(tenant_id, customer_id, queued_at) WHERE status IN ('queued','sent')` (trần tần suất), `(tenant_id, conversation_id, channel_account_id) WHERE conversation_id IS NOT NULL` (FK), `(tenant_id, message_id) WHERE message_id IS NOT NULL` (settle kết quả gửi); thêm `(tenant_id, campaign_id, due_at) WHERE status = 'pending' AND enrollment_id IS NOT NULL`, `(tenant_id, campaign_id, step_no, status)`, `(tenant_id, conversation_id, message_sent_at) WHERE status = 'sent'`. Cố ý không có `branch_id`: phạm vi lọc bằng JOIN `campaigns`. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ cột `=`; không DELETE. Tên khách chỉ hiện khi có `customer.view` phủ khách, SĐT luôn che.

### `campaign_enrollments` (S7-03a, migration 0075; S7-03b, migration 0076)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `id`, `tenant_id` | uuid not null | | UUID v7 cho `id`; `UNIQUE (tenant_id, id)`, `UNIQUE (tenant_id, id, campaign_id)` (đích FK của recipient) |
| `campaign_id` | uuid not null | | FK `(tenant_id, campaign_id)` → `campaigns (tenant_id, id)` |
| `customer_id` | uuid not null | | FK `(tenant_id, customer_id)` → `customers (tenant_id, id)`; hồ sơ giữ lại lúc tạo lượt |
| `source_key` | text not null | | CHECK `source_key ~ '^(customer\|birthday:[0-9]{4})$'`; `birthday:<YYYY>` hoặc `customer` (quyết định 50). Migration 0076 thêm CHECK `campaign_enrollments_source_trigger`: `(trigger_type = 'birthday') = (source_key LIKE 'birthday:%')`; sinh nhật dùng khóa theo năm, mọi trigger khác dùng `customer` |
| `trigger_type` | text not null | | CHECK `IN ('appointment_completed','birthday','new_customer','segment_entry','reactivation')` |
| `appointment_id` | uuid null | | FK `(tenant_id, appointment_id)` → `appointments (tenant_id, id)`; CHECK `(trigger_type = 'appointment_completed') = (appointment_id IS NOT NULL)` |
| `anchor_at` | timestamptz not null | | mốc `completed` ở `appointment_status_history`, `customers.created_at`, đầu khung gửi hoặc lúc vào, tùy nguồn |
| `status` | text not null default 'active' | = | CHECK `IN ('active','completed','stopped','excluded')` |
| `stop_reason` | text null | = | CHECK `IN ('opted_out','replied','booked','left_segment','merged','appointment_reverted','rebooked','campaign_ended','campaign_cancelled','steps_changed','baseline')`, `(status IN ('stopped','excluded')) = (stop_reason IS NOT NULL)`, `status <> 'excluded' OR stop_reason = 'baseline'`, `status <> 'stopped' OR stop_reason <> 'baseline'` |
| `current_step` | smallint not null default 1 | = | CHECK `current_step BETWEEN 1 AND 5` |
| `ended_at` | timestamptz null | = | CHECK `(status = 'active') = (ended_at IS NULL)` |
| `version` | integer not null default 1 | = | CHECK `>= 1`; sửa dùng `WHERE version = :v` |
| `created_at`, `updated_at` | timestamptz not null default now() | = (`updated_at`) | UTC |

**UNIQUE `campaign_enrollments_source_key (tenant_id, campaign_id, source_key, customer_id)`**. Index `(tenant_id, campaign_id, status, current_step)`, `(tenant_id, customer_id) WHERE status = 'active'`, `(tenant_id, appointment_id) WHERE appointment_id IS NOT NULL`, `(tenant_id, campaign_id, created_at)`. Không có `branch_id`: phạm vi lọc qua JOIN `campaigns`. Migration 0075: `ENABLE` + `FORCE ROW LEVEL SECURITY`, policy `tenant_isolation` với `USING` và `WITH CHECK` `tenant_id = current_setting('app.tenant_id')::uuid`, trigger `no_truncate` gọi `refuse_truncate()`; GRANT tường minh cho `spa_app`: SELECT, INSERT, UPDATE chỉ cột `=`; không DELETE/TRUNCATE, không cấp quyền cho `PUBLIC`, `spa_platform`, `spa_gateway`, `spa_relay`. Đây là bảng trạng thái có thể cập nhật, không phải append-only.

### `booking_links.campaign_id` (S6-04; bổ sung bảng mục 14)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `campaign_id` | uuid null | | FK `booking_links_campaign_fk` `(tenant_id, campaign_id, branch_id)` → `campaigns (tenant_id, id, branch_id)`: link cùng cơ sở với campaign; CHECK `booking_links_campaign_purpose` `campaign_id IS NULL OR purpose = 'booking'`; index `booking_links_campaign_idx` `(tenant_id, campaign_id, branch_id) WHERE campaign_id IS NOT NULL` |

Thêm `campaign_id` vào GRANT INSERT của `spa_app`; **không** UPDATE cột này; giữ quyết định 37, 38 và trigger `revoked_final`. Link tạo trong `campaign.send` cùng transaction với tin (quyết định 43), hạn 7 ngày, chỉ token digest; không tính vào trần 3 link (quyết định 47). Migration 0070 (S6-04b); FK validated with the owner's SELECT revoked, as 0056.

### `tenants.settings.campaign` (S6-04, zod; `spa_app` đã có UPDATE cột `settings`)

| Khóa | Kiểu | Mặc định | Biên (chỉ siết, theo đề xuất (a) của Q-55) |
| --- | --- | --- | --- |
| `sendWindowStart`, `sendWindowEnd` | `HH:MM` giờ `Asia/Ho_Chi_Minh` | `08:00`, `20:00` | cả hai trong 08:00–20:00, `start < end` |
| `maxPerCustomer7d` | integer | 2 | 1–2 |
| `autoPauseErrorPct` | integer | 10 | 5–10 |
| `approvalRequired` | boolean | true (theo đề xuất (a) của Q-52) | |

Ngoài biên → 422. Chỉ Chủ sở hữu (quyền settings sẵn có) ghi; audit `tenant.settings_changed` với mã khóa `campaign.*`. Áp theo quyết định 45.

### `plans.features` giá trị `campaign` (S6-04; bổ sung bảng mục 3)

Giá trị mới `campaign` trong `plans.features` (text[] sẵn có); không đổi schema. Theo quyết định 48.

### Máy trạng thái `campaigns.status`

| Từ | Sang | Ai |
| --- | --- | --- |
| `draft`, `rejected` | `pending_approval`, `scheduled` | người tạo (`scheduled` chỉ khi được lên lịch thẳng, US-CMP-04) |
| `pending_approval` | `scheduled`, `rejected` | người có `campaign.approve` theo US-CMP-04 |
| `scheduled` | `running` | hệ thống (tới `starts_at`) |
| `scheduled`, `running` | `paused` | `campaign.create` hoặc `campaign.approve` phủ cơ sở |
| `running` | `auto_paused`, `completed` | hệ thống |
| `paused`, `auto_paused` | `scheduled`, `running` | chỉ khi `edited_since_approval = false` (về `scheduled` nếu chưa tới `starts_at`) |
| `paused`, `auto_paused` | `pending_approval` | mọi sửa nội dung, đối tượng hay quy tắc |
| mọi trạng thái chưa cuối | `cancelled` | `campaign.create` hoặc `campaign.approve` phủ cơ sở; người nhận `pending` → `skipped` `campaign_cancelled` |

Ghi chú: campaign `scheduled` không bị tự tạm dừng khi kênh rớt hay tenant bị tạm ngưng (chưa gửi gì). Tới `starts_at`, job điều phối kiểm lại; nếu kênh rớt hoặc tenant bị tạm ngưng thì chuyển `scheduled` → `running` → `auto_paused` với `pause_reason` `channel_down`/`tenant_suspended` trước khi gửi bất kỳ tin nào.

Trạng thái cuối: `completed`, `cancelled`. Chuyển sai → 409 `INVALID_TRANSITION`; mỗi chuyển ghi `campaign_status_history` + audit cùng transaction.

## 17. Kho (S8-01; S8-03a: migration 0079; S8-03b: migration 0080; S8-04a: migration 0081; S8-04b; S8-05: migration 0084)

Brief §11, §4, §5; US-INV-01…14; quyết định 54–66; câu hỏi Q-71, Q-73, Q-75, Q-76, Q-77 theo đề xuất (a), **mặc định, chưa xác nhận bởi chủ dự án**; Q-72 (b), Q-74 (b) đã chốt.

Quy ước mục này (ngoài quy ước chung đầu file): `id uuid` PK UUID v7 (trừ bảng có PK ghép nêu riêng), `tenant_id uuid not null`, `UNIQUE (tenant_id, id)`, `created_at`, `updated_at timestamptz not null default now()` UTC; bảng append-only chỉ có `created_at default clock_timestamp()`. Mọi FK là FK tổng hợp bắt đầu bằng `tenant_id`, `ON DELETE RESTRICT`. ENABLE + FORCE RLS + policy `tenant_isolation` (TO public, USING + WITH CHECK `current_setting('app.tenant_id')::uuid`) cùng migration; `spa_platform`, `spa_gateway`, `spa_relay` không quyền; `refuse_truncate()` trên mọi bảng. Số lượng `numeric(14,3)` theo **đơn vị gốc** của sản phẩm (quyết định 56); hệ số đặt `numeric(14,6)`. Text có CHECK độ dài (`1–n` = `char_length BETWEEN 1 AND n`, `≤ n` = `char_length <= n`). **Không có cột giá nào** (Q-77 (a)). Cột `=` = `spa_app` được UPDATE. Migration: S8-03a (0079: `products`, `product_units`, `suppliers`), S8-03b (0080: `warehouses`, `service_material_norm_sets`, `service_material_norms`, `inventory_settings`, `stock_min_levels`), S8-04a (0081: `stock_documents`, `stock_auto_deduction_claims`, `stock_pending_issues`, `stock_pending_issue_resolutions`, index lịch sử lịch hẹn), S8-04b (0082: `stock_movements`, kiểm tra cặp transfer, guard đơn vị gốc), S8-04c (0083: `stock_lots`, `stock_balances`, hàm definer), S8-05 (0084: `purchase_orders`, `purchase_order_lines`, cột liên kết sổ, kind `inventory_alert`).

| Brief §11 | Bảng |
| --- | --- |
| `product` | `products` (+ `product_units` quy đổi đơn vị) |
| `warehouse` | `warehouses` |
| `supplier` | `suppliers` |
| `purchase_order` + dòng | `purchase_orders`, `purchase_order_lines` (S8-01b) |
| `stock_movement` | `stock_movements` (+ đầu phiếu `stock_documents`) |
| `stock_balance` | `stock_balances` (+ `stock_lots` một hạn mỗi lô) |
| `service_bom` (định mức dịch vụ) | `service_material_norms` (+ `service_material_norm_sets`) |

```mermaid
erDiagram
  products ||--o{ product_units : "quy đổi"
  branches |o--o{ warehouses : "kho cơ sở (null = kho tổng)"
  services ||--o| service_material_norm_sets : "bộ định mức"
  service_material_norm_sets ||--o{ service_material_norms : "dòng"
  products ||--o{ service_material_norms : "vật tư"
  warehouses ||--o{ stock_min_levels : "mức tối thiểu"
  products ||--o{ stock_min_levels : "mức tối thiểu"
  warehouses ||--o{ stock_documents : "phiếu"
  stock_documents ||--o{ stock_movements : "dòng sổ"
  stock_documents |o--o| stock_documents : "reverses"
  warehouses ||--o{ stock_movements : "sổ"
  products ||--o{ stock_movements : "sổ"
  products ||--o{ stock_lots : "lô"
  stock_lots ||--o{ stock_balances : "tồn theo lô"
  warehouses ||--o{ stock_balances : "tồn"
  appointments |o--o{ stock_documents : "tự trừ"
  customer_orders |o--o| stock_documents : "xuất bán"
  customer_orders ||--o{ stock_documents : "khách trả"
  appointments ||--o| stock_auto_deduction_claims : "claim tự trừ"
  appointments ||--o{ stock_pending_issues : "thiếu hàng"
  stock_pending_issues ||--o| stock_pending_issue_resolutions : "xử lý"
  stock_pending_issue_resolutions |o--o| stock_documents : "trừ lại"
  users ||--o{ stock_documents : "người ghi"
  suppliers ||--o{ purchase_orders : "đơn đặt hàng"
  warehouses ||--o{ purchase_orders : "kho nhận"
  purchase_orders ||--|{ purchase_order_lines : "dòng"
  products ||--o{ purchase_order_lines : "đặt"
  purchase_order_lines |o--o{ stock_movements : "nhận hàng"
  products {
    uuid id PK
    text code
    text kind
    text base_unit
    text status
    bigint sale_price_vnd
  }
  warehouses {
    uuid id PK
    uuid branch_id
    boolean is_default
  }
  stock_documents {
    uuid id PK
    text code
    text kind
    text source
    uuid reverses_document_id
    uuid customer_order_id
  }
  stock_movements {
    uuid id PK
    uuid document_id FK
    text kind
    numeric_14_3 quantity
    text lot_code
    bigint unit_cost_vnd
    text supplier_lot_code
  }
  stock_lots {
    uuid product_id PK
    text lot_code PK
    date expiry_date
    bigint unit_cost_vnd
    text supplier_lot_code
  }
  stock_balances {
    uuid warehouse_id PK
    uuid product_id PK
    text lot_code PK
    numeric_14_3 quantity
  }
  stock_auto_deduction_claims {
    uuid tenant_id PK, FK
    uuid appointment_id PK, FK
    timestamptz created_at
  }
  purchase_orders {
    uuid id PK
    text code
    uuid warehouse_id FK
    text status
  }
  purchase_order_lines {
    uuid id PK
    uuid purchase_order_id FK
    numeric_14_3 ordered_quantity
    numeric_14_3 received_quantity
  }
```

### `products` (S8-03a)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `code` | text not null | = | 1–40; unique `(tenant_id, lower(code))` (→ 409 `PRODUCT_CODE_TAKEN`) |
| `name` | text not null | = | 1–200 |
| `category` | text null | = | ≤ 60; nhóm tự do, gợi ý từ giá trị đã có; không bảng nhóm |
| `kind` | text not null | | CHECK `IN ('retail','consumable')`; **bất biến** |
| `base_unit` | text not null | = | 1–20; trigger `base_unit_guard` (`products_base_unit_guard()`, S8-04b): đổi khi đã có dòng `stock_movements` → raise `check_violation` constraint `products_base_unit_locked` |
| `status`, `archived_at` | text not null, timestamptz null | = | CHECK `status IN ('active','archived')`; CHECK `(status = 'archived') = (archived_at IS NOT NULL)` |
| `version` | int not null default 1 | = | khóa lạc quan |
| `sale_price_vnd` | bigint null | = | 0..2147483647 (CHECK `products_sale_price_range`); chỉ sản phẩm `retail` được đặt giá (CHECK `products_sale_price_retail_only`: `kind = 'retail' OR sale_price_vnd IS NULL`); đọc với `inventory.manage`, ghi `inventory.manage`@`all`; `consumable` có giá → 422 `SALE_PRICE_CONSUMABLE` |
| `image_key` | text null | = | ảnh sản phẩm trên cổng khách (S28-02, migration 0122): `tenants/<tenant_id>/portal/<uuid>.<png\|jpg\|webp>`; CHECK `products_image_key_format` (khuôn `service_packages.image_key`, quyết định 97); ghi bằng GRANT UPDATE cột, không backfill |
| `created_by` | uuid not null | | FK → `users` |

Index `(tenant_id, status, lower(name))`. Không lưu trữ sản phẩm khi còn `purchase_order_lines` thuộc đơn `draft`, `approved` hoặc `partially_received` (409 `PURCHASE_ORDER_OPEN`); trước hết hủy đơn nháp/đã duyệt hoặc đóng thiếu đơn đã duyệt/nhận một phần theo máy trạng thái. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ cột `=` (gồm `updated_at`, `sale_price_vnd`, `image_key`); không DELETE. Tên constraint theo tiền tố `products_`; CHECK `products_sale_price_range`, `products_sale_price_retail_only` (S25-01), `products_image_key_format` (S28-02).

### `product_units` (S8-03a)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `product_id` | uuid not null | | FK → `products` |
| `name` | text not null | | 1–20; unique `(tenant_id, product_id, lower(name))` (→ 422 `UNIT_NAME_DUPLICATE`; trùng `base_unit` cũng 422, kiểm ở API) |
| `factor` | numeric(14,6) not null | | CHECK `> 0`; số đơn vị gốc trong 1 đơn vị này |

Thay cả bộ khi sửa sản phẩm. GRANT `spa_app`: SELECT, INSERT, DELETE; **không UPDATE**. Tên constraint theo tiền tố `product_units_`. Dòng sổ chụp hệ số nên xóa/đổi đơn vị không đổi phiếu cũ.

### `suppliers` (S8-03a)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `name` | text not null | = | 1–200 |
| `contact_name` | text null | = | ≤ 100 |
| `phone_e164` | text null | = | CHECK `^\+[1-9][0-9]{6,14}$` |
| `email` | text null | = | ≤ 200 |
| `note` | text null | = | ≤ 1000 |
| `status`, `archived_at`, `version` | như `products` | = | |

Liên hệ không vào log/audit/outbox. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ cột `=` (gồm `updated_at`); không DELETE. Tên constraint theo tiền tố `suppliers_`.

### `warehouses` (S8-03b)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `branch_id` | uuid null | | **null = kho tổng** (chỉ phạm vi `all`, quyết định 60); FK `(tenant_id, branch_id)` → `branches`; **bất biến** (không trong GRANT UPDATE) |
| `name` | text not null | = | 1–100 |
| `is_default` | boolean not null default false | = | CHECK `NOT is_default OR (branch_id IS NOT NULL AND status = 'active')` |
| `status`, `archived_at`, `version` | như `products` | = | |

Unique một phần `(tenant_id, branch_id) WHERE is_default` (một kho mặc định mỗi cơ sở; đổi mặc định: bỏ cũ rồi đặt mới, cùng transaction); unique `(tenant_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'), lower(name))`. Cơ sở `archived` không nhận kho mới (API 422 `BRANCH_ARCHIVED`). Không lưu trữ kho nhận còn được đơn `draft`, `approved` hoặc `partially_received` tham chiếu (409 `PURCHASE_ORDER_OPEN`); hủy đơn nháp/đã duyệt hoặc đóng thiếu đơn đã duyệt/nhận một phần theo máy trạng thái trước. Lưu trữ kho còn tồn ≠ 0 vẫn trả 409 `WAREHOUSE_NOT_EMPTY` (API khóa kho `FOR UPDATE` rồi `SUM(stock_balances.quantity)`). GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `name`, `is_default`, `status`, `archived_at`, `version`, `updated_at` (`updated_at` thuộc GRANT); không DELETE.

### `service_material_norm_sets` (S8-03b)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `tenant_id`, `service_id` | uuid not null | | **PK `(tenant_id, service_id)`**; FK → `services` |
| `version` | int not null default 1 | = | khóa lạc quan cho "thay cả bộ", không chạm `services.version` (booking) |
| `updated_by` | uuid not null | = | FK → `users` |
| `updated_at` | timestamptz not null | = | |

GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `version`, `updated_by`, `updated_at` (`updated_at` thuộc GRANT).

### `service_material_norms` (S8-03b)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `service_id` | uuid not null | | FK `(tenant_id, service_id)` → `service_material_norm_sets` |
| `product_id` | uuid not null | | FK → `products`; phải `consumable` + `active` lúc ghi (API 422 `NORM_INVALID`) |
| `quantity` | numeric(14,3) not null | | CHECK `> 0` |

Unique `(tenant_id, service_id, product_id)`; tối đa 50 dòng mỗi dịch vụ (API). Thay bộ = khóa set `FOR UPDATE`, kiểm `version`, DELETE + INSERT. GRANT `spa_app`: SELECT, INSERT, DELETE; không UPDATE.

### `inventory_settings` (S8-03b)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `tenant_id` | uuid not null | | **PK**; một dòng, chưa có dòng = mặc định |
| `auto_deduct_enabled` | boolean not null default false | = | |
| `auto_deduct_enabled_at` | timestamptz null | = | mốc bật; mỗi lần tắt→bật đặt mốc mới; CHECK `NOT auto_deduct_enabled OR auto_deduct_enabled_at IS NOT NULL` |
| `expiry_alert_days` | int not null default 30 | = | CHECK `BETWEEN 7 AND 180` |
| `require_second_approver` | boolean not null default false | = | |
| `version`, `updated_by`, `updated_at` | int, uuid, timestamptz | = | |

Ghi bằng `INSERT … ON CONFLICT (tenant_id) DO UPDATE` có điều kiện `version`. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `auto_deduct_enabled`, `auto_deduct_enabled_at`, `expiry_alert_days`, `require_second_approver`, `version`, `updated_by`, `updated_at` (`updated_at` thuộc GRANT).

### `stock_min_levels` (S8-03b)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `tenant_id`, `warehouse_id`, `product_id` | uuid not null | | **PK `(tenant_id, warehouse_id, product_id)`**; FK → `warehouses`, `products` |
| `min_quantity` | numeric(14,3) not null | = | CHECK `>= 0` |
| `updated_by`, `version` | uuid, int | = | |

GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ `min_quantity`, `updated_by`, `version`, `updated_at` (`updated_at` thuộc GRANT); DELETE (bỏ mức).

### `stock_documents` (S8-04a, append-only)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `code` | text not null | | 1–30; unique `(tenant_id, code)`; app sinh `<PN\|XT\|CK\|KK\|HU\|DP\|XB\|TH>-<yyMMdd giờ VN>-<4 ký tự base32>`, trùng thì sinh lại ≤ 3 lần |
| `kind` | text not null | | CHECK `IN ('receipt','sale_issue','sale_return','consumption','transfer','stocktake','disposal','reversal')`; `sale_issue` chỉ ghi khi bán sản phẩm trong đơn (S25-03), `source = 'manual'`; `sale_return` (S33-03a, migration 0140) = hàng khách trả nhập lại, `source = 'manual'`, không tạo tay, không đảo tay (409 `REVERSAL_NOT_ALLOWED`) |
| `source` | text not null | | CHECK `IN ('manual','auto_deduct','auto_retry','purchase_receipt')`; CHECK `source NOT IN ('auto_deduct','auto_retry') OR (kind = 'consumption' AND appointment_id IS NOT NULL)`; CHECK `source <> 'purchase_receipt' OR kind = 'receipt'` |
| `warehouse_id` | uuid not null | | FK → `warehouses` |
| `dest_warehouse_id` | uuid null | | FK → `warehouses`; CHECK `(kind = 'transfer') = (dest_warehouse_id IS NOT NULL)`, CHECK `dest_warehouse_id <> warehouse_id` |
| `appointment_id` | uuid null | | FK → `appointments`; CHECK `appointment_id IS NULL OR kind = 'consumption'` |
| `reverses_document_id` | uuid null | | FK → `stock_documents`; CHECK `(kind = 'reversal') = (reverses_document_id IS NOT NULL)` |
| `customer_order_id` | uuid null | | S25-03a (0116): FK tổng hợp `(tenant_id, customer_order_id)` → `customer_orders(tenant_id, id)` (`stock_documents_customer_order_fk`, RESTRICT); CHECK `stock_documents_sale_order_rule` `(kind IN ('sale_issue','sale_return')) = (customer_order_id IS NOT NULL)` (mở rộng ở 0140); unique một phần `stock_documents_sale_order_key` `(tenant_id, customer_order_id) WHERE kind = 'sale_issue'` (một đơn một phiếu xuất bán); index một phần `stock_documents_sale_return_idx` `(tenant_id, customer_order_id) WHERE kind = 'sale_return'` (một đơn nhiều phiếu trả); `spa_app` chỉ INSERT |
| `idempotency_key`, `request_hash` | text null | | 1–100; `request_hash` = sha256 thân yêu cầu; CHECK cặp cùng null/không null |
| `actor_kind` | text not null | | CHECK `IN ('user','system')`; CHECK `(actor_kind = 'user') = (created_by IS NOT NULL)` |
| `created_by` | uuid null | | FK → `users` |
| `reason_code` | text null | | ≤ 40; phiếu `sale_return` ghi `customer_return` |
| `note` | text null | | ≤ 500 |
| `created_at` | timestamptz not null default clock_timestamp() | | không `updated_at` |

Unique: **`(tenant_id, reverses_document_id) WHERE reverses_document_id IS NOT NULL`** (đảo một lần); **`(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL`**; **`(tenant_id, appointment_id) WHERE source = 'auto_deduct'`** (dấu đã xử lý tự trừ, kể cả phiếu 0 dòng). Index `(tenant_id, created_at DESC, id DESC)`, `(tenant_id, warehouse_id, created_at DESC, id DESC)`, `(tenant_id, dest_warehouse_id) WHERE dest_warehouse_id IS NOT NULL`, `(tenant_id, appointment_id) WHERE appointment_id IS NOT NULL`. GRANT `spa_app`: SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE. Trigger `refuse_update_delete()` + `refuse_truncate()`.

### `stock_movements` (S8-04b, append-only)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `document_id` | uuid not null | | FK → `stock_documents` |
| `line_no` | smallint not null | | CHECK `BETWEEN 1 AND 200` |
| `warehouse_id`, `product_id` | uuid not null | | FK → `warehouses`, `products` |
| `kind` | text not null | | CHECK `IN ('receipt','sale_issue','sale_return','consumption','transfer_out','transfer_in','stocktake','disposal','reversal')`; `sale_return` (S33-03a, migration 0140): nhập về đúng lô đã bán, không ghi giá, giá vốn là của lô |
| `source` | text not null | | chép từ đầu phiếu (cho unique một phần) |
| `quantity` | numeric(14,3) not null | | CHECK `<> 0` + dấu: `receipt`, `transfer_in`, `sale_return` > 0; `sale_issue`, `consumption`, `transfer_out`, `disposal` < 0; `stocktake`, `reversal` bất kỳ (kiểm kê: trigger tính, quyết định 54) |
| `counted_quantity` | numeric(14,3) null | | CHECK `(kind = 'stocktake') = (counted_quantity IS NOT NULL)`, CHECK `>= 0` |
| `lot_code` | text not null default '' | | ≤ 40; `''` = không lô |
| `expiry_date` | date null | | CHECK `expiry_date IS NULL OR lot_code <> ''` |
| `unit_cost_vnd` | bigint null | | 0..2147483647 (CHECK `stock_movements_unit_cost_range`); giá nhập của đúng lô, theo đơn vị gốc; chỉ dòng `receipt` có lô (CHECK `stock_movements_receipt_lot_meta`); một giá vốn bất biến mỗi lô (quyết định 57, `stock_lots_cost_match` → 409 `LOT_COST_MISMATCH`); `transfer_in` không mang giá, giữ lô và giá vốn đã có |
| `supplier_lot_code` | text null | | 1–40 (CHECK `stock_movements_supplier_lot_code_length`); mã nhà sản xuất gốc; cùng CHECK `stock_movements_receipt_lot_meta`; chỉ `receipt` có lô |
| `entered_unit`, `entered_quantity`, `unit_factor` | text, numeric(14,3), numeric(14,6) not null | | chụp lúc ghi; `entered_unit` 1–20; `unit_factor > 0` |
| `appointment_id` | uuid null | | tự trừ |
| `pending_issue_id` | uuid null | | FK → `stock_pending_issues` (trừ lại) |
| `reverses_movement_id` | uuid null | | FK → `stock_movements`; CHECK `(kind = 'reversal') = (reverses_movement_id IS NOT NULL)` |
| `created_by` | uuid null | | FK → `users` |
| `created_at` | timestamptz not null default clock_timestamp() | | |

CHECK `stock_movements_auto_source`: `auto_deduct|auto_retry` chỉ cho `consumption` có `appointment_id`; CHECK `stock_movements_pending_issue_source`: `pending_issue_id IS NOT NULL` khi và chỉ khi `source = 'auto_retry'`; CHECK `stock_movements_receipt_lot_meta`: `(unit_cost_vnd IS NULL AND supplier_lot_code IS NULL) OR (kind = 'receipt' AND lot_code <> '')`.

Unique `(tenant_id, document_id, line_no, kind)`; **`(tenant_id, appointment_id, product_id, lot_code) WHERE source = 'auto_deduct'`**; **`(tenant_id, pending_issue_id, lot_code) WHERE pending_issue_id IS NOT NULL`**; **`(tenant_id, reverses_movement_id) WHERE reverses_movement_id IS NOT NULL`**; **`(tenant_id, document_id, warehouse_id, product_id, lot_code) WHERE kind = 'stocktake'`** (`stock_movements_stocktake_key`; rejects duplicate keys only when both lines produce ledger rows, since zero-delta lines are suppressed). The S8-08 service must reject duplicate stocktake keys within one document. Indexes `stock_movements_auto_deduct_key`, `stock_movements_retry_key`, `stock_movements_reverses_key`, `stock_movements_stocktake_key`, `stock_movements_warehouse_idx`, `stock_movements_product_idx`, `stock_movements_kind_idx`. GRANT như `stock_documents`, riêng `unit_cost_vnd`, `supplier_lot_code` chỉ INSERT (S25-01). Trigger: `append_only` (`refuse_update_delete()`), `no_truncate` (`refuse_truncate()`), `product_lock` BEFORE INSERT (`stock_movements_product_lock()` locks the product `FOR SHARE`), `prepare` BEFORE INSERT (S8-04c stocktake delta), `apply` AFTER INSERT (S8-04c balance projection), `reversal_guard` BEFORE INSERT for `reversal` (`stock_movements_reversal_guard()` requires a non-reversal target with the same product, warehouse, lot, expiry and opposite quantity; otherwise raises `check_violation` `stock_movements_reversal_match`), `sale_return_guard` AFTER INSERT for `sale_return` (S33-03a, migration 0140; `stock_movements_sale_return_guard()`, SECURITY INVOKER: the document must be a `sale_return` → `stock_movements_sale_return_document`; locks the order `FOR NO KEY UPDATE`, which must be `active` → `stock_movements_sale_return_order_active`; then per warehouse, product and lot the order's returned total must not exceed what its `sale_issue` took out → `stock_movements_sale_return_exceeded`), and constraint trigger `transfer_pair` AFTER INSERT DEFERRABLE INITIALLY DEFERRED (`stock_transfer_pair_check()`, SECURITY INVOKER; raises `stock_movements_transfer_pair` unless the document is a transfer and each `(document_id, line_no)` has exactly one `transfer_out` at the document warehouse and one `transfer_in` at its distinct destination, sum 0, same product/lot/expiry). The `base_unit_guard` BEFORE UPDATE OF `products.base_unit` trigger (`products_base_unit_guard()`, SECURITY INVOKER) raises `products_base_unit_locked` after the first movement.

### `stock_lots` (S8-04c)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `tenant_id`, `product_id`, `lot_code` | uuid, uuid, text not null | | **PK `(tenant_id, product_id, lot_code)`**; CHECK `lot_code <> ''`; FK → `products` |
| `expiry_date` | date null | | một hạn mỗi lô toàn tenant; lệch → `stock_lots_expiry_match` (quyết định 54, 57) |
| `unit_cost_vnd` | bigint null | | 0..2147483647 (CHECK `stock_lots_unit_cost_range`); một giá vốn bất biến mỗi lô (quyết định 57); lệch ở receipt sau → `stock_lots_cost_match` (`check_violation`); chỉ `stock_movements_apply()` ghi |
| `supplier_lot_code` | text null | | 1–40 (CHECK `stock_lots_supplier_lot_code_length`); mã nhà sản xuất gốc của lô; chỉ `stock_movements_apply()` ghi |
| `created_at` | timestamptz not null default clock_timestamp() | | |

Chỉ hai hàm definer ghi: `stock_movements_prepare()` (dòng kiểm kê có lô) và `stock_movements_apply()` (quyết định 54); riêng `unit_cost_vnd`, `supplier_lot_code` chỉ `stock_movements_apply()` ghi (S25-01). Index `(tenant_id, expiry_date) WHERE expiry_date IS NOT NULL`. GRANT `spa_app`: **chỉ SELECT**.

### `stock_balances` (S8-04c)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `tenant_id`, `warehouse_id`, `product_id`, `lot_code` | uuid, uuid, uuid, text not null | | **PK `(tenant_id, warehouse_id, product_id, lot_code)`**; FK → `warehouses`, `products` |
| `quantity` | numeric(14,3) not null | | CONSTRAINT `stock_balances_quantity_nonneg` CHECK `>= 0` |
| `last_movement_id` | uuid | | dòng sổ gần nhất đã áp; **nullable**: dòng 0 do `stock_movements_prepare()` chèn khi kiểm kê chưa có dòng sổ nào |
| `updated_at` | timestamptz not null default now() | | |

Dòng về 0 giữ nguyên, không xóa. **Không FK** `(tenant_id, product_id, lot_code)` → `stock_lots` (`lot_code = ''` không có dòng lô); `stock_movements_prepare()` luôn tạo/khóa dòng tồn, nhưng chỉ tạo/kiểm tra metadata lô nếu delta kiểm kê khác 0; `stock_movements_apply()` bảo đảm lô tồn tại trước khi áp movement. Index `(tenant_id, product_id)`. GRANT `spa_app`: **chỉ SELECT** (không INSERT/UPDATE/DELETE); chỉ hai hàm definer ghi: `stock_movements_prepare()` (dòng 0 khi kiểm kê, quyết định 54) và `stock_movements_apply()`.

### `stock_auto_deduction_claims` (S8-04a, append-only)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `tenant_id`, `appointment_id` | uuid not null | | PK `(tenant_id, appointment_id)`; FK ghép `(tenant_id, appointment_id)` → `appointments (tenant_id, id)` |
| `created_at` | timestamptz not null default clock_timestamp() | | không `updated_at` |

Một claim bền vững cho mỗi lịch, dùng chung làm cổng idempotency/tuần tự hóa cho consumer `appointment.completed` và đối soát; không có kho hay sản phẩm gắn với claim. Claim, mọi phiếu/dòng sổ, phiếu cần xử lý và audit của lần xử lý cùng một transaction; claim bị rollback nếu lần xử lý rollback. Ghi cả khi lịch đủ điều kiện nhưng không có định mức hoặc không có kho mặc định. Luồng xuất tay và endpoint retry phiếu cần xử lý không lấy claim này. ENABLE + FORCE RLS + policy `tenant_isolation` trong migration S8-04a. GRANT `spa_app`: SELECT, INSERT theo cột (`tenant_id`, `appointment_id`); REVOKE UPDATE, DELETE. Trigger `refuse_update_delete()` + `refuse_truncate()`.

**Hợp đồng boot/recovery cần triển khai ở S8-12/S8-13:** phase này chỉ tài liệu, chưa triển khai runtime hay migration cho recovery. Nguồn UUID là tệp cấu hình triển khai bền do vận hành quản lý, đề xuất trên host `/var/lib/spamkt/inventory/recovery-tenants.txt`, sao lưu/khôi phục cùng cấu hình triển khai. Mount **thư mục** `/var/lib/spamkt/inventory` vào `/etc/spamkt/inventory` chỉ đọc trong inventory worker để thấy được thay tệp bằng rename. Module config phải kiểm bằng zod setting đường dẫn tuyệt đối bắt buộc `INVENTORY_RECOVERY_TENANTS_FILE`, giá trị đề xuất `/etc/spamkt/inventory/recovery-tenants.txt`; worker chỉ đọc đường dẫn qua module config. Tệp UTF-8, một UUID tenant hợp lệ mỗi dòng; chuẩn hóa chữ thường, từ chối UUID sai hoặc trùng và tệp rỗng.

Vận hành ghi UUID vào tệp trước khi gọi `provision_tenant`, giữ cả tenant đã suspend; thay đổi vòng đời và khôi phục triển khai phải bao gồm tệp này. Mỗi cập nhật: ghi tệp tạm cùng thư mục, kiểm toàn bộ định dạng/UUID và đối chiếu hồ sơ provisioning, rồi atomic rename; worker không có quyền ghi. Chỉ gỡ UUID sau khi quy trình xóa tenant hoàn tất và đã đối soát hồ sơ; không gỡ do tenant tạm không truy cập được. Đối soát vận hành sau mỗi provisioning/thay đổi vòng đời và hằng ngày với hồ sơ provisioning để phát hiện tenant đã provision nhưng thiếu trong tệp hoặc UUID không còn khớp; sửa tệp/quy trình và chạy lại recovery khi có sai lệch.

Khi khởi động, worker đọc và kiểm toàn bộ tệp trước khi recovery; thiếu setting/tệp, không đọc được hoặc nội dung không hợp lệ phải báo lỗi và không đạt readiness. Mỗi 60 giây mở lại tệp theo đường dẫn, kiểm toàn bộ rồi mới thay snapshot và chạy recovery cho từng UUID, kể cả tenant đã suspend. Trong `withTenant(tenantId)`, đọc gói bền và `inventory_settings` của chính tenant trước khi hẹn/khôi phục idempotent các slot `inventory.reconcile`/`inventory.alert` theo quyết định 63–64. Runtime không dò tenant bằng quét bảng tenant/claim, Redis hay `.cook2`; không cấp grant toàn cục hoặc ngoại lệ RLS mới cho `spa_app`.

Refresh lỗi thì giữ snapshot hợp lệ cuối để tiếp tục thử tenant đã biết, đánh dấu recovery suy giảm và thử đọc lại mỗi 60 giây. Tenant không tồn tại/đã xóa/không truy cập được, lỗi đọc gói/settings hoặc lỗi enqueue phải được đánh dấu tenant/slot chưa phục hồi, phát cảnh báo và thử lại ở vòng 60 giây kế tiếp; vẫn xử lý các tenant khác. Không âm thầm bỏ qua lỗi, xóa UUID lỗi hay báo recovery hoàn tất khi còn lỗi cấu hình/tenant/slot. Cảnh báo vận hành chỉ gồm UUID đã hợp lệ (nếu có), loại job/slot và mã lỗi cố định; không ghi nội dung tệp, dòng UUID sai, lỗi thô hoặc dữ liệu nhạy cảm.

### `stock_pending_issues` (S8-04a, append-only)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `appointment_id` | uuid not null | | FK → `appointments` |
| `product_id` | uuid not null | | FK → `products` |
| `warehouse_id` | uuid null | | FK → `warehouses`; null chỉ với `no_default_warehouse` khi cơ sở không có kho mặc định |
| `shortage_quantity` | numeric(14,3) not null | | CHECK `> 0` |
| `reason_code` | text not null | | CHECK `IN ('insufficient_stock','no_default_warehouse')`; CHECK `((reason_code = 'no_default_warehouse' AND warehouse_id IS NULL AND source_document_id IS NULL) OR (reason_code = 'insufficient_stock' AND warehouse_id IS NOT NULL AND source_document_id IS NOT NULL))` |
| `source_document_id` | uuid null | | FK → `stock_documents`; `insufficient_stock` phải tham chiếu phiếu `auto_deduct` cùng lịch (`kind = 'consumption'`); null chỉ với `no_default_warehouse` |
| `created_at` | timestamptz not null default clock_timestamp() | | |

**Unique `(tenant_id, appointment_id, product_id)`**. Index `(tenant_id, created_at DESC)`. GRANT `spa_app`: SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE. Trigger `refuse_update_delete()` + `refuse_truncate()`.

### `stock_pending_issue_resolutions` (S8-04a, append-only)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `pending_issue_id` | uuid not null | | FK → `stock_pending_issues`; **unique `(tenant_id, pending_issue_id)`** |
| `outcome` | text not null | | CHECK `IN ('retried','dismissed')` |
| `document_id` | uuid null | | FK → `stock_documents`; CHECK `(outcome = 'retried') = (document_id IS NOT NULL)` |
| `reason` | text null | | ≤ 500; CHECK `outcome <> 'dismissed' OR reason IS NOT NULL` |
| `actor_user_id` | uuid not null | | FK → `users` |
| `created_at` | timestamptz not null default clock_timestamp() | | |

Phiếu cần xử lý `open` khi chưa có dòng ở bảng này. GRANT `spa_app`: SELECT, INSERT theo cột (không `created_at`); REVOKE UPDATE, DELETE. Trigger `refuse_update_delete()` + `refuse_truncate()`.

### `appointment_status_history` (bổ sung S8-04a)

Thêm index `appointment_status_history_completed_idx (tenant_id, created_at) WHERE to_status = 'completed'` cho đối soát tự trừ 48 giờ. Không đổi cột, không đổi quyền.

### `purchase_orders` (S8-05)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `code` | text not null | | 1–30; unique `(tenant_id, code)`; app sinh `DH-<yyMMdd giờ VN>-<4 ký tự base32>`, trùng thì sinh lại ≤ 3 lần |
| `supplier_id` | uuid not null | | FK → `suppliers` |
| `warehouse_id` | uuid not null | | FK → `warehouses`; kho nhận, **bất biến** |
| `status` | text not null default 'draft' | = | CHECK `IN ('draft','approved','partially_received','completed','cancelled')`; máy trạng thái dưới |
| `note` | text null | = | ≤ 1000 |
| `created_by` | uuid not null | | FK → `users` |
| `approved_by`, `approved_at` | uuid, timestamptz null | = | FK `approved_by` → `users`; CHECK cặp cùng null/không null; CHECK `status IN ('draft','cancelled') OR approved_at IS NOT NULL` |
| `cancelled_by`, `cancelled_at`, `cancel_reason` | uuid, timestamptz, text null | = | `cancel_reason` ≤ 500; CHECK `(status = 'cancelled') = (cancelled_at IS NOT NULL)`; CHECK `cancelled_at IS NULL OR (cancelled_by IS NOT NULL AND cancel_reason IS NOT NULL)` (lý do bắt buộc khi hủy) |
| `closed_short` | boolean not null default false | = | CHECK `NOT closed_short OR (status = 'completed' AND close_reason IS NOT NULL)` ("đóng đơn thiếu") |
| `close_reason` | text null | = | ≤ 500 |
| `completed_at` | timestamptz null | = | CHECK `(status = 'completed') = (completed_at IS NOT NULL)` |
| `version` | int not null default 1 | = | khóa lạc quan; lệch → 409 `VERSION_CONFLICT` |

Unique `(tenant_id, id, warehouse_id)` (đích FK của dòng đơn). Index `purchase_orders_status_idx (tenant_id, status, created_at DESC, id DESC)`, `purchase_orders_warehouse_idx (tenant_id, warehouse_id, created_at DESC)`, `purchase_orders_supplier_idx (tenant_id, supplier_id)`. FK ghép `cancelled_by` → `users`. GRANT `spa_app`: SELECT, INSERT; UPDATE chỉ cột `=`; `code`, `supplier_id`, `warehouse_id`, `created_by` không có UPDATE grant; **không DELETE** (bỏ nháp = hủy). Trigger `refuse_truncate()`.

### `purchase_order_lines` (S8-05)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `purchase_order_id`, `warehouse_id` | uuid not null | | FK `(tenant_id, purchase_order_id, warehouse_id)` → `purchase_orders (tenant_id, id, warehouse_id)`: dòng luôn cùng kho nhận của đơn |
| `line_no` | smallint not null | | CHECK `BETWEEN 1 AND 100`; unique `(tenant_id, purchase_order_id, line_no)` |
| `product_id` | uuid not null | | FK → `products`; unique `(tenant_id, purchase_order_id, product_id)` |
| `ordered_unit` | text not null | = | 1–20; đơn vị nhập lúc đặt |
| `ordered_unit_factor` | numeric(14,6) not null | = | CHECK `> 0` |
| `ordered_entered_quantity` | numeric(14,3) not null | = | CHECK `> 0` |
| `ordered_quantity` | numeric(14,3) not null | = | CHECK `> 0`; theo đơn vị gốc = nhập × hệ số (quyết định 56) |
| `received_quantity` | numeric(14,3) not null default 0 | = | CHECK `received_quantity >= 0 AND received_quantity <= ordered_quantity`; chỉ đường nhận hàng cộng (quyết định 61) |

Unique `(tenant_id, id, product_id, warehouse_id)` (đích FK của sổ). Index `purchase_order_lines_product_idx (tenant_id, product_id)` phục vụ chặn lưu trữ sản phẩm còn dòng đơn mở và tra FK RESTRICT. GRANT `spa_app`: SELECT, INSERT, DELETE (chỉ khi đơn `draft`, API kiểm dưới khóa đơn `FOR UPDATE`); UPDATE chỉ cột `=` (cột đặt chỉ sửa khi `draft`); `purchase_order_id`, `warehouse_id`, `product_id`, `line_no` không có UPDATE grant. Trigger `refuse_truncate()`.

### `stock_movements.purchase_order_line_id` (S8-05; bổ sung)

`ALTER TABLE stock_movements ADD COLUMN purchase_order_line_id uuid` null; không sửa dòng cũ (bảng append-only). FK `stock_movements_purchase_order_line_fk` `(tenant_id, purchase_order_line_id, product_id, warehouse_id)` → `purchase_order_lines (tenant_id, id, product_id, warehouse_id)`: dòng sổ khác sản phẩm/kho của dòng đơn không liên kết được. CHECK `stock_movements_purchase_receipt_link` (`source <> 'purchase_receipt' OR (kind = 'receipt' AND purchase_order_line_id IS NOT NULL)`) bắt buộc kind receipt và link không null cho mọi movement `purchase_receipt`; nhánh `AND` dùng `IS NOT NULL`, nên CHECK trả FALSE (không UNKNOWN) khi link null. CHECK `stock_movements_purchase_link_source` (`purchase_order_line_id IS NULL OR (source = 'purchase_receipt' AND kind = 'receipt')`) từ chối mọi link có source/kind lệch. Hai CHECK là plain validated (không `NOT VALID`: chưa có writer nào ghi `purchase_receipt`). Các CHECK này cùng FK ghép giữ nguyên dữ liệu dòng sản phẩm/kho. Index `stock_movements_purchase_order_line_idx (tenant_id, purchase_order_line_id) WHERE purchase_order_line_id IS NOT NULL`. Thêm cột vào GRANT INSERT theo cột của `spa_app`; vẫn REVOKE UPDATE, DELETE.

### `notifications` kind `inventory_alert` (S8-05; bổ sung mục 12)

DROP + ADD CHECK `notifications_kind` (18 giá trị: 17 kind của migration 0076 + `inventory_alert`) và `user_notification_settings_kinds_disabled` (15 giá trị: 14 hiện có + `inventory_alert`) trong migration 0084. `packages/shared` enum thêm ở S8-13. `conversation_id` null, `ref_id` null, `dedupe_key = inventory_alert:<YYYY-MM-DD giờ VN>`. Không đổi quyền. Người nhận, nội dung: quyết định 64.

### `plans.features` giá trị `inventory` (S8-02b)

Giá trị mới `inventory` trong `plans.features` (text[] sẵn có); không đổi schema. Gói mặc định và "Dùng thử" không có; seed dev có. Kiểm sau quyền chức năng (quyết định 60).

### Máy trạng thái `purchase_orders.status`

| Từ | Sang | Ai / điều kiện |
| --- | --- | --- |
| `draft` | `approved` | `inventory.manage` phủ kho nhận; đơn ≥ 1 dòng; khi `inventory_settings.require_second_approver` bật thì người duyệt ≠ `created_by` (tự duyệt → 403 `SECOND_APPROVER_REQUIRED`) |
| `draft`, `approved` | `cancelled` | `inventory.manage` phủ kho nhận; lý do bắt buộc |
| `approved`, `partially_received` | `partially_received`, `completed` | hệ thống khi nhận hàng (quyết định 61): mọi dòng đủ → `completed`, còn thiếu → `partially_received` |
| `approved`, `partially_received` | `completed` (`closed_short`) | `inventory.manage` phủ kho nhận; lý do bắt buộc ("đóng đơn thiếu") |

Trạng thái cuối: `completed`, `cancelled`. Chuyển sai → 409 `INVALID_TRANSITION`. Chỉ `draft` sửa được dòng/ghi chú (khác → 409 `PURCHASE_ORDER_NOT_EDITABLE`); sửa dùng `version` (409 `VERSION_CONFLICT`). Kho tổng chỉ phạm vi `all` (quyết định 60).


## 18. App khách hàng (thiết kế, đồng bộ 16/12/2026)

**Thắng hết: `decisions/2026-12-07-customer-app-owner-answers.md` A1–A15, rồi [G1–G5](decisions/2026-12-16-multi-service-packages.md) về gói nhiều dịch vụ/catalog (16/12/2026).** Thứ tự tạo bảng theo sprint: S10-03 chỉ `portal_*`; tài khoản/proof/phiên S11-02; push S12-03; catalog gói S13-08; gói khách S13-01; chỉ số và visibility S13-03. Nguồn ưu tiên cục bộ: `decisions/2026-12-07-customer-app-unified.md` U1–U16 > ADR 0002 đã cập nhật; mặc định kỹ thuật từ `reports/customer-app-final-plan-2026-12-07.md` §2. Mục này **thay mọi tóm tắt/quyết định 67–80 ngoài §18 đã lỗi thời** về link đăng nhập, chat app, tự hủy và liên kết CRM. Q-78/Q-82/Q-83 đã chốt (A3–A5, A12). Chỉ là thiết kế; task ở `tasks/S10.md`…`S15.md`; số migration kiểm khi triển khai.

Quy ước như mục 17: `id uuid` PK UUID v7, `tenant_id uuid not null`, `UNIQUE (tenant_id, id)`, `created_at`/`updated_at timestamptz not null default now()` (bảng append-only chỉ `created_at default clock_timestamp()`), FK tổng hợp bắt đầu bằng `tenant_id` (`ON DELETE RESTRICT` trừ chỗ ghi khác), ENABLE + FORCE RLS + policy `tenant_isolation` **trong cùng migration**, GRANT tường minh cho `spa_app`; `spa_platform`, `spa_gateway`, `spa_relay` **không** quyền trên bảng mới; `refuse_truncate()` trên mọi bảng mới; bảng append-only thêm `refuse_update_delete()`.

Các FK viết tắt dưới đây đều là `(tenant_id, <parent>_id)` → `<parent>(tenant_id, id)`, kể cả issuer/actor/updated_by/reverses_usage_id. SELECT/INSERT chỉ trên các cột khai báo của bảng, không `GRANT ALL`; INSERT loại các cột trạng thái do trigger/default sở hữu (`password_changed_at`, failures/lockout ban đầu, consumed/invalidated/revoked ban đầu); UPDATE đúng danh sách dưới hoặc cột `=`, không sửa tenant/PK/bindings. Migration tương lai phải liệt kê tên cột tường minh và kiểm catalog, không cấp quyền bảng rộng cho cột thêm sau.

```mermaid
erDiagram
  tenants ||--o| portal_settings : "1 dòng"
  branches ||--o| portal_branches : "công bố"
  services ||--o| portal_services : "công bố"
  channel_accounts |o--o| portal_settings : "sender Zalo sẵn có"
  customers ||--o{ customer_accounts : "liên kết theo SĐT"
  customer_accounts ||--|| customer_credentials : "Argon2id riêng"
  customer_accounts |o--o{ customer_verification_codes : "account khi đã có"
  customers |o--o{ customer_verification_codes : "hồ sơ tại quầy"
  users |o--o{ customer_verification_codes : "issuer tại quầy"
  channel_accounts |o--o{ customer_verification_codes : "sender từ xa"
  customer_verification_codes ||--o| customer_verification_tickets : "proof một lần"
  customer_accounts ||--o{ customer_sessions : "phiên 90 ngày"
  customer_accounts ||--o{ customer_push_subscriptions : "đúng account"
  customer_sessions ||--o{ customer_push_subscriptions : "push khách"
  customers ||--o{ customer_packages : "gói đã mua"
  service_packages ||--o{ service_package_items : "dòng dịch vụ (catalog)"
  services ||--o{ service_package_items : "dịch vụ"
  service_packages |o--o{ customer_packages : "chọn từ catalog (snapshot)"
  service_packages ||--o| portal_packages : "công bố"
  products ||--o| portal_products : "công bố"
  customer_packages ||--o{ customer_package_items : "dòng dịch vụ (snapshot)"
  services ||--o{ customer_package_items : "dịch vụ"
  customer_package_items ||--o{ customer_package_usages : "lượt (append-only)"
  appointments |o--o| customer_package_usages : "tự trừ"
  customer_package_items |o--o{ appointments : "dòng gói đã chọn (walk-in)"
  appointments ||--o| customer_clinical_session_metrics : "chỉ số buổi"
  customer_clinical_notes ||--o| customer_clinical_visibility : "hiện cho khách"
  customer_clinical_photos ||--o| customer_clinical_visibility : "hiện cho khách"
  customers ||--o{ appointment_holds : "giữ chỗ portal"
```

| Bảng / thay đổi | Loại | `spa_app` | Ghi chú |
| --- | --- | --- | --- |
| `portal_settings` | tenant | SELECT/INSERT cấp theo cột trên mọi cột; UPDATE theo cột `=` và `updated_at`; không quyền toàn bảng, không DELETE | một dòng mỗi tenant; migration 0087 |
| `portal_branches`, `portal_services` | tenant | SELECT/INSERT cấp theo cột trên mọi cột; UPDATE theo cột trừ `tenant_id`, `branch_id`/`service_id`, `created_at`; không quyền toàn bảng, không DELETE (gỡ công bố = `published = false`) | migration 0087 |
| `customer_accounts` | tenant | SELECT, INSERT; UPDATE chỉ `customer_id` (chỉ khi gộp hồ sơ), `updated_at`; không DELETE | liên kết chỉ qua service đã kiểm ownership; không đổi SĐT/tenant |
| `customer_credentials` | tenant | SELECT, INSERT; UPDATE chỉ `password_hash`, `failed_count`, `locked_until`, `lockout_level`, `updated_at`; không DELETE | timestamp mật khẩu do trigger sở hữu |
| `customer_verification_codes` | tenant | SELECT, INSERT; UPDATE chỉ `failed_count`, `consumed_at`, `invalidated_at`, `code_enc`, `updated_at`; DELETE dòng kết thúc quá 30 ngày | bindings bất biến (`lookup_at` chỉ INSERT, bất biến, 0112; `code_enc` chỉ INSERT, UPDATE chỉ về NULL, 0113), tiêu thụ nguyên tử |
| `customer_verification_tickets` | tenant | SELECT, INSERT; UPDATE chỉ `consumed_at`, `invalidated_at`, `updated_at`; DELETE dòng kết thúc quá 30 ngày | digest ngẫu nhiên mạnh, một lần |
| `customer_sessions` | tenant | SELECT, INSERT; UPDATE chỉ `last_seen_at`, `revoked_at`, `revoke_reason`, `updated_at`; DELETE dòng đã thu hồi/hết hạn quá 30 ngày | trigger: thu hồi vĩnh viễn |
| `customer_push_subscriptions` | tenant | SELECT, INSERT, DELETE; UPDATE chỉ `endpoint_enc`, `p256dh_enc`, `auth_enc`, `endpoint_bidx`, `key_version`, `last_seen_at`, `updated_at` | bindings account/session bất biến |
| `service_packages` | tenant | SELECT; INSERT chỉ `id`, `tenant_id`, `name`, `description`, `reference_price_vnd`, `sort_order`, `created_by`, `updated_by`, `kind`, `valid_days` (ảnh, trạng thái, phiên bản đặt sau khi tạo); UPDATE chỉ `name`, `description`, `image_key`, `reference_price_vnd`, `status`, `archived_at`, `sort_order`, `version`, `updated_by`, `updated_at`, `valid_days` (`kind` không sửa được); không DELETE (lưu trữ = `archived`); trigger `archived_guard` | S13-08a (0111), G3; 0133 |
| `service_package_items` | tenant | SELECT, DELETE; INSERT chỉ `id`, `tenant_id`, `package_id`, `service_id`, `sessions_included`; UPDATE chỉ `sessions_included`, `updated_at`; trigger `items_guard` khóa dòng gói `FOR UPDATE` rồi kiểm (gói `archived` không đổi dòng, số buổi null đúng khi gói `time`, dịch vụ phải `active`, tối đa 5 dòng) | S13-08a (0111); 0133 |
| `portal_packages` | tenant | SELECT, INSERT; UPDATE chỉ `published`, `public_description`, `sort_order`, `version`, `updated_by`, `updated_at`; không DELETE (gỡ công bố = `published = false`) | S13-08a (0111) |
| `vouchers` | tenant | SELECT; INSERT chỉ `id`, `tenant_id`, `name`, `face_value_vnd`, `sale_price_vnd`, `valid_days`, `sort_order`, `created_by`, `updated_by` (trạng thái, phiên bản đặt sau khi tạo); UPDATE chỉ `name`, `face_value_vnd`, `sale_price_vnd`, `valid_days`, `status`, `archived_at`, `sort_order`, `version`, `updated_by`, `updated_at`; không DELETE (lưu trữ = `archived`); trigger `archived_guard`, `no_truncate` | S32-04 (0131), Q-99 |
| `portal_products` | tenant | SELECT, INSERT; UPDATE chỉ `published`, `public_description`, `sort_order`, `version`, `updated_by`, `updated_at`; không DELETE (gỡ công bố = `published = false`) | US-KH-22 (0121) |
| `service_package_imports` | tenant | SELECT; INSERT chỉ `id`, `tenant_id`, `created_by`, `file_key`, `file_bytes`, `row_count`, `preview_valid`, `preview_duplicate`, `preview_invalid`, `errors`, `file_expires_at`; UPDATE chỉ `confirmed_by`, `confirmed_at`, `status`, `processed_rows`, `created_count`, `updated_count`, `invalid_count`, `errors`, `failure_code`, `file_deleted_at`, `completed_at`, `version`, `updated_at`; không DELETE (như `customer_imports`) | S13-08a (0111) |
| `product_imports` | tenant | SELECT; INSERT chỉ `id`, `tenant_id`, `created_by`, `file_key`, `file_bytes`, `content_sha256`, `row_count`, `preview`, `errors`, `file_expires_at`; UPDATE chỉ `confirmed_by`, `confirmed_at`, `status`, `processed_rows`, `created_count`, `updated_count`, `document_count`, `stock_line_count`, `invalid_count`, `errors`, `file_deleted_at`, `completed_at`, `version`, `updated_at`; không DELETE (như `service_package_imports`) | S25-04b (0117) |
| `customer_packages` | tenant | SELECT, INSERT (`kind`, `valid_days` từ 0133 chỉ INSERT); UPDATE chỉ `title`, `branch_id`, `expires_on`, `reference_price_vnd`, `internal_note`, `status`, `cancel_reason`, `version`, `updated_at`, `expiring_7_at`, `expiring_1_at` (hai cột cuối từ 0136, không INSERT); không DELETE | S13-01; 0133; 0136 |
| `customer_package_items` | tenant | SELECT, INSERT (`price_vnd` chỉ INSERT, 0132); UPDATE chỉ `sessions_included`, `updated_at`; DELETE/thêm dòng chỉ khi gói chưa có lượt (service kiểm cùng transaction, sau đó 409 `PACKAGE_IN_USE`) | S13-01 |
| `customer_package_usages` | tenant, append-only | SELECT, INSERT (`sessions` từ 0134, `grant_id` từ 0142) | `refuse_update_delete()` |
| `customer_clinical_session_metrics` (migration 0109, S13-03a) | tenant, nhạy cảm | SELECT; INSERT theo cột `id`, `tenant_id`, `customer_id`, `appointment_id`, `metrics_enc`, `key_version`, `recorded_by`, `updated_by` (không `version`, `created_at`, `updated_at`); UPDATE chỉ `metrics_enc`, `key_version`, `version`, `updated_by`, `updated_at` (không đổi `customer_id`, `appointment_id`); không DELETE | `refuse_truncate()`; trigger `appointment_guard` (INSERT), `consent_guard` (INSERT OR UPDATE OF `metrics_enc`) |
| `customer_clinical_visibility` (migration 0109, S13-03a) | tenant, nhạy cảm | SELECT; INSERT theo cột `tenant_id`, `item_kind`, `item_id`, `customer_id`, `visibility`, `updated_by`; UPDATE chỉ `visibility`, `updated_by`, `updated_at` (không đổi khóa mục); không DELETE | `refuse_truncate()`; trigger `item_guard` (INSERT: mục tồn tại 23503, cùng khách hoặc khách đã gộp vào khách đó, cùng quy tắc một cấp với `appointment_guard`, nếu không 23514) |
| `customer_clinical_photos` + `appointment_id` | bổ sung | INSERT thêm cột `appointment_id` | null cho ảnh cũ; migration 0109 |
| `consents` | bổ sung CHECK | không đổi GRANT | `kind` thêm `portal_clinical_view`; `method` thêm `customer_app`; `recorded_by` cho null; migration 0109 |
| `audit_logs` | bổ sung CHECK | không đổi GRANT | `actor_kind` thêm `customer` (quyết định 69); đã làm, migration 0086 (S10-02c) |
| `appointment_holds` + `customer_id` | bổ sung | INSERT thêm cột `customer_id` | `kind` thêm `portal`, ownership trước hold |
| `appointments.source` | bổ sung CHECK | — | thêm `customer_app` |
| `customers.source` | bổ sung CHECK | không nới GRANT | thêm `customer_app` |
| `plans.features` | giá trị mới | — | `customer_app`, `customer_app_phase2` |

### `portal_settings` (S10-03)

Đã triển khai migration **0087**: ENABLE + FORCE RLS, policy `tenant_isolation` không `missing_ok`, trigger `no_truncate`; chỉ `spa_app` có quyền cột ở bảng trên. FK tenant-leading `(tenant_id, sender_channel_account_id)` → `channel_accounts(tenant_id, id)` và `(tenant_id, updated_by)` → `users(tenant_id, id)`, đều `ON DELETE RESTRICT`. Không index ngoài PK.

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `tenant_id` | uuid PK | | một dòng; tạo lần đầu khi lưu cài đặt (không có dòng = app tắt) |
| `enabled` | bool not null default false | = | D10; app chạy khi cả gói có `customer_app` |
| `display_name` | text not null | = | 1–80 |
| `intro` | text null | = | ≤ 1.000 |
| `primary_color` | text not null default `'#b6457f'` | = | CHECK `~ '^#[0-9a-f]{6}$'`; API làm tối nếu không đạt AA |
| `logo_key`, `cover_key` | text null | = | key S3 dưới `tenants/<tenant_id>/portal/` (CHECK tiền tố) |
| `show_prices` | bool not null default false | = | giá tham khảo |
| `sender_channel_account_id` | uuid null | = | FK `(tenant_id, sender_channel_account_id)` → `channel_accounts(tenant_id, id)`; chỉ Owner có `portal.settings` scope `all` được chọn tài khoản `zalo_personal`, `active`, đã connected; null = chưa cấu hình |
| `visit_reminder_text` | text null | = | ≤ 300; lời nhắc chung trước buổi |
| `consent_text_version` | text null | = | phiên bản văn bản đồng ý xem dữ liệu da trong app |
| `terms_version` | text null | = | phiên bản điều khoản đang áp dụng (A6) |
| `clinical_default_photos_visible`, `clinical_default_notes_visible` | bool not null, default true, false | = | chỉ Chủ sở hữu đổi (A3) |
| `version` | int not null default 1 | = | khóa lạc quan |
| `updated_by` | uuid not null | = | FK → `users` |
| `created_at`, `updated_at` | timestamptz not null default now() | chỉ `updated_at` | thời điểm UTC |

CHECK (NULL được chấp nhận): `char_length(display_name) BETWEEN 1 AND 80`, `char_length(intro) <= 1000`, `primary_color ~ '^#[0-9a-f]{6}$'`; cả `logo_key` và `cover_key` khớp `'^tenants/' || tenant_id::text || '/portal/[0-9a-f-]{36}\.(png|jpg|webp)$'`; `char_length(visit_reminder_text) <= 300`; `char_length(consent_text_version)` và `char_length(terms_version)` đều `BETWEEN 1 AND 50`.

Sender chỉ dùng cho mã xác minh (thông báo lịch theo A15), chọn từ account sẵn có, không tạo account mới. Server kiểm lại trạng thái khi lưu và khi gửi; sender rớt/hết quota dùng phản hồi trung tính, mã quầy, trạng thái "Chưa báo khách". Lookup cache theo tenant/account/SĐT, UID kèm account, ≤ 30 lookup/giờ/account; gửi qua queue per-account dưới chat tay. Không thêm loại kênh, hội thoại hay route tin nhắn app; `CHANNEL_KINDS` và `channel-account.repository.test.ts:134` giữ nguyên.

### `portal_branches` (S10-03)

Đã triển khai migration **0087**. PK `portal_branches_pkey (tenant_id, branch_id)`; FK `(tenant_id, branch_id)` → `branches(tenant_id, id)` và `(tenant_id, updated_by)` → `users(tenant_id, id)`, đều `ON DELETE RESTRICT`. Cột: `published bool not null default false` =, `public_phone_e164 text null` = (CHECK `~ '^\+[1-9][0-9]{6,14}$'`), `zalo_url text null` = (CHECK `~ '^https://zalo\.me/[^[:space:]]+$' AND char_length(zalo_url) <= 200`), `sort_order int not null default 0` =, `version int not null default 1` =, `updated_by uuid not null` =, `created_at`, `updated_at` (timestamptz not null default now(); chỉ `updated_at` sửa được). CHECK chấp nhận NULL. ENABLE + FORCE RLS, policy `tenant_isolation`, `no_truncate`, không index ngoài PK; quyền cột như bảng trên. Cơ sở lưu trữ không hiện dù `published` (lọc ở truy vấn).

### `portal_services` (S10-03)

Đã triển khai migration **0087**. PK `portal_services_pkey (tenant_id, service_id)`; FK `(tenant_id, service_id)` → `services(tenant_id, id)` và `(tenant_id, updated_by)` → `users(tenant_id, id)`, đều `ON DELETE RESTRICT`. Cột: `published bool not null default false` =, `public_description text null` = (CHECK `char_length(public_description) <= 1000`, chấp nhận NULL), `sort_order int not null default 0` =, `version int not null default 1` =, `updated_by uuid not null` =, `created_at`, `updated_at` (timestamptz not null default now(); chỉ `updated_at` sửa được). ENABLE + FORCE RLS, policy `tenant_isolation`, `no_truncate`, không index ngoài PK; quyền cột như bảng trên. Dịch vụ `archived` không hiện; dịch vụ ở cơ sở theo `branch_services.enabled`.

### `customer_accounts` (S11-02)

Đã triển khai migration **0102** (S11-02a; schema và gộp hồ sơ, chưa có route/service). Cột `id` uuid PK, `tenant_id`, các cột dưới, `created_at`/`updated_at`. Ràng buộc `customer_accounts_pkey`, `customer_accounts_tenant_id_id_key`, `customer_accounts_phone_key` (`(tenant_id, phone_bidx)`), `customer_accounts_customer_fk` (`ON DELETE RESTRICT`), `customer_accounts_phone_envelope` (33–16416 byte), `customer_accounts_phone_bidx_length` (32), `customer_accounts_key_version_positive`, `customer_accounts_terms_version_length` (1–50). Index `customer_accounts_customer_idx`. Trigger `keys_final` (`refuse_column_change`: `id`, `tenant_id`, `phone_enc`, `phone_bidx`, `key_version`, `phone_verified_at`, `terms_accepted_at`, `terms_version`), `customer_follows_merge`, `no_truncate`. Một hồ sơ có thể có nhiều tài khoản (nhiều SĐT); gộp tay chuyển tài khoản sang hồ sơ giữ lại, hồ sơ tạm có tài khoản không được gộp tự động. Drizzle `.insert()` liệt kê mọi cột nên bị 42501: ghi bằng `sql` thô với cột tường minh.

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `phone_enc`, `phone_bidx`, `key_version` | bytea, bytea, int not null | SĐT chuẩn hóa đã xác minh, mã hóa; blind index keyed theo tenant; unique `(tenant_id, phone_bidx)` |
| `phone_verified_at` | timestamptz not null | chỉ tạo sau proof đúng |
| `customer_id` | uuid not null | FK `(tenant_id, customer_id)` → `customers(tenant_id, id)` |
| `terms_accepted_at`, `terms_version` | timestamptz not null, text not null | đồng ý điều khoản (A6), bất biến |

Đăng ký (S11-05): account, credentials, tiêu ticket, định danh còn thiếu và phiên trong một transaction; chủ hồ sơ theo SĐT → UID trên tài khoản gửi → `globalId` → tạo mới (`customer_app`, không phải nguồn campaign khách mới). Định danh trỏ hai hồ sơ: ghi `customer_identity_conflicts`, 409 trung tính, không tiêu ticket, không gộp/ghi đè/mở phiên. Họ tên chỉ ghi khi tạo hồ sơ mới. Đổi SĐT trong CRM không đổi `customer_id` của account (A11).

Index `(tenant_id, customer_id)`. Liên kết theo A1/A17: hồ sơ giữ SĐT đã xác minh → hồ sơ có `zalo_uid` lookup trả trên tài khoản gửi → hồ sơ cùng `globalId` đã xác minh trong tenant (hợp đồng S15-14) → tạo customer nguồn `customer_app` + identities; thêm định danh thiếu, account và tiêu ticket cùng transaction, xử lý đồng thời bằng cùng cơ chế khóa/unique với tin vào. Các định danh đã có phải trỏ cùng hồ sơ giữ lại (`merged_into_id`); xung đột không tự gộp/ghi đè/cấp phiên. SĐT không hợp lệ bị từ chối; không ghi đè account đã có. V1 không có nhân viên gỡ liên kết.


### `customer_credentials` (S11-02)

Đã triển khai migration **0102**: `customer_credentials_pkey`, `customer_credentials_account_fk` (`ON DELETE RESTRICT`), `customer_credentials_password_hash_argon2id`, `customer_credentials_failed_count_nonnegative`, `customer_credentials_lockout_level_range`; không index ngoài PK; trigger `password_changed_at` (dùng lại hàm `user_credentials_password_changed_at()`), `no_truncate`. INSERT chỉ `tenant_id`, `customer_account_id`, `password_hash`.

PK `(tenant_id, customer_account_id)`, FK → `customer_accounts(tenant_id, id)`. `password_hash text not null` CHECK Argon2id PHC; `password_changed_at timestamptz not null` do trigger đặt khi INSERT/đổi hash, giữ nguyên khi đổi lockout, bỏ qua ghi trực tiếp. `failed_count int not null default 0` CHECK ≥ 0, `locked_until timestamptz null`, `lockout_level smallint not null default 0` CHECK 0–20, khóa tăng dần. Theo mẫu credentials nhân viên (`schema/index.ts:421,430`), nhưng bảng/guard hoàn toàn riêng; không join hash vào DTO/log. Không có quyền UPDATE khóa hoặc timestamp trigger ngoài danh sách GRANT.

### `customer_verification_codes`, `customer_verification_tickets` (S11-02)

Đã triển khai migration **0103** (S11-02b, chỉ schema). Cả hai bảng có `id uuid` PK, `tenant_id uuid not null`, `created_at`, `updated_at timestamptz not null default now()`, unique `(tenant_id,id)`; FK tenant-leading `ON DELETE RESTRICT`. `spa_app` ghi bằng SQL thô với cột tường minh, tính `expires_at` bằng `now() + interval` trong SQL; không dùng đồng hồ app. Các mốc tiêu/vô hiệu mặc định NULL, failures mặc định 0; không cấp INSERT các cột trạng thái/timestamp do server giữ.

| Cột mã | Kiểu | Ghi chú |
| --- | --- | --- |
| `phone_enc`, `phone_bidx`, `key_version` | bytea, bytea, int not null | SĐT đích mã hóa + tenant blind index; reset lấy SĐT account tại server |
| `purpose`, `source` | text not null | CHECK `register\|reset`, `remote\|counter`; bất biến |
| `issued_by`, `sender_channel_account_id` | uuid null | FK tenant-leading → `users`, `channel_accounts`; remote cần sender, issuer null; counter cần issuer đã kiểm quyền, sender null (CHECK) |
| `lookup_uid`, `lookup_global_id` | text null | CHECK dài 1–128 khi khác NULL, không regex; remote bắt buộc UID bound sender; globalId có thể thiếu; kết quả server nhận từ lookup, không lấy từ client; counter cả hai null; bindings bất biến, không trả qua DTO/log |
| `lookup_at` | timestamptz null | 0112 (S24-01): thời điểm một lần `findUser` thật sinh `lookup_uid`; chỉ remote (kèm `lookup_uid`); mã dùng lại uid chép nguyên giá trị gốc (không tự gia hạn); CHECK `_lookup_at_shape`: `<= created_at` và không cũ hơn 90 ngày so với `created_at`; NULL cho mã quầy và mã cũ trước 0112; `spa_app` chỉ SELECT/INSERT cột này, bất biến (nằm trong `bindings_final`), không trả qua DTO/log |
| `code_enc` | bytea null | 0113 (S24-03a1): envelope của 6 chữ số mã **quầy** (binding `customer_verification_codes.code_enc:<id>`), để quầy xem lại khi mã còn sống (quyền `customer.portal_code_view`); chỉ `source='counter'`; CHECK `_code_enc_envelope` (NULL hoặc 33–128 byte) và `_code_enc_shape` (khác NULL chỉ khi counter, chưa consumed/invalidated). Ghi lúc INSERT; trigger `code_scrub` (hàm `customer_verification_codes_scrub`, SECURITY INVOKER) cấm UPDATE đặt giá trị khác NULL (42501) và đặt NULL mỗi khi dòng consumed/invalidated (dùng, vô hiệu, lần sai thứ 5); job `portal.code_scrub` (hàng đợi `maintenance`, jobId cố định theo tenant + mã) xóa mã hết hạn chưa dùng; `bindings_final` không đổi |
| `customer_account_id`, `customer_id` | uuid null | FK tenant-leading → account/CRM; reset bắt buộc account; counter bắt buộc customer; service kiểm SĐT/ngữ cảnh khớp, không bỏ qua liên kết |
| `code_digest`, `digest_key_version` | bytea, int not null | HMAC keyed của mã + tenant/id/SĐT/purpose/source/bindings; không hash trần mã 6 số |
| `expires_at`, `resend_after` | timestamptz not null | remote dự kiến 5 phút/60 giây; counter 15 phút; CHECK `expires_at > created_at`, trần DB remote ≤5 phút, counter ≤15 phút (không phải DEFAULT), resend nằm trong `[created_at, expires_at]` |
| `failed_count` | int not null default 0 | CHECK 0–5; 5 sai → invalidated; quota theo IP/SĐT/tenant trước lookup |
| `consumed_at`, `invalidated_at` | timestamptz null | trigger giữ trạng thái kết thúc không đảo, không gia hạn/đặt lại failures; cấp lại vô hiệu mã/proof cũ cùng bindings |

Index mã `(tenant_id, phone_bidx, purpose, created_at desc)`; unique `(tenant_id, id, purpose, phone_bidx)`. Ticket có `verification_code_id`, `purpose`, `phone_bidx` not null, FK `(tenant_id, verification_code_id, purpose, phone_bidx)` → mã; kế thừa source/issuer/sender/account/customer và tuple lookup UID/globalId bất biến từ mã (đọc qua mã tại server, không tạo kho định danh riêng). HMAC mã bao gồm các bindings này. `token_digest bytea not null` unique `(tenant_id, token_digest)` (secret ngẫu nhiên ≥ 32 byte), `expires_at` ngắn hạn, `consumed_at`, `invalidated_at` giữ vĩnh viễn khi đã đặt. Verify tiêu mã và tạo tối đa một ticket (`UNIQUE (tenant_id, verification_code_id)`) cùng transaction; register/reset tiêu ticket đúng purpose nguyên tử cùng thay đổi account/credentials/phiên. Code/ticket hết hạn, dùng rồi, vô hiệu hoặc account bị thu hồi ngữ cảnh không được replay.

0103 bổ sung unique một mã sống `(tenant_id,phone_bidx,purpose,source) WHERE consumed_at IS NULL AND invalidated_at IS NULL`: mã hết hạn vẫn chiếm khóa tới khi bị vô hiệu; cấp lại vô hiệu mã cũ rồi INSERT cùng transaction. Index mã `(tenant_id,customer_id) WHERE customer_id IS NOT NULL`. CHECK envelope SĐT 33–16416 byte, blind index/digest mã/digest ticket đúng 32 byte, phiên bản khóa ≥1; reset bắt buộc account. Ticket có CHECK `created_at < expires_at <= created_at + 15 phút` (trần DB, không DEFAULT). Cả hai có CHECK chỉ một outcome và `consumed_at <= expires_at`; thêm CHECK `_consumed_after_created` (`consumed_at IS NULL OR consumed_at >= created_at`) và `_invalidated_after_created` (`invalidated_at IS NULL OR invalidated_at >= created_at`) trên mỗi bảng, ngăn ghi lùi mốc kết thúc để vượt thời hạn giữ 30 ngày.

Trigger codes chạy theo tên `attempts` → `bindings_final` → `code_scrub` (0113) → `proof_final`; tickets có hai trigger sau. `attempts` cấm giảm failures (23514), lần thứ 5 tự đặt `invalidated_at` và CHECK cấm >5; `bindings_final` (gồm `lookup_at` từ 0112) dùng `refuse_column_change` cấm đổi mọi cột ngoài trạng thái được UPDATE (42501), kể cả chủ bảng. `proof_final` dùng `customer_proof_final()` cấm mọi thay đổi sau tiêu/vô hiệu trừ `updated_at` (23514). `delete_guard` dùng `refuse_recent_delete('consumed_at','invalidated_at','expires_at')`: lấy mốc khác NULL sớm nhất; chưa có mốc hoặc chưa đủ 30 ngày →42501, đúng 30 ngày được xóa; FK ticket vẫn chặn xóa mã còn được tham chiếu. `no_truncate` chặn cả chủ bảng. Ba hàm mới PL/pgSQL, SECURITY INVOKER, `search_path=pg_catalog`, chủ `spa_migrator`, không PUBLIC EXECUTE.

**Không lưu mã/ticket bản rõ** trong DB, message bền, outbox, log, audit, history, preview hoặc echo (kể cả echo đến trước kết quả gửi). Queue dùng đường chuyển secret tạm thời được bảo vệ riêng, không persistence tin hội thoại thường; audit/outbox chỉ id + enum. Proof sai/trùng/hết hạn trả lỗi thống nhất, không lộ CRM; `/auth/start` luôn 202 cùng body cho số đúng cú pháp, kể cả hết quota/không có account/Zalo.

### `customer_sessions` (S11-02)

Đã triển khai migration **0104** (S11-02c, chỉ schema). Có `id uuid` PK, `tenant_id uuid not null`, `created_at`, `updated_at timestamptz not null default now()`. RLS ENABLE + FORCE, policy `tenant_isolation`; quyền cột tại §2.6, ghi SQL thô với cột tường minh và tính expiry bằng `now()+interval '90 days'` trong cùng transaction.

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `customer_account_id` | uuid not null | FK `(tenant_id, customer_account_id)` → `customer_accounts(tenant_id, id)` ON DELETE RESTRICT |
| `token_digest` | bytea not null | CHECK đúng 32 byte; unique `(tenant_id, token_digest)` |
| `expires_at` | timestamptz not null | `created_at + 90 ngày` (CHECK) |
| `last_seen_at` | timestamptz null | cập nhật tối đa 1 lần/giờ |
| `revoked_at`, `revoke_reason` | timestamptz null, text null | CHECK lý do `IN ('logout','staff','password_reset','merged','tenant_cutoff')`; CHECK `customer_sessions_revoked_after_created`: `revoked_at IS NULL OR revoked_at >= created_at`; thu hồi vĩnh viễn |

Ràng buộc `customer_sessions_pkey`, `_tenant_id_id_key`, `_token_key`, `_account_key` (`(tenant_id,id,customer_account_id)`, đích FK push S12-03), `_account_fk`, `_token_digest_length`, `_lifetime` (đúng bằng 90 ngày), `_revocation_pair` (hai cột cùng NULL hoặc cùng khác NULL), `_revoke_reason`. Index `customer_sessions_live_idx`. Trigger `keys_final` dùng `refuse_column_change('id','tenant_id','customer_account_id','token_digest','expires_at','created_at')` chặn đổi khóa/hạn cả chủ bảng (42501); `revocation_final` dùng `keep_once_set('revoked_at','revoke_reason')` giữ lần thu hồi đầu, UPDATE lần sau vẫn trả dòng với giá trị cũ. `revocation_stamp` chạy sau `revocation_final` theo thứ tự tên, dùng hàm mới `public.customer_sessions_revoked_at()` (PL/pgSQL, SECURITY INVOKER, `search_path=pg_catalog`, chủ `spa_migrator`, không PUBLIC EXECUTE): khi UPDATE lần đầu từ NULL sang khác NULL, luôn đặt `revoked_at=now()` của DB, không tin mốc do bên ghi gửi; ngăn lùi mốc để xóa ngay cả phiên đã tạo hơn 30 ngày. CHECK `_revoked_after_created` vẫn giữ làm chặn dưới. `delete_guard` dùng `refuse_recent_delete('revoked_at','expires_at')`: lấy mốc khác NULL sớm nhất, chưa đủ 30 ngày →42501, đúng 30 ngày được xóa; `no_truncate` chặn cả chủ bảng.

Secret 32 byte ngẫu nhiên, hạn tuyệt đối 90 ngày. Phiên hợp lệ khi chưa thu hồi/hết hạn, sau mốc cắt tenant, account hợp lệ và customer liên kết còn hợp lệ; kiểm ownership mỗi request riêng tư. Reset mật khẩu thu hồi mọi phiên cũ cùng transaction; logout/staff revoke/gộp cũng cắt vĩnh viễn, bật lại app/quyền không hồi sinh. Index `(tenant_id, customer_account_id) WHERE revoked_at IS NULL`; unique `(tenant_id, id, customer_account_id)`. Cookie `spa_portal` HttpOnly/Secure/SameSite=Lax/Path `/api/portal`; account guard không nhận staff JWT, staff guard không nhận cookie khách; SameOriginGuard giữ nguyên.

### `customer_push_subscriptions` (S12-03)

Đã triển khai migration **0110** (S12-03a, chỉ schema). Có `id uuid` PK, `tenant_id uuid not null`, `created_at`, `updated_at timestamptz not null default now()`. RLS ENABLE + FORCE, policy `tenant_isolation`; quyền cột tại §2.6, ghi SQL thô với cột tường minh. Như `push_subscriptions` (mục 12) nhưng gắn phiên và tài khoản khách, không có `user_id`/`platform`/`device_label`/đếm lỗi.

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `customer_account_id` | uuid not null | FK `(tenant_id, customer_account_id)` → `customer_accounts(tenant_id, id)` ON DELETE RESTRICT |
| `customer_session_id` | uuid not null | FK `(tenant_id, customer_session_id, customer_account_id)` → `customer_sessions(tenant_id, id, customer_account_id)` ON DELETE CASCADE: xóa phiên (sau 30 ngày giữ lại) kéo theo thiết bị; cặp phiên–tài khoản sai → 23503 |
| `endpoint_enc`, `p256dh_enc`, `auth_enc` | bytea not null | phong bì mã hóa, CHECK `octet_length BETWEEN 33 AND 16416` |
| `key_version` | integer not null | CHECK `>= 1` |
| `endpoint_bidx` | bytea not null | blind index, CHECK đúng 32 byte; unique `(tenant_id, endpoint_bidx)`: cùng thiết bị đăng ký lại thì cập nhật dòng cũ |
| `last_seen_at` | timestamptz not null default now() | lần thiết bị đăng ký/làm mới gần nhất |

Ràng buộc `customer_push_subscriptions_pkey`, `_tenant_id_id_key`, `_endpoint_key`, `_session_fk`, `_account_fk`, `_endpoint_envelope`, `_p256dh_envelope`, `_auth_envelope`, `_endpoint_bidx_length`, `_key_version_positive`. Index `_session_idx (tenant_id, customer_session_id)`, `_account_idx (tenant_id, customer_account_id)`. Trigger `keys_final` dùng `refuse_column_change('id','tenant_id','customer_account_id','customer_session_id','created_at')` chặn đổi bindings cả chủ bảng (42501); `no_truncate` dùng `refuse_truncate()`. Quyền: `spa_app` DELETE cấp bảng; SELECT mọi cột; INSERT mọi cột trừ `created_at`, `updated_at`; UPDATE chỉ `endpoint_enc`, `p256dh_enc`, `auth_enc`, `endpoint_bidx`, `key_version`, `last_seen_at`, `updated_at`. `spa_gateway`, `spa_platform`, `spa_relay` không có quyền nào.

Endpoint và khóa không bao giờ vào log, audit, DTO hay payload job. Chỉ lịch hẹn: job `customer_push.appointment` chỉ mang `appointmentId` + `kind` thuộc danh sách đóng `CUSTOMER_PUSH_KINDS` (`appointment_confirmed`, `appointment_rescheduled`, `appointment_proposed`, `appointment_rejected`, `appointment_cancelled`, `appointment_reminder`), không thuộc danh sách push nhân viên. Kiểm lại session/account còn hợp lệ và customer sở hữu lịch hẹn lúc gửi; không audience nhân viên/campaign/tin nhắn. Audit đăng ký/gỡ thiết bị: mã `portal.push_subscription_changed` (id thiết bị, không endpoint).

### `service_packages` (S13-08, catalog gói dịch vụ)

Bốn bảng catalog có từ migration 0111 (S13-08a): mỗi bảng `id uuid` PK (trừ `portal_packages`, PK `(tenant_id, package_id)`), `UNIQUE (tenant_id, id)` (trừ `portal_packages`), FK tổng hợp `tenant_id` đứng đầu `ON DELETE RESTRICT`, FORCE RLS + `tenant_isolation`, `no_truncate`; `spa_platform`, `spa_gateway`, `spa_relay` không quyền. Ràng buộc đặt tên `<bảng>_<nội dung>` (ví dụ `service_packages_name_text`: 1–120 ký tự và `name = btrim(name)`; `service_packages_image_key_format`; `service_packages_archived_pair`; `service_package_items_sessions_range`). Index duy nhất `service_packages_name_key (tenant_id, lower(name)) WHERE status = 'active'` (gói lưu trữ giữ tên cũ; khôi phục vào tên đang bị giữ → 23505).

**Guard trong DB** (`SECURITY INVOKER`, `search_path` cố định; lỗi `23514`, tên ràng buộc = thông điệp):

- `archived_guard` (BEFORE UPDATE trên `service_packages`): gói `archived` chỉ được khôi phục (`status = 'active'`, `archived_at` NULL, `name`, `description`, `image_key`, `reference_price_vnd`, `sort_order`, `kind`, `valid_days` không đổi; `version`, `updated_by`, `updated_at` được đổi); còn lại `service_package_archived`.
- `items_guard` (BEFORE INSERT/UPDATE/DELETE trên `service_package_items`): khóa dòng gói `FOR UPDATE` (không thấy gói: để khóa ngoại trả lời); gói `archived` → `service_package_archived`; INSERT/UPDATE: `sessions_included` null đúng khi gói `kind = 'time'`, sai → `service_package_items_sessions_kind` (0133); chỉ INSERT: dịch vụ (khóa `FOR SHARE`) không `active` → `service_package_item_service_inactive`, đã có 5 dòng → `service_package_items_cap`.

`customer_packages.catalog_package_id` có FK và index từ cùng migration (chủ bảng bị thu `SELECT` quanh lúc thêm FK, như 0108).

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `name` | text not null | = | 1–120; unique `(tenant_id, lower(name)) WHERE status = 'active'` |
| `description` | text null | = | ≤ 1.000; mô tả marketing, hiển thị app khách khi công bố |
| `image_key` | text null | = | khớp `'^tenants/' \|\| tenant_id::text \|\| '/portal/[0-9a-f-]{36}\.(png\|jpg\|webp)$'` (khuôn quyết định 79); upload qua `portal-assets` kind `package` |
| `reference_price_vnd` | bigint null | = | CHECK ≥ 0; chỉ hiển thị theo `portal_settings.show_prices` |
| `status` | text not null default `'active'` | = | CHECK `IN ('active','archived')` |
| `archived_at` | timestamptz null | = | khác NULL ⇔ `status = 'archived'`; gói lưu trữ bất biến |
| `sort_order` | int not null default 0 | = | |
| `version` | int not null default 1 | = | khóa lạc quan |
| `created_by`, `updated_by` | uuid not null | `updated_by` | FK → `users`; `created_by` bất biến |
| `kind` | text not null default `'sessions'` | | 0133 (S31-03). CHECK `service_packages_kind` `IN ('sessions','time')`; chỉ INSERT, bất biến |
| `valid_days` | int null | = | 0133. CHECK `service_packages_valid_days_range` 1–3650; bắt buộc khi `kind = 'time'` (`service_packages_time_days`) |

Index `(tenant_id, status, sort_order)`. Một gói 1–5 dòng `service_package_items` (G5; kiểm service + zod). Gói khách là snapshot nên sửa/lưu trữ catalog không ảnh hưởng gói đã bán.

### `service_package_items` (S13-08)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `package_id` | uuid not null | FK → `service_packages` |
| `service_id` | uuid not null | FK → `services`; chỉ dịch vụ `active` |
| `sessions_included` | smallint null | CHECK 1–100; null đúng khi gói `time` (0133, không giới hạn buổi) |
| `created_at`, `updated_at` | timestamptz not null default now() | chỉ `updated_at` sửa được |

`UNIQUE (tenant_id, package_id, service_id)`. UPDATE chỉ `sessions_included`; DELETE/thêm dòng chỉ trong transaction thay bộ dòng của gói `active` (service khóa gói `FOR UPDATE` trước); gói `archived` không đổi.

### `portal_packages` (S13-08, công bố)

Như `portal_services` (khuôn quyết định 70): PK `(tenant_id, package_id)`; FK `(tenant_id, package_id)` → `service_packages` và `(tenant_id, updated_by)` → `users`, `ON DELETE RESTRICT`; cột `published bool not null default false`, `public_description text null` (≤ 1.000), `sort_order int not null default 0`, `version int not null default 1`, `updated_by uuid not null`, `created_at`/`updated_at`. Public chỉ hiện gói `published`, `status = 'active'`, **mọi** dòng dịch vụ còn `active` (dịch vụ lưu trữ ẩn cả gói); giá theo `show_prices`; ảnh trả URL ký 1 giờ.

### `portal_products` (US-KH-22, công bố sản phẩm)

Migration 0121. PK `(tenant_id, product_id)`, FK `(tenant_id, product_id)` → `products`, FORCE RLS + `tenant_isolation`, `no_truncate`; cột như `portal_packages`. App khách chỉ thấy sản phẩm `published`, `kind = 'retail'`, `status = 'active'`; giá `sale_price_vnd` theo `show_prices`.

### `service_package_imports` (S13-08, khuôn `customer_imports`)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `status` | text not null default `previewed` | CHECK `IN ('previewed','running','completed','failed','expired')`; xác nhận mới chạy |
| `file_key`, `file_bytes` | text, int not null | CHECK tiền tố `tenants/<tenant_id>/package-imports/`; ≤ 5 MB |
| `row_count` | int not null | ≤ 5.000 |
| `preview_valid`, `preview_duplicate`, `preview_invalid` | int not null | đếm theo dòng file |
| `processed_rows`, `created_count`, `updated_count`, `invalid_count` | int not null default 0 | đếm khi chạy (`updated_count` thay `duplicate_count` của `customer_imports`: gói trùng tên được cập nhật) |
| `errors` | jsonb not null default `[]` | `[{row, code}]`, ≤ 256 KB |
| `failure_code` | text null | như `customer_imports` |
| `file_expires_at` | timestamptz not null | `created_at + 7 ngày`; xóa file sau khi hết/done |
| `file_deleted_at`, `completed_at`, `version` | | như `customer_imports` |

Xác nhận chạy **đồng bộ** trong một request (không hàng đợi nền, không index `one_running`; `branch_ids` không có vì gói thuộc tenant); `file_key` khớp `'^tenants/' || tenant_id::text || '/package-imports/[0-9a-f-]{36}\.xlsx$'`; ràng buộc `service_package_imports_*` như `customer_imports_*`. Import chỉ định nghĩa gói, không PII. Mỗi dòng file một dịch vụ: `Tên gói, Mô tả, Giá tham khảo, Tên dịch vụ, Số buổi`; các dòng cùng `Tên gói` gộp thành một gói. Lỗi dòng: > 5 dịch vụ/gói, dịch vụ trùng trong gói, tên dịch vụ không khớp dịch vụ `active` trong tenant (đối chiếu `lower(name)`), số buổi ngoài 1–100, giá âm. Trùng `Tên gói` với gói `active` → cập nhật định nghĩa (giữ id, thay bộ dòng); trùng tên gói `archived` → dòng lỗi. Ảnh không trong file, tải tay từng gói sau. Chống công thức như Q-66. Quyền `booking.settings` `all`; audit `booking.package_catalog_imported` (chỉ đếm theo kết quả).

### `product_imports` (S25-04, khuôn `service_package_imports`)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `status` | text not null default `previewed` | CHECK `IN ('previewed','completed','expired')` (không `running`/`failed`: xác nhận chạy đồng bộ trong một transaction, lỗi thì hoàn tác và dòng giữ `previewed`); `confirmed_by IS NOT NULL` ⇔ `completed` |
| `file_key`, `file_bytes` | text, int not null | CHECK tiền tố `tenants/<tenant_id>/product-imports/`; ≤ 5 MB |
| `content_sha256` | text not null | CHECK `^[0-9a-f]{64}$`; băm của các dòng đã chuẩn hóa (không phải băm byte file) |
| `row_count` | int not null | ≤ 5.000 |
| `preview` | jsonb not null | object, ≤ 4 KB, chỉ các số đếm của bản xem trước (không PII) |
| `processed_rows`, `created_count`, `updated_count`, `document_count`, `stock_line_count`, `invalid_count` | int not null default 0 | đếm khi xác nhận (`document_count`, `stock_line_count`: phiếu nhập và dòng tồn đầu kỳ đã ghi) |
| `errors` | jsonb not null default `[]` | `[{row, code}]`, ≤ 256 KB |
| `file_expires_at` | timestamptz not null | `created_at + 7 ngày`; xóa file sau khi hết/done |
| `file_deleted_at`, `completed_at`, `version` | | như `service_package_imports` |

Unique một phần `product_imports_content_applied_key (tenant_id, content_sha256) WHERE status = 'completed'`: cùng nội dung đã áp dụng thì không áp dụng lần hai (phiếu nhập tồn đầu kỳ idempotent). Index `product_imports_created_idx (tenant_id, created_at)`, `product_imports_creator_idx (tenant_id, created_by, created_at)`. Xác nhận chạy **đồng bộ** trong một request (không hàng đợi nền); `file_key` khớp `'^tenants/' || tenant_id::text || '/product-imports/[0-9a-f-]{36}\.xlsx$'`; ràng buộc `product_imports_*` như `service_package_imports_*`. Xóa file sau 7 ngày bằng job purge `kind = 'product_import'` (`previewed` → `expired`, `completed` giữ trạng thái). Không PII (danh mục sản phẩm và số lượng). Audit `inventory.product_catalog_imported` (`objectType product_import`, chỉ đếm theo kết quả).

### Gói của khách: migration 0108 (S13-01a)

Ba bảng dưới có từ migration 0108: `id uuid` PK, `UNIQUE (tenant_id, id)`, FK tổng hợp `tenant_id` đứng đầu `ON DELETE RESTRICT`, FORCE RLS + `tenant_isolation`, `no_truncate`; `spa_platform`, `spa_gateway`, `spa_relay` không quyền. Quyền `spa_app`: `customer_packages` SELECT, INSERT (trừ `status`, `cancel_reason`, `version`, mốc thời gian, `expiring_7_at`, `expiring_1_at`; `kind`, `valid_days` từ 0133 chỉ INSERT), UPDATE `title`, `branch_id`, `expires_on`, `reference_price_vnd`, `internal_note`, `status`, `cancel_reason`, `version`, `updated_at`, `expiring_7_at`, `expiring_1_at` (0136); `customer_package_items` SELECT, DELETE, INSERT (trừ mốc thời gian; `price_vnd` từ 0131 chỉ INSERT), UPDATE `sessions_included`, `updated_at`; `customer_package_usages` SELECT, INSERT (trừ `created_at`; gồm `sessions` từ 0134, `grant_id` từ 0142), trigger `append_only`.

**Guard trong DB** (`SECURITY INVOKER`; `usage_guard` và `items_guard` khóa dòng gói `FOR UPDATE` trước; lỗi `23514`, tên ràng buộc = thông điệp):

- `usage_guard` (BEFORE INSERT trên sổ lượt): `customer_package_not_active` (gói `cancelled` hoặc `expired`, hoặc lượt không phải đảo khi gói khác `active`), `customer_package_usage_cap` (đã dùng + đã đổi vượt số buổi của dòng, hoặc đảo khi đã dùng ≤ 0), `customer_package_reversal_of_reversal`, `customer_package_reversal_of_expiry` (0134). Lượt `expiry` (0134, không xét trần): gói phải `active` (`customer_package_not_active`), `expires_on` trước hôm nay theo giờ VN (`customer_package_not_expired`), `sessions` = `sessions_included` − đã dùng − đã đổi, dòng gói `time` = 0 (`customer_package_expiry_sessions`).
- `usage_guard` cho quy đổi (0142, S33-01a): `conversion` cần dòng có số buổi (`customer_package_not_convertible`), gói `active` chưa quá `expires_on` theo giờ VN (`customer_package_not_active`), `sessions` ≤ số buổi còn lại (`customer_package_usage_cap`), và `grant_id` (nếu có) là khoản cấp `session_conversion` của cùng khách, tính cả hồ sơ đã gộp (`customer_package_conversion_grant`). `conversion_reversal` chỉ trỏ lượt `conversion`, còn `manual_reversal` không trỏ hai loại này (`customer_package_reversal_target`); phải trả đúng số buổi của lượt gốc (`customer_package_conversion_sessions`) và khoản cấp của lượt gốc phải đã đóng `voided` (`customer_package_conversion_grant_open`).
- `expired_guard` (0134, BEFORE UPDATE trên `customer_packages`): chỉ gói `active` đã quá `expires_on` mới sang `expired` (`customer_package_expire_invalid`); gói `expired` không mở lại, không đổi `status` hay `expires_on` (`customer_package_expired_final`).
- `items_guard` (BEFORE INSERT/UPDATE/DELETE trên dòng dịch vụ): `customer_package_items_in_use` khi gói đã có lượt; INSERT/UPDATE: `sessions_included` null đúng khi gói `kind = 'time'`, sai → `customer_package_items_sessions_kind` (0133).
- Gói `time`: `usage_guard` không chặn theo số buổi (`sessions_included` null).

Migration này cũng trả nợ 0106: FK `customer_order_items_package_fk (tenant_id, customer_package_id)` → `customer_packages` và index một phần `customer_order_items_package_idx`. `catalog_package_id` có FK `customer_packages_catalog_package_fk` và index một phần `customer_packages_catalog_idx` từ migration 0111 (S13-08a), cùng lúc có bảng `service_packages`.

Lõi sổ lượt: `modules/customer/packages/customer-package-ledger.repository.ts` (khóa dòng gói rồi các dòng dịch vụ theo id). Trừ tự động tính hạn theo ngày VN của thời điểm hoàn thành, chỉ dùng gói tạo trước thời điểm đó, và chỉ một lần cho mỗi lịch.

### `customer_packages` (S13-01)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `customer_id` | uuid not null | | FK → `customers` |
| `title` | text not null | = | 1–120; tên hiển thị (chép từ catalog khi chọn gói mẫu, hoặc nhập tay) |
| `catalog_package_id` | uuid null | | FK `(tenant_id, catalog_package_id)` → `service_packages(tenant_id, id)` ON DELETE RESTRICT (`customer_packages_catalog_package_fk`) và index một phần `customer_packages_catalog_idx (tenant_id, catalog_package_id) WHERE catalog_package_id IS NOT NULL`, **thêm ở migration 0111 (S13-08a)**; chỉ truy vết, dòng dịch vụ là snapshot không đọc lại catalog; từ S25-07 API tạo gói đặt cột này lúc INSERT khi tạo từ gói catalog (null khi nhập tay), bất biến sau đó, tên/giá/dòng chép làm snapshot |
| `branch_id` | uuid null | = | FK → `branches`; null = mọi cơ sở |
| `expires_on` | date null | = | ngày VN; bắt buộc khi `kind = 'time'` (`customer_packages_time_expiry`) = ngày bán (giờ VN) + `valid_days` |
| `reference_price_vnd` | bigint null | = | CHECK ≥ 0; chỉ hiển thị (D7), không tính tiền |
| `internal_note` | text null | = | ≤ 500; không trả cho app khách |
| `status` | text not null default `'active'` | = | CHECK `IN ('active','completed','cancelled','expired')`. `expired` (0134, S31-04): đặt cùng các lượt `expiry`, là trạng thái cuối (trigger `expired_guard`: không mở lại, không đổi `expires_on`); `expires_on` là ngày cuối còn dùng, gói quá hạn chưa chuyển trạng thái vẫn suy ra "Hết hạn" từ `expires_on` |
| `cancel_reason` | text null | = | bắt buộc khi `cancelled` (CHECK) |
| `version` | int not null default 1 | = | |
| `created_by` | uuid not null | | FK → `users` |
| `kind` | text not null default `'sessions'` | | 0133 (S31-03). CHECK `customer_packages_kind` `IN ('sessions','time')`; chụp lúc bán, chỉ INSERT, bất biến |
| `valid_days` | int null | | 0133. CHECK `customer_packages_valid_days_range` 1–3650; bắt buộc khi `time` (`customer_packages_time_expiry`); chỉ INSERT (V1 không gia hạn, Q-101) |
| `expiring_7_at` | timestamptz null | = | 0136 (S31-06). Mốc đã ghi `package.expiring` cho mốc còn 7 ngày (cửa sổ 6–7 ngày trước `expires_on`, giờ VN); null = chưa. Đặt một lần cùng transaction với sự kiện, không tăng `version`, không xóa khi `expires_on` đổi |
| `expiring_1_at` | timestamptz null | = | 0136 (S31-06). Như trên cho mốc còn 1 ngày (cửa sổ 0–1 ngày) |

Index `(tenant_id, customer_id, status)`. Tổng số buổi của gói = `SUM(sessions_included)` của các dòng, không có cột tổng ghi tay (G1); gói `time` không có tổng số buổi.

### `customer_package_items` (S13-01, snapshot dòng dịch vụ)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `package_id` | uuid not null | FK → `customer_packages` |
| `service_id` | uuid not null | FK → `services`; chỉ dịch vụ `active` lúc bán |
| `sessions_included` | smallint null | CHECK 1–100; null đúng khi gói `time` (0133, không giới hạn buổi) |
| `price_vnd` | bigint null | 0132 (S31-01). Thành tiền của dòng, không phải giá mỗi buổi; NULL = gói catalog/không giá; CHECK 0–2147483647; `spa_app` chỉ INSERT |
| `created_at`, `updated_at` | timestamptz not null default now() | chỉ `updated_at` sửa được |

`UNIQUE (tenant_id, package_id, service_id)`; `UNIQUE (tenant_id, package_id, id)` làm đích FK tổng hợp của sổ lượt; 1–5 dòng mỗi gói (G5); gói tuỳ chọn (không catalog) tới 10 dòng ở tầng app (V8), gói có giá khóa dòng (409 `PACKAGE_PRICED`). UPDATE chỉ `sessions_included`; DELETE/thêm dòng chỉ khi gói **chưa có lượt nào** (service kiểm cùng transaction, sau đó mọi thay đổi dòng trả 409 `PACKAGE_IN_USE`). Tạo từ catalog: snapshot các dòng (được chỉnh số buổi trước khi lưu cho custom 4+6, G1); tạo tay: nhập dòng trực tiếp.

### `customer_package_usages` (S13-01, append-only)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `package_id` | uuid not null | FK → `customer_packages` |
| `package_item_id` | uuid not null | FK tổng hợp `(tenant_id, package_id, package_item_id)` → `customer_package_items(tenant_id, package_id, id)` |
| `kind` | text not null | CHECK `IN ('auto','manual_use','manual_reversal','expiry','conversion','conversion_reversal')`; `expiry` từ 0134 (S31-04); hai loại quy đổi từ 0142 (S33-01a) |
| `appointment_id` | uuid null | FK → `appointments`; bắt buộc khi `auto`; unique `(tenant_id, appointment_id) WHERE kind = 'auto'` (quyết định 74) |
| `reverses_usage_id` | uuid null | khác null đúng khi `manual_reversal`, `conversion_reversal`; unique `(tenant_id, reverses_usage_id)` |
| `reason` | text null | bắt buộc khi `manual_*`, `conversion*` (≤ 300); null khi `auto`, `expiry` |
| `actor_user_id` | uuid null | null khi `auto`, `expiry` |
| `sessions` | smallint null | 0134, 0142. Số buổi bị hủy khi hết hạn, đổi thành số dư hoặc trả lại: CHECK 0–100, khác null đúng khi `expiry`, `conversion`, `conversion_reversal` (hai loại sau ≥ 1); lượt `expiry` của dòng đã hết và dòng gói `time` = 0. Unique `customer_package_usages_expiry_key (tenant_id, package_item_id) WHERE kind = 'expiry'` |
| `grant_id` | uuid null | 0142 (S33-01a). Khoản cấp mà lượt `conversion` tạo ra; FK `(tenant_id, grant_id)` → `customer_payments` ON DELETE RESTRICT; chỉ có ở `conversion`, null khi giá trị đổi bằng 0; unique `customer_package_usages_grant_key (tenant_id, grant_id) WHERE grant_id IS NOT NULL` |

Đã dùng của một dòng = số lượt `auto` + `manual_use` − `manual_reversal` có `package_item_id` của dòng (không tính `expiry`, `conversion`, `conversion_reversal`); đã đổi = tổng `sessions` của `conversion` − của `conversion_reversal`; còn lại của gói = `SUM(sessions_included − đã dùng − đã đổi − số buổi hết hạn)` trên các dòng (G1; số buổi hết hạn = `sessions` của lượt `expiry`); gói `time` không có "còn lại". Service khóa dòng gói (`SELECT … FOR UPDATE`) rồi các dòng dịch vụ theo id tăng, kiểm `0 ≤ đã dùng + đã đổi ≤ sessions_included` từng dòng (dòng gói `time` chỉ kiểm `đã dùng ≥ 0`); gói hết **mọi** dòng → `completed` cùng transaction, tính lại khi đảo lượt. "Sắp hết" khi tổng còn lại của gói ≤ 1 (G2, A5). Một lịch hẹn một dịch vụ (G4) trừ đúng 1 dòng: khớp `item.service_id` với dịch vụ của lịch, gói `active`, còn hạn và (`sessions_included` null hoặc còn buổi), đúng cơ sở (gói `branch_id` null hoặc bằng cơ sở lịch); nhiều gói khớp → hạn gần nhất trước (`expires_on ASC NULLS LAST`), rồi gói tạo trước, rồi dòng tạo trước. Tự trừ ưu tiên dòng `appointments.customer_package_item_id` đã chọn tại quầy (khi dòng đó còn khớp) rồi mới tới hạn gần nhất (S30-01b). Sửa dòng của gói đang bị một lịch chưa kết thúc (`confirmed`, `checked_in`, `in_progress`) ghim, hoặc chuyển gói sang cơ sở khác cơ sở của lịch đó → 409 `PACKAGE_IN_USE` (chuyển về mọi cơ sở, `branch_id` null, hoặc đúng cơ sở của lịch thì được).

### `customer_clinical_session_metrics` (S13-03)

Migration 0109 (S13-03a). `id` PK, `UNIQUE (tenant_id, id)`, `customer_id`, `appointment_id` (`customer_clinical_session_metrics_appointment_key` unique `(tenant_id, appointment_id)`; FK tổng hợp tenant đứng đầu `ON DELETE RESTRICT` tới `customers`, `appointments`, `users` hai lần; trigger `appointment_guard` kiểm lịch thuộc khách hoặc khách đã gộp vào nó), `metrics_enc bytea not null` (CHECK `octet_length BETWEEN 33 AND 16416`), `key_version ≥ 1`, `version ≥ 1` mặc định 1, `recorded_by`, `updated_by`, `created_at`, `updated_at`. Index `(tenant_id, customer_id, created_at DESC, id DESC)` và một index mỗi FK người dùng. Trigger `consent_guard` dùng `clinical_consent_guard()` (0051, thay bằng `CREATE OR REPLACE` ở 0109). Chỉ số của khách đã gộp ở lại `customer_id` gốc và sửa được qua hồ sơ giữ lại khi đồng ý `clinical_data` trên chuỗi gộp của hồ sơ giữ lại là `granted`; dòng mới vẫn phải dùng `customer_id` của hồ sơ giữ lại. Quyết định 72.

### `customer_clinical_visibility` (S13-03)

PK `(tenant_id, item_kind, item_id)`; `item_kind` CHECK `IN ('note','photo')`; `customer_id` (kiểm khớp bản ghi gốc bằng trigger INVOKER dưới RLS tenant); `visibility` CHECK `IN ('customer','internal')`; `updated_by` FK tenant-leading → users (migration 0109, S13-03a; FK `customer_id` → customers; index `(tenant_id, customer_id)` và `(tenant_id, updated_by)`; trigger `item_guard` gọi `clinical_visibility_guard()`: mục không có → 23503; mục thuộc khách khác → 23514, trừ khi chủ mục là khách có `merged_into_id` = `customer_id` của dòng (một cấp, cùng quy tắc với `clinical_appointment_guard()`), nên ghi chú/ảnh trước gộp vẫn đặt được hiển thị trên hồ sơ giữ lại). Xóa ảnh (DELETE vẫn mở) để lại dòng hiển thị mồ côi, không có FK tới mục; mọi đường đọc join theo mục còn sống nên dòng mồ côi vô hại. Mặc định cho mục mới theo `portal_settings.clinical_default_*` (A3); dữ liệu có trước ẩn. Chỉ customer liên kết sở hữu dữ liệu, cả `clinical_data` và `portal_clinical_view` granted; audit mỗi lần xem cùng transaction, ảnh ký 300 giây, no-store/SW không cache.

### Bổ sung bảng có sẵn (S10-02, S11-02, S12-01, S13-03)

- `customer_clinical_photos.appointment_id uuid null` (FK tổng hợp `customer_clinical_photos_appointment_fk` → `appointments`, cùng khách: trigger `appointment_guard` kiểm; index riêng một phần `WHERE appointment_id IS NOT NULL`), chỉ INSERT. Đã làm, migration 0109 (S13-03a).
- `consents.kind` thêm `portal_clinical_view`; `consents.method` thêm `customer_app`; `recorded_by` bỏ NOT NULL; CHECK `consents_customer_app_recorder`: `(method = 'customer_app') = (recorded_by IS NULL)` và `consents_portal_view_method`: `(kind = 'portal_clinical_view') = (method = 'customer_app')` (`ADD CONSTRAINT` kiểm mọi dòng cũ: không dòng nào là `customer_app` và đều có `recorded_by`). Đã làm, migration 0109 (S13-03a).
- `audit_logs.actor_kind` thêm `customer` + CHECK `audit_logs_customer_has_actor_id` (S10-02).
- `appointment_holds.kind` thêm `portal`, cột `customer_id uuid null` FK `(tenant_id, customer_id)` → customers; CHECK portal cần customer và không booking link, loại cũ giữ bindings cũ; trigger `delete_guard` giữ nguyên. Ownership hợp lệ tại server trước hold 15 phút. (S12-01)
- `appointments.source` thêm `customer_app` (S12-01).
- `customers.source` thêm `customer_app`; không đổi channel kind/messages/conversations, không thông báo chat app. Khách không tự hủy, liên hệ spa để hủy/đổi; giữ booking token cũ. (S11-02)

### Truy vết US-KH → bảng / route / màn

| Story | Bảng | Route (`/api/portal` trừ khi ghi khác) | Màn |
| --- | --- | --- | --- |
| US-KH-01, -02 | `portal_settings`, `portal_branches`, `portal_services`, `plans.features` | `/api/portal-settings*` (nhân viên) | Cài đặt › App khách hàng |
| US-KH-03, -04 | như trên, `branch_opening_hours`, `branch_services` | `GET public/home`, `public/branches`, `public/services`, `public/slots`, `public/manifest` | Trang chủ công khai, cơ sở, dịch vụ |
| US-KH-05…07 (được U6–U9 thay hợp đồng) | `customer_accounts`, `customer_credentials`, `customer_verification_codes`, `customer_verification_tickets`, `customer_sessions` | `POST auth/start`, `auth/verify`, `auth/register`, `auth/login`, `auth/reset`, `auth/logout`; staff: `POST /api/customers/:id/portal/code`, `POST /api/customers/:id/portal/revoke`, `GET /api/customers/:id/portal` | SĐT/mật khẩu, đăng ký/reset, mã/QR quầy |
| US-KH-08 | đọc `appointments`, `customer_packages` | `GET public/home` (`features.phase2`) | Trang chủ |
| US-KH-09…11 | `customer_packages`, `customer_package_items`, `customer_package_usages` | `/api/customers/:id/packages*` (nhân viên) | Hồ sơ khách › Liệu trình |
| US-KH-21 | `service_packages`, `service_package_items`, `portal_packages`, `service_package_imports` | `/api/service-packages*` (nhân viên), `PUT /api/portal-settings/packages/:id`, `GET public/packages` | Cài đặt › Đặt lịch › Gói dịch vụ; app khách › Gói dịch vụ |
| US-KH-12, -13 | + `customer_clinical_*`, `consents` | `GET me/packages`, `GET me/packages/:id`, `GET me/packages/:id/clinical`, `GET me/consents`, `POST me/consents` | Liệu trình, chi tiết, đồng ý |
| US-KH-14 | `customer_clinical_session_metrics`, `customer_clinical_visibility` | `/api/customers/:id/clinical/*` (nhân viên, mở rộng) | Hồ sơ khách › Da/sức khỏe |
| US-KH-15, -16 (U5) | `appointments`, `appointment_holds` | `GET me/appointments`, `GET me/appointments/:id`, `POST me/holds`, `POST me/appointments`, `POST me/appointments/:id/accept-proposal` | Lịch hẹn, đặt lịch; không tự hủy |
| US-KH-17 (U4 thay thế) | liên hệ cơ sở đã công bố | không route chat | Gọi/mở Zalo ngoài app |
| US-KH-18 | `customer_push_subscriptions` | `POST me/push-subscriptions`, `DELETE me/push-subscriptions`, `GET me/push-subscriptions` (khóa công khai VAPID + `subscribed`) | Tài khoản |
| US-KH-19 | `plans.features`, `customer_orders`, `customer_payments` | `GET public/home` (`features.phase2`), `GET me/orders`, `GET me/payments` | Đơn hàng, hero |
| US-KH-20 | `customer_accounts`; `customers`, `customer_identities` của hồ sơ liên kết | `GET me`, `POST auth/change-password` (400 `PORTAL_CURRENT_PASSWORD_INVALID`; thu hồi các phiên khác, giữ phiên hiện tại; audit `portal.password_changed`) | Tài khoản |

Ca nghiệm thu DB/API tương lai: đủ quyền/scope → OK; thiếu quyền staff → 403; khác cơ sở/khách → 404; tenant khác bị ẩn; session/proof thu hồi không dùng lại; SĐT đã có hồ sơ thì tự liên kết, thiếu đồng ý thì không clinical; SĐT không hợp lệ bị từ chối. Đây là yêu cầu S11–S13, **không phải bằng chứng test hiện tại**; chưa có executable portal test.

## 19. Nhiều cơ sở (thiết kế S15-01, ADR 0003)

Thiết kế, chưa có migration trừ `channel_account_branches` (0092); nguồn: ADR 0003 mục Quyết định (M1–M23), quyết định 81–88, quyền ở mục 2.5 và `permissions.md` §7.13. Quy ước như mục 18: `tenant_id uuid not null`, `created_at`/`updated_at timestamptz not null default now()`, FK tổng hợp bắt đầu bằng `tenant_id` trỏ `(tenant_id, id)` của bảng cha; mỗi bảng ENABLE + FORCE ROW LEVEL SECURITY + policy `tenant_isolation` (USING + WITH CHECK theo `current_setting('app.tenant_id')`) + GRANT theo cột trong cùng migration; không cấp `TRUNCATE`, `REFERENCES`, `TRIGGER`; `spa_gateway`, `spa_platform`, `spa_relay` không quyền nào (test catalog âm từng bảng). `uid`, `globalId`, SĐT không vào log, DTO, audit hay outbox: chỉ id và enum.

### `channel_account_branches` (S15-02)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `tenant_id` | uuid not null | phần đầu PK `(tenant_id, channel_account_id, branch_id)` |
| `channel_account_id` | uuid not null | FK `(tenant_id, channel_account_id)` → `channel_accounts (tenant_id, id)` |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches (tenant_id, id)`; index `(tenant_id, branch_id)` |
| `is_default` | boolean not null default false | Zalo mặc định của cơ sở: unique `(tenant_id, branch_id) WHERE is_default`; chỉ trỏ tài khoản `active` (gỡ tài khoản xóa cờ, giữ dòng nối) |
| `created_by` | uuid null | FK `(tenant_id, created_by)` → `users (tenant_id, id)`; null ở dòng backfill |
| `created_at`, `updated_at` | timestamptz not null | |

RLS ENABLE + FORCE + `tenant_isolation` (migration 0092, S15-02a). Backfill trong migration: mỗi `channel_accounts` (kể cả `removed`, để lịch sử vẫn hiện cho đúng cơ sở) một dòng `(id, branch_id)`; `is_default = true` cho tài khoản `active` tạo sớm nhất (`created_at`, rồi `id`) của mỗi cơ sở chưa có mặc định. Tập tenant của backfill (FORCE RLS áp cả `spa_migrator`): `tenant_domains.tenant_id` ∪ `platform_channel_health.account_tenant_id` ∪ id demo cố định; đặt `app.tenant_id` từng tenant rồi trả lại giá trị cũ; chạy lại không đổi gì (`ON CONFLICT DO NOTHING`, chỉ đặt mặc định khi cơ sở chưa có). Kết nối Zalo tự nối cơ sở tạo (trigger `branch_link` trên `channel_accounts`, `created_by` chép từ tài khoản), là mặc định khi cơ sở chưa có mặc định và tài khoản `active`; gỡ tài khoản xóa cờ mặc định, giữ dòng (trigger `unset_default`, không tự chọn mặc định mới); bật cờ cho tài khoản không `active` → 23514 `CHANNEL_DEFAULT_NOT_ACTIVE` (trigger `default_guard`). Thứ tự khóa của bên ghi danh sách (S15-03): `branches` `FOR NO KEY UPDATE`, rồi `channel_accounts`, rồi dòng nối. Service kiểm: tài khoản `active` luôn có ≥ 1 cơ sở (409 `CHANNEL_ACCOUNT_NEEDS_BRANCH`); mặc định phải là tài khoản `active` có trong danh sách của cơ sở đó (422); sửa danh sách ghi audit `channel_account.branches_changed` (chỉ id, cờ mặc định) cùng transaction (M9).

### `campaign_channel_accounts` (S15-08, migration 0097)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `tenant_id` | uuid not null | phần đầu PK `(tenant_id, campaign_id, channel_account_id)` |
| `campaign_id` | uuid not null | FK `(tenant_id, campaign_id)` → `campaigns (tenant_id, id)` |
| `channel_account_id` | uuid not null | FK `(tenant_id, channel_account_id)` → `channel_accounts (tenant_id, id)`; index `(tenant_id, channel_account_id)` (tra ngược, như index cơ sở của M1) |
| `created_at`, `updated_at` | timestamptz not null | |

RLS ENABLE + FORCE + `tenant_isolation`; GRANT `spa_app` chỉ SELECT, INSERT (mục 2.5): bộ Zalo bất biến sau khi tạo; trigger `link_primary_account` (AFTER INSERT trên `campaigns`) chèn Zalo chính `campaigns.channel_account_id` nên Zalo chính luôn thuộc bộ; migration 0097 chép Zalo chính của mọi campaign có sẵn vào bộ. `campaign_recipients.channel_account_id` phải thuộc bộ (FK `campaign_recipients_campaign_account_fk`, mục FK đổi). Service kiểm: tài khoản chọn thuộc danh sách của một cơ sở trong phạm vi `campaign.create` của người tạo (Chủ sở hữu: mọi tài khoản; `permissions.md` P-04). Mỗi khách ≤ 1 lượt mỗi campaign: hội thoại 1-1 trên các tài khoản đã chọn theo `last_inbound_at desc nulls last, last_message_at desc, id`; không có → `skipped` `no_thread` (M11).

### `customer_global_ids` (S15-14a, migration 0098)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `tenant_id` | uuid not null | phần đầu PK `(tenant_id, global_id)` |
| `global_id` | text not null | `globalId` Zalo; CHECK `customer_global_ids_value`: `~ '^[A-Za-z0-9_-]{1,128}$'` (khớp `zaloProfileReplySchema.globalId`); không log, không DTO; không UPDATE |
| `customer_id` | uuid not null | FK `customer_global_ids_customer_fk` `(tenant_id, customer_id)` → `customers (tenant_id, id)`; index `customer_global_ids_customer_idx (tenant_id, customer_id)`; chỉ UPDATE khi gộp (trigger `customer_follows_merge`) |
| `source_channel_account_id` | uuid not null | FK `customer_global_ids_account_fk` `(tenant_id, source_channel_account_id)` → `channel_accounts (tenant_id, id)`; index `customer_global_ids_account_idx`; tài khoản đã cho ra `globalId`; không UPDATE |
| `created_at`, `updated_at` | timestamptz not null | |

RLS ENABLE + FORCE + `tenant_isolation`; GRANT `spa_app` SELECT, INSERT, UPDATE (`customer_id`, `updated_at`); không DELETE/TRUNCATE; vai trò khác không có quyền. Gộp khách (`applyMerge`) chuyển dòng sang khách giữ lại, đếm vào `moved.global_ids`. PK `customer_global_ids_pkey (tenant_id, global_id)` là chốt cuối của thứ tự khóa: 23505 → rollback savepoint, đọc lại, đi nhánh "đã có" (M17). Audit/outbox chỉ id/enum (M13).

### `channel_contacts` (S15-15a, migration 0099)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | PK `id` (UUID v7 do bên ghi cấp, không default); UNIQUE `(tenant_id, id)` |
| `channel_account_id` | uuid not null | FK `(tenant_id, channel_account_id)` → `channel_accounts (tenant_id, id)` |
| `kind`, `external_id` | text not null | `kind IN ('user','group')`; `external_id ~ '^[0-9A-Za-z_-]{1,64}$'`; UNIQUE `channel_contacts_account_key (tenant_id, channel_account_id, kind, external_id)` |
| `display_name` | text null | CHECK `char_length(display_name) <= 2000` (như `customers.display_name`; tên Zalo có thể rỗng hoặc dài) |
| `alias_name` | text null | S29-01, migration 0123. Alias/tên gợi nhớ do tài khoản Zalo của spa đặt cho bạn (từ `getAliasList`), gateway ghi; CHECK 1–200 ký tự khi khác null, không rỗng sau trim |
| `alias_synced_at` | timestamptz null | S29-01, migration 0123. API đánh dấu bằng `updated_at` sau khi áp alias vào `customers.nickname`; khác `updated_at` nghĩa là có alias chờ đồng bộ |
| `alias_changed_at` | timestamptz null | S29-01, migration 0124. Gateway ghi lúc thấy tên gợi nhớ đổi. Nhiều tài khoản đặt tên cho cùng một khách thì tên đổi gần nhất được dùng (chủ dự án chốt 22/12/2026) |
| `phone` | text null | Migration 0141. SĐT E.164 Zalo trả trong danh sách bạn (`getAllFriends`), gateway ghi; CHECK `kind = 'user'` và `~ '^\+[1-9][0-9]{6,14}$'`; lần đồng bộ không có số thì giữ số cũ; không log, không trả qua API (hồ sơ khách che theo `customer.phone.full`) |
| `phone_changed_at`, `phone_synced_at` | timestamptz null | Migration 0141. Gateway ghi mốc thấy số đổi; `contact_sweep` chép mốc đó sang `phone_synced_at` sau khi đưa số vào khách đã gắn qua `linkZaloPhone` (thêm số, giữ số khách đang có, hoặc ghi xung đột `phone`; không gộp). Khác nhau nghĩa là có số đang chờ; số nhân viên đã xóa không tự quay lại |
| `global_id` | text null | CHECK `~ '^[A-Za-z0-9_-]{1,128}$'`; không log |
| `is_friend`, `member_count` | boolean null, integer null | số thành viên CHECK `>= 0`; hình dạng theo `kind` ở dưới |
| `account_status` | smallint null | `accountStatus` Zalo trả trong danh sách bạn (migration 0151), CHECK `>= 0`; 3 = tài khoản đã vô hiệu hóa, campaign bỏ qua (`zalo_account_disabled`); đồng bộ không có giá trị thì giữ giá trị cũ |
| `last_synced_at` | timestamptz not null | bên đồng bộ cấp, không default |
| `gone_at`, `history_pulled_at` | timestamptz null | mốc biến mất và đã kéo lịch sử nhóm; gateway ghi |
| `excluded_at`, `excluded_by_user_id` | timestamptz null, uuid null | cùng NULL hoặc cùng có giá trị; FK `(tenant_id, excluded_by_user_id)` → `users (tenant_id, id)`; API ghi |
| `customer_id` | uuid null | FK `(tenant_id, customer_id)` → `customers (tenant_id, id)`; index `(tenant_id, customer_id) WHERE customer_id IS NOT NULL`; trigger `channel_contacts_customer_link`: gateway thêm dòng với NULL; API gắn một lần từ NULL sang khách còn sống (`merged_into_id` NULL, khóa FOR SHARE khách để không chạy đua với gộp) cùng tenant, sau đó chỉ đổi sang `merged_into_id` của khách cũ; không xóa về NULL (23514) |
| `created_at`, `updated_at` | timestamptz not null default now() | |

CHECK `channel_contacts_kind_shape`: `user` bắt buộc `is_friend` khác NULL, `member_count` và `history_pulled_at` NULL; `group` bắt buộc `global_id`, `is_friend`, `customer_id` NULL. CHECK `channel_contacts_exclusion_pair`: `(excluded_at IS NULL) = (excluded_by_user_id IS NULL)`. Index `channel_contacts_pending_idx (tenant_id, channel_account_id, kind) WHERE customer_id IS NULL AND excluded_at IS NULL AND gone_at IS NULL`; S29-01 thêm `channel_contacts_alias_pending_idx (tenant_id, channel_account_id, id) WHERE customer_id IS NOT NULL`. **S29-01 (migration 0123):** gateway gọi `getAliasList` khi đồng bộ danh bạ (best effort, phân trang tối đa 50 trang × 100, lỗi/thiếu SDK không xóa alias cũ); `contact_sweep` của API áp alias mới nhất còn hiệu lực vào `customers.nickname` (nhiều tài khoản: `alias_changed_at` mới nhất thắng; `updated_at` chỉ đổi khi dữ liệu đổi; alias rỗng hoặc contact gone/excluded trả về null khi không còn alias nào). RLS ENABLE + FORCE + `tenant_isolation`, quyền cột tại §2.1, trigger `no_truncate` gọi `refuse_truncate()`. Khi gộp, dòng bạn theo hồ sơ giữ lại; lựa chọn loại trừ giữ nguyên. `customers.source` nhận thêm `zalo_sync` (khách tạo từ danh sách bạn), không phải nguồn campaign khách mới; danh mục shared/API đổi ở S15-15e. **Người chưa kết bạn có tên gợi nhớ (chủ dự án chốt 24/12/2026, thay quy tắc "chỉ bạn bè có globalId" 10/12/2026):** `contact_sweep` tạo khách tạm `zalo_sync` theo UID của tài khoản (không gắn `customer_id`, để còn "sạch") và chèn `zalo_profile_lookups` `pending` theo đợt ≤ 45 người mỗi 11 phút (gateway: 1 lượt/10 phút), người nhắn tới thì được tra ngay; SĐT tra được thuộc khách khác thì hồ sơ tạm còn sạch tự gộp vào khách đó (M18, cả khi báo lịch và đăng ký app); có globalId thì tự gộp với cùng người ở tài khoản khác (M18), không có thì giữ hồ sơ riêng theo tài khoản, không đoán.

### `channel_avatars` (S26-01a, migration 0118)

Nguồn ảnh đại diện Zalo của bạn bè/nhóm theo từng tài khoản kênh, kèm trạng thái tải. Gateway chỉ ghi URL nguồn; S26-02 (API, `spa_app`) tải byte qua guard `media-fetch` và ghi các cột trạng thái/lưu trữ.

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | PK `id` (UUID v7 do bên ghi cấp, không default); UNIQUE `(tenant_id, id)` |
| `channel_account_id` | uuid not null | FK `channel_avatars_account_fk (tenant_id, channel_account_id)` → `channel_accounts (tenant_id, id)` |
| `kind`, `external_id` | text not null | `kind IN ('user','group')`; `external_id ~ '^[0-9A-Za-z_-]{1,64}$'`; UNIQUE `channel_avatars_account_key (tenant_id, channel_account_id, kind, external_id)` |
| `source_url` | text null | CHECK `char_length <= 2000 AND ~ '^https://'`; đã chuẩn hóa bằng `normalizeZaloAvatarUrl` (`packages/shared`: https, host thuộc `ZALO_CDN_HOST_SUFFIXES`, không userinfo/cổng/fragment); có thể chứa token ký nên không log |
| `storage_key` | text null | CHECK `char_length <= 512` và bắt đầu bằng `tenants/<tenant_id>/avatars/`; quy ước `tenants/<t>/avatars/<acct>/<kind>/<external_id>/<sha256[0:32]>.webp` (hash nội dung WebP đã chuẩn hóa; S26-02b) |
| `mime_type` | text null | CHECK `~ '^image/(jpeg\|png\|webp\|gif)$'` |
| `status` | text not null default `'pending'` | CHECK `IN ('pending','stored','failed')` |
| `attempts` | integer not null default 0 | CHECK `>= 0` |
| `last_error` | text null | CHECK `~ '^[a-z_]{1,64}$'` (mã lỗi, không bao giờ là URL hay thông điệp) |
| `next_attempt_at`, `fetched_at` | timestamptz null | S26-02 ghi |
| `created_at`, `updated_at` | timestamptz not null default now() | |

CHECK `channel_avatars_stored_shape`: `status = 'stored'` thì `source_url`, `storage_key`, `mime_type`, `fetched_at` đều khác NULL. CHECK `channel_avatars_no_source_shape`: `source_url` NULL thì `storage_key`, `mime_type`, `fetched_at`, `last_error`, `next_attempt_at` NULL, `status = 'pending'`, `attempts = 0`. Index `channel_avatars_due_idx (tenant_id, next_attempt_at) WHERE source_url IS NOT NULL AND status <> 'stored'`.

Trigger `channel_avatars_source_change` (BEFORE UPDATE OF `source_url`): URL không đổi thì giữ nguyên; URL đổi thì `status = 'pending'`, `attempts = 0`, `last_error` và `next_attempt_at` NULL, **giữ** `storage_key`/`mime_type`/`fetched_at` để ảnh cũ còn hiển thị đến khi tải xong ảnh mới; URL về NULL thì xóa luôn `storage_key`, `mime_type`, `fetched_at`. S26-02 phải ghi kết quả tải bằng `UPDATE ... WHERE source_url = <url đã tải>` để một lần tải cũ không ghi đè URL mới hơn.

**S26-02b worker** (`apps/api/src/modules/channel/avatar-fetch.job.ts`, job `channel.avatar_fetch`, hàng đợi `media`, dữ liệu `{}`). Mồi từ ingest trạng thái kênh và từ lần lưu nguồn ảnh qua tra hồ sơ (`avatar-arm.ts`, một job mỗi tenant mỗi bucket 10 phút, lỗi mồi bị nuốt trong savepoint). Mỗi vòng nhận **một** dòng đến hạn (`source_url` khác NULL, `status = 'pending'`, `next_attempt_at` NULL hoặc đã qua, tài khoản `active` `zalo_personal`) bằng `FOR UPDATE SKIP LOCKED` và đẩy `next_attempt_at` thêm 90 giây (lease, commit ngay; không giữ transaction khi gọi mạng/lưu trữ). Tải qua `downloadMedia` (chỉ host CDN, tối đa 2 MiB, 15 giây), chuẩn hóa WebP 240x240, ghi object rồi `UPDATE ... WHERE id AND source_url = <url đã tải> AND status = 'pending' AND attempts = <giá trị lúc nhận>`: thành công thì `status = 'stored'`, `attempts = 0`, `last_error`/`next_attempt_at` NULL; ghi 0 dòng (URL đổi hoặc mất lease) thì xóa object mới trừ khi trùng key hiện tại. Làm mới: key mới được ghi, object cũ bị xóa (cùng nội dung thì cùng key, không xóa); trong lúc tải, ảnh cũ vẫn hiển thị, nên nơi đọc dùng `storage_key IS NOT NULL` chứ không gọi Zalo. Lỗi vĩnh viễn (host không cho phép, 302, quá 2 MiB, ảnh không giải mã được) hoặc lần thứ 8 thì `status = 'failed'`, `next_attempt_at` NULL; lỗi tạm thì `status = 'pending'`, `attempts + 1`, `next_attempt_at = now() + backoff[attempts]` với backoff 1 phút, 5 phút, 30 phút, 2 giờ, 6 giờ, 24 giờ, 24 giờ; `storage_key`/`mime_type`/`fetched_at` giữ nguyên, `last_error` là mã lỗi `^[a-z_]{1,64}$`. Log chỉ có `tenantId`, `jobId`, `avatarId`, mã lỗi.

**S26-02d backfill** (`apps/api/src/modules/channel/inbound/avatar-backfill.ts`, job `channel.avatar_backfill`, hàng đợi `maintenance`, dữ liệu `{}`). Bạn bè và nhóm chỉ nhận URL qua đồng bộ danh bạ (không gọi Zalo ở đây); job này lấp ảnh cho **người dùng không phải bạn**. Mồi từ ingest trạng thái `connected` (`armAvatarBackfill`, một job mỗi tenant mỗi bucket 30 phút, lỗi mồi bị nuốt trong savepoint). Ứng viên: định danh `zalo_uid` (uid khớp `^[0-9A-Za-z_-]{1,64}$`) của tài khoản `zalo_personal` `active` và `connected`, **không** có dòng `channel_contacts` là bạn còn hiện diện và **không** có `zalo_profile_lookups` đang `pending`, thỏa một trong: chưa có dòng `channel_avatars`; dòng đánh dấu "đã kiểm, không có ảnh" (`source_url` NULL) quá 7 ngày; ảnh `stored` có `fetched_at` quá 30 ngày và `updated_at` quá 7 ngày; ảnh `failed` quá 7 ngày; khách và định danh `zalo_uid` còn thiếu cả `display_name` và dòng avatar đã quá 7 ngày (lấp tên Zalo từ `getUserInfo`). Thứ tự: chưa từng kiểm trước, rồi dòng chờ lâu nhất. Chỉ gọi qua `requestZaloProfile` (cùng làn với tra định danh; gateway giữ trần cứng `profilesPerHour` 20), ngân sách thấp hơn nhiều: bộ đếm Redis `avatar:bf:<tài khoản>:<giờ>` tối đa 5 lượt/giờ/tài khoản (lỗi Redis thì từ chối), tối đa 3 lượt mỗi tài khoản mỗi lần chạy, tối đa 6 lượt mỗi lần chạy, và tài khoản có tra định danh đã đến hạn thì bị bỏ qua lượt này (tra định danh luôn đi trước). Kết quả: `found` → ghi `displayName` (nếu có) vào chỗ tên Zalo còn trống của định danh và khách (`applyZaloDisplayName`, không ghi đè tên đã có); có ảnh → `saveBackfillAvatar` (URL đổi thì trigger đặt `pending` và giữ ảnh cũ; cùng URL mà bản `stored`/`failed` đã cũ thì `UPDATE` đặt lại `pending`, `attempts = 0`), rồi mồi `channel.avatar_fetch`; mọi kết quả khác (`found` không ảnh, `missing`, timeout/`failed`, không trả lời) → `touchAvatarMarker` (dòng mới không `source_url` hoặc đẩy `updated_at`, không bao giờ đổi `source_url`/`status`), nên uid lỗi chờ 7 ngày mới được hỏi lại; lỗi `rate_limited`, `not_connected`, `unavailable` dừng tài khoản đó và không ghi gì. Mỗi lần ghi trong `withTenant` và savepoint riêng, lỗi bị nuốt; log chỉ có `avatar.backfill`, `tenantId`, `backfill_failed`, không bao giờ uid hay URL. Job không tự hẹn lại; bucket 30 phút kế tiếp mồi lại.


### `zalo_profile_lookups` (S15-09a, migration 0096; dùng chung S15-09, S15-14)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `tenant_id` | uuid not null | phần đầu PK `(tenant_id, channel_account_id, uid)` |
| `channel_account_id` | uuid not null | FK `(tenant_id, channel_account_id)` → `channel_accounts (tenant_id, id)` |
| `uid` | text not null | uid khách trên tài khoản này (CHECK 1–128 ký tự, như `customer_identities.value`); không log |
| `status` | text not null default `pending` | `pending` \| `done` \| `missing` \| `failed` (CHECK). `done` = có `globalId`; `missing` = Zalo trả không có ID (không đoán; chỉ thử lại khi có tin mới sau 7 ngày); `failed` sau 10 lần; tin mới của cùng UID đặt lại `pending` nếu `failed` |
| `attempts` | integer not null default 0 | CHECK `attempts BETWEEN 0 AND 1000` |
| `next_attempt_at` | timestamptz not null default now() | backoff khi lỗi, timeout 10 s hoặc chạm hạn mức: 1 phút, 5 phút, 30 phút, 2 giờ, 6 giờ rồi giữ 6 giờ |
| `last_error` | text | NULL hoặc mã máy (CHECK `^[a-z_]{1,40}$`), không văn bản tự do hay giá trị định danh |
| `created_at`, `updated_at` | timestamptz not null default now() | |

RLS ENABLE + FORCE + `tenant_isolation`. Index `zalo_profile_lookups_due_idx (tenant_id, next_attempt_at) WHERE status = 'pending'`. Ingest chèn `pending` cùng transaction tạo định danh `zalo_uid` mới (không gọi mạng). Worker lấy dòng đến hạn, gọi gateway `getUserInfo` qua lane `profile`, mặc định ≤ 20 lượt/giờ/tài khoản (cấu hình chỉ siết). Kết quả `found` mang thêm `displayName` (tên Zalo, đọc từ `displayName`/`zaloName`, tối đa 200 code point): worker ghi vào chỗ tên Zalo còn trống của định danh `zalo_uid` và `customers.display_name` (không ghi đè tên đã có); tin vào có hint trực tiếp cũng dùng `displayName` khi message không mang `senderName`. Kết quả có SĐT (S15-09) đi cùng đường, so khớp theo "So khớp sau tra" (M14).

### `customer_identity_conflicts` (S15-09a, migration 0096; dùng chung S15-09, S15-14)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid not null | PK `id` (UUID v7); `UNIQUE (tenant_id, id)` |
| `kind` | text not null | `global_id` \| `phone` \| `uid` (CHECK) |
| `customer_id` | uuid not null | FK `(tenant_id, customer_id)` → `customers (tenant_id, id)` |
| `other_customer_id` | uuid not null | FK `(tenant_id, other_customer_id)` → `customers (tenant_id, id)` |
| `channel_account_id` | uuid null | FK `(tenant_id, channel_account_id)` → `channel_accounts (tenant_id, id)` |
| `status` | text not null default `open` | `open` \| `resolved` (CHECK) |
| `resolved_at` | timestamptz | |
| `resolved_by` | uuid | FK `(tenant_id, resolved_by)` → `users (tenant_id, id)` |
| `created_at`, `updated_at` | timestamptz not null default now() | |

RLS ENABLE + FORCE + `tenant_isolation`. CHECK `customer_id <> other_customer_id`; CHECK `(status = 'resolved') = (resolved_at IS NOT NULL)`. Unique index `customer_identity_conflicts_open_key (tenant_id, kind, customer_id, other_customer_id) WHERE status = 'open'`; index `customer_identity_conflicts_other_customer_idx (tenant_id, other_customer_id)`. Không lưu giá trị định danh. Xem cần `customer.edit` phủ cả hai hồ sơ; giải quyết bằng màn gộp hiện có chỉ khi có SĐT trùng, còn lại hỗ trợ kỹ thuật (M16).

### FK đổi

- `conversations`: giữ FK `(tenant_id, channel_account_id, branch_id)` → `channel_accounts (tenant_id, id, branch_id)` (quyết định 10) và unique `conversations_branch_key`; `branch_id` = cơ sở tạo của tài khoản, chép lúc tạo (M3, quyết định 82).
- `internal_notes.branch_id`, `conversation_response_events.branch_id`: giữ FK tới `conversations (tenant_id, id, branch_id)`, làm thuộc tính lịch sử.
- `booking_links` (S15-05): FK `(tenant_id, conversation_id, branch_id)` → `conversations` (quyết định 37) đổi thành `(tenant_id, conversation_id)` → `conversations (tenant_id, id)`; service kiểm `branch_id` thuộc danh sách của tài khoản hội thoại (M3, M10) (migration 0094).
- `campaigns` (S15-08): FK `campaigns_channel_account_fk` `(tenant_id, channel_account_id, branch_id)` → `channel_accounts` đổi thành `(tenant_id, channel_account_id)` → `channel_accounts (tenant_id, id)` (`ON DELETE restrict`); `branch_id` = cơ sở sở hữu; `channel_account_id` = Zalo chính, luôn thuộc `campaign_channel_accounts`; unique `(tenant_id, id, channel_account_id)` giữ lại, không còn FK nào trỏ tới (M3, M11) (migration 0097).
- `campaign_recipients` (S15-08): FK `campaign_recipients_campaign_fk` `(tenant_id, campaign_id, channel_account_id)` → `campaigns` đổi thành `(tenant_id, campaign_id)` → `campaigns (tenant_id, id)`; thêm `campaign_recipients_campaign_account_fk` `(tenant_id, campaign_id, channel_account_id)` → `campaign_channel_accounts (tenant_id, campaign_id, channel_account_id)`: tài khoản của người nhận thuộc bộ Zalo của campaign (M11) (migration 0097).

### Thứ tự khóa

Áp cho mọi đường tìm/tạo/gộp khách theo định danh: ingest, tra hồ sơ, đồng bộ bạn bè S15-15, đăng ký app S11 (M17):

1. Dòng `channel_accounts` của UID (khóa ingest hiện có, `apps/api/src/modules/channel/inbound/ingest.ts:41-58`), trên đường ingest (`FOR NO KEY UPDATE`) và đăng ký app S11-05 (`FOR SHARE`, chỉ khi proof có sender; hai đăng ký không chặn nhau).
2. `pg_advisory_xact_lock(hashtextextended('cgid:' || tenant_id || ':' || global_id, 0))`.
3. `pg_advisory_xact_lock(hashtextextended('cphone:' || tenant_id || ':' || encode(phone_bidx, 'hex'), 0))`.
4. `customers` `FOR UPDATE` theo id tăng dần, sau khi theo `merged_into_id`.
5. Ghi `customer_identities`, `customer_global_ids`, `conversations`, outbox, audit.

Không lấy khóa bậc thấp hơn sau khi giữ bậc cao hơn; không gọi mạng khi giữ khóa; ingest không chờ tra hồ sơ. Unique `(tenant_id, global_id)` là chốt cuối: 23505 → rollback savepoint, đọc lại, đi nhánh "đã có".

### So khớp sau tra

UID u trên tài khoản A, `globalId` g, SĐT p nếu Zalo trả; chủ(x) = hồ sơ đang giữ định danh x sau khi theo `merged_into_id`. Xét g trước, p sau (M18):

- g chưa có chủ → gắn g cho chủ(u). chủ(g) = chủ(u) → xong.
- chủ(g) khác chủ(u) và chủ(u) là hồ sơ tạm sạch (mục `customers.provisional`, M15) → gộp chủ(u) vào chủ(g): chuyển định danh, hội thoại; audit `customer.merged` actor `system`, outbox cùng transaction. Còn lại → xung đột `global_id`, giữ nguyên.
- p chưa có chủ → thêm định danh `phone` cho chủ(u). chủ(p) khác chủ(u): hồ sơ tạm sạch → gộp vào chủ(p), không thì xung đột `phone`.
- Sự kiện thô đã kèm g (cache gateway hoặc đồng bộ bạn bè S15-15) → ingest áp quy tắc này ngay, theo thứ tự khóa ở trên.
- Định danh chung không mở quyền nhắn trên Zalo khác: gửi vẫn theo `zalo_uid` của từng tài khoản.

"Sạch" kiểm lại trong transaction gộp, dưới khóa: `provisional`, đúng 1 định danh, không `appointments`, `customer_notes`, `consents`, `customer_clinical_*`, `customer_packages` (khi bảng đã có, S13), `customer_accounts` (app khách), người phụ trách gán tay (M15).

Số migration kiểm trên `origin/dev` khi viết (mới nhất hiện tại: 0105).

## 20. Đơn dịch vụ và thu chi của khách (thiết kế S19, [T1–T5](decisions/2026-12-16-customer-orders-payments.md), 16/12/2026)

Migration 0106 (S19-01a); API đơn (tạo/hủy/danh sách) có từ S19-03; API thu/đảo có từ S19-04; API báo cáo doanh thu và công nợ có từ S19-05. Migration 0130 (S32-01a) thêm dòng số dư cấp vào sổ thu (quyết định 98), chưa có API. Quy ước như mục 17/18/19: `id uuid` PK UUID v7, `tenant_id uuid not null`, `UNIQUE (tenant_id, id)`, `created_at`/`updated_at timestamptz not null default now()` (bảng append-only/bất biến chỉ `created_at`), FK tổng hợp bắt đầu bằng `tenant_id` (`ON DELETE RESTRICT`), ENABLE + FORCE RLS + policy `tenant_isolation` **trong cùng migration**, GRANT tường minh cho `spa_app`; `spa_platform`, `spa_gateway`, `spa_relay` không quyền; `refuse_truncate()` mọi bảng, bảng append-only thêm `refuse_update_delete()`. Tiền là `bigint` VND; không lưu mã giao dịch ngoài, không PII trong log/audit/outbox.

```mermaid
erDiagram
  customers ||--o{ customer_orders : "đơn dịch vụ"
  customer_orders ||--o{ customer_order_items : "dòng (bất biến)"
  services |o--o{ customer_order_items : "dịch vụ lẻ"
  customer_packages |o--o{ customer_order_items : "bán gói (S13)"
  products |o--o{ customer_order_items : "bán lẻ (S25)"
  vouchers |o--o{ customer_order_items : "bán voucher (S32)"
  customers ||--o{ customer_payments : "thu (append-only)"
  customer_orders |o--o{ customer_payments : "gắn đơn / trả chung null"
  customer_payments |o--o| customer_payments : "đảo một lần"
  customer_payments |o--o{ customer_payments : "khoản cấp: tiêu, đóng"
  customer_order_items |o--o| customer_payments : "cấp từ voucher"
  customer_order_items ||--o{ customer_order_returns : "trả (append-only)"
  customer_payments |o--o| customer_order_returns : "khoản cấp của dòng trả"
```

| Bảng | Loại | `spa_app` | Ghi chú |
| --- | --- | --- | --- |
| `customer_orders` | tenant | SELECT, INSERT (kể cả `idempotency_key`, `request_hash`, S25-03a); UPDATE chỉ `status`, `cancel_reason`, `version`, `updated_at`; không DELETE | hủy = `cancelled` giữ dòng |
| `customer_order_items` | tenant, bất biến | SELECT, INSERT | không UPDATE/DELETE; `refuse_update_delete()` |
| `customer_payments` | tenant, append-only | SELECT, INSERT (0130: thêm INSERT cột `grant_source`, `expires_on`, `grant_id`, `order_item_id`, `close_reason`) | `refuse_update_delete()`; trigger `ledger_guard` (0130) |
| `customer_order_returns` | tenant, append-only | SELECT, INSERT (mọi cột trừ `created_at`) | `refuse_update_delete()`; trigger `return_guard` (0138) |

### `customer_orders` (S19-01)

| Cột | Kiểu | = | Ghi chú |
| --- | --- | --- | --- |
| `customer_id` | uuid not null | | FK → `customers` |
| `branch_id` | uuid not null | | FK → `branches`; cơ sở nơi bán |
| `status` | text not null default `'active'` | = | CHECK `IN ('active','cancelled')` |
| `cancel_reason` | text null | = | bắt buộc khi `cancelled` (CHECK), ≤ 300 |
| `version` | int not null default 1 | = | |
| `created_by` | uuid not null | | FK → `users` |
| `idempotency_key`, `request_hash` | text null | | S25-03a (0116): 1–100 (`customer_orders_idempotency_key_length`, `customer_orders_request_hash_length`); CHECK cặp cùng null/không null (`customer_orders_idempotency_pair`); `spa_app` chỉ INSERT |

`UNIQUE (tenant_id, id, customer_id)` làm đích FK tổng hợp của sổ thu (kiểm thu gắn đúng khách). Index `(tenant_id, customer_id, status)`, `(tenant_id, customer_id, created_at DESC, id DESC)`, `(tenant_id, branch_id, created_at)`; unique một phần `customer_orders_idempotency_key` `(tenant_id, created_by, idempotency_key) WHERE idempotency_key IS NOT NULL` (S25-03a). Tổng tiền đơn = `SUM(unit_price_vnd × quantity)` các dòng, không cột tổng ghi tay (T1).

### `customer_order_items` (S19-01, bất biến)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `order_id` | uuid not null | FK tổng hợp `(tenant_id, order_id)` → `customer_orders(tenant_id, id)` |
| `kind` | text not null | CHECK `IN ('service','package','product','voucher')` (thêm `voucher` ở migration 0131) |
| `service_id` | uuid null | FK → `services` (kể cả archived, lịch sử giữ tên); bắt buộc khi `service` |
| `customer_package_id` | uuid null | FK → `customer_packages` (gói đã tạo cho khách, S13-01); bắt buộc khi `package` |
| `unit_price_vnd` | bigint not null | CHECK ≥ 0; snapshot lúc bán, không đọc lại danh mục/gói sau đó |
| `created_at` | timestamptz not null default now() | |
| `product_id` | uuid null | FK `(tenant_id, product_id)` → `products` `ON DELETE RESTRICT` (S25-02a, migration 0115); bắt buộc khi `product` |
| `quantity` | int not null default 1 | CHECK 1..999; chỉ dòng `product` được > 1 |
| `cost_total_vnd` | bigint null | CHECK ≥ 0, chỉ dòng `product`; chỉ INSERT (không UPDATE), S25-03 điền, không ra API |
| `voucher_id` | uuid null | FK `(tenant_id, voucher_id)` → `vouchers` `ON DELETE RESTRICT` (`customer_order_items_voucher_fk`, S32-04, migration 0131); bắt buộc khi `voucher` |
| `voucher_name` | text null | snapshot tên voucher lúc bán; có khi và chỉ khi `voucher`; 1–120 ký tự |
| `face_value_vnd` | bigint null | snapshot mệnh giá lúc bán; có khi và chỉ khi `voucher`; 1..2147483647 |
| `valid_days` | int null | snapshot hạn dùng (ngày) lúc bán; chỉ dòng `voucher`; null hoặc 1..3650 |

Index `(tenant_id, order_id)`, `(tenant_id, product_id)` một phần `WHERE product_id IS NOT NULL` và `(tenant_id, voucher_id)` một phần `WHERE voucher_id IS NOT NULL`. CHECK `customer_order_items_kind_shape`: đúng một trong `service_id`, `customer_package_id`, `product_id`, `voucher_id` khác null và khớp `kind` (`num_nonnulls(...) = 1` cùng bốn đẳng thức `(kind = 'service') = (service_id IS NOT NULL)`, tương tự `package`, `product`, `voucher`); CHECK `customer_order_items_voucher_snapshot` (`kind = 'voucher'` ⇔ có `voucher_name` và `face_value_vnd`; cột snapshot rỗng khi không phải `voucher`) và `customer_order_items_voucher_price` (dòng `voucher` có `unit_price_vnd` ≥ 1); INSERT thêm bốn cột voucher, vẫn không UPDATE/DELETE; CHECK `quantity` 1..999 và `quantity = 1` khi không phải `product`; CHECK `unit_price_vnd × quantity ≤ 2147483647`; CHECK `cost_total_vnd` null hoặc (`product` và ≥ 0). Dịch vụ/gói mỗi dòng 1 đơn vị; mua nhiều buổi trước = gói (S13), không có "dịch vụ số lượng > 1"; chỉ dòng `product` có số lượng. 1–20 dòng mỗi đơn (kiểm service + zod). Trigger `append_only` chặn UPDATE/DELETE cả với chủ bảng. **Thứ tự migration với S13-01:** cột `customer_package_id` + CHECK có từ migration 0106; FK `(tenant_id, customer_package_id)` → `customer_packages` **và index** của cột thêm ở migration 0108 (S13-01a).

### `vouchers` (S32-04, danh mục voucher, migration 0131)

`id uuid` PK, `UNIQUE (tenant_id, id)`, FK `(tenant_id, created_by|updated_by)` → `users` `ON DELETE RESTRICT`, FORCE RLS + `tenant_isolation`, `no_truncate`; `spa_platform`, `spa_gateway`, `spa_relay` không quyền.

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `name` | text not null | CHECK `vouchers_name_text`: 1–120 ký tự và `name = btrim(name)` |
| `face_value_vnd` | bigint not null | mệnh giá; CHECK `vouchers_face_value_range` 1..2147483647 |
| `sale_price_vnd` | bigint not null | giá bán; CHECK `vouchers_sale_price_range` 1..2147483647 |
| `valid_days` | int null | hạn dùng tính từ lúc cấp; null = không hạn; CHECK `vouchers_valid_days_range` 1..3650 |
| `status` | text not null default `'active'` | `active\|archived` (`vouchers_status`); `archived_at` not null khi và chỉ khi `archived` (`vouchers_archived_pair`) |
| `archived_at`, `sort_order`, `version`, `created_by`, `updated_by`, `created_at`, `updated_at` | | như `service_packages` (`vouchers_version_positive`: `version` ≥ 1) |

Index duy nhất `vouchers_name_key (tenant_id, lower(name)) WHERE status = 'active'` (voucher lưu trữ giữ tên cũ; khôi phục vào tên đang bị giữ → 23505) và `vouchers_status_idx (tenant_id, status, sort_order)`. Guard `voucher_archived_guard` (BEFORE UPDATE, `SECURITY INVOKER`): voucher `archived` chỉ được khôi phục (`status = 'active'`, `archived_at` NULL, `name`, `face_value_vnd`, `sale_price_vnd`, `valid_days`, `sort_order` không đổi), còn lại `voucher_archived` (23514). Quyền `spa_app` ở bảng §2 (không DELETE).

### `customer_payments` (S19-01, append-only)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `customer_id` | uuid not null | FK → `customers` |
| `order_id` | uuid null | FK tổng hợp `(tenant_id, order_id, customer_id)` → `customer_orders(tenant_id, id, customer_id)`; null = trả chung trừ nợ |
| `branch_id` | uuid not null | FK → `branches`; cơ sở nơi thu (báo cáo doanh thu theo cơ sở) |
| `amount_vnd` | bigint not null | CHECK > 0 |
| `method` | text not null | CHECK `IN ('cash','transfer','card','credit','grant')`; `credit` chỉ đi với `kind = 'credit'`, `grant` chỉ đi với `kind` `grant` hoặc `grant_close` |
| `kind` | text not null | CHECK `IN ('payment','reversal','credit','grant','grant_close')`; `credit` (0119) là dòng trừ số dư khách vào một đơn đang `active`, không phải tiền thu mới, không tính doanh thu và không đảo được; `grant` (0130) cấp số dư không phải tiền thu; `grant_close` (0130) kết thúc một khoản cấp |
| `reverses_payment_id` | uuid null | FK tổng hợp cùng khách; bắt buộc khi `reversal`; đích chỉ được là dòng `payment` (trigger, 0130); unique `(tenant_id, reverses_payment_id)` — mỗi phiếu chỉ đảo một lần |
| `reason` | text null | bắt buộc khi `reversal` hoặc `grant` (≤ 300) |
| `actor_user_id` | uuid null | FK → `users`; nhân viên ghi dòng; NULL chỉ được ở `grant_close` có `close_reason = 'expired'` (hệ thống đóng) |
| `created_at` | timestamptz not null default clock_timestamp() | mốc doanh thu theo giờ VN |
| `grant_source` | text null | 0130; CHECK `IN ('voucher','session_conversion','service_return','product_return','adjustment')`; bắt buộc khi `grant`, NULL ở kind khác |
| `expires_on` | date null | 0130; hạn của khoản cấp (tùy chọn), chỉ ở `grant` |
| `grant_id` | uuid null | 0130; FK `(tenant_id, grant_id)` → `customer_payments`; dòng `credit` trỏ khoản cấp đang tiêu (NULL = tiêu tiền trả dư), bắt buộc ở `grant_close` |
| `order_item_id` | uuid null | 0130; FK `(tenant_id, order_item_id)` → `customer_order_items`; có khi và chỉ khi `grant_source = 'voucher'` |
| `close_reason` | text null | 0130; CHECK `IN ('expired','voided')`; bắt buộc khi `grant_close`, NULL ở kind khác |

CHECK hình dạng theo `kind` (0130 thay ba CHECK của 0119):

- `customer_payments_payment_shape`: `(kind = 'payment') = (method IN ('cash', 'transfer', 'card') AND reverses_payment_id IS NULL AND reason IS NULL AND grant_source IS NULL AND expires_on IS NULL AND grant_id IS NULL AND order_item_id IS NULL AND close_reason IS NULL)`
- `customer_payments_reversal_shape`: `(kind = 'reversal') = (method IN ('cash', 'transfer', 'card') AND reverses_payment_id IS NOT NULL AND reason IS NOT NULL AND grant_source IS NULL AND expires_on IS NULL AND grant_id IS NULL AND order_item_id IS NULL AND close_reason IS NULL)`
- `customer_payments_credit_shape`: `(kind = 'credit') = (method = 'credit' AND order_id IS NOT NULL AND reverses_payment_id IS NULL AND reason IS NULL AND grant_source IS NULL AND expires_on IS NULL AND order_item_id IS NULL AND close_reason IS NULL)`
- `customer_payments_grant_shape`: `(kind = 'grant') = (method = 'grant' AND order_id IS NULL AND reverses_payment_id IS NULL AND reason IS NOT NULL AND grant_source IS NOT NULL AND grant_id IS NULL AND ((grant_source IS NOT DISTINCT FROM 'voucher') = (order_item_id IS NOT NULL)) AND close_reason IS NULL)`
- `customer_payments_grant_close_shape`: `(kind = 'grant_close') = (method = 'grant' AND order_id IS NULL AND reverses_payment_id IS NULL AND grant_source IS NULL AND expires_on IS NULL AND order_item_id IS NULL AND grant_id IS NOT NULL AND close_reason IS NOT NULL)`
- `customer_payments_actor_required`: `actor_user_id IS NOT NULL OR (kind = 'grant_close' AND close_reason IS NOT DISTINCT FROM 'expired')`

Đảo phải cùng khách (FK tổng hợp). CHECK `reason` ≤ 300 ký tự và không rỗng sau `btrim` (`cancel_reason` của đơn cũng vậy). Hai FK mới (`ON DELETE RESTRICT`): `customer_payments_grant_fk`, `customer_payments_order_item_fk`. Index `(tenant_id, customer_id, created_at DESC, id DESC)`, `(tenant_id, branch_id, created_at)`, unique một phần `(tenant_id, reverses_payment_id)`; 0130 thêm `customer_payments_grant_close_key` (unique `(tenant_id, grant_id) WHERE kind = 'grant_close'`: mỗi khoản cấp đóng một lần), `customer_payments_grant_item_key` (unique `(tenant_id, order_item_id) WHERE order_item_id IS NOT NULL`: mỗi dòng đơn một khoản cấp), `customer_payments_grant_idx` (`(tenant_id, grant_id) WHERE grant_id IS NOT NULL`).

Trigger `ledger_guard` (AFTER INSERT từng dòng, chạy khi mọi dòng của câu lệnh đã có, sau kiểm FK; đích không đọc được thì từ chối; hàm `customer_payment_ledger_guard()`, `SECURITY INVOKER`, 0130): `grant_id` phải trỏ dòng `grant` (`customer_payments_grant_target`) cùng lineage gộp hồ sơ (`customer_payments_grant_lineage`); `order_item_id` phải thuộc đơn của khách cùng lineage (`customer_payments_order_item_lineage`); `reversal` chỉ đảo được dòng `payment` (`customer_payments_reversal_target`).

**DB không chặn (service kiểm, S19-03/04):** số tiền đảo khác phiếu gốc, đơn `cancelled` → `active`. Với khoản cấp: số tiền còn lại, tiêu khoản đã đóng hoặc hết hạn, `grant_close` đúng bằng phần còn lại (S32-02); dòng đơn của `order_item_id` phải có kind `voucher` (loại dòng này có từ S32-04, migration 0131; tạo khoản cấp vào sổ là việc của S32-05, chưa có).

**Gộp hồ sơ:** `customer_orders` và `customer_payments` là `lineage` (giữ `customer_id` gốc, đọc qua chuỗi gộp); phiếu thu gắn đơn và phiếu đảo dùng `customer_id` của dòng gốc (FK tổng hợp). `grant_id` và `order_item_id` được kiểm theo cùng lineage (trigger), không so `customer_id` trực tiếp.

**Công nợ và doanh thu (T3, T4):** nợ(khách) = SUM(`unit_price_vnd` × `quantity`) dòng các đơn `active` − net_thu(khách); net_thu = SUM(amount, `payment`) − SUM(amount, `reversal`) cùng khách, kể cả thu trả chung. Không cột tay; thu thừa hiển thị "khách dư" (nợ âm cho phép). Doanh thu kỳ (giờ VN) = SUM(`payment`) − SUM(`reversal`) theo `created_at`, báo cáo theo cơ sở thu/nhân viên thu; công nợ cuối kỳ theo khách. Dòng `credit` không tính vào net_thu hay doanh thu: nó phân bổ khoản tiền chưa gắn đơn (thu trả chung/thu thừa) vào một đơn, và `creditAvailableVnd` của `GET /billing` là số tiền chưa phân bổ đó. Audit `customer.order_created|cancelled|payment_recorded|payment_reversed` qua outbox cùng transaction, payload chỉ id/enum/số tiền (dòng `credit` ghi `payment_recorded` với `method = 'credit'`).

**Số dư cấp (V4, code dùng từ S32-02c):** nợ(khách) = tổng đơn `active` − net_thu − phần đơn trả bằng khoản cấp (dòng `credit` có `grant_id`). `grant` và `grant_close` không vào net_thu hay doanh thu. Phần tiền mặt của một đơn = `min(tổng đơn − credit từ khoản cấp, tiền mặt + credit tiền mặt)`; số dư dùng được = tiền mặt chưa phân bổ cho đơn `active` + phần còn lại của các khoản cấp còn hạn. Khi dùng số dư (`method = 'credit'`), khoản cấp trừ trước theo thứ tự V3 (hết hạn sớm nhất, rồi cũ nhất, rồi id; không hạn đứng sau), phần còn thiếu mới trừ tiền mặt; một lần dùng có thể sinh nhiều dòng `credit` trong cùng một câu lệnh. Khoản cấp "còn hạn" đến hết ngày `expires_on` (giờ Việt Nam). Hủy đơn không ghi dòng sổ nào (credit chỉ tính cho đơn `active`): phần credit từ khoản cấp quay lại số dư chỉ khi khoản cấp còn mở (chưa đóng, chưa quá hạn), nếu không thì mất; audit `customer.order_cancelled` ghi `creditReleasedVnd`, `grantReturnedVnd`, `grantLostVnd` khi lớn hơn 0. Danh sách và chi tiết thanh toán chỉ trả `payment`, `reversal`, `credit`, không trả `grant`/`grant_close`. Báo cáo nợ `GET /reports/customer-debt` dùng cùng công thức và nhận `asOf` (nợ tại cuối ngày đó, giờ Việt Nam; S32-08a). Mốc hủy đơn = `customer_orders.updated_at` khi `status = 'cancelled'`, nên không UPDATE nào khác được chạm đơn đã hủy; cần UPDATE khác thì thêm cột `cancelled_at` trước.

**Báo cáo số dư cấp (`GET /reports/customer-balance`, S32-08b; chỉ đọc, không vào doanh thu):** đầu kỳ tính tại 00:00 ngày `from`, cuối kỳ tại hết ngày `to` (giờ Việt Nam). Tại mốc T, khoản cấp tạo trước T thuộc đúng một nhóm: đã hủy (`grant_close` `voided` trước T), không thì hết hạn (`expires_on` trước ngày của mốc, không quá hôm nay; không đọc dòng `grant_close` `expired`), không thì còn lại; giá trị = mệnh giá − `credit` từ khoản đó của đơn `active` tại T.
Phát hành = mệnh giá khoản cấp tạo trong kỳ. Đã tiêu, hết hạn, đã hủy = giá trị cuối kỳ − đầu kỳ; đã tiêu là số ròng (hủy đơn trả lại, có thể âm).
Đã tiêu quy theo cơ sở của đơn, mọi số khác theo cơ sở của dòng `grant`, nên đầu kỳ + phát hành − đã tiêu − hết hạn − đã hủy = còn lại chỉ đúng cho toàn thương hiệu.

### `customer_order_returns` (S33-02a, sổ trả, append-only, migration 0138)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `branch_id` | uuid not null | FK `customer_order_returns_branch_fk` → `branches`; cơ sở nhận trả |
| `order_item_id` | uuid not null | FK `customer_order_returns_item_fk` `(tenant_id, order_item_id)` → `customer_order_items` |
| `quantity` | int not null | CHECK `customer_order_returns_quantity_range` 1..999 |
| `value_vnd` | bigint not null | giá trị đổi của cả dòng; CHECK `customer_order_returns_value_range` 0..2147483647 |
| `handling` | text null | CHECK `customer_order_returns_handling` `IN ('restock','discard')`; bắt buộc với dòng sản phẩm, NULL với dịch vụ (trigger) |
| `grant_id` | uuid null | FK `customer_order_returns_grant_fk` `(tenant_id, grant_id)` → `customer_payments`; có khi và chỉ khi `value_vnd > 0` (`customer_order_returns_grant_pair`) |
| `reason` | text not null | CHECK `customer_order_returns_reason_text`: ≤ 300 ký tự, không rỗng sau `btrim` |
| `idempotency_key`, `request_hash` | text not null | 1–100 ký tự (`customer_order_returns_idempotency_key_length`, `customer_order_returns_request_hash_length`) |
| `line_no` | int not null | thứ tự dòng trong một yêu cầu; CHECK `customer_order_returns_line_no_positive` ≥ 1 |
| `actor_user_id` | uuid not null | FK `customer_order_returns_actor_user_fk` → `users`; nhân viên ghi |
| `created_at` | timestamptz not null default clock_timestamp() | server đặt, `spa_app` không INSERT được |

Mọi FK `ON DELETE RESTRICT`. Unique `customer_order_returns_request_key` `(tenant_id, actor_user_id, idempotency_key, line_no)` và `customer_order_returns_grant_key` `(tenant_id, grant_id) WHERE grant_id IS NOT NULL` (mỗi khoản cấp thuộc một dòng trả); index `customer_order_returns_item_idx` `(tenant_id, order_item_id)`, `customer_order_returns_branch_idx` `(tenant_id, branch_id, created_at)`.

Trigger `append_only`, `no_truncate` và `return_guard` (AFTER INSERT từng dòng, sau kiểm FK; hàm `customer_order_return_guard()`, `SECURITY INVOKER`). `return_guard` khóa đơn rồi kiểm theo thứ tự, lỗi 23514 mang tên có tiền tố `customer_order_returns_`: `order_active` (đơn phải `active`), `item_kind` (chỉ dòng `product`/`service`), `handling_kind`, `quantity_exceeded` (tổng đã trả của dòng đơn, gồm mọi dòng của câu lệnh, không quá số đã mua), `grant_target` (đích là dòng `grant`, nguồn `product_return`/`service_return` đúng loại dòng, đúng số tiền), `grant_lineage` (khách của khoản cấp và của đơn cùng lineage gộp hồ sơ).

Không có `customer_id`: khách suy từ đơn, nên gộp hồ sơ không chạm bảng này. **Đơn có dòng trả không hủy được** (Q-106, vĩnh viễn): DB không chặn, `cancelOrder` kiểm sau khi khóa dòng đơn và trả `ORDER_NOT_EDITABLE` (409). **Khoản thu gắn đơn có dòng trả chỉ đảo được khi sau khi đảo đơn vẫn trả đủ** (Q-107, S33-08): lần trả đã cấp số dư cho khách; tổng đơn không trừ dòng trả, số đã trả gồm tiền thu ròng và số dư đã trừ vào đơn. `reversePayment` kiểm sau khi khóa số dư và dòng đơn, trả `PAYMENT_NOT_REVERSIBLE` (409). Buổi quy đổi chưa hoàn tác theo cùng luật. Khoản thu không gắn đơn không bị luật này chặn.

**Thứ tự khóa khi ghi một lần trả** (S33-02b, `order-return.repository.ts`): khóa tư vấn `:order-return:<user>:<key>` → khóa số dư của khách (`lockCustomerBilling`) → dòng `customer_orders` `FOR UPDATE` → kho → INSERT dòng trả. `cancelOrder` theo cùng thứ tự (khóa số dư → dòng đơn → kho), nên trả và hủy cùng lúc không deadlock.

**Ghi một lần trả** (`POST /customers/:id/orders/:oid/returns`, S33-03c, `customer-order-return.service.ts`), một transaction, lỗi ở bước nào cũng lùi hết:

1. Khóa, kiểm phạm vi, phát lại theo khóa, kiểm đơn `active` và các dòng trả (`prepareOrderReturn`).
2. **Đơn phải trả đủ:** phần còn nợ của đơn (tổng dòng − tiền thu ròng gắn đơn − số dư đã tiêu vào đơn) > 0 thì từ chối 409 `ORDER_RETURN_UNPAID`, kể cả khi mọi giá trị trả bằng 0; nếu không khách nhận số dư nhiều hơn số tiền đã trả (Q-106). Đơn trả đủ bằng số dư cấp vẫn trả được.
3. Mọi dòng `restock` vào **một** phiếu kho `sale_return`; `discard` và dịch vụ không gọi kho.
4. Mỗi dòng `value_vnd > 0` một dòng `grant` (`product_return` hoặc `service_return`), không hạn, tại cơ sở của đơn, cho hồ sơ khách còn giữ.
5. INSERT các dòng `customer_order_returns` trong một câu lệnh, rồi audit.

Không sửa đơn, không ghi dòng `payment`/`reversal`, nên công nợ, tiền thu và doanh thu không đổi.

## 21. Gọi thoại trong app (S36, [đặc tả](in-app-calling-spec.md), 02/01/2027; migration 0152, 0153)

Migration 0152 (S36-01a): bảng `calls` và quyền `call.answer`. API của nhân viên (`/calls`) và của khách (`/portal/me/calls`) có từ S36-02, route và phạm vi ở `permissions.md` §7.15. Migration 0153 (S36-05a): cột `calls.ringing_at`, index `calls_callback_idx` và bảng `call_duty`. Quyền cột ở mục 2.8, quyết định 113, 114.

Mỗi lần tạo cuộc hoặc đổi trạng thái ghi sự kiện outbox `call.changed` (`callId`, `status`) trong cùng transaction.

**Hàng đợi theo cơ sở (S36-05).** Mọi lần ghi `calls` theo cùng thứ tự trong một transaction:

1. Khóa tư vấn `<tenant>:calls`, trước mọi lệnh ghi: hàng đợi sửa cả cuộc của khách khác.
2. Hết giờ: cuộc `ringing` quá 30 giây thành `missed`; cuộc `waiting` quá 5 phút thành `callback` và thay cuộc hẹn cũ hơn của khách đó ở cùng cơ sở.
3. Thay đổi của chính yêu cầu đó (gọi, nghe, tắt máy, bật hoặc tắt trực, xử lý cuộc hẹn).
4. Chuyển hàng: cơ sở có người đang trực, không bận và được `call.answer` phủ thì cuộc chờ lâu nhất đổ chuông, mỗi cơ sở một cuộc một lúc; không còn ai như vậy thì cuộc đang đổ chuông quay lại `waiting`, giữ nguyên chỗ (`created_at`).

Mỗi cuộc mới, trừ cuộc là `callback` ngay từ đầu, có một job `call.ring_timeout` (`callId`): làm bước 1, 2, 4 rồi ngủ tiếp, mỗi lần tối đa 30 giây, tới khi cuộc không còn chờ hay đổ chuông. Mất job thì lượt hỏi trạng thái của khách làm cùng việc đó. `GET /calls` của nhân viên chỉ đọc.

```mermaid
erDiagram
  branches ||--o{ calls : "cuộc gọi của cơ sở"
  customers ||--o{ calls : "khách gọi / được gọi"
  users |o--o{ calls : "nhân viên nghe hoặc gọi"
  users ||--o| call_duty : "đang trực nhận cuộc gọi"
```

### `calls` (S36-01)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id` | uuid PK | UUID v7; `UNIQUE (tenant_id, id)` |
| `tenant_id` | uuid not null | RLS |
| `branch_id` | uuid not null | FK `(tenant_id, branch_id)` → `branches` `ON DELETE RESTRICT`; không đổi |
| `customer_id` | uuid not null | FK `(tenant_id, customer_id)` → `customers` `ON DELETE RESTRICT`; không đổi |
| `direction` | text not null | CHECK `IN ('inbound','outbound')`: khách gọi / nhân viên gọi; không đổi |
| `status` | text not null | CHECK `IN ('waiting','ringing','active','ended','missed','rejected','cancelled','callback')`; đang mở = `waiting`, `ringing`, `active` |
| `staff_user_id` | uuid null | FK `(tenant_id, staff_user_id)` → `users` `ON DELETE RESTRICT`; người nghe (gọi đến) hoặc người gọi (gọi đi) |
| `ringing_at` | timestamptz null | migration 0153: lúc bắt đầu đổ chuông, mốc tính giờ chuông; null ở dòng cũ và khi cuộc còn chờ (`waiting`), nên code đọc `COALESCE(ringing_at, created_at)`; không có CHECK gắn với `status` |
| `answered_at` | timestamptz null | lúc bắt máy |
| `ended_at` | timestamptz null | lúc kết thúc |
| `created_at`, `updated_at` | timestamptz not null default now() | `created_at` do DB đặt, `spa_app` không INSERT được |

CHECK giữa các cột:

- `calls_ended_at`: cuộc đang mở thì `ended_at` null, cuộc đã đóng thì phải có; riêng `callback` (hẹn gọi lại) có hoặc không đều được.
- `calls_answered_at`: `answered_at` có khi và chỉ khi `active` hoặc `ended`, và khi đó phải có `staff_user_id`.
- `calls_outbound_staff`: cuộc gọi đi luôn có `staff_user_id`.

Index: unique một phần `calls_customer_open_key` `(tenant_id, customer_id)` khi đang mở; `calls_branch_open_idx` `(tenant_id, branch_id, created_at)` khi đang mở; `calls_callback_idx` `(tenant_id, branch_id, created_at)` khi `status = 'callback' AND ended_at IS NULL` (hẹn gọi lại còn chờ, migration 0153); `calls_customer_idx` `(tenant_id, customer_id, created_at)`; `calls_staff_idx` `(tenant_id, staff_user_id, created_at)`. Trigger `no_truncate`.

### `call_duty` (S36-05a, migration 0153)

Một dòng cho mỗi nhân viên từng bật trực; đang trực khi `on_until > now()`.

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `tenant_id` | uuid not null | RLS; PK `(tenant_id, user_id)` |
| `user_id` | uuid not null | FK `call_duty_user_fk (tenant_id, user_id)` → `users`; không đổi |
| `on_until` | timestamptz not null | lúc hết trực; bật lại thì dời mốc này |
| `created_at`, `updated_at` | timestamptz not null default now() | `created_at` do DB đặt, `spa_app` không INSERT được |

Không DELETE. Trigger `no_truncate`.
