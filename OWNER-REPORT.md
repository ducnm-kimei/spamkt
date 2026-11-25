
## S6-11a (PR #1167)
- `campaign_decided` chỉ phát khi chiến dịch đi ra từ `pending_approval`; duyệt thẳng bản nháp thì người tạo không được báo. → đã chọn: giữ nguyên (ít thay đổi), đối chiếu permissions.md §7.6 mục 5 sau.
- Thông báo chiến dịch chưa có liên kết trên chuông (`conversation_id` null, `notificationHref` trả null; lịch hẹn/ca làm đã vậy). → đã chọn: để S6-11c (thẻ + realtime) xử lý.

## S6-11b (PR #1169)
- Push campaign mở `/campaign/<id>` nhưng route có ở S6-12b. → đã chọn: tạm mở trang chủ (`FALLBACK_PATH`), S6-12b nối đường dẫn.
- Link/push không kiểm gói (`planHasCampaign`): tenant hạ gói vẫn nhận push, bấm ra 403. → đã chọn: giữ nguyên, ghi follow-up.
- Cooldown push 60s theo (user, campaign, kind): duyệt lại trong 60s không có push (chuông vẫn có). → đã chọn: chấp nhận, ghi follow-up.
