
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

## S7-21c (soát ảnh cuối sprint)
- Đã chụp ảnh sản phẩm có đăng nhập (6 route mới + `inbox`, `account`; 1280/390 px, sáng/tối: 48 ảnh, 0 lỗi) trên stack dev của worktree; ảnh nằm ở `.ui-shots/s7-21c/`, không vào git. Super Admin và chủ demo dev tạo trong stack riêng của worktree (không đụng project `spamkt`) theo cho phép của chủ dự án 01/12/2026.
- Đối chiếu bằng mắt hai mẫu (`campaign-su-kien` 1280 sáng, `khach-nhap` 390 tối): bố cục, nhãn và dữ liệu giả đúng; chưa thấy lệch cần sửa. Chưa đối chiếu từng cặp với ảnh demo (`--only demo` chưa chạy), nên **chưa kết luận** hết lệch: chủ dự án xem `.ui-shots/s7-21c/index.html` nếu muốn chắc.
- Huy hiệu "Insight" nổi ở góc dưới trái ảnh là công cụ dev của Next, không phải giao diện sản phẩm.
- `.env` của worktree trỏ đường dẫn VAPID kiểu macOS nên stack không lên trên máy Linux này; đã sửa cục bộ (không vào git) sang khóa `vapid-cook2-s3`.

## S8-04b (PR #1419, sổ dòng kho stock_movements, migration 0082)
- Review tenant-reviewer vòng 2 còn 2 điểm "cần quyết", đã chọn phương án an toàn hơn (ít thay đổi): (1) dòng đảo `reversal` chưa buộc cùng phiếu gốc/không đảo riêng một chân chuyển kho → để dịch vụ S8-04c tạo phiếu đảo chặt chẽ (không nới quyền); (2) phiếu chuyển trên 100 dòng cần hai số dòng mỗi dòng đảo → đảo qua phiếu mới, không chặn ở DB. Cả hai ghi vào issue follow-up; security-review sạch.
- Ghi chú vận hành: sửa migration 0082 tại chỗ sau khi đã áp lên DB worktree thì drizzle không áp lại; phải dựng lại DB worktree (`docker compose down -v` của project worktree) rồi `make migrate`. verify.sh của phase không chạy `make test-sql`, nên lỗi file `.test.sql` chỉ lộ khi chạy tay.

## S8-04c (PR #1426, migration 0083) - đã merge (03/12/2026)
- Đã đặt lại bộ đếm vòng sửa theo quy tắc không chờ chủ dự án; sửa thêm 2 vòng: khóa balances trước lots (hết khóa ngược), test-sql xanh, dòng kiểm kê chênh 0 nay kiểm đủ ràng buộc và không để dòng tồn rác. Security review sạch ở b906722, tenant review sạch; PR gắn `owner-spot-check`.
- Điểm cần quyết còn lại, đã chọn phương án an toàn (service S8-08 chặn, issue #1432): trùng khóa/`line_no` ở dòng kiểm kê chênh 0; receipt + stocktake cùng khóa trong một câu lệnh.
- Lưu ý vận hành: biến `COOK2_BASE=dev-external` trong môi trường phiên làm `make hooks-test` (phase.test.sh) đỏ giả; chạy verify với `env -u COOK2_BASE`.
