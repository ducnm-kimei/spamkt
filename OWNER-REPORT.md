
## S6-11a (PR #1167)
- `campaign_decided` chỉ phát khi chiến dịch đi ra từ `pending_approval`; duyệt thẳng bản nháp thì người tạo không được báo. → đã chọn: giữ nguyên (ít thay đổi), đối chiếu permissions.md §7.6 mục 5 sau.
- Thông báo chiến dịch chưa có liên kết trên chuông (`conversation_id` null, `notificationHref` trả null; lịch hẹn/ca làm đã vậy). → đã chọn: để S6-11c (thẻ + realtime) xử lý.

## S6-11b (PR #1169)
- Push campaign mở `/campaign/<id>` nhưng route có ở S6-12b. → đã chọn: tạm mở trang chủ (`FALLBACK_PATH`), S6-12b nối đường dẫn.
- Link/push không kiểm gói (`planHasCampaign`): tenant hạ gói vẫn nhận push, bấm ra 403. → đã chọn: giữ nguyên, ghi follow-up.
- Cooldown push 60s theo (user, campaign, kind): duyệt lại trong 60s không có push (chuông vẫn có). → đã chọn: chấp nhận, ghi follow-up.

## S6-12a (PR #1174)
- Lọc loại campaign chạy ở trình duyệt vì API danh sách chưa có tham số `kind`; nếu sau này có nhiều loại, trang đầu có thể rỗng mà vẫn có "Tải thêm". → đã chọn: không đổi API (S6 chỉ có broadcast), ghi follow-up.

## S7-07a (#1322)
- Retry bước campaign liên tục chưa kiểm trễ >24h/sinh nhật đúng ngày. Đã chọn: giữ nguyên, follow-up cho phase sau.

## S7-07b (#1324)
- Enrollment `completed` còn recipient bước `pending` đến hạn: `feedStepOne` trả `gone` nhưng không bỏ qua dòng đó (có thể kẹt đầu hàng 20 dòng). Gần như không xảy ra với code hiện tại. → đã chọn: không đổi trong PR này, ghi follow-up (phương án: `stopReason ?? 'campaign_ended'`).

## S7-08a (#1329)
- Id outbox của `customer.created` dùng uuidv5 từ customerId (CLAUDE.md nói UUID v7), giống cách appointment-write ghi outbox. → đã chọn: giữ nguyên (khách luôn mới nên không trùng; consumer đọc lại DB).

## S7-08c (#1347)
- Khách mới bị gộp vào hồ sơ cũ (tạo trước khi campaign chạy) không có lượt `new_customer`: sự kiện tới sau khi gộp trả `gone`, tick bỏ hồ sơ đã gộp. → đã chọn: giữ (an toàn hơn, không nhắn lại hồ sơ cũ).
- Chỉ nguồn `manual` và `zalo` phát `customer.created`; khách `booking` vào campaign qua tick (chậm hơn, tối đa một chu kỳ tick). → đã chọn: giữ nguyên, ghi follow-up nếu cần đường phát sự kiện cho `booking`.
