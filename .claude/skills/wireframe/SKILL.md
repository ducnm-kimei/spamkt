---
name: wireframe
description: Vẽ wireframe ASCII trong markdown cho các màn hình spamkt (hộp chat, hồ sơ khách, duyệt lịch, lưới lịch KTV, trang đặt lịch công khai, tạo campaign, sức khỏe kết nối Zalo…), lưu vào docs/plan/wireframes/. Dùng khi user yêu cầu wireframe, mockup, phác thảo giao diện.
---

# Wireframe

Màn chính Phase 1: `inbox.md` (§6, mobile + desktop), `customer-profile.md` (§7), `booking-public.md` (trang khách đặt lịch, §8), `appointment-approval.md` (§8), `schedule-grid.md` (§9), `campaign-builder.md` (§10), `channel-health.md` (§6), `push-onboarding.md` (§6).

Mỗi file `docs/plan/wireframes/<màn>.md`:
1. Mục đích, vai trò dùng chính (§5), story liên quan.
2. Wireframe ASCII trong khối code, rộng ≤ 100 ký tự (mobile ≤ 40), nhãn tiếng Việt.
3. Chú thích đánh số từng vùng: dữ liệu, hành động, trạng thái rỗng/lỗi/đang tải.
4. Biến thể: mobile vs desktop, quyền hạn chế (SĐT bị che, không thấy dữ liệu da/sức khỏe), phiên Zalo rớt.

Chi tiết phải có: inbox — lọc theo cơ sở/người phụ trách/trạng thái/nhãn, trạng thái gửi (đang gửi/đã gửi/lỗi), tin "từ thiết bị khác", ghi chú nội bộ, panel khách + nút "gửi link đặt lịch", cảnh báo SLA; lưới lịch — cột nhân sự, hàng khung giờ, kéo-thả, xung đột; campaign — bước chọn tài khoản → phân khúc → nội dung + biến → xem trước → lịch gửi → duyệt, hiển thị số khách bị loại theo từng quy tắc bảo vệ.
