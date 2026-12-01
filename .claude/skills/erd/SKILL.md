---
name: erd
description: Thiết kế hoặc cập nhật ERD / schema PostgreSQL cho spamkt (Mermaid erDiagram + mô tả bảng) trong docs/plan/erd.md. Dùng khi user yêu cầu ERD, data model, schema DB, thêm bảng/quan hệ.
---

# Thiết kế ERD

Nguồn: brief §12 (mô hình dữ liệu chính), cộng §4 (tenant/branch), §5 (role, quyền), §6 (chat), §7 (khách hàng), §8 (lịch hẹn), §9 (ca làm), §10 (campaign), §11 (kho). Đọc các mục này trước khi vẽ.

## File đầu ra

`docs/plan/erd.md`:
1. Sơ đồ `mermaid erDiagram` chia theo nhóm (Tổ chức, Người dùng & quyền, Kênh Zalo, Chat, Khách hàng, Dịch vụ & lịch, Ca làm, Campaign, Thông báo, Kho, Hạ tầng).
2. Mỗi bảng: tên (snake_case, số nhiều), cột + kiểu PostgreSQL, khóa, index, unique, ghi chú phase.
3. Mục "Quyết định thiết kế" ghi lý do cho lựa chọn không hiển nhiên.

## Quy tắc bắt buộc

- Mọi bảng nghiệp vụ: `id uuid` (UUID v7), `tenant_id uuid not null`, `created_at`, `updated_at`; bảng thuộc cơ sở có `branch_id`. RLS theo `tenant-data`. Unique và FK tổng hợp bắt đầu bằng `tenant_id`.
- `user_branch_roles (tenant_id, user_id, branch_id, role_id)`; `role_permissions (role_id, permission_key, scope)`; role hệ thống có cờ `is_system`.
- `channel_accounts`: `type` (`zalo_personal` | `zalo_oa`), `branch_id`, `session_enc`, `status`, `last_event_at`, cấu hình rate limit. `channel_events_raw` giữ payload thô.
- `messages`: partition theo tháng theo `sent_at`; index `(conversation_id, sent_at desc)`; unique `(channel_account_id, zalo_msg_id)` (trên bảng partition cần kèm cột partition, ghi rõ cách làm); `origin` (`customer` | `staff` | `other_device` | `campaign` | `system`), `status` gửi.
- `customers` 1–n `customer_identities (type: phone|zalo_id, normalized_value, channel_account_id cho zalo_id)`; unique `(tenant_id, type, normalized_value[, channel_account_id])`; `custom_fields jsonb`; dữ liệu da/sức khỏe tách bảng riêng (`customer_clinical_profiles`, `clinical_notes`) để phân quyền và log xem; `consents`.
- `appointments` có `version` (khóa lạc quan), `status`, `appointment_status_history` append-only; `booking_links` lưu hash token, `expires_at`; giữ chỗ tạm có `hold_expires_at`.
- `campaign_recipients` lưu trạng thái + lý do bỏ qua; `opt_outs` unique theo khách.
- `push_subscriptions` theo user, nhiều thiết bị; xóa khi 404/410.
- Append-only: `audit_logs` (phân vùng tháng), `stock_movements`, `appointment_status_history` — không `updated_at`.
- Kho (§11): `products`, `warehouses`, `suppliers`, `purchase_orders` + dòng, `stock_movements` (lô, hạn dùng), `stock_balances` (chỉ cập nhật từ movement), `service_boms` — làm đầy đủ ở S8 trừ bán hàng/giá (Q-74, 01/12/2026); thêm cài đặt kho, mức tồn tối thiểu, phiếu cần xử lý.
- Hạ tầng: `tenant_domains`, `tenant_encryption_keys`, `outbox_events`, `refresh_tokens`.
