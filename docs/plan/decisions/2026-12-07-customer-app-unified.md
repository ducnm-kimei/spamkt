# App khách hàng — quyết định thống nhất (07/12/2026)

Gộp bộ D1–D12 (05/12, worktree `docs/s10-customer-app-plan`, chưa commit) với C1–C6 (06/12, `reports/customer-pwa-*.md`) theo chỉ đạo của chủ dự án ngày 07/12. Khi mâu thuẫn, **file này thắng**. Trạng thái: chủ dự án đã chốt các mục dưới trong hội thoại; mục "Còn mở" chưa chốt. Chưa phải task đầu vào của runner.

## Đã chốt

| # | Chủ đề | Quyết định |
|---|---|---|
| U1 | Tên miền / URL | Mỗi spa một subdomain, app ở `/khach/`; tenant theo hostname đã kiểm, `spaId` từ client không ghi đè. Manifest + service worker riêng phạm vi `/khach/` (D8). |
| U2 | Công khai | Xem cơ sở, dịch vụ, liên hệ không cần đăng nhập; chỉ mục spa chọn công khai (D2, C1). |
| U3 | PWA | App tự gợi ý thêm lối tắt ra màn hình chính (Chromium `beforeinstallprompt` sau khi khách bấm; iPhone hướng dẫn Share → Add to Home Screen; trình duyệt Zalo/Facebook hướng dẫn mở trình duyệt ngoài); cho đóng, nhắc lại sau 7 ngày. |
| U4 | Tab | Trang chủ, Liệu trình, Đơn hàng/Lịch hẹn (theo cờ, D11). **Bỏ tab Tin nhắn**: khách nhắn qua Zalo. Không trợ lý AI. Chỉ còn nút gọi / mở Zalo cơ sở. |
| U5 | Đặt lịch | Đặt lịch thật qua app; khách đăng nhập trước khi giữ chỗ/gửi; giữ chỗ 15 phút; lịch vào hàng chờ duyệt như luồng cũ; khách không tự hủy (C4). Luồng booking token cũ giữ nguyên. |
| U6 | Tài khoản | Đăng nhập thường ngày bằng **SĐT + mật khẩu**; phiên 90 ngày, thu hồi được. Không gửi link mỗi lần. |
| U7 | Xác minh số | Dùng **Zalo của spa đã kết nối** để tra Zalo theo SĐT và gửi **mã xác thực** (một lần, hết hạn vài phút, giới hạn nhập sai/gửi lại). Mã đúng mới mở form đăng ký hoặc form quên mật khẩu. Phản hồi bước nhập SĐT giống nhau cho mọi số (không lộ số có trong CRM). Dùng chung một account chuyên dụng cho mã xác thực **và thông báo lịch** (C5). Không SMS. |
| U8 | Dự phòng | Khách không nhận được qua Zalo: lễ tân cấp mã/QR tại quầy trong hồ sơ khách. Tôn trọng hạn mức `findUser` ≤ 10/giờ (ADR 0001): lưu kết quả tra theo SĐT, báo "thử lại sau" khi hết hạn mức. |
| U9 | Liên kết CRM | Sau khi mã đúng: **số có trong danh sách khách** → khách tự nhập họ tên + **ngày tháng năm sinh đầy đủ**, server so với CRM; khớp thì **tự liên kết hồ sơ** (không cần spa duyệt); sai thì không liên kết, không nói sai ở đâu, khách vẫn có tài khoản và có thể nhờ spa xác nhận. **Số chưa có** → bỏ bước xác nhận, tạo khách mới luôn. Thay thế C3 và D4 ("SĐT lạ không tự tạo khách"). Zalo ID luôn kèm `channel_account_id` (Q-07). |
| U10 | Dữ liệu da/sức khỏe | Khách xem được dữ liệu của chính mình (ảnh trước/sau, điểm da, mức sắc tố, ghi chú buổi đã làm). Bất biến 7 vẫn bắt buộc dù liên kết tự động: khách đồng ý trong app (`consents`) trước lần xem đầu, mỗi lần xem ghi audit (actor = khách), URL ảnh có hạn, không log nội dung (D6). |
| U11 | Liệu trình | Nhân viên tạo gói ghi tay, không thu tiền; lịch hoàn thành tự trừ 1 buổi qua outbox `appointment.completed`, idempotent (D7, trả lời Q-35). |
| U12 | Phase 2 trong app | Điểm thưởng/hạng, đơn hàng/sản phẩm, tổng chi tiêu: dựng màn, **ẩn sau cờ theo tenant (mặc định tắt)**, không backend bán hàng (D1, D11). |
| U13 | Thông báo lịch | Qua Zalo account chuyên dụng (U7); trong app luôn hiện trạng thái; manager thấy nhãn "Chưa báo khách" khi gửi không được. **Web Push cho khách làm trong V1** (chủ dự án chốt 07/12, giữ D9): lịch được duyệt/đổi/hủy/đề xuất giờ, nhắc trước giờ hẹn; màn hình khóa không hiện nội dung khi tenant bật riêng tư; chỉ gửi tới đúng khách sở hữu lịch; không dùng cho quảng cáo/campaign. Đăng ký push của khách tách khỏi đăng ký của nhân viên (phiên và audience khác), xin quyền thông báo riêng, sau khi cài PWA hoặc khi khách chủ động bật. |
| U14 | Quản trị | Màn "Cài đặt › App khách hàng": bật/tắt, logo, màu, ảnh bìa, giới thiệu, chọn cơ sở/dịch vụ công khai, hiện giá tham khảo; quyền mới chỉ Chủ sở hữu/Quản lý (D10). Cờ tenant mặc định tắt cho spa thật. |
| U15 | Giao diện | Chuẩn: `docs/design/customer-app/mockup.html` (bản trong worktree D1–D12; bản gửi 07/12 ở `.remotecli-attachments/demo-app-customer.html`), trừ tab Tin nhắn. Ảnh 390/1280 px sáng/tối đối chiếu mẫu. |
| U16 | Lịch chạy | Lập kế hoạch ngay; chạy code khi manager vào đợt test; không chờ S9/pilot campaign (06/12). Sprint chạy bằng `workflow-stable`, auto-merge theo luật dự án; câu hỏi phát sinh chọn phương án an toàn hơn, ghi `OWNER-REPORT.md`. |

## Đã chốt bổ sung (07/12)

- Web Push khách làm trong V1 (U13).
- Bước xác nhận liên kết dùng họ tên + ngày tháng năm sinh đầy đủ; CRM có sẵn ngày sinh (U9).
- **Chưa làm** tính năng gỡ liên kết hồ sơ cho nhân viên ở V1. Rủi ro số đổi chủ/dùng chung ghi vào ADR như rủi ro đã biết; hồ sơ đã liên kết sai chỉ sửa được bằng can thiệp kỹ thuật/hỗ trợ.

## Còn mở

Không còn câu hỏi sản phẩm mở cho V1. Câu hỏi phát sinh khi chạy: chọn phương án an toàn hơn, ghi `OWNER-REPORT.md`.

## Việc cho kế hoạch (OpenCode brainstorm + lập sprint)

Rà và hoàn thiện `tasks/S10.md`, ADR 0002, wireframe khách, ERD, permissions của worktree `docs/s10-customer-app-plan` theo file này; sửa các chỗ D3, D4, D5, D9 và C2/C3 đã bị thay. Cắt thành sprint nhỏ với task ID hợp lệ, phụ thuộc, vùng nhạy cảm, lệnh kiểm chứng; nhóm theo: (1) công khai + PWA + shell, (2) tài khoản + xác minh Zalo + liên kết CRM, (3) đặt lịch + thông báo Zalo + Web Push khách, (4) liệu trình + dữ liệu da + consent, (5) cài đặt quản trị + tích hợp + UAT thiết bị thật. Không triển khai Phase 2.
