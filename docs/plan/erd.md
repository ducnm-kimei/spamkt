# ERD

Brief: §4, §5, §12, §13 · Trạng thái: nháp (phần S0 đã có trong code; phần S1 chờ duyệt) · Cập nhật: 2026-10-23

File này viết dần theo sprint. Hiện có: **Hạ tầng** (S0, đã chạy), **Tổ chức**, **Người dùng & quyền**, **Nền tảng** (S1). Các nhóm Kênh Zalo, Chat, Khách hàng, Dịch vụ & lịch, Ca làm, Campaign, Thông báo, Kho (brief §12) viết khi lập kế hoạch S2–S8.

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
| `role_permissions` | tenant (RLS, S1-05b, migration 0015) | SELECT, INSERT, DELETE; UPDATE chỉ `scope`, `updated_at` | **không** | trigger: grant của `owner` bất biến, `channel.connect` chỉ trên `owner` |
| `user_branch_roles` | tenant (RLS, S1-05c, migration 0016) | SELECT, INSERT, DELETE; UPDATE chỉ `role_id`, `updated_at` (chuyển cơ sở = xóa + thêm) | **không** | trigger: role `owner` chỉ gán toàn chuỗi |
| `rbac_revisions` | tenant (RLS, S1-08c, migration 0021) | SELECT; INSERT chỉ `tenant_id`; UPDATE chỉ `updated_at` (cho bump SECURITY INVOKER và `lockRbacRevision`; `revision` do trigger gán `nextval`); USAGE trên `rbac_revision_seq`; EXECUTE trên `rbac_revision_lock_current()` (hàm khóa chung, SECURITY INVOKER, migration 0022) | **không** | trigger: `revision` chỉ tăng; chặn DELETE và TRUNCATE (cả chủ bảng) |
| `user_sessions` | tenant (RLS, S1-06a, migration 0017) | SELECT, INSERT, DELETE; UPDATE chỉ `last_seen_at`, `idle_expires_at`, `last_ip`, `revoked_at`, `revoke_reason`, `updated_at` | **không** | trigger: thu hồi là vĩnh viễn; chỉ xóa được phiên đã thu hồi hoặc quá hạn tuyệt đối |
| `refresh_tokens` | tenant (RLS, S1-06a, migration 0017) | SELECT, INSERT, DELETE; UPDATE chỉ `used_at`, `updated_at` | **không** | trigger: `used_at` đặt rồi giữ nguyên; chỉ xóa được token hết hạn hoặc của phiên đã thu hồi/quá hạn |
| `user_credential_tokens` | tenant (RLS, S1-06b, migration 0018) | SELECT, DELETE; INSERT mọi cột trừ `consumed_at`, `created_at`, `updated_at`; UPDATE chỉ `consumed_at`, `updated_at` | **không** (ghi khi tạo tenant chỉ qua `provision_tenant`) | trigger: `consumed_at` giữ giá trị đầu; chỉ xóa được dòng đã dùng hoặc hết hạn; chặn TRUNCATE |
| `otp_challenges` | tenant (RLS, S1-06b, migration 0018; chưa dùng, Q-05 (d)) | SELECT, DELETE; INSERT mọi cột trừ `consumed_at`, `created_at`, `updated_at`; UPDATE chỉ `code_hash`, `expires_at`, `attempts`, `resend_count`, `consumed_at`, `updated_at` | **không** | trigger: bộ đếm và `expires_at` không giảm, `consumed_at` giữ giá trị đầu; chỉ xóa được dòng đã dùng hoặc hết hạn; chặn TRUNCATE |
| `platform_admins` | toàn hệ thống (S1-15a, migration 0020, `GLOBAL_TABLES`) | **không** | SELECT, INSERT; UPDATE mọi cột trừ `id`, `email`, `created_at`; **không DELETE** (khóa bằng `status`) | không có `tenant_id`; trigger: `last_totp_step` chỉ tăng (trừ khi đổi bí mật TOTP cùng lúc) |
| `platform_sessions`, `platform_refresh_tokens` | toàn hệ thống (S1-15a, migration 0020, `GLOBAL_TABLES`) | **không** | như `spa_app` trên `user_sessions` / `refresh_tokens`: SELECT, INSERT, DELETE; UPDATE chỉ hoạt động, hạn idle, thu hồi / `used_at`, và `updated_at` | không có `tenant_id`; trigger như 0017: thu hồi và `used_at` giữ giá trị đầu; chặn xóa phiên còn sống và token chưa hết hạn của phiên còn sống; chặn TRUNCATE |
| `platform_audit_logs` | toàn hệ thống, append-only (S1-15a, migration 0020, `GLOBAL_TABLES`) | **không** | SELECT; INSERT mọi cột trừ `created_at` (server ghi) | trigger chặn UPDATE/DELETE/TRUNCATE với mọi role, cả owner |
| `audit_logs`, `outbox_events` | tenant (S0) | như S0 | không; bản ghi `platform` chỉ ghi qua hàm `SECURITY DEFINER` đã duyệt (`provision_tenant` và hàm audit/outbox đóng, có `search_path` cố định, chủ `spa_migrator`, `spa_platform` chỉ `EXECUTE`), cùng transaction với thao tác gốc và với `platform_audit_logs` (Q-14, Q-17 (a)) | thêm `actor_kind = 'platform'` (S1-16c, migration 0024: CHECK `actor_id` bắt buộc; hai trigger BEFORE INSERT `audit_logs_platform_actor` và `outbox_events_platform_actor` chỉ cho owner của `audit_logs` (suy từ `pg_class.relowner`, không ghi cứng tên role) ghi actor `platform`, kể cả sự kiện `audit.platform.%` hay payload `actor.kind = 'platform'` trên outbox; `spa_app`/`spa_relay` bị 42501; `audit_logs_ensure_partitions` đòi trigger này trên mọi phân vùng). Hàm `platform_record_tenant_audit(tenant, admin, action, object, before, after, ip, request)` ghi đúng ba dòng cùng transaction (outbox `audit.<action>`, `audit_logs`, `platform_audit_logs`); danh mục đóng 7 hành động `platform.tenant.{created,suspended,reactivated,domain_added,domain_removed,subscription_changed,owner_link_issued}`, before/after là tập khóa cố định gồm uuid / số đếm < 10^9 / `active\|suspended`, không văn bản tự do; tenant phải tồn tại, admin phải `active`. Hàm kiểm HÌNH DẠNG và giá trị đóng, **không** xác minh thay đổi mô tả có thật sự xảy ra: `spa_platform` là bên gọi đáng tin cho hành động của chính nó; các hàm nghiệp vụ `SECURITY DEFINER` ở PR sau ghi audit ngay trong hàm đổi trạng thái nên hai việc nguyên tử |
| Hàm `provision_tenant(...)` | `SECURITY DEFINER` (S1-16d, migration 0025; `search_path = pg_catalog, pg_temp`, chủ `spa_migrator`) | **không** (`EXECUTE` không cấp, 42501) | chỉ `EXECUTE` (PUBLIC, `spa_app`, `spa_relay` không có) | Tạo tenant **mới** nguyên tử trong transaction của người gọi, phải gọi trong `withPlatformTenant(<id tenant mới>)` (context khác/thiếu: 42501; hàm không tự đặt context): hàng `tenants`, domain mặc định (`tenant_domains.is_default`), `subscriptions` (quota như truyền vào, `used_branches = used_users = 1`), `tenant_encryption_keys` v1 và `tenant_index_keys` (chỉ nhận khóa **đã wrap**, đúng 64 byte; DB không bao giờ thấy khóa thô), `rbac_revision_lock_current()` rồi 5 role hệ thống cùng grant (bản sao `SYSTEM_ROLE_TEMPLATES`, test so khớp từng dòng với TS), cơ sở đầu tiên, chủ sở hữu `invited` + gán chuỗi `owner`, token kích hoạt (chỉ **digest** SHA-256 32 byte, hạn 72 giờ, `created_by` NULL) và audit `platform.tenant.created` qua `platform_record_tenant_audit`. Từ chối (không ghi gì, không sửa tenant có sẵn): id hoặc slug đã có (23505 `PROVISION_TENANT_EXISTS`), hostname đã có chủ (23505 `PROVISION_DOMAIN_TAKEN`), slug sai định dạng hoặc thuộc danh sách dành riêng (22023), đối số thiếu/sai (22023, `DETAIL` chỉ nêu tên đối số, không bao giờ giá trị), gói không tồn tại hoặc đã ngừng (P0002). Thông báo lỗi cố định, không chứa SQL hay dữ liệu. Không dùng savepoint/khối EXCEPTION bên trong (luật xmin của grant `owner`, 0015). Hàm không kiểm khóa wrap có mở được bằng master key hay quota có khớp gói (app giữ master key và sao quota theo gói). Có trong `DEFINER_FUNCTIONS`; test `platform-provisioning.test.sql` / `.test.ts` |
| Sáu hàm vòng đời tenant (S1-16j, migration 0028): `platform_suspend_tenant`, `platform_reactivate_tenant`, `platform_change_subscription`, `platform_add_tenant_domain`, `platform_remove_tenant_domain`, `platform_reissue_owner_activation` | `SECURITY DEFINER` (`search_path = pg_catalog, pg_temp`, chủ `spa_migrator`, không savepoint/EXCEPTION/set_config) | **không** (42501) | chỉ `EXECUTE`; phải gọi trong `withPlatformTenant(<tenant đích>)` (context khác/rỗng/thiếu: 42501 `PLATFORM_CONTEXT_MISMATCH`, hàm không tự đặt context; tenant không tồn tại: P0002 `TENANT_NOT_FOUND`; đối tượng của tenant khác luôn là "không thấy") | Mỗi hàm đổi đúng trạng thái theo tên và gọi `platform_record_tenant_audit` trong cùng hàm (tenant `audit_logs` actor `platform` + outbox `audit.*` + `platform_audit_logs`, Q-17 (a)); lỗi giữa chừng (kể cả admin lạ) hoàn tác cả hàm. **Tạm ngưng/kích hoạt lại**: khóa dòng tenant, `TENANT_STATE_CONFLICT` (55000) nếu đã ở trạng thái đó; tạm ngưng đặt `session_cutoff_at`, phát outbox `tenant.suspended`; kích hoạt lại giữ nguyên mốc, phát `tenant.reactivated`; không đụng phiên/nhân viên (`spa_app` xử lý sự kiện trong `withTenant`). **Đổi gói/hạn mức**: khóa dòng `subscriptions` trước (thứ tự khóa 0021/0022), gói mới `FOR SHARE` và phải `active` (`PROVISION_PLAN_UNKNOWN`); gói mới một mình lấy hạn mức của gói, hạn mức tường minh ghi đè; **hạ dưới mức đang dùng vẫn lưu** (US-ADM-05; app tính cảnh báo), cần ít nhất một đối số. **Tên miền**: tuần tự theo tenant; thêm từ chối tên đã có chủ (23505 `DOMAIN_TAKEN`), tên bằng hoặc nằm dưới miền gốc suy từ phần cha của các domain mặc định (22023 `DOMAIN_PROTECTED`; app thêm kiểm host nền tảng cấu hình), tenant đã đủ 100 domain (54000), hostname phải chuẩn hóa sẵn (22023); gỡ từ chối domain mặc định (55000 `DOMAIN_IS_DEFAULT`) và tên tenant không giữ (P0002 `DOMAIN_NOT_FOUND`); phát outbox `tenant_domains.changed`. **Link chủ sở hữu**: chủ ban đầu = user **sớm nhất** của tenant (user không bao giờ bị xóa), còn `invited` và giữ gán `owner` toàn chuỗi, nếu không 55000 `OWNER_NOT_INVITED`; thu hồi link kích hoạt đang sống, chèn link mới từ **digest** 32 byte (72 giờ, `created_by` NULL); trả hạn. Hai hàm phụ SECURITY INVOKER không ai có `EXECUTE` (`platform_assert_target_context`, `platform_new_uuid_v7`). Có trong `DEFINER_FUNCTIONS`; test `platform-lifecycle.test.sql` / `.test.ts` |

Lưới an toàn (S0-03, mở rộng ở S1-01/S1-03): mọi bảng có `tenant_id` bật RLS + FORCE + policy; bảng toàn hệ thống nằm trong danh sách miễn có lý do; `spa_app` không có quyền trên bảng `platform_*`; `spa_platform` chỉ có quyền trên danh sách ở bảng trên (test âm cho mỗi bảng khác).

## 3. Tổ chức

### `tenants` (S0, S1 bổ sung)

| Cột | Kiểu | Ghi chú |
| --- | --- | --- |
| `id`, `tenant_id` | uuid | S0: `CHECK tenant_id = id` |
| `name` | text not null | tên hiển thị |
| `slug` | text not null, **không default** | S1-04b. `UNIQUE (slug)` toàn cục (`tenants_slug_key`), `CHECK char_length(slug) BETWEEN 3 AND 40 AND slug ~ '^[a-z0-9](-?[a-z0-9]){2,39}$'` (`tenants_slug_format`; riêng pattern cho phép tới 79 ký tự khi có gạch nối, nên có thêm giới hạn độ dài, vẫn ≤ 63 của một nhãn DNS); chỉ `spa_platform` đặt (khi INSERT; không ai UPDATE được). Mọi INSERT phải ghi slug (thiếu → 23502); fixture test dùng `freshSlug()`. Backfill 0011 (default tạm `'t-' + uuid ngẫu nhiên bỏ gạch` chỉ trong migration, `DROP DEFAULT` ngay sau): tenant demo → `demo`, tenant có trong `tenant_domains` → `t-` + id bỏ gạch, tenant khác giữ giá trị tạm. Tên dành riêng (`admin`, …) kiểm ở `provision_tenant` (S1-16) |
| `status` | text not null default `active` | S1-04b. `CHECK status IN ('active', 'suspended')`; chỉ `spa_platform` đổi |
| `settings` | jsonb not null default `{}` | S1-04b. `CHECK jsonb_typeof(settings) = 'object'`. `brandColor`, `logoKey` (S3 `tenants/<id>/branding/…`), `loginOtp` (`off` mặc định, Q-05; chỉ `LoginOtpSettingsService` ghi khóa này, `PATCH /api/tenant/login-otp`; bật bị từ chối 409 `OTP_CHANNEL_UNAVAILABLE` khi runtime chưa có kênh, S1-11f); cấu hình sau này (riêng tư màn hình khóa — S3) thêm khóa mới, kiểm bằng zod |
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

`id`, `tenant_id`, `user_id`, `created_at`, `last_seen_at`, `idle_expires_at` (trượt 30 ngày), `expires_at` (tuyệt đối 90 ngày), `revoked_at`, `revoke_reason` (`self` \| `manager` \| `user_disabled` \| `password_changed` \| `refresh_reuse` \| `tenant_suspended`), `device_label text` (rút từ User-Agent, ≤ 80 ký tự), `last_ip inet`, `otp_verified_at`. Index `(tenant_id, user_id) WHERE revoked_at IS NULL`. Phiên còn hiệu lực = `revoked_at IS NULL AND idle_expires_at > now() AND expires_at > now()` (không đặt `now()` trong điều kiện index) **và** tenant `active` và (`tenants.session_cutoff_at IS NULL` hoặc `created_at > session_cutoff_at`) (S1-16m, `SESSION_USABLE` = `SESSION_LIVE` thuần trên hàng phiên + `SESSION_TENANT_OK`; thu hồi hàng loạt của user dùng `SESSION_LIVE` nên vẫn chạy khi tenant tạm ngưng: phiên tạo trước mốc cắt vô hiệu vĩnh viễn, cả sau khi kích hoạt lại, cả khi consumer thu hồi bền chưa chạy). Đăng nhập (mật khẩu, OTP) và refresh đọc dòng tenant `FOR SHARE` để một giao dịch tạm ngưng đang chạy được chờ rồi mới thấy `suspended`. Consumer worker `tenant.suspended` (pub/sub, `spa_app` trong `withTenant`) và job `auth.token_cleanup` (đối soát bền, chạy sau đăng nhập/refresh đầu tiên của tenant) thu hồi các phiên chưa thu hồi tạo trước mốc theo lô, khóa theo thứ tự id, lý do `tenant_suspended`, mỗi phiên một `auth.session_revoked` (actor system) cùng giao dịch; chỉ là dọn dẹp, mất tin pub/sub không đổi quyền truy cập. S1-06a (migration 0017): `UNIQUE (tenant_id, id)`, FK `(tenant_id, user_id)` → `users` (không cascade); CHECK `revoke_reason` thuộc danh sách trên, `revoked_at` có giá trị đúng khi có `revoke_reason`, `idle_expires_at <= expires_at` (khi trượt hạn, S1-07 phải kẹp `LEAST(now() + 30 ngày, expires_at)`), `device_label` 1–80 ký tự; thu hồi là vĩnh viễn: khi `revoked_at` đã có, ghi vào `revoked_at`/`revoke_reason` bị bỏ qua, giữ lý do đầu tiên (trigger `keep_once_set`, áp cả chủ bảng; thu hồi hàng loạt lẫn phiên đã thu hồi vẫn chạy). Index thêm `(tenant_id, user_id)` (cho FK) và `(tenant_id, expires_at)` (dọn dẹp). Chỉ xóa được phiên đã thu hồi hoặc quá `expires_at` (trigger, 42501); xóa phiên kéo theo refresh token của phiên đó. Access JWT mang `sid`; `AuthGuard` kiểm phiên trong DB (`user_sessions`, trong `withTenant`) ở mỗi request nên phiên đã thu hồi chết ngay sau COMMIT, không dùng cờ thu hồi Redis và đúng trên mọi instance. Chỗ nối cho sau này (S2/S3: ngắt Socket.IO, xóa subscription push): consumer của sự kiện outbox `user.sessions_revoked`, không phải cờ Redis.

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

`tenant_id`, `role_id`, `permission_key text`, `scope text CHECK (scope IN ('own','assigned','branch','all'))`. `created_at`, `updated_at`; `permission_key` CHECK dạng `a.b(.c)`. PK `(tenant_id, role_id, permission_key)`; FK `(tenant_id, role_id)` → `roles` ON DELETE CASCADE. `permission_key` kiểm theo danh mục ở `packages/shared` (zod) khi ghi; không có bảng `permissions` trong DB (quyết định 3). `channel.connect` chỉ có trên role `owner`: `CHECK (permission_key <> 'channel.connect')` không viết được vì phụ thuộc role, nên chặn bằng trigger + service + zod. Trigger (migration 0015) kiểm cả role cũ (OLD) và mới (NEW): không chuyển grant vào/ra role `owner`; `channel.connect` chỉ INSERT/UPDATE được lên role `owner`.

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

Đã có trong code (S1-15a, migration 0020). Bốn bảng nằm trong `GLOBAL_TABLES` (`db-safety-contract.ts`) có lý do; chỉ `spa_platform` có quyền (mục 2); `spa_app`, `spa_relay`, PUBLIC không có gì.

- `platform_admins`: `id`, `email` unique (chữ thường, ≤ 254 ký tự), `full_name`, `password_hash` (argon2id), `totp_secret_enc bytea not null` (Q-16 (a): TOTP bắt buộc, nên tài khoản chỉ được tạo khi đã xác nhận TOTP; envelope `platform/crypto` mã hóa bằng khóa nền tảng riêng lấy qua `KeyProvider`, không dùng DEK của tenant; CHECK dài hơn 32 byte phần đầu + tag; codec envelope hiện tại buộc AAD theo tenant nên S1-15g định nghĩa envelope nền tảng và có thể siết CHECK này), **`last_totp_step bigint`** (bổ sung so với bản nháp: bước thời gian RFC 6238 đã nhận gần nhất, CHECK 0 ≤ giá trị < 2^40; đăng nhập tiêu thụ bước bằng `UPDATE … WHERE last_totp_step IS NULL OR last_totp_step < $step RETURNING`, nên một mã chỉ dùng được một lần, kể cả khi gửi song song; trigger `totp_step_forward` chỉ cho tăng, không lùi, không về NULL, 23514, trừ khi cùng UPDATE thay `totp_secret_enc` bằng giá trị khác: đăng ký lại / CLI đặt lại TOTP), `status` (`active` \| `disabled`), `failed_count`, `locked_until`, **`lockout_level`** (bổ sung: 0..20 như `user_credentials`, để khóa tăng dần giống S1-07), `last_login_at`, timestamps. Không DELETE: dòng audit và phiên tham chiếu admin.
- `platform_sessions`, `platform_refresh_tokens`: như `user_sessions` / `refresh_tokens`, bỏ `tenant_id`; phiên bỏ `otp_verified_at` (mọi phiên nền tảng đã qua TOTP). Lý do thu hồi: `self`, `admin_disabled`, `password_changed`, `totp_reset`, `refresh_reuse`. Digest refresh unique toàn bảng. Dùng lại `keep_once_set` (0017) và `refuse_truncate()` (0016, chặn TRUNCATE cả hai bảng); guard xóa riêng `platform_sessions_delete_guard`, `platform_refresh_tokens_delete_guard`. Không có index đầy đủ trên `admin_id` (admin không bao giờ bị xóa), chỉ index một phần cho phiên chưa thu hồi.
- `platform_audit_logs`: `id`, `created_at`, `admin_id` (FK `platform_admins`; null khi không biết admin, ví dụ đăng nhập sai email; không lưu định danh đã nhập), `action` (định dạng chấm), `target_tenant_id` (null nếu không gắn tenant; không FK, để bằng chứng không phụ thuộc dòng tenant), `before`, `after` (object JSON đã lọc), `ip`, `request_id`. Append-only (`REVOKE UPDATE, DELETE` + trigger `append_only`, `no_truncate` qua `refuse_truncate()`, áp cả owner), không phân vùng (lượng nhỏ). Danh mục hành động đóng như `audit-entry.ts` (S1-15c). Thao tác gắn tenant ghi thêm vào `audit_logs` của tenant qua hàm SECURITY DEFINER đã duyệt (Q-17 (a), S1-16).

## 6. Hạ tầng (S0, đã có trong code)

- `tenant_encryption_keys`, `tenant_index_keys` (S0-06): DEK theo tenant bọc bằng master key; khóa blind index.
- `outbox_events` (S0-07/08): relay bằng `spa_relay`.
- `audit_logs` (S0-07): phân vùng tháng, append-only. S1: thêm `'platform'` vào `CHECK actor_kind` và các hành động mới (`AUD-audit-log.md`).
- `tenant_domains` (S0-09): ở mục 3.

## 7. Quyết định thiết kế

1. **User thuộc tenant, không có user toàn cục.** Đăng nhập luôn trên host của tenant nên tenant đã biết trước khi xác thực; mọi bảng user/phiên dưới RLS, **không thêm ngoại lệ nào cho bất biến 1**. Hệ quả: một người làm cho hai thương hiệu spa có hai tài khoản riêng.
2. **Không có bảng `login_attempts`.** Đếm theo IP ở Redis (cửa sổ trượt, key mang `tenant_id`), khóa theo tài khoản ở `user_credentials`, lịch sử ở `audit_logs` (`auth.login_failed`). Tránh một bảng ghi nhiều, trùng với audit.
3. **Danh mục quyền ở code (`packages/shared`), không ở DB.** Brief §12 liệt kê `permissions`; danh mục do hệ thống định nghĩa và đổi theo phiên bản code, nên giữ một nguồn sự thật. `role_permissions.permission_key` kiểm bằng zod; test khẳng định mọi khóa trong DB thuộc danh mục.
4. **Role toàn chuỗi = `branch_id` null** thay vì gán từng cơ sở: cơ sở mới tự có hiệu lực cho Chủ sở hữu; giữ đúng một bảng gán.
5. **Super Admin tách hẳn khỏi tenant:** bảng, phiên, khóa ký JWT, host và role DB riêng. Mọi chỗ `spa_platform` chạm bảng có `tenant_id` là ngoại lệ của bất biến 1 → **Q-14**, đã chốt (a) ngày 24/10; ngoại lệ (3) của bất biến 1 trong `CLAUDE.md`, quyền theo bảng ở mục 2. Danh sách hàm `SECURITY DEFINER` của `spa_platform` (S1-16, chủ `spa_migrator`, `search_path` cố định, chỉ `EXECUTE`, test âm): `provision_tenant` (chỉ tenant mới), vòng đời tenant (tạm ngưng/kích hoạt lại), đổi gói/hạn mức, đổi tên miền, cấp lại link kích hoạt cho chủ sở hữu `invited` ban đầu, ghi audit/outbox actor `platform`. **Mốc cắt phiên tenant (khái niệm vĩnh viễn, Q-19 (a)):** tạm ngưng đặt mốc thời gian trên tenant; đăng nhập, refresh và access token phát hành trước mốc bị từ chối (401 chung) ngay cả khi worker thu hồi bền của `spa_app` chưa chạy, và không sống lại khi kích hoạt lại. Listener Zalo vẫn nhận tin khi tạm ngưng.
6. **Bộ đếm sử dụng trong `subscriptions`** thay vì đếm `users`/`branches` chéo tenant.
7. **Refresh token trong cookie `HttpOnly`, access token trong bộ nhớ app.** Cần guard same-origin/CSRF dùng chung (S1-02, #147) trước endpoint đổi trạng thái đầu tiên dùng cookie.
