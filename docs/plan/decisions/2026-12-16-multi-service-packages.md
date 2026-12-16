# Quyết định 16/12/2026: Gói liệu trình nhiều dịch vụ, catalog gói và import

Chủ dự án chốt trong phiên chat 16/12/2026, chi tiết hóa Q-35/D7 (gói liệu trình, S13). Mã **G1–G5** thắng mọi tóm tắt cũ về gói trong `erd.md` §18, US-KH-09…12, ADR 0002 §9 và `permissions.md` §7.12 khi mâu thuẫn; các quyết định còn lại của [A1–A15](2026-12-07-customer-app-owner-answers.md) (quyền A4, hiển thị A3, ngưỡng gia hạn A5) giữ nguyên.

| Mã | Quyết định |
| --- | --- |
| G1 | Gói có **nhiều dịch vụ con, quota cố định theo từng dòng** (`customer_package_items`: dịch vụ + số buổi). Không làm chế độ pool (10 buổi dùng chung không giới hạn tỉ lệ) ở V1; custom 4+6 nhập lúc bán vẫn là quota cố định từng dòng. Số buổi đã dùng của một dòng = tổng sổ lượt của dòng đó; không có cột đếm ghi tay. |
| G2 | Nhãn "Sắp hết" tính theo **tổng còn lại của gói ≤ 1 buổi** (giữ A5), không theo từng dòng dịch vụ. |
| G3 | Có **catalog gói dịch vụ** (`service_packages` + `service_package_items`): tên, mô tả, **ảnh**, giá tham khảo, ≤ 5 dịch vụ/gói. Công bố lên app khách theo khuôn `portal_services` (`portal_packages`, `GET public/packages`); **import định nghĩa gói từ file Excel** theo khuôn import khách S7 (preview → confirm, ảnh tải tay từng gói sau); nhân viên chọn gói từ catalog khi bán, snapshot các dòng sang gói khách (vẫn chỉnh được trước khi lưu). Quản trị/import: `booking.settings` `all`; công bố: `portal.settings` — không thêm quyền mới. |
| G4 | **1 buổi = 1 dịch vụ**: mỗi lịch hẹn có đúng một `service_id`; lịch hoàn thành trừ đúng 1 dòng dịch vụ của gói. Không mở rộng lịch hẹn nhiều dịch vụ. |
| G5 | Tối đa **5 dịch vụ trong một gói** (catalog lẫn gói khách); mỗi dòng 1–100 buổi. |

## Hệ quả thiết kế chính

- `customer_packages` thành đầu gói (tiêu đề, cơ sở, hạn dùng, giá tham khảo, ghi chú nội bộ, trạng thái); bỏ `service_id`/`total_sessions` đơn; tổng buổi = `SUM(sessions_included)` các dòng.
- `customer_package_usages` thêm `package_item_id`: lượt auto/manual_use/manual_reversal tính theo từng dòng; khóa gói → khóa các dòng theo id tăng; gói `completed` khi **mọi dòng** hết buổi, tính lại khi đảo lượt.
- Tự trừ giữ nguyên hợp đồng `appointment.completed` v1 (4 UUID, không thêm field): khớp `serviceId` của lịch với `service_id` của dòng; nhiều gói khớp → hạn gần nhất trước, rồi gói tạo trước.
- Catalog: bảng `service_packages`, `service_package_items`, `portal_packages`, `service_package_imports`; ảnh key `tenants/<tenant_id>/portal/…` (khuôn quyết định 79, upload qua `portal-assets`); import file mỗi dòng một dịch vụ, gộp theo tên gói, trùng tên gói active → cập nhật giữ id.
- Đã cập nhật theo quyết định này: `erd.md` §18 + quyết định 74/89/90, ADR 0002 §9, `user-stories/KH-customer-app.md` (US-KH-09…12, mới US-KH-21), `permissions.md` §7.12, `wireframes/customer-app.md`, `wireframes/customer-app-staff.md`, `wireframes/booking-settings.md`, `tasks/S13.md` (S13-01/02 sửa, mới S13-08), `sprint-plan.md` hàng S13, `open-questions.md` Q-35.
