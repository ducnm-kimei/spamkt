# CMP — Campaign chăm sóc

Brief: §10 (loại campaign, các bước tạo, quy tắc bảo vệ, báo cáo), §3 (rủi ro khóa tài khoản), §6 (luồng gửi, ưu tiên chat tay), §7 (segment, khách trong CRM), §5 (`campaign.create`, `campaign.approve`), §13, §14 (hạn mức khách chưa kết bạn đo ở PoC) · Phase: 1 · Sprint: S6 (US-CMP-01…16: segment, broadcast, quy tắc bảo vệ, tự tạm dừng). S7 cấp tiếp từ US-CMP-17 (theo sự kiện, drip, tái kích hoạt, báo cáo campaign, link đặt lịch có mã campaign); import/export Excel thuộc CUS.

Quy ước chung:
- Quyền theo `permissions.md` §2: `campaign.create` (tạo/sửa nháp, gửi duyệt, tạm dừng, segment) và `campaign.approve` (duyệt/từ chối, tiếp tục sau khi tự tạm dừng); Chủ sở hữu `all`, Quản lý `branch`, role khác tắt. Không thêm quyền xem riêng: xem campaign cần một trong hai quyền phủ cơ sở của campaign. Điều kiện SQL phạm vi: `permissions.md` §7.6 (viết ở S6-01). Thiếu quyền → 403; campaign/segment ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi.
- Một campaign thuộc **một cơ sở và một tài khoản Zalo** của cơ sở đó (brief §10 "chọn cơ sở và tài khoản Zalo gửi"). Người nhận chỉ là khách **có trong CRM** của tenant và có hội thoại 1–1 trên đúng tài khoản gửi (Q-50); không có tính năng nhập danh sách số lạ, không gộp khách theo Zalo ID giữa hai tài khoản (bất biến 5, Q-07).
- **Mọi tin campaign đi qua hàng đợi `send-<channel_account_id>`** với ưu tiên `campaign` (thấp nhất: dưới chat tay và tin tự động giao dịch/nhắc lịch), chung rate limiter của tài khoản (phần "bulk" ≤ 70 % trần, `send-rate.ts`) và độ trễ ngẫu nhiên (bất biến 6). Không có đường gửi nào bỏ qua hàng đợi.
- Quy tắc bảo vệ kiểm **ở server**, hai lần: khi đưa người nhận vào hàng đợi và ngay trước khi gọi kênh. Người nhận bị loại được ghi lý do mã vào `campaign_recipients`. Các quy tắc bắt buộc, không tắt được; tenant chỉ được **siết** (Q-55).
- Giờ lưu UTC, nhập và hiển thị `Asia/Ho_Chi_Minh` (bất biến 10). Sửa campaign/segment dùng khóa lạc quan `version` (409 `VERSION_CONFLICT`).
- Audit cùng transaction (`campaign.created`, `campaign.approved`, `campaign.stopped`, `campaign.config_changed` đã có trong `audit-entry.ts`; S6-01 thêm mã còn thiếu). Log, audit, outbox, payload job/realtime/push chỉ chứa id + mã: không tên khách, SĐT, nội dung tin, bộ lọc chứa giá trị tự do.
- Giai đoạn này mọi gói `max_branches = 1` (Q-27 hoãn), nhưng mọi bảng có `branch_id` và mọi truy vấn lọc theo cơ sở như khi có nhiều cơ sở.

## US-CMP-01: Segment động theo bộ lọc

**Là** Quản lý, **tôi muốn** tạo phân khúc khách theo bộ lọc và lưu lại, **để** chọn đúng nhóm khách cho campaign mà không phải liệt kê tay (brief §7 "Phân khúc động theo bộ lọc").

**Tiêu chí nghiệm thu**
- [ ] Cần `campaign.create` phủ cơ sở của segment; segment toàn spa (`branch_id` null) cần `all`.
- [ ] Bộ lọc S6 (kết hợp AND, mỗi trường nhiều giá trị là OR): nhãn (có/không có), hạng (`new`/`loyal`/`vip`), giai đoạn, giới tính, tháng sinh, nguồn khách, ngày tạo hồ sơ (khoảng), người phụ trách (có/chưa có Sale, Sale cụ thể), có lịch hẹn `completed` trong khoảng ngày / chưa từng có lịch. Không lọc theo dữ liệu da/sức khỏe, SĐT hay nội dung tin; trường tuỳ biến để sau (quyết định 28 của `erd.md`).
- [ ] Segment là **động**: lưu bộ lọc (JSON theo schema zod có phiên bản), không lưu danh sách khách; kết quả tính lại mỗi lần xem trước và lúc campaign bắt đầu gửi.
- [ ] Xem trước trả **số khách** sau bộ lọc và số còn lại sau loại trừ an toàn (US-CMP-05…09) cho một tài khoản gửi; danh sách mẫu tối đa 20 khách chỉ khi người xem có `customer.view` phủ khách, tên theo quy tắc hồ sơ, SĐT luôn che. p95 < 300 ms với 20.000 khách.
- [ ] Khách đã gộp (`merged_into_id` khác null) không bao giờ có trong kết quả; khách gộp được tính theo hồ sơ giữ lại.
- [ ] Sửa segment đang được campaign `scheduled`/`running` dùng → 409 `SEGMENT_IN_USE` (campaign giữ bản chụp bộ lọc lúc duyệt). Lưu trữ thay vì xóa khi đã từng được dùng.
- [ ] Audit `segment.changed` (id, hành động, mã trường bộ lọc đổi; không giá trị).

**Ghi chú:** `campaign.create` ≥ `branch`. **Ưu tiên:** Must · **Ước lượng:** L

## US-CMP-02: Danh sách và chi tiết campaign

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** xem danh sách campaign theo trạng thái và loại cùng số liệu gửi, **để** biết campaign nào đang chạy, chờ duyệt hay bị tạm dừng.

**Tiêu chí nghiệm thu**
- [ ] Danh sách lọc theo phạm vi (`campaign.create` hoặc `campaign.approve` phủ cơ sở), theo trạng thái (Nháp, Chờ duyệt, Đã lên lịch, Đang gửi, Tạm dừng, Tự tạm dừng, Hoàn thành, Đã hủy, Bị từ chối) và loại (S6 chỉ có Broadcast; tab Theo sự kiện / Drip / Tái kích hoạt hiện "Sắp có", S7); cursor, 30 dòng/trang.
- [ ] Mỗi campaign hiện: tên, cơ sở, tài khoản Zalo (tên hiển thị kênh), giờ bắt đầu, số người nhận dự kiến, Đã gửi, Lỗi, Bỏ qua, Đang chờ; lý do tự tạm dừng nếu có. "Đã xem", "Phản hồi", "Đặt lịch" của demo **không** có ở S6 (báo cáo S7; "Đã xem" chờ Q-33).
- [ ] Chi tiết: nội dung mẫu (không render cho khách thật), bộ lọc đã chụp, quy tắc bảo vệ áp dụng (chỉ đọc), lịch sử trạng thái (ai, lúc nào, mã lý do), số người nhận theo trạng thái và theo lý do bỏ qua.
- [ ] Số liệu cập nhật realtime cho người xem có quyền (US-CMP-16).

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-03: Tạo campaign gửi một lần (broadcast)

**Là** Quản lý, **tôi muốn** tạo campaign gửi một lần cho một segment vào giờ đặt trước, **để** gửi ưu đãi/lời chăm sóc tới nhóm khách mà không nhắn tay từng người.

**Tiêu chí nghiệm thu**
- [ ] Các bước: chọn cơ sở và tài khoản Zalo của cơ sở (chỉ tài khoản `active`) → chọn segment (hoặc tạo nhanh) → soạn nội dung → xem trước → đặt giờ bắt đầu → kiểm quy tắc bảo vệ (chỉ đọc) → lưu nháp hoặc gửi duyệt / lên lịch (US-CMP-04).
- [ ] Nội dung S6: chữ 1–1.000 ký tự sau khi điền biến (≤ 4.000 của `messaging.ts`), biến `{ten_khach}`, `{co_so}`, `{link_dat_lich}` (Q-56); biến lạ → 422 `TEMPLATE_INVALID`. Không có ảnh ở S6 (Q-56).
- [ ] `{ten_khach}` lấy họ tên, rồi tên Zalo; thiếu tên hoặc tên trông như SĐT thì dùng "Quý khách" (không bao giờ đưa SĐT vào tin). `{link_dat_lich}` tạo link đặt lịch có token của S4 cho đúng khách + cơ sở lúc đưa vào hàng đợi (hạn 7 ngày), ghi `campaign_id` trên link để S7 tính lịch phát sinh.
- [ ] Xem trước với một khách mẫu trong phạm vi `customer.view` của người soạn, hoặc tên giả "Ngọc Anh" khi không có quyền.
- [ ] Giờ bắt đầu phải ở tương lai và trong khung giờ gửi (US-CMP-05); campaign chỉ sửa được ở Nháp, Bị từ chối hoặc Tạm dừng (mọi sửa nội dung, đối tượng hay quy tắc khi Tạm dừng đưa về Chờ duyệt, bất kể tenant bật hay tắt duyệt, trừ khi người sửa có `campaign.approve` phủ cơ sở; người không có quyền đó không tiếp tục được campaign đã sửa).
- [ ] Hạn mức theo gói: tối đa 5 campaign đang `scheduled`/`running` mỗi cơ sở, 5.000 người nhận mỗi campaign (cook đề xuất, cấu hình nền tảng, chỉ siết).
- [ ] Audit `campaign.created` / `campaign.config_changed` với mã trường; nội dung chỉ ghi "đã thay đổi".

**Ghi chú:** loại `event`/`drip`/`reactivation` có trong mã (`audit-entry.ts`) nhưng S6 từ chối tạo (422 `CAMPAIGN_KIND_UNAVAILABLE`), S7 mở. **Ưu tiên:** Must · **Ước lượng:** L

## US-CMP-04: Duyệt campaign

**Là** Chủ sở hữu, **tôi muốn** campaign do Quản lý tạo phải được tôi duyệt trước khi gửi (tuỳ chọn), **để** không có tin hàng loạt nào ra ngoài khi tôi chưa đồng ý (brief §10).

**Tiêu chí nghiệm thu**
- [ ] Cài đặt tenant "Campaign cần duyệt" (mặc định **bật**, Q-52). Khi bật: campaign của người không có `campaign.approve` `all` vào "Chờ duyệt"; người duyệt có `campaign.approve` `all` và **khác người tạo**. Người có `campaign.approve` `all` tạo thì lên lịch thẳng (ghi lịch sử tự duyệt).
- [ ] Khi tắt: người có `campaign.approve` phủ cơ sở lên lịch campaign của chính mình; người chỉ có `campaign.create` vẫn phải gửi duyệt.
- [ ] Duyệt chụp lại bộ lọc segment, nội dung và quy tắc bảo vệ vào campaign; sửa sau duyệt đưa campaign về Chờ duyệt.
- [ ] Từ chối bắt buộc lý do (ghi cột riêng, không vào log/audit); người tạo nhận thông báo (US-CMP-16).
- [ ] Hai người duyệt song song: một thắng, người kia 409 `VERSION_CONFLICT`.
- [ ] Audit `campaign.approved` / `campaign.rejected`.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-05: Khung giờ gửi

**Là** Chủ sở hữu, **tôi muốn** tin campaign chỉ ra trong khung giờ cho phép, **để** không làm phiền khách lúc sáng sớm/đêm khuya.

**Tiêu chí nghiệm thu**
- [ ] Mặc định 08:00–20:00 `Asia/Ho_Chi_Minh` (brief §10); tenant chỉ thu hẹp trong khung đó (Q-55).
- [ ] Không đưa người nhận vào hàng đợi ngoài khung; tin đã vào hàng đợi mà tới lượt gửi sau giờ kết thúc thì **không gửi**, quay về chờ và gửi tiếp từ đầu khung hôm sau (không bỏ người nhận chỉ vì hết giờ).
- [ ] Đặt giờ bắt đầu ngoài khung → 422 `OUTSIDE_SEND_WINDOW`.
- [ ] Test bảng: biên 07:59/08:00/19:59/20:00, qua nửa đêm UTC.

**Ưu tiên:** Must · **Ước lượng:** S

## US-CMP-06: Tần suất tối đa mỗi khách

**Là** Chủ sở hữu, **tôi muốn** mỗi khách nhận không quá N tin campaign mỗi tuần, **để** khách không thấy bị spam.

**Tiêu chí nghiệm thu**
- [ ] Mặc định ≤ 2 tin campaign / khách / 7 ngày trượt, đếm trên **mọi campaign của tenant** (mọi cơ sở, mọi tài khoản), gồm tin `queued` và `sent`; tenant chỉ hạ xuống 1 (Q-55).
- [ ] Vượt → người nhận `skipped` lý do `frequency_cap`; không dời sang tuần sau ở S6.
- [ ] Hai campaign đưa cùng một khách vào hàng đợi cùng lúc không vượt trần (kiểm dưới khóa dòng khách hoặc khóa tư vấn theo khách; test đua).
- [ ] Nhắc lịch và tin tự động giao dịch **không** tính vào trần này.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-07: Danh sách không nhận (opt-out)

**Là** khách của spa, **tôi muốn** trả lời "dừng" để không nhận tin campaign nữa; **là** Sale/Quản lý, **tôi muốn** ghi nhận khách từ chối khi khách nói qua kênh khác, **để** tôn trọng yêu cầu của khách.

**Tiêu chí nghiệm thu**
- [ ] Tin khách gửi tới bất kỳ tài khoản nào của tenant mà **toàn bộ** nội dung (bỏ dấu, chữ thường, bỏ dấu câu) khớp danh sách từ khóa cố định của nền tảng (Q-51: `dung`, `stop`, `dung gui`, `khong nhan tin`, `tu choi nhan tin`) → khách vào `opt_outs` trong ≤ 1 phút, nguồn `customer_keyword`. Không khớp một phần câu.
- [ ] Phát hiện chạy sau khi tin đã lưu (tiêu thụ sự kiện `message.received`), lỗi phát hiện không làm hỏng hay chậm luồng tin vào (bất biến 4).
- [ ] Hội thoại hiện dòng hệ thống nội bộ "Khách đã yêu cầu dừng nhận tin campaign" (khách không thấy); S6 **không** tự gửi tin xác nhận (Q-51).
- [ ] Người có `customer.edit` phủ khách ghi "Khách từ chối nhận tin" hoặc "Khách đồng ý nhận lại" trên hồ sơ (mã nguồn `staff`, lý do mã); audit `customer.opt_out_changed`.
- [ ] Opt-out áp cho **toàn tenant** và mọi campaign; chặn cả nhắc lịch theo Q-47 (2a) (hook `reminderOptedOut` của S5-08). Khách gộp: opt-out của bất kỳ hồ sơ trong chuỗi gộp đều có hiệu lực cho hồ sơ giữ lại.
- [ ] Lịch sử opt-out append-only; hồ sơ khách, panel hộp chat và danh sách người nhận hiện nhãn "Không nhận campaign".

**Ghi chú:** đồng ý marketing không dùng `consents` (bảng đó chỉ `clinical_data`). **Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-08: Bỏ qua khách đang được chăm sóc tay

**Là** Quản lý, **tôi muốn** campaign bỏ qua khách đang có hội thoại mở hoặc vừa được nhắn tay trong 24 giờ, **để** tin tự động không chen vào cuộc trò chuyện đang diễn ra.

**Tiêu chí nghiệm thu**
- [ ] Bỏ qua (lý do `open_conversation`) khi khách có hội thoại 1–1 trên tài khoản bất kỳ của tenant ở trạng thái Mới hoặc Đang xử lý (Q-54).
- [ ] Bỏ qua (lý do `recent_contact`) khi trong 24 giờ trước có tin `staff`, `other_device` hoặc tin của khách trên bất kỳ hội thoại 1–1 nào của khách (Q-54).
- [ ] Kiểm lại ngay trước khi gửi: khách vừa nhắn tới sau lúc vào hàng đợi thì tin campaign không gửi (`skipped`, không phải `failed`).
- [ ] Test bảng đủ trạng thái hội thoại và mốc 24h ± 1 phút.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-09: Chỉ khách trong CRM, hạn mức thấp hơn cho khách chưa kết bạn

**Là** Chủ sở hữu, **tôi muốn** campaign chỉ gửi cho khách đã có trong CRM và có hội thoại với Zalo của cơ sở, với hạn mức thấp hơn cho người chưa kết bạn, **để** giảm nguy cơ tài khoản Zalo bị khóa (brief §3, §10).

**Tiêu chí nghiệm thu**
- [ ] Người nhận là khách của tenant (không gộp) có hội thoại 1–1 trên đúng tài khoản gửi; khách chỉ có SĐT, không có hội thoại trên tài khoản đó → `skipped` lý do `no_thread` (Q-50). Không gọi `findUser`, không gửi lời mời kết bạn ở S6.
- [ ] Hạn mức riêng cho khách chưa kết bạn hoặc chưa rõ (Q-49: S6 coi mọi khách là "chưa rõ"): mặc định thận trọng 3 tin/giờ, 25 tin/ngày mỗi tài khoản, nằm **trong** phần bulk của rate limiter; con số thật chờ Q-01 (đo ở PoC), chỉ siết được.
- [ ] Không có API hay giao diện nào nhận danh sách SĐT/Zalo ID để gửi (test hợp đồng: mọi route campaign chỉ nhận id segment/khách của tenant).
- [ ] Khách nhận báo "không muốn nhận tin nhắn từ người lạ" (Q-09) → `failed` lý do `blocked`, không thử lại, tính vào tỉ lệ lỗi.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-10: Gửi qua hàng đợi theo tài khoản, chat tay ưu tiên

**Là** Sale, **tôi muốn** tin tôi nhắn tay không bao giờ phải chờ sau tin campaign, **để** khách đang hỏi được trả lời ngay.

**Tiêu chí nghiệm thu**
- [ ] Mỗi người nhận hợp lệ tạo một dòng `messages` `origin = 'campaign'` `queued` + job `message.send` ưu tiên `campaign` trên `send-<channel_account_id>`; không có đường gọi gateway trực tiếp.
- [ ] Nạp dần: mỗi tài khoản có tối đa 20 tin campaign đang chờ trong hàng đợi; phần còn lại ở `campaign_recipients` `pending` (một campaign 5.000 người không chiếm hàng đợi).
- [ ] Đo trên FakeChannel: khi có 200 tin campaign đang chờ, tin chat tay mới được gửi trước mọi tin campaign còn chờ (chỉ sau tin đang gửi dở).
- [ ] Idempotent: job điều phối chạy hai lần, worker khởi động lại, hai worker song song → mỗi người nhận tối đa một tin (unique `(campaign_id, customer_id)`, `external_message_id` cố định theo người nhận).
- [ ] Tin campaign hiện trong hộp chat với nhãn "Campaign", không đổi trạng thái hội thoại, không tự gán người phụ trách, không đặt mốc SLA (quy tắc đã có của `messages.origin`).

**Ưu tiên:** Must · **Ước lượng:** L

## US-CMP-11: Tự tạm dừng khi lỗi vượt ngưỡng hoặc kênh không gửi được

**Là** Chủ sở hữu, **tôi muốn** campaign tự dừng khi tỉ lệ lỗi cao hoặc Zalo mất kết nối, **để** không tiếp tục bắn tin khi tài khoản có dấu hiệu bị hạn chế.

**Tiêu chí nghiệm thu**
- [ ] Tự tạm dừng (`auto_paused`, lý do `error_rate`) khi trong 20 tin đã có kết quả gần nhất của campaign (tối thiểu 10) tỉ lệ `failed` > 10 % (Q-53); tenant chỉ hạ được ngưỡng (tối thiểu 5 %).
- [ ] Tài khoản gửi không ở trạng thái kết nối được (`disconnected`, `taken_over`, …, hoặc gỡ) → mọi campaign `running` của tài khoản tự tạm dừng lý do `channel_down`; tenant bị tạm ngưng → mọi campaign của tenant tự tạm dừng lý do `tenant_suspended` (Q-19 (a)). Không tự chạy lại khi kênh/tenant trở lại.
- [ ] Khi tự tạm dừng: không đưa thêm người nhận vào hàng đợi; tin campaign đang chờ trong hàng đợi không gửi (kiểm trước khi gọi kênh) và người nhận trở về `pending`.
- [ ] Người có `campaign.approve` phủ cơ sở bấm "Tiếp tục" sau khi xem lý do; người nhận còn `pending` được đánh giá lại toàn bộ quy tắc.
- [ ] Audit `campaign.stopped` (actor `system`, `reason`); thông báo/push (US-CMP-16); thẻ "Lưu ý hôm nay" trên Tổng quan.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-12: Tạm dừng, tiếp tục, hủy thủ công

**Là** Quản lý, **tôi muốn** tạm dừng, tiếp tục hoặc hủy campaign của cơ sở mình, **để** xử lý khi phát hiện nội dung sai hay tình huống bất thường.

**Tiêu chí nghiệm thu**
- [ ] Tạm dừng: `campaign.create` hoặc `campaign.approve` phủ cơ sở; có hiệu lực ≤ 5 giây (tin đã vào hàng đợi không gửi nữa, trừ tin đang gọi kênh).
- [ ] Tiếp tục sau tạm dừng thủ công: người đã tạm dừng hoặc người có `campaign.approve`; sau tự tạm dừng: chỉ `campaign.approve` (US-CMP-11). Campaign đã bị sửa sau duyệt chỉ tiếp tục được sau khi duyệt lại (người chỉ có `campaign.create` không tự tiếp tục được).
- [ ] Hủy: dừng vĩnh viễn, người nhận `pending` thành `skipped` lý do `campaign_cancelled`; không hoàn tác.
- [ ] Mọi chuyển trạng thái theo máy trạng thái của S6-05 (chuyển sai → 409 `INVALID_TRANSITION`), `version`, ghi lịch sử append-only + audit.

**Ưu tiên:** Must · **Ước lượng:** S

## US-CMP-13: Kết quả theo người nhận

**Là** Quản lý, **tôi muốn** xem từng người nhận đã gửi, lỗi hay bị bỏ qua và vì sao, **để** biết quy tắc bảo vệ đã loại ai.

**Tiêu chí nghiệm thu**
- [ ] Danh sách người nhận lọc theo trạng thái và lý do (cursor); tên khách chỉ khi có `customer.view` phủ khách (không thì "Khách #<4 ký tự id>"), SĐT luôn che, bấm mở hội thoại chỉ khi có `chat.view` phủ hội thoại.
- [ ] Trạng thái người nhận lấy từ `messages.send_status` (đã gửi/lỗi/không rõ) qua liên kết tin, không nhân bản số liệu ở hai nơi lệch nhau.
- [ ] Không xuất file ở S6 (xuất cần `customer.export`, làm cùng báo cáo S7).

**Ưu tiên:** Should · **Ước lượng:** M

## US-CMP-14: Khách trả lời tin campaign

**Là** Sale phụ trách, **tôi muốn** khách trả lời tin campaign vào hộp chat của tôi như tin thường, **để** tiếp tục chăm sóc (brief §10).

**Tiêu chí nghiệm thu**
- [ ] Tin trả lời đi luồng tin vào sẵn có: khách có người phụ trách → hội thoại của họ; chưa có → hàng chờ chưa phân công (`permissions.md` §7.1 mục 2, 5). Không có luồng định tuyến riêng cho campaign.
- [ ] Push/realtime tin trả lời theo quy tắc hộp chat sẵn có (chỉ người xem được hội thoại).
- [ ] Từ khóa opt-out trong tin trả lời xử lý theo US-CMP-07.

**Ưu tiên:** Must · **Ước lượng:** S

## US-CMP-15: Cài đặt campaign của spa

**Là** Chủ sở hữu, **tôi muốn** chỉnh quy tắc campaign của spa trong giới hạn an toàn, **để** phù hợp cách chăm sóc của spa mà không thể nới lỏng quá mức bảo vệ.

**Tiêu chí nghiệm thu**
- [ ] Cài đặt → Campaign (`tenant.settings`): khung giờ (trong 08:00–20:00), tần suất tối đa (1–2 tin/7 ngày), ngưỡng tự tạm dừng (5–10 %), "Campaign cần duyệt" (bật/tắt). Giá trị ngoài biên → 422 (Q-55).
- [ ] Đổi cài đặt áp cho người nhận chưa vào hàng đợi; campaign đã duyệt giữ bản chụp quy tắc **chặt hơn** giữa bản chụp và cài đặt mới.
- [ ] Hiển thị chỉ đọc hạn mức tài khoản (tin/giờ, tin/ngày, phần campaign, hạn mức khách chưa kết bạn) kèm ghi chú "con số chốt sau PoC" (Q-01).
- [ ] Audit `tenant.settings_changed` với mã khóa `campaign.*`.

**Ưu tiên:** Must · **Ước lượng:** S

## US-CMP-16: Thông báo và realtime cho campaign

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** được báo khi có campaign chờ duyệt, bị từ chối hoặc tự tạm dừng, **để** xử lý kịp.

**Tiêu chí nghiệm thu**
- [ ] Kind mới: `campaign_pending_approval` (người có quyền duyệt theo US-CMP-04), `campaign_decided` (người tạo), `campaign_auto_paused` (người có `campaign.create`/`campaign.approve` phủ cơ sở). Thông báo trong app + Web Push theo cài đặt từng người; bấm mở chi tiết campaign.
- [ ] Người nhận tính bằng hàm phạm vi campaign dùng chung với API, lúc gửi; mở thông báo kiểm lại quyền (mất quyền → 404).
- [ ] Payload chỉ id + mã; chế độ riêng tư không hiện tên campaign trên màn hình khóa.
- [ ] Realtime số liệu campaign (gộp tối đa 1 sự kiện / 2 giây / campaign) chỉ tới phòng của người xem có quyền.

**Ưu tiên:** Should · **Ước lượng:** M

## Câu hỏi mở

- Q-01 (hạn mức campaign tin/giờ, tin/ngày, khách chưa kết bạn): còn mở, đo ở PoC; S6 dùng mặc định thận trọng, chỉ siết.
- Q-09 (khách chấp nhận kết bạn, `friend_event` ADD): chờ PoC; S6 không dùng.
- Q-33 ("Đã xem"): S6 không hiện.
- Mới (S6, 24/11): Q-49 trạng thái kết bạn, Q-50 người nhận không có hội thoại trên tài khoản gửi, Q-51 opt-out (từ khóa, phạm vi, nhận lại, tin xác nhận), Q-52 luồng duyệt mặc định, Q-53 ngưỡng tự tạm dừng, Q-54 định nghĩa "hội thoại mở" và 24h, Q-55 tenant chỉnh quy tắc trong biên nào, Q-56 nội dung (ảnh, link đặt lịch), Q-57 bật campaign cho spa thật theo gói khi Q-01 chưa đo. Chi tiết và đề xuất ở `open-questions.md`.
