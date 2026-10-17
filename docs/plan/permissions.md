# Ma trận phân quyền

Brief: §5 · Trạng thái: nháp · Cập nhật: 2026-10-17

Mô hình RBAC có phạm vi: quyền = `hành động` trên `tài nguyên` trong `phạm vi`. Danh mục quyền do hệ thống định nghĩa (`packages/shared/src/permissions.ts`), tenant chỉ tích chọn và chọn phạm vi.

## 1. Phạm vi dữ liệu

| Scope | Ý nghĩa | Điều kiện truy vấn |
| --- | --- | --- |
| `all` | Toàn tenant | chỉ RLS |
| `branch` | Cơ sở được gán trong `user_branch_roles` | `branch_id = ANY(:userBranchIds)` |
| `assigned` | Khách/hội thoại được chỉ định cho user | `assignee_user_id = :userId` (hoặc bảng phân công) |
| `own` | Dữ liệu do chính user tạo / của chính user | `created_by = :userId` hoặc `user_id = :userId` |

## 2. Role mặc định (template hệ thống)

| Quyền | Chủ sở hữu | Quản lý | Bác sỹ | Sale | KTV |
| --- | --- | --- | --- | --- | --- |
| `chat.view`, `chat.send` | all | branch | all | assigned | assigned |
| `chat.assign` | all | branch | — | — | — |
| `user.manage`, `role.manage` | all | branch (không vượt quyền mình) | — | — | — |
| `channel.connect` (kết nối/QR/gỡ Zalo) | all (**không cấp được cho role khác**) | — | — | — | — |
| `customer.view` | all | branch | all | assigned | assigned |
| `customer.edit` | all | branch | — | assigned | — |
| `customer.clinical.view` (da/sức khỏe) | all | branch | all | — | assigned |
| `customer.clinical.note` | all | branch | all | — | assigned (ghi chú buổi làm) |
| `customer.phone.full` | all | branch | — | — (mặc định tắt) | — (mặc định tắt) |
| `customer.export` | all | — (mặc định tắt) | — | — | — |
| `conversation.delete` | all | — | — | — | — |
| `appointment.approve` | all | branch | — | — | — |
| `appointment.create` | all | branch | — | assigned (nháp) | — |
| `appointment.view` | all | branch | own | assigned | own |
| `shift.manage` | all | branch | — | — | — |
| `shift.register` | — | — | own | — | own |
| `campaign.create`, `campaign.approve` | all | branch | — | — | — |
| `report.view` | all | branch | own | own | own |
| `inventory.*` (Phase 2, bật theo gói) | all | branch | view | — | `inventory.consume` |
| `tenant.settings`, `subscription.manage` | all | — | — | — | — |

## 3. Quy tắc custom role

1. Tenant nhân bản role mặc định rồi tích chọn quyền + phạm vi.
2. **Chống leo thang:** người tạo/sửa role không cấp được quyền hoặc phạm vi lớn hơn của chính mình (so theo từng quyền, thứ tự `own < assigned < branch < all`).
3. Role "Chủ sở hữu" không sửa/xóa được; luôn còn ít nhất 1 user mang role này trong tenant.
4. `channel.connect` chỉ thuộc Chủ sở hữu.
5. Quyền nhạy cảm (`customer.export`, `customer.phone.full`, `conversation.delete`, `customer.clinical.*`) mặc định tắt cho Sale/KTV.
6. Mọi thay đổi quyền ghi audit log; cache quyền trong Redis bị xóa ngay.

## 4–7. (dành cho chi tiết theo module, viết cùng user story TEN)

## 8. Bốn ca test bắt buộc

Mỗi repository/endpoint mới có test:
1. User có quyền, bản ghi trong phạm vi → thành công.
2. User thiếu quyền chức năng → **403**.
3. User có quyền nhưng bản ghi ngoài phạm vi (cơ sở khác, khách không được chỉ định) → **404**.
4. Bản ghi của tenant khác → **không thấy** (404 / không có trong danh sách).

Với sự kiện realtime/push: user không có quyền xem hội thoại không nhận sự kiện.

## 9. Câu hỏi mở về phân quyền

Chưa có. Thêm câu hỏi dạng `P-NN` khi phát sinh; cook không tự trả lời thay chủ dự án.
