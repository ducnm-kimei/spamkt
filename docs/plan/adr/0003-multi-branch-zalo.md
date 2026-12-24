# ADR 0003: Nhiều cơ sở dùng chung Zalo, khách toàn spa, gộp theo `globalId`

Trạng thái: Chấp nhận (2026-12-11, S15-01; quyết định chủ dự án A7–A17 ngày 07/12/2026) · Thay thế một phần: ADR 0001 · Nguồn: [A1–A17](../decisions/2026-12-07-customer-app-owner-answers.md), Q-27, Q-07

## Bối cảnh

- Mô hình S2–S10: mỗi cơ sở kết nối đúng một Zalo, một Zalo chỉ gắn một cơ sở (`channel_accounts.branch_id`). `conversations.branch_id` NOT NULL, FK `(tenant_id, channel_account_id, branch_id)` → `channel_accounts`; khách có `customers.primary_branch_id` NOT NULL.
- Phạm vi `branch` của khách đọc cơ sở chính (`apps/api/src/modules/customer/customer-scope.ts:10-11`); phạm vi `branch` của chat đọc cơ sở hội thoại (`apps/api/src/modules/chat/conversation-scope.ts:43-51`).
- A7: một người một hồ sơ chung toàn spa, bỏ "cơ sở chính" trong phân quyền. A8: nội dung chat đi theo tài khoản Zalo (dùng chung thì chat chung).
- A12: Quản lý thấy toàn bộ khách (gồm da và SĐT đầy đủ, vẫn cần đồng ý + audit). A13: campaign của Quản lý tới toàn spa, mỗi khách tối đa một lần qua Zalo chat gần nhất.
- A14: Sale/KTV của cơ sở không được dùng Zalo đó thì không nhắn được. A15: Chủ sở hữu cài danh sách Zalo cho từng cơ sở (n–n) và Zalo mặc định; tin tự động đi qua Zalo khách chat gần nhất trong danh sách của cơ sở có lịch.
- A16: tra SĐT 30/giờ, gửi giãn cách 2 giây + ngẫu nhiên tới 1 giây, bỏ trần giờ/ngày. A17: trong một spa, cùng `globalId` là cùng hồ sơ; không có `globalId` thì không đoán.
- Spike 07/12/2026 (`docs/research/zca-spike/REPORT.md` mục 7): ba người trên hai tài khoản cho `uid` khác nhau nhưng `globalId` giống nhau theo từng người.

## Phương án đã xét

**Zalo dùng chung nhiều cơ sở**

1. **Bảng nối n–n `channel_account_branches`, `channel_accounts.branch_id` thành "cơ sở tạo"** (chọn). Một nguồn phạm vi duy nhất (dòng nối), giữ một dòng, một phiên, một hàng đợi cho mỗi Zalo.
2. Giữ `branch_id` làm cơ sở chính của tài khoản + danh sách cơ sở dùng chung. Loại: hai nguồn phạm vi (cột và danh sách), mọi truy vấn phải `OR` hai nhánh, dễ sót.
3. Mỗi cơ sở một dòng `channel_accounts` chung một phiên. Loại: nhiều hàng đợi cho cùng một Zalo, rate limit theo tài khoản không còn đúng (trái bất biến 6), phiên bị nhân bản.

**Định danh `globalId`**

1. Cột `global_id` trên `customer_identities`. Loại: lẫn định danh gửi (`uid` theo tài khoản) với định danh khớp, dễ lộ qua DTO định danh hiện có.
2. **Bảng riêng `customer_global_ids`** (chọn): unique `(tenant_id, global_id)` làm chốt chống tạo trùng, không vào DTO, quyền ghi tách riêng.

## Quyết định

| Mã | Quyết định | Task |
| --- | --- | --- |
| M1 | Bảng `channel_account_branches(tenant_id, channel_account_id, branch_id, is_default bool not null default false, created_by uuid null, created_at, updated_at)`; PK `(tenant_id, channel_account_id, branch_id)`; FK `(tenant_id, channel_account_id)` → `channel_accounts`, `(tenant_id, branch_id)` → `branches`; unique `(tenant_id, branch_id) WHERE is_default`; index `(tenant_id, branch_id)`. RLS ENABLE + FORCE + `tenant_isolation`. GRANT `spa_app`: SELECT, INSERT, DELETE, UPDATE(`is_default`, `updated_at`); `spa_gateway`, `spa_platform`, `spa_relay`: không. Backfill: mỗi `channel_accounts` (kể cả `removed`, để lịch sử vẫn hiện cho đúng cơ sở) một dòng `(id, branch_id)`; `is_default = true` cho tài khoản `active` tạo sớm nhất của mỗi cơ sở. Mặc định chỉ trỏ tài khoản `active`: gỡ tài khoản xóa cờ mặc định (giữ dòng nối). | S15-02 |
| M2 | `channel_accounts.branch_id` = "cơ sở tạo" (giữ cột, FK, trigger bất biến); hạn mức `CHANNEL_ACCOUNTS_PER_BRANCH` vẫn đếm theo cơ sở tạo. Một Zalo một dòng một phiên một hàng đợi (Q-27 (a)); unique `self_uid` theo tenant giữ: quét cùng Zalo ở cơ sở khác vẫn bị từ chối, giao diện hướng dẫn thêm tài khoản vào danh sách cơ sở. `gateway_list_channel_accounts()` và `platform_channel_health` không đổi. | S15-02 |
| M3 | `conversations.branch_id` = cơ sở tạo của tài khoản (chép lúc tạo), giữ cột và FK; sau S15-04 không đọc cho phạm vi, người nhận, hàng chờ, tin mẫu, báo cáo. `internal_notes.branch_id`, `conversation_response_events.branch_id` giữ làm thuộc tính lịch sử. `booking_links` (S15-05) đổi FK sang `(tenant_id, conversation_id)` và kiểm `branch_id` thuộc danh sách tài khoản; `campaigns` (S15-08) đổi FK sang `(tenant_id, channel_account_id)`. | S15-04/05/08 |
| M4 | Phạm vi `branch` của `chat.view`, `chat.send`, `chat.queue`, `chat.assign`, `chat.recalled.view`, `channel.view`: hội thoại/tài khoản thuộc cơ sở B ⇔ có dòng `channel_account_branches(channel_account_id, B)`. Một nguồn: `conversation-scope.ts` (`CONVERSATION_VIEW`, `CONVERSATION_QUEUE`, `queueCovers` nhận tập cơ sở của tài khoản) và `CHANNEL_ACCOUNT_RESOURCE` (`channel-health.repository.ts:29`). Không cache danh sách; gỡ khỏi danh sách có hiệu lực ở request/lần gửi kế tiếp. `assigned` và `all` không đổi. | S15-04 |
| M5 | Người nhận realtime, Web Push, thông báo trong app, SLA: cùng hàm M4, tính lúc gửi. Push `queue`: người có `chat.queue` (hoặc `chat.view` `branch`/`all`) phủ ít nhất một cơ sở trong danh sách của tài khoản. SLA: người có `chat.assign` phủ ít nhất một cơ sở trong danh sách (hoặc `all`). Hội thoại Zalo dùng chung không thuộc cơ sở nào (Q-27 (1), A8). | S15-04 |
| M6 | Khách: Quản lý template `all` cho `customer.view`, `customer.edit`, `customer.clinical.view`, `customer.clinical.note`, `customer.phone.full`, `customer.portal_invite`, `customer.package` (A12 + diễn giải); `customer.import`, `customer.export` giữ tắt; `portal.settings` giữ `branch`. Áp cho tenant cũ bằng migration grant + `provision_tenant`, không đổi custom role, xóa cache quyền. Phạm vi `branch` của quyền `customer.*` (chỉ còn ở custom role): khách thuộc B ⇔ (a) có lịch hẹn bất kỳ trạng thái tại B, hoặc (b) có hội thoại 1-1 trên tài khoản thuộc danh sách của B; xét theo `merged_into_id`; viết bằng `= ANY(ARRAY(subquery))` như `assignedTo`. `customer.import` ở `branch` coi như không cấp (403), chỉ `all` nhập. `customer.export` ở `branch` lọc dòng theo (a)/(b). Tạo khách tay không chọn cơ sở; người tạo không có `customer.view` `all` thành sale phụ trách (giữ `customer-write.service.ts:157-166`). | S15-06 |
| M7 | Lịch hẹn: phạm vi `branch` theo `appointments.branch_id` (nơi diễn ra), không đổi. Tạo lịch cần `customer.view` phủ khách và `appointment.create` phủ cơ sở của lịch. `appointment.repository.ts:24` thay nhánh cơ sở chính bằng định nghĩa M6. | S15-06 |
| M8 | Báo cáo theo cơ sở = nơi diễn ra lịch: số liệu lịch/buổi theo `appointments.branch_id`; "khách của cơ sở B trong kỳ" = khách có lịch không ở trạng thái Từ chối/Đã hủy tại B trong kỳ; thẻ "khách mới" toàn tenant theo phạm vi khách, lọc cơ sở = khách mới có lịch như trên tại B. Báo cáo phản hồi chat nhóm theo tài khoản Zalo; lọc cơ sở = tài khoản trong danh sách của B; dòng tổng toàn spa đếm mỗi hội thoại một lần. | S15-04, S15-06 |
| M9 | `channel.connect`: phạm vi hợp lệ `branch`, `all`; Chủ sở hữu `all`, Quản lý `branch`; cờ "chỉ role hệ thống" (không cấp custom role) thay `ownerOnly`. Kết nối mới: phủ cơ sở tạo. Quét lại: phủ ít nhất một cơ sở trong danh sách. Gỡ: Chủ sở hữu; Quản lý chỉ khi danh sách có đúng một cơ sở và cơ sở đó trong phạm vi, tài khoản dùng chung → 403 `PERMISSION_DENIED`. Sửa danh sách và Zalo mặc định: chỉ `channel.connect` `all`. Tài khoản `active` luôn có ≥ 1 cơ sở → 409 `CHANNEL_ACCOUNT_NEEDS_BRANCH`; mặc định phải là tài khoản `active` có trong danh sách của cơ sở đó → 422. Audit `channel_account.branches_changed` (chỉ id, cờ mặc định) cùng transaction. Sửa bất biến 3, skill, trigger/guard S1 và test S1-22 cùng PR code. | S15-03 |
| M10 | Tin tự động cho lịch ở cơ sở B (xác nhận, nhắc, đề xuất, từ chối): chọn hội thoại theo thứ tự (1) hội thoại ưu tiên của booking link/đề xuất nếu tài khoản còn trong danh sách B và `active`; (2) hội thoại 1-1 của khách (theo `merged_into_id`) trên tài khoản `active` thuộc danh sách B, `last_inbound_at desc nulls last, last_message_at desc, id`; (3) Zalo mặc định của B nếu khách có định danh `zalo_uid` trên tài khoản đó (tin đi tạo hội thoại); (4) còn lại `customer_not_notified` ("Chưa báo khách"). Không gọi `findUser`. Tài khoản mất kết nối: vẫn vào hàng đợi `send-<channel_account_id>` của nó, không chuyển tài khoản. Link đặt lịch gửi từ hội thoại có tài khoản thuộc ≥ 2 cơ sở: nhân viên chọn cơ sở trong danh sách ∩ phạm vi `appointment.create`; một cơ sở thì tự chọn. | S15-05 |
| M11 | Campaign: `campaigns.branch_id` = cơ sở sở hữu (phạm vi `campaign.create`/`approve`/báo cáo giữ `branch`); bảng `campaign_channel_accounts(tenant_id, campaign_id, channel_account_id)` PK 3 cột, RLS + GRANT như M1; tài khoản chọn phải thuộc danh sách của một cơ sở trong phạm vi `campaign.create` của người tạo (Chủ sở hữu: mọi tài khoản). Đối tượng: khách trong phạm vi `customer.view` của người tạo (Quản lý: toàn spa, A13). Mỗi khách ≤ 1 lượt mỗi campaign: hội thoại 1-1 trên các tài khoản đã chọn theo `last_inbound_at desc nulls last, last_message_at desc, id`; không có → `skipped` `no_thread`. Giữ khung giờ, tần suất, `opt_outs`, 24h, hạn mức theo tài khoản, trần campaign 150/giờ mỗi tài khoản (chủ dự án 16/12/2026, trước là 3/giờ 25/ngày, Q-49 (b)), tự tạm dừng. Trigger `new_customer`: "có hội thoại 1-1 trên một tài khoản đã chọn" thay "cơ sở chính = cơ sở campaign". `segments.branch_id` giữ (null = toàn spa). Nhóm không bao giờ là đích. | S15-08 |
| M12 | Tin mẫu trong hội thoại: tin mẫu toàn spa + tin mẫu của các cơ sở trong danh sách tài khoản mà `chat.send` của người dùng phủ (`all`: mọi cơ sở trong danh sách). Quản lý tin mẫu cơ sở giữ quy tắc §7.1 mục 2f. | S15-04 |
| M13 | `globalId`: bảng `customer_global_ids(tenant_id, global_id text CHECK 1–128, customer_id, source_channel_account_id, created_at, updated_at)`, PK `(tenant_id, global_id)`, FK `(tenant_id, customer_id)` → `customers`, FK `(tenant_id, source_channel_account_id)` → `channel_accounts`, index `(tenant_id, customer_id)`; RLS ENABLE + FORCE; `spa_app` SELECT, INSERT, UPDATE(`customer_id`, `updated_at`) (chỉ dùng khi gộp); `spa_gateway` không quyền. Không log, không DTO, audit/outbox chỉ id/enum. **Trạng thái:** đã làm ở S15-14 (migration 0098). | S15-14 |
| M14 | Tra hồ sơ bền: bảng `zalo_profile_lookups(tenant_id, channel_account_id, uid, status pending|done|missing|failed, attempts int, next_attempt_at, last_error text CHECK mã máy, created_at, updated_at)`, PK `(tenant_id, channel_account_id, uid)`; RLS + GRANT `spa_app`. Ingest chèn `pending` cùng transaction tạo định danh `zalo_uid` mới (không gọi mạng). Worker lấy dòng đến hạn, gọi gateway `getUserInfo` qua lane `profile` mặc định ≤ 20 lượt/giờ/tài khoản (cấu hình chỉ siết; Q5), timeout 10 s; lỗi/timeout/chạm hạn mức: backoff 1 phút, 5 phút, 30 phút, 2 giờ, 6 giờ rồi giữ 6 giờ; 10 lần → `failed`; tin mới của cùng UID đặt lại `pending` nếu `failed`. `done` = có `globalId`; `missing` = Zalo trả không có ID (không đoán, không thử lại trừ khi tin mới sau 7 ngày). Kết quả có SĐT (S15-09) dùng cùng đường. **Trạng thái:** đã làm ở S15-09 (a–e; smoke `profile` mã 18), lane `profile` 20/giờ; S15-14 thêm nhánh g (`globalId`). | S15-09, S15-14 |
| M15 | Hồ sơ tạm: `customers.provisional boolean not null default false`; ingest tạo khách mới theo UID với `provisional = true`; về `false` khi nhân viên sửa hồ sơ, thêm SĐT, tạo lịch, ghi chú, đồng ý, dữ liệu da, gói liệu trình, gán người phụ trách thủ công hoặc gộp tay. "Sạch" kiểm lại trong transaction gộp dưới khóa: `provisional`, đúng 1 định danh, không `appointments`, `customer_notes`, `consents`, `customer_clinical_*`, `customer_packages` (khi bảng đã có, S13), `customer_accounts` (app khách), người phụ trách gán tay. **Trạng thái:** đã làm ở S15-14 (migration 0098). | S15-14 |
| M16 | Xung đột: bảng `customer_identity_conflicts(tenant_id, id, kind global_id|phone|uid, customer_id, other_customer_id, channel_account_id null, status open|resolved, created_at, resolved_at, resolved_by)`; unique `(tenant_id, kind, customer_id, other_customer_id) WHERE status = 'open'`; không lưu giá trị định danh. Xem: `customer.edit` phủ cả hai hồ sơ. Giải quyết bằng màn gộp hiện có chỉ khi có SĐT trùng (`customer-merge.service.ts:77`); còn lại hỗ trợ kỹ thuật. **Trạng thái:** đã làm ở S15-14 (migration 0098). | S15-14 |
| M17 | Thứ tự khóa (S15-09, S15-14, S11 đăng ký app dùng chung): (1) dòng `channel_accounts` của UID (khóa ingest hiện có, `ingest.ts:41-58`), chỉ trên đường ingest; (2) `pg_advisory_xact_lock(hashtextextended('cgid:' || tenant_id || ':' || global_id, 0))`; (3) `pg_advisory_xact_lock(hashtextextended('cphone:' || tenant_id || ':' || encode(phone_bidx, 'hex'), 0))`; (4) `customers` `FOR UPDATE` theo id tăng dần sau khi theo `merged_into_id`; (5) ghi `customer_identities`, `customer_global_ids`, `conversations`, outbox, audit. Không lấy khóa bậc thấp hơn sau khi giữ bậc cao hơn; không gọi mạng khi giữ khóa; ingest không chờ tra hồ sơ. Unique `(tenant_id, global_id)` là chốt cuối: 23505 → rollback savepoint, đọc lại, đi nhánh "đã có". | S15-09, S15-14 |
| M18 | So khớp sau khi tra (UID u trên tài khoản A; `globalId` g; SĐT p nếu Zalo trả): chủ = hồ sơ sau `merged_into_id`. g trước, p sau. g chưa có chủ → gắn g cho chủ(u). chủ(g) = chủ(u) → xong. Khác nhau và chủ(u) là hồ sơ tạm sạch → gộp chủ(u) vào chủ(g) (chuyển định danh, hội thoại; audit `customer.merged` actor `system`, outbox cùng transaction). Còn lại → xung đột `global_id`, giữ nguyên. p chưa có chủ → thêm định danh `phone` cho chủ(u); chủ(p) khác chủ(u): hồ sơ tạm sạch → gộp vào chủ(p), không thì xung đột `phone`. Sự kiện thô đã kèm g (từ cache gateway hoặc đồng bộ bạn bè S15-15) → ingest áp M18 ngay theo M17. Định danh chung không mở quyền nhắn trên Zalo khác. **Trạng thái:** S15-14 làm nhánh g (sweep `applyGlobalId`; ingest gắn UID mới vào chủ g từ tra trực tiếp, UID mới trên tài khoản đã có UID khác của chủ g → hồ sơ tạm + xung đột `global_id`); nhánh tự gộp theo SĐT làm từ 24/12/2026 cho hồ sơ tạm sạch do đồng bộ danh bạ tạo (`source = zalo_sync`, `absorbSyncedStranger`; tra hồ sơ, báo lịch, đăng ký app), chỉ khi hai bên không có `globalId` khác nhau; hồ sơ tạm từ tin nhắn vẫn ghi xung đột `phone` như S15-09. | S15-09, S15-14, S15-15 |
| M19 | `primary_branch_id`: S15-06 bỏ NOT NULL (migration), thôi đọc cho phạm vi/báo cáo/nhập/gộp/trùng/timeline/campaign; ingest và tạo tay ghi null; request `primaryBranchId` tùy chọn và bị bỏ qua; response `primaryBranch` nullable. S15-11 bỏ trường/bộ lọc ở web. S15-07 xóa cột, index, GRANT, trường DTO, cột xuất "cơ sở chính"; phụ thuộc thêm S15-11. Quét: `git grep -nE "primary_branch|primaryBranch" -- apps packages ':!apps/api/db/migrations'` rỗng. | S15-06/07/11 |
| M20 | Gói: `plans.max_branches`; gói dùng thử 2 cơ sở (migration 0013) khác câu "mọi gói 1" của Q-27 hoãn 04/11; chưa go-live (A10). S15-02 không đổi `plans`; bán gói nhiều cơ sở sau khi S15 đóng. Danh sách Zalo của một cơ sở ≤ số tài khoản `active` của tenant (tự nhiên); số tài khoản theo M2. | S15-02 |
| M21 | Đang chạy và tương lai: tới khi task tương ứng merge, hành vi S2–S10 giữ nguyên. Bất biến 3 đổi ở S15-03, 6 ở S15-13, 5 ở S15-14, "Nguyên tắc thiết kế" (cơ sở chính, mỗi cơ sở 1 Zalo) ở S15-07; skill `zalo-channel`/`tenant-data` đổi cùng các PR đó. `permissions.md` §2/§3.7 đổi cùng code ở S15-03 (`channel.connect`) và S15-06 (A12). | — |
| M22 | Lệch brief: §4 "cơ sở chính" (A7), "mỗi cơ sở kèm/kết nối đúng 1 tài khoản Zalo" (A15, Q-27); §5 Quản lý "Xem/nhắn tin khách: Cơ sở được gán" → khách `all` (A12), chat theo danh sách Zalo (A8, A14, A15); §5 "Kết nối/gỡ Zalo: Không (chỉ Chủ sở hữu)" → Quản lý kết nối/quét lại (Q-27 (3)); §6/§10 hạn mức gửi (A16); §7 gộp khách (A17). Brief không sửa. Đã thực hiện: S15-07, migration 0100 xóa `customers.primary_branch_id`. | — |
| M23 | Mục tiêu test của task sau (tóm tắt): S15-02 SQL/catalog bảng nối; S15-04 người ở cơ sở ngoài danh sách 404 + không realtime/push, gỡ khỏi danh sách hiệu lực ngay; S15-05 ba nhánh M10 + tài khoản mất kết nối; S15-06 Quản lý thấy mọi khách, custom role `branch` theo M6, perf 100k; S15-08 một lượt/khách hai Zalo; S15-09/14 đồng thời hai tài khoản một hồ sơ, tra lỗi rồi thành công thì gộp hồ sơ tạm, hồ sơ tạm có lịch thì xung đột. | — |


**Thứ tự khóa** (M17):

1. Dòng `channel_accounts` của UID (khóa ingest hiện có, `apps/api/src/modules/channel/inbound/ingest.ts:41-58`), chỉ trên đường ingest.
2. `pg_advisory_xact_lock(hashtextextended('cgid:' || tenant_id || ':' || global_id, 0))`.
3. `pg_advisory_xact_lock(hashtextextended('cphone:' || tenant_id || ':' || encode(phone_bidx, 'hex'), 0))`.
4. `customers` `FOR UPDATE` theo id tăng dần, sau khi theo `merged_into_id`.
5. Ghi `customer_identities`, `customer_global_ids`, `conversations`, outbox, audit.

Không lấy khóa bậc thấp hơn sau khi giữ bậc cao hơn; không gọi mạng khi giữ khóa; ingest không chờ tra hồ sơ; unique `(tenant_id, global_id)` là chốt cuối (23505 → rollback savepoint, đọc lại, đi nhánh "đã có"). Mọi đường tìm/tạo/gộp khách theo định danh (ingest, tra hồ sơ, đồng bộ bạn bè S15-15, đăng ký app S11) dùng đúng thứ tự này.

## Lệch brief

| Brief | Câu cũ | Quyết định thay |
| --- | --- | --- |
| §4 | Khách có "cơ sở chính" | Khách thuộc tenant, không cơ sở chính (A7; M19) |
| §4 | Mỗi cơ sở kèm/kết nối đúng 1 tài khoản Zalo | Danh sách Zalo n–n theo cơ sở, Zalo mặc định (A15, Q-27 (a); M1, M2) |
| §5 | Hàng "Xem / nhắn tin khách", Quản lý: "Cơ sở được gán" | Khách `all` (A12; M6); chat theo danh sách Zalo của cơ sở (A8, A14, A15; M4) |
| §5 | Hàng "Kết nối / gỡ tài khoản Zalo", Quản lý: "Không" | Quản lý kết nối/quét lại trong phạm vi; gỡ tài khoản dùng chung chỉ Chủ sở hữu (Q-27 (3); M9) |
| §6, §10 | Hạn mức gửi theo giờ/ngày | Giãn cách 2 giây + ngẫu nhiên 1 giây, bỏ trần giờ/ngày, tra 30/giờ (A16) |
| §7 | Gộp khách theo SĐT / Zalo ID | Gộp theo `globalId` trong tenant, `uid` giữ theo tài khoản (A17; M13–M18) |

Brief không sửa.

## Đang chạy và tương lai

| Quy tắc | Đang chạy | Sau S15 | Task |
| --- | --- | --- | --- |
| Phạm vi chat | `branch` theo `conversations.branch_id` (`conversation-scope.ts:43-51`) | `branch` theo danh sách Zalo của cơ sở; người nhận realtime/push/SLA cùng hàm (M4, M5, M12) | S15-04 |
| Phạm vi khách và Quản lý | `branch` theo `customers.primary_branch_id` (`customer-scope.ts:10-11`); Quản lý `branch` (A4) | Quản lý `all` (A12); `branch` của custom role theo lịch hoặc hội thoại tại cơ sở (M6, M7) | S15-06 |
| Kết nối Zalo | Chỉ Chủ sở hữu (`ownerOnly`, bất biến 3); một cơ sở một Zalo | Quản lý kết nối/quét lại; sửa danh sách, mặc định, gỡ tài khoản dùng chung chỉ Chủ sở hữu (M1, M2, M9) | S15-02, S15-03 |
| Tin tự động | Tài khoản cùng `branch_id` với lịch (`appointment-notice.ts:62`) | Hội thoại ưu tiên → hội thoại gần nhất trong danh sách → Zalo mặc định → "Chưa báo khách" (M10) | S15-05 |
| Campaign | Một tài khoản của cơ sở campaign; đối tượng theo cơ sở chính | Nhiều tài khoản chọn; khách trong phạm vi người tạo; mỗi khách ≤ 1 lượt (M11) | S15-08 |
| Gộp khách | Gộp tay theo SĐT; `uid` không khớp xuyên tài khoản (bất biến 5) | Tự gộp hồ sơ tạm sạch theo `globalId`/SĐT, còn lại ghi xung đột (M13–M18) | S15-09, S15-14 |
| Hạn mức gửi | Trần giờ/ngày, tra 10/giờ (ADR 0001) | A16; quota campaign 150/giờ, không trần ngày (chủ dự án 16/12/2026) | S15-13 |
| `primary_branch_id` | NOT NULL, đọc cho phạm vi, báo cáo, campaign, nhập, gộp | Nullable và thôi đọc (S15-06), bỏ ở web (S15-11), xóa cột (S15-07) (M19) | S15-06, S15-11, S15-07 |

Tới khi task tương ứng merge, hành vi S2–S10 giữ nguyên. Bất biến 3 đổi ở S15-03, bất biến 6 ở S15-13, bất biến 5 ở S15-14, "Nguyên tắc thiết kế" (cơ sở chính, mỗi cơ sở 1 Zalo) ở S15-07; skill `zalo-channel`/`tenant-data` đổi cùng các PR đó. S15-01 không sửa `CLAUDE.md` hay skill.

## Cook tự chọn, chờ chủ dự án xác nhận

- **Q1:** Quản lý chỉ chọn Zalo thuộc danh sách các cơ sở trong phạm vi `campaign.create` của mình (diễn giải A13 "mọi Zalo" chưa chốt riêng cho Quản lý).
- **Q2:** Zalo mặc định chỉ dùng khi khách đã có `zalo_uid` trên tài khoản đó; không tự tra SĐT để mở hội thoại mới.
- **Q3:** `customer.import` ở phạm vi `branch` coi như không cấp (403); chỉ `all` được nhập.
- **Q4:** Báo cáo thời gian phản hồi nhóm theo tài khoản Zalo, lọc cơ sở theo danh sách của cơ sở.
- **Q5:** Lane `profile` (tra hồ sơ `getUserInfo`) mặc định ≤ 20 lượt/giờ/tài khoản, cấu hình chỉ siết.
- **Q6:** Gói dùng thử giữ 2 cơ sở (migration 0013), không về 1 như câu hoãn 04/11 của Q-27.

## Hệ quả

- `apps/zalo-gateway` không đổi: vẫn một tiến trình con, một phiên, một hàng đợi mỗi Zalo; `gateway_list_channel_accounts()` và `platform_channel_health` giữ nguyên (M2).
- `conversations.branch_id` thành dữ liệu lịch sử (cơ sở tạo của tài khoản lúc tạo hội thoại), không dùng cho phạm vi, người nhận, hàng chờ, tin mẫu, báo cáo (M3).
- Phạm vi khách `branch` (custom role) là truy vấn con trên lịch hẹn và hội thoại: S15-06 phải đo perf 100k khách bằng `apps/api/test/customer/customer-list.perf.serial.test.ts`.
- Chỉ tự gộp hồ sơ tạm sạch (M15); hồ sơ đã có dữ liệu thì ghi xung đột chờ người xử lý. Rủi ro còn lại: Zalo trả nhầm `globalId` sẽ gộp nhầm hồ sơ tạm (giới hạn ở hồ sơ chưa có dữ liệu nghiệp vụ).
- Mọi chỗ đọc cơ sở chính/`branch_id` của tài khoản/hội thoại, kèm task chịu trách nhiệm: [bảng tham chiếu S15](../reports/2026-12-11-s15-branch-refs.md).

## Kỳ vọng kiểm chứng

| Task | Test bắt buộc |
| --- | --- |
| S15-02 | SQL/catalog bảng nối `channel_account_branches`: RLS ENABLE + FORCE, GRANT đúng M1 (không quyền cho `spa_gateway`, `spa_platform`, `spa_relay`), backfill, unique mặc định |
| S15-04 | Người ở cơ sở ngoài danh sách của tài khoản: 404 và không nhận realtime/push; gỡ cơ sở khỏi danh sách có hiệu lực ngay ở request kế tiếp |
| S15-05 | Ba nhánh M10 (hội thoại gần nhất trong danh sách, Zalo mặc định, "Chưa báo khách") và tài khoản mất kết nối vẫn vào hàng đợi của nó |
| S15-06 | Quản lý thấy mọi khách; custom role `branch` theo M6; perf 100k khách |
| S15-08 | Khách có hội thoại ở hai Zalo chỉ nhận một lượt mỗi campaign |
| S15-09, S15-14 | Đồng thời hai tài khoản một hồ sơ; tra lỗi rồi thành công thì gộp hồ sơ tạm; hồ sơ tạm có lịch thì ghi xung đột |
