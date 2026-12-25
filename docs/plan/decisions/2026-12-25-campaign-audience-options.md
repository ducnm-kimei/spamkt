# Quyết định 25/12/2026: chọn gửi campaign cho khách thường bị bỏ qua

Chủ dự án yêu cầu: ba quy tắc bỏ qua khách khi gửi campaign không còn cố định mà là tùy chọn khi tạo campaign.

| ID | Tùy chọn (`campaigns`) | Khi bật |
| --- | --- | --- |
| C1 | `message_first` | Gửi cả khách **chưa có hội thoại trên hệ thống** (có thể đã trò chuyện trên Zalo trước khi kết nối; hệ thống không biết được), chỉ khi `zalo_uid` của khách trên **đúng tài khoản gửi** đã biết. Hội thoại được mở khi tới lượt khách đó. |
| C4 | `lookup_unknown` | Kèm C1: khách chỉ có SĐT thì hệ thống tìm Zalo theo SĐT (`findUser`) trên tài khoản gửi, mỗi tài khoản tối đa 25 lượt/giờ (ít nhất 144 giây một lượt; chủ dự án hạ từ 30 ngày 25/12/2026, trần gateway vẫn 30), tìm thấy thì gửi. |
| C2 | `include_open_conversations` | Gửi cả khách có hội thoại Mới hoặc Đang xử lý. |
| C3 | `include_recent_contacts` | Gửi cả khách vừa trao đổi trong 24 giờ. |

Cách làm (chọn phương án an toàn, chủ dự án có thể đổi):

- Mặc định **tắt** cả ba: campaign cũ và campaign mới không chọn gì giữ nguyên hành vi.
- Chỉ campaign gửi một lần (`broadcast`). Campaign tự động (sự kiện, chuỗi, tái kích hoạt) giữ cả ba quy tắc (CHECK `campaigns_audience_options`).
- Đổi tùy chọn của campaign đang tạm dừng thì phải duyệt lại; khách đã bị bỏ qua vì quy tắc vừa được gỡ được đưa lại vào danh sách. Audit `campaign.config_changed` ghi `audienceOptions`.
- C4 chạy song song với nhóm đã biết Zalo, chỉ trong khung giờ gửi, và chỉ tra người qua được mọi quy tắc còn lại. SĐT không có Zalo → `zalo_not_found`; Zalo đang thuộc khách khác → `zalo_conflict` (không gửi); hai lần không có câu trả lời → `lookup_failed`. Trần 30 lượt/giờ của gateway dùng chung với nhân viên tra SĐT, thông báo lịch hẹn và mã đăng ký trên cùng tài khoản.
- C1 và C4 chỉ mở hội thoại mới hoặc tra SĐT cho khách mà **người tạo** campaign đang xem được (`customer.view`, kiểm lúc chụp danh sách và lại khi tới lượt); khách ngoài phạm vi đó bị bỏ qua (`no_thread`).
- Không gửi lời mời kết bạn, không tạo khách, không dùng `uid` của tài khoản khác (bất biến 5). C4 trả lời phần tra SĐT của Q-50; lời mời kết bạn vẫn mở.

**Không** tùy chọn được: danh sách không nhận, 2 tin/khách/7 ngày, khung giờ, 150 tin/giờ mỗi tài khoản, tự tạm dừng khi lỗi, hàng đợi theo tài khoản.

Lệch brief §10 ("bỏ qua khách đang có hội thoại mở hoặc vừa được nhắn tay trong 24h"): brief không sửa; quyết định này thay Q-50 (a) và Q-54 (a) khi tùy chọn được bật. Rủi ro: trong nhóm này có thể có cả người chưa từng trò chuyện trên Zalo, hệ thống không tách ra được; tốc độ gửi an toàn chưa đo (Q-01).
