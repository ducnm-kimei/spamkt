# INB — Hộp chat Zalo

Brief: §6 (luồng nhận, đảm bảo không mất tin, luồng gửi, tính năng hộp chat), §12 (Chat), §13 · Phase: 1 · Sprint: S2 (phần nhận/gửi/xem), S3 (chỉ định, ghi chú, quick reply, SLA) · Trạng thái: chờ duyệt · Cập nhật: 2026-11-02

Quy ước chung: quyền và phạm vi theo `permissions.md` (§2, §5, §7.1). `chat.view` / `chat.send` có phạm vi `all` / `branch` / `assigned`; phạm vi `branch` theo `branch_id` của tài khoản Zalo nhận tin; `assigned` theo người phụ trách khách (`permissions.md` §7.1 mục 1). Hàng chờ "chưa phân công" xem bằng quyền `chat.queue` (P-03 (a)). Mọi danh sách, sự kiện realtime đều lọc theo quyền + phạm vi ở server (bất biến 2); ngoài phạm vi hoặc tenant khác → 404. Zalo ID luôn đi kèm `channel_account_id`; không gộp khách theo Zalo ID giữa hai tài khoản (Q-07, bất biến 5). Test dùng `FakeChannel`. Lưu UTC, hiển thị `Asia/Ho_Chi_Minh`.

Phạm vi S2 của hồ sơ khách là **tối thiểu**: một khách được tạo cho mỗi Zalo ID mới trong một tài khoản kênh (tên Zalo, cơ sở chính = cơ sở của tài khoản). Hồ sơ đầy đủ, gộp trùng theo SĐT, panel hồ sơ là S3 (module CUS).

## Nhận tin

## US-INB-01: Không mất tin khách gửi tới

**Là** Sale hoặc Quản lý, **tôi muốn** mọi tin khách nhắn vào Zalo của cơ sở đều có trong hộp chat, **để** không bỏ sót khách.

**Tiêu chí nghiệm thu**
- [ ] Sự kiện Zalo thô được ghi vào hàng đợi bền (Redis Stream) **trước** khi xử lý; worker chỉ xác nhận (`XACK`) **sau** khi transaction lưu tin đã commit (test: giết worker giữa transaction → sự kiện được xử lý lại, tin có đúng một lần).
- [ ] Xử lý idempotent theo `(channel_account_id, zalo_msg_id)`: cùng một sự kiện tới 2, 3 lần (lấy bù, chạy lại) → một dòng tin (test).
- [ ] Sự kiện lỗi xử lý không bị bỏ: sau N lần (cấu hình, mặc định 5) chuyển sang luồng lỗi (dead letter) kèm mã lỗi, có cảnh báo trong log/metric và công cụ chạy lại; raw vẫn giữ.
- [ ] Sự kiện mang `tenant_id` + `channel_account_id`; worker xử lý trong `withTenant(tenant_id)` và kiểm tài khoản kênh thuộc tenant đó, không thấy → luồng lỗi, không ghi gì (bất biến 1).
- [ ] Tin được sắp theo thời điểm gửi của Zalo (`ts`, thiếu thì thời điểm nhận), không theo thứ tự tới.
- [ ] Tenant bị tạm ngưng: tin vẫn được lưu (Q-19 (a)).
- [ ] Log không chứa nội dung tin, SĐT, tên khách.

**Ghi chú:** luồng `architecture.md` §2.1. Lưu raw ở `channel_events_raw` (thời gian giữ: Q-23).
**Ưu tiên:** Must · **Ước lượng:** L

## US-INB-02: Bù tin sau mất kết nối và tin gửi từ điện thoại của spa

**Là** Sale, **tôi muốn** thấy cả tin khách gửi lúc hệ thống mất kết nối và tin đồng nghiệp trả lời bằng điện thoại Zalo của cơ sở, **để** nắm đủ cuộc trò chuyện.

**Tiêu chí nghiệm thu**
- [ ] Given tài khoản mất kết nối 5 phút, khách gửi 3 tin trong lúc đó When nối lại và lấy bù Then cả 3 tin có trong hội thoại đúng thứ tự, không trùng (test với `FakeChannel` phát lại lịch sử chồng lấn).
- [ ] Tin spa gõ trên app Zalo điện thoại (ngoài hệ thống) hiện trong hội thoại với nhãn "Gửi từ thiết bị khác" (`origin = other_device`).
- [ ] Tin nhân viên gửi từ hệ thống **không** bị hiện thành "thiết bị khác", kể cả khi echo của Zalo tới **trước** kết quả gửi (ghép theo `external_message_id` theo cả hai thứ tự; không bao giờ hạ `staff` xuống `other_device`, test cả hai thứ tự).
- [ ] Màn hình hội thoại đầu tiên của tài khoản nói rõ "Lịch sử chỉ có từ lúc kết nối Zalo".

**Ưu tiên:** Must · **Ước lượng:** M

## US-INB-03: Các loại tin, media và thu hồi

**Là** Sale, **tôi muốn** xem được văn bản, ảnh, video, tệp, sticker, ghi âm khách gửi, **để** tư vấn mà không phải mở điện thoại.

**Tiêu chí nghiệm thu**
- [ ] Chuẩn hóa đủ các `msgType` trong báo cáo spike (`webchat`, `chat.sticker`, `chat.photo`, `chat.video.msg`, `share.file`, `chat.voice`); loại khác vẫn lưu với `msgType` gốc và hiện "Tin nhắn loại chưa hỗ trợ, xem trên điện thoại".
- [ ] Ảnh/video/tệp/voice được job riêng tải về object storage (`tenants/<tenant_id>/media/…`) ngay khi nhận; tin hiện trước, media hiện khi tải xong (ô chờ). Ảnh có thumbnail.
- [ ] Trình duyệt chỉ nhận URL ký sẵn có hạn (≤ 5 phút) của object storage, **không bao giờ** link CDN Zalo (test).
- [ ] Tải lỗi (link hết hạn, quá 50 MB) → tin hiện "Không tải được tệp", có mã lỗi; không chặn tin khác; thử lại có giới hạn.
- [ ] Khách thu hồi tin → tin hiện "Tin nhắn đã bị thu hồi"; nội dung gốc giữ trong DB nhưng **không trả về** ở S2 (ai xem được nội dung gốc: Q-10, S3). Lệnh thu hồi tới trước tin gốc được giữ và áp khi tin gốc tới (test).
- [ ] Reaction, "đã xem" và sự kiện phụ khác: lưu raw, chưa hiển thị ở S2.

**Ưu tiên:** Must · **Ước lượng:** M

## Hộp chat

## US-INB-04: Danh sách hội thoại theo quyền

**Là** nhân viên có `chat.view` (Chủ sở hữu, Quản lý, Bác sỹ, Sale, KTV), **tôi muốn** thấy một hộp thư hợp nhất các tài khoản Zalo trong phạm vi của mình, **để** trả lời khách từ một chỗ.

**Tiêu chí nghiệm thu**
- [ ] Danh sách sắp theo tin cuối (mới nhất trên), phân trang cursor 30 dòng/lần; mỗi dòng: tên khách (tên Zalo), cơ sở, đoạn đầu tin cuối (cắt ≤ 100 ký tự), giờ, số tin chưa đọc **của tôi**, trạng thái hội thoại.
- [ ] Phạm vi: `all` thấy mọi hội thoại; `branch` chỉ hội thoại của tài khoản Zalo thuộc cơ sở được gán; `assigned` chỉ hội thoại của khách mình phụ trách. Tổng số và bộ đếm chỉ tính bản ghi trong phạm vi (test 4 ca, `permissions.md` §8).
- [ ] Lọc theo cơ sở, tài khoản Zalo, trạng thái (mới, đang xử lý, chờ khách, xong); bộ chọn cơ sở trên giao diện chỉ là bộ lọc, không đổi quyền.
- [ ] Hội thoại của khách chưa có người phụ trách nằm ở tab "Chưa phân công" của cơ sở (Q-20, `permissions.md` §7.1 mục 2): người có `chat.queue` ở cơ sở đó thấy tab này **chỉ gồm** hội thoại chưa có người phụ trách; người có `chat.view` ở `branch`/`all` cũng thấy. Tự gán khi sale trả lời đầu tiên và đổi người phụ trách là S3 (không có nút "Nhận").
- [ ] Id hội thoại ngoài phạm vi hoặc của tenant khác → 404 với cùng thân lỗi.
- [ ] API danh sách p95 < 300 ms với 10.000 hội thoại / 1 triệu tin dữ liệu thử (test `EXPLAIN` dùng index, không quét toàn bảng).
- [ ] Tên khách là SĐT hoặc có SĐT: hiện dạng che `09xx xxx 123` khi thiếu `customer.phone.full`.

**Ghi chú:** quyền `chat.view` + `chat.queue` (thêm vào danh mục ở S2, P-03 (a)). Chỉ định/chuyển hội thoại, tự gán khi sale trả lời đầu tiên (không có nút "Nhận"), @mention, SLA: S3.
**Ưu tiên:** Must · **Ước lượng:** L

## US-INB-05: Xem hội thoại

**Là** nhân viên có `chat.view`, **tôi muốn** mở một hội thoại và cuộn xem tin cũ, **để** hiểu khách đã nói gì.

**Tiêu chí nghiệm thu**
- [ ] Mở hội thoại tải 30–50 tin mới nhất; cuộn lên tải tiếp bằng cursor; giao diện dùng virtual list (không render toàn bộ).
- [ ] Mỗi tin: nội dung/media, giờ, chiều (khách / spa), nhãn nguồn (nhân viên gửi kèm tên người gửi; "Gửi từ thiết bị khác"; campaign), trạng thái tin gửi đi (đang gửi, đã gửi, lỗi, không rõ kết quả).
- [ ] Mở hội thoại đánh dấu đã đọc **cho riêng tôi** tới tin cuối đang thấy; bộ đếm chưa đọc trong danh sách cập nhật.
- [ ] Panel hồ sơ khách: S2 chỉ hiện tên Zalo, cơ sở chính, tài khoản Zalo nhận tin; hồ sơ đầy đủ, lịch hẹn, ghi chú là S3–S4.

**Ưu tiên:** Must · **Ước lượng:** M

## US-INB-06: Gửi tin văn bản qua hàng đợi theo tài khoản

**Là** nhân viên có `chat.send`, **tôi muốn** trả lời khách bằng tin văn bản ngay trong hộp chat, **để** không phải dùng điện thoại của cơ sở.

**Tiêu chí nghiệm thu**
- [ ] Bấm gửi → tin hiện ngay trạng thái "Đang gửi" (optimistic UI) → chuyển "Đã gửi" hoặc "Lỗi" theo kết quả thật, cập nhật realtime.
- [ ] Server kiểm `chat.send` + phạm vi trên hội thoại; ghi tin trạng thái `queued` và job gửi vào hàng đợi **theo tài khoản Zalo** trong cùng transaction (outbox); không có đường nào gọi gateway trực tiếp (bất biến 6, test).
- [ ] Hàng đợi tuần tự (một tin một lúc mỗi tài khoản), rate limit tin/giờ và tin/ngày theo cấu hình (mặc định 20/giờ, 150/ngày, cách ≥ 5 giây + độ trễ ngẫu nhiên), ưu tiên chat tay > nhắc lịch > campaign (test thứ tự).
- [ ] Gửi lại cùng một yêu cầu (mất mạng, bấm hai lần) với cùng khóa idempotency → một tin (test).
- [ ] Kết quả `rate_limited` / `temporary` / `not_connected`: tin giữ "Đang chờ gửi" và tự thử lại có giới hạn; `blocked` / `invalid_recipient`: "Lỗi", không tự thử lại; `unknown` (có thể đã tới khách): "Không rõ kết quả", không tự gửi lại, nút "Gửi lại" tạo tin mới sau khi xác nhận.
- [ ] Tài khoản Zalo không `connected` hoặc đã gỡ: vẫn nhận vào hàng đợi khi `disconnected` (gửi khi nối lại, có hạn chờ cấu hình) nhưng từ chối ngay khi `removed` (`CHANNEL_ACCOUNT_REMOVED`).
- [ ] Văn bản 1–4000 ký tự, giữ nguyên xuống dòng; ngoài giới hạn → 400.
- [ ] Thiếu `chat.send` → 403; hội thoại ngoài phạm vi → 404.

**Ghi chú:** gửi ảnh/tệp, trả lời trích dẫn và quick reply: sau S2. Tin gửi từ hệ thống lưu `sent_by_user_id`. Không ghi nội dung tin vào log hay audit.
**Ưu tiên:** Must · **Ước lượng:** L

## US-INB-07: Tin mới hiện realtime chỉ cho người có quyền

**Là** Sale đang mở hộp chat, **tôi muốn** tin khách mới hiện ngay không cần tải lại, **để** trả lời trong vài giây.

**Tiêu chí nghiệm thu**
- [ ] Tin khách gửi hiện trên dashboard < 2 giây p95 tính từ lúc gateway nhận (đo trên stack dev với `FakeChannel`, có báo cáo số đo).
- [ ] Sự kiện realtime (tin mới, trạng thái tin gửi, đổi trạng thái hội thoại, trạng thái kênh) chỉ gửi tới user **có quyền xem hội thoại đó** tại thời điểm phát, tính bằng cùng hàm phạm vi với API; không broadcast theo tenant (test: user ngoài phạm vi, user tenant khác không nhận).
- [ ] Kết nối WebSocket xác thực bằng access token, kiểm tenant theo host; phiên bị thu hồi hoặc user bị khóa → ngắt kết nối ngay (sự kiện `user.sessions_revoked`); đổi quyền → sự kiện sau đó theo quyền mới.
- [ ] Mất kết nối WebSocket → client tự nối lại và tải bù danh sách/hội thoại đang mở theo cursor (không mất tin trên màn hình).
- [ ] Chạy nhiều instance API: sự kiện tới đúng user dù kết nối ở instance nào (Redis adapter).

**Ghi chú:** Web Push cho user không mở app là S3 (PUSH), dùng cùng hàm tính người nhận.
**Ưu tiên:** Must · **Ước lượng:** L

## US-INB-08: Trạng thái hội thoại

**Là** nhân viên có `chat.send`, **tôi muốn** hội thoại có trạng thái mới / đang xử lý / chờ khách / xong, **để** biết hội thoại nào cần trả lời.

**Tiêu chí nghiệm thu**
- [ ] Tin khách mới tới hội thoại `xong` hoặc chưa có → `mới`; nhân viên trả lời từ hệ thống hoặc app Zalo điện thoại (`staff` / `other_device`) → `chờ khách`; khách trả lời lại → `đang xử lý`.
- [ ] Nhân viên đánh dấu "Xong" (cần `chat.send` trong phạm vi); thay đổi phát realtime cho người có quyền.
- [ ] Trạng thái tính theo `ts` của Zalo, không theo thứ tự tới (tin tới muộn do lấy bù không làm sai trạng thái, test).

**Ghi chú:** trạng thái tự động chỉ đổi khi `sent_at > status_at`: tin khách đổi theo quy tắc trên; tin nhân viên (`staff`) và tin trả lời từ điện thoại (`other_device`) đều chuyển sang `chờ khách` (`waiting`). Tin `campaign` không đổi trạng thái. SLA "chưa trả lời quá X phút" là S3 (Q-06).
**Ưu tiên:** Should · **Ước lượng:** S

## Ngoài phạm vi S2 (story viết ở S3)

- Chỉ định / chuyển hội thoại, tự gán khi sale trả lời đầu tiên (không có nút "Nhận") (Q-20, `permissions.md` §7.1), báo sale "đang trực" (Q-26).
- Ghi chú nội bộ, @mention, quick reply có biến, SLA và báo cáo thời gian phản hồi.
- Web Push theo quyền, gộp thông báo, chế độ riêng tư màn hình khóa (Q-13).
- Hồ sơ khách đầy đủ, gộp trùng, timeline; xem nội dung gốc tin bị thu hồi (Q-10); xóa hội thoại (`conversation.delete`).
- Gửi ảnh/tệp, trả lời trích dẫn.

## Câu hỏi mở

- Q-06, Q-07, Q-10, Q-19 (đã có); Q-22 (tin trong nhóm Zalo), Q-23 (thời gian giữ sự kiện thô), Q-26 ("đang trực" trước khi có ca làm) trong `open-questions.md`.
