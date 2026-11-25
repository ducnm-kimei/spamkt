
## S6-11a (PR #1167)
- `campaign_decided` chỉ phát khi chiến dịch đi ra từ `pending_approval`; duyệt thẳng bản nháp thì người tạo không được báo. → đã chọn: giữ nguyên (ít thay đổi), đối chiếu permissions.md §7.6 mục 5 sau.
- Thông báo chiến dịch chưa có liên kết trên chuông (`conversation_id` null, `notificationHref` trả null; lịch hẹn/ca làm đã vậy). → đã chọn: để S6-11c (thẻ + realtime) xử lý.
