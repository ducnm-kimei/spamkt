# CMP — Campaign chăm sóc

Brief: §10 (loại campaign, các bước tạo, quy tắc bảo vệ, báo cáo), §3 (rủi ro khóa tài khoản), §6 (luồng gửi, ưu tiên chat tay), §7 (segment, khách trong CRM), §5 (`campaign.create`, `campaign.approve`), §13, §14 (hạn mức khách chưa kết bạn đo ở PoC) · Phase: 1 · Sprint: S6 (US-CMP-01…16: segment, broadcast, quy tắc bảo vệ, tự tạm dừng); S7 (US-CMP-17…28: theo sự kiện, drip, tái kích hoạt, lượt người nhận, lịch phát sinh qua link có mã campaign, báo cáo, xét lại ảnh/kết bạn sau PoC, cổng giai đoạn 4); S15 (US-CMP-29, US-CMP-30: chọn Zalo, khách toàn spa); import/export Excel thuộc CUS (US-CUS-12…14) · Trạng thái: nháp · Cập nhật: 2026-11-26

Quy ước chung:
- Quyền theo `permissions.md` §2: `campaign.create` (tạo/sửa nháp, gửi duyệt, tạm dừng, segment) và `campaign.approve` (duyệt/từ chối, tiếp tục sau khi tự tạm dừng); Chủ sở hữu `all`, Quản lý `branch`, role khác tắt. Không thêm quyền xem riêng: xem campaign cần một trong hai quyền phủ cơ sở của campaign. Điều kiện SQL phạm vi: `permissions.md` §7.6 (viết ở S6-01). Thiếu quyền → 403; campaign/segment ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi.
- Một campaign thuộc **một cơ sở và một tài khoản Zalo** của cơ sở đó (brief §10 "chọn cơ sở và tài khoản Zalo gửi"). Người nhận chỉ là khách **có trong CRM** của tenant và có hội thoại 1–1 trên đúng tài khoản gửi (Q-50); không có tính năng nhập danh sách số lạ, không gộp khách theo Zalo ID giữa hai tài khoản (bất biến 5, Q-07); một hồ sơ có thể có nhiều `zalo_uid` (mỗi tài khoản một, S15-14); vẫn cần hội thoại trên đúng tài khoản gửi.
- **Mọi tin campaign đi qua hàng đợi `send-<channel_account_id>`** với ưu tiên `campaign` (thấp nhất: dưới chat tay và tin tự động giao dịch/nhắc lịch), chung hàng đợi và giãn cách của tài khoản (≥ 2 giây + ngẫu nhiên < 1 giây, không trần tin/giờ, tin/ngày chung theo A16, S15-13; hạn mức khách chưa kết bạn ở US-CMP-09) (bất biến 6). Không có đường gửi nào bỏ qua hàng đợi.
- Quy tắc bảo vệ kiểm **ở server**, hai lần: khi đưa người nhận vào hàng đợi và ngay trước khi gọi kênh. Người nhận bị loại được ghi lý do mã vào `campaign_recipients`. Các quy tắc bắt buộc, không tắt được; tenant chỉ được **siết** (Q-55).
- Giờ lưu UTC, nhập và hiển thị `Asia/Ho_Chi_Minh` (bất biến 10). Sửa campaign/segment dùng khóa lạc quan `version` (409 `VERSION_CONFLICT`).
- Audit cùng transaction (`campaign.created`, `campaign.approved`, `campaign.stopped`, `campaign.config_changed` đã có trong `audit-entry.ts`; S6-01 thêm mã còn thiếu). Log, audit, outbox, payload job/realtime/push chỉ chứa id + mã: không tên khách, SĐT, nội dung tin, bộ lọc chứa giá trị tự do.
- Giai đoạn này mọi gói `max_branches = 1` (Q-27 hoãn), nhưng mọi bảng có `branch_id` và mọi truy vấn lọc theo cơ sở như khi có nhiều cơ sở.

## US-CMP-01: Segment động theo bộ lọc

**Là** Quản lý, **tôi muốn** tạo phân khúc khách theo bộ lọc và lưu lại, **để** chọn đúng nhóm khách cho campaign mà không phải liệt kê tay (brief §7 "Phân khúc động theo bộ lọc").

**Tiêu chí nghiệm thu**
- [ ] Cần `campaign.create` phủ cơ sở của segment; segment toàn spa (`branch_id` null) cần `all`.
- [ ] Bộ lọc S6 (kết hợp AND, mỗi trường nhiều giá trị là OR): nhãn (có/không có), hạng (`new`/`loyal`/`vip`), giai đoạn, giới tính, tháng sinh, nguồn khách, ngày tạo hồ sơ (khoảng), người phụ trách (có/chưa có Sale, Sale cụ thể), có lịch hẹn `completed` trong khoảng ngày / chưa từng có lịch. Không lọc theo dữ liệu da/sức khỏe, SĐT hay nội dung tin; trường tuỳ biến để sau (quyết định 28 của `erd.md`). Nguồn khách chỉ gồm `zalo`, `booking`, `manual`; không lọc theo `import` (S7-02b).
- [ ] Segment là **động**: lưu bộ lọc (JSON theo schema zod có phiên bản), không lưu danh sách khách; kết quả tính lại mỗi lần xem trước và lúc campaign bắt đầu gửi.
- [ ] Xem trước trả **số khách** sau bộ lọc và số còn lại sau loại trừ an toàn (US-CMP-05…09) cho một tài khoản gửi; danh sách mẫu tối đa 20 khách chỉ khi người xem có `customer.view` phủ khách, tên theo quy tắc hồ sơ, SĐT luôn che. p95 < 300 ms với 20.000 khách.
- [ ] Khách đã gộp (`merged_into_id` khác null) không bao giờ có trong kết quả; khách gộp được tính theo hồ sơ giữ lại.
- [ ] Sửa segment đang được campaign `scheduled`/`running` dùng → 409 `SEGMENT_IN_USE` (campaign giữ bản chụp bộ lọc lúc duyệt). Lưu trữ thay vì xóa khi đã từng được dùng.
- [ ] Audit `segment.changed` (id, hành động, mã trường bộ lọc đổi; không giá trị).
- [ ] S18: bộ lọc v2 có danh sách khách thêm/loại (`includeCustomerIds`/`excludeCustomerIds`), xem US-CMP-31.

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
- [ ] Nội dung S6: chữ 1–1.000 ký tự sau khi điền biến (≤ 4.000 của `messaging.ts`), biến `{ten_khach}`, `{co_so}`, `{link_dat_lich}` (Q-56); biến lạ → 422 `TEMPLATE_INVALID`. Kèm được **một** ảnh theo US-CMP-26 (không có ở S6).
- [ ] `{ten_khach}` lấy họ tên, rồi tên Zalo; thiếu tên hoặc tên trông như SĐT thì dùng "Quý khách" (không bao giờ đưa SĐT vào tin). `{link_dat_lich}` tạo link đặt lịch có token của S4 cho đúng khách + cơ sở lúc đưa vào hàng đợi (hạn 7 ngày), ghi `campaign_id` trên link để S7 tính lịch phát sinh.
- [ ] Xem trước với một khách mẫu trong phạm vi `customer.view` của người soạn, hoặc tên giả "Ngọc Anh" khi không có quyền.
- [ ] Giờ bắt đầu phải ở tương lai và trong khung giờ gửi (US-CMP-05); campaign chỉ sửa được ở Nháp, Bị từ chối hoặc Tạm dừng (mọi sửa nội dung, đối tượng hay quy tắc khi Tạm dừng đưa về Chờ duyệt, bất kể tenant bật hay tắt duyệt, không có ngoại lệ theo người sửa; duyệt lại theo đúng luật US-CMP-04).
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
- [ ] Campaign gửi một lần có thể chọn gửi cả khách có hội thoại mở, hoặc cả khách vừa trao đổi trong 24 giờ; mặc định tắt ([quyết định 25/12/2026](../decisions/2026-12-25-campaign-audience-options.md), C2, C3).
- [ ] Test bảng đủ trạng thái hội thoại và mốc 24h ± 1 phút.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-09: Chỉ khách trong CRM, hạn mức thấp hơn cho khách chưa kết bạn

**Là** Chủ sở hữu, **tôi muốn** campaign chỉ gửi cho khách đã có trong CRM và có hội thoại với Zalo của cơ sở, với hạn mức thấp hơn cho người chưa kết bạn, **để** giảm nguy cơ tài khoản Zalo bị khóa (brief §3, §10).

**Tiêu chí nghiệm thu**
- [ ] Người nhận là khách của tenant (không gộp) có hội thoại 1–1 trên đúng tài khoản gửi; khách chỉ có SĐT, không có hội thoại trên tài khoản đó → `skipped` lý do `no_thread` (Q-50). Không gọi `findUser`, không gửi lời mời kết bạn ở S6.
- [ ] Campaign gửi một lần có thể chọn gửi cả khách chưa có hội thoại khi `zalo_uid` trên đúng tài khoản gửi đã biết; mặc định tắt; chọn thêm thì tra Zalo theo SĐT, tối đa 25 khách/giờ mỗi tài khoản ([quyết định 25/12/2026](../decisions/2026-12-25-campaign-audience-options.md), C1).
- [ ] Hạn mức riêng cho khách chưa kết bạn hoặc chưa rõ (theo danh bạ của tài khoản gửi): 1 tin mỗi 5 phút, khách đã kết bạn 138 tin/giờ, không trần ngày (chủ dự án 30/12/2026, `docs/plan/decisions/2026-12-30-campaign-stranger-pace.md`), là trần riêng của tin campaign (`spamkt:send-rate:<id>:all:campaign`), không đổi theo A16; tốc độ an toàn chưa đo (Q-01), chỉ siết được.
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
- [ ] Tự tạm dừng (`auto_paused`, lý do `error_rate`) khi trong 20 tin đã có kết quả gần nhất của campaign (tối thiểu 10) tỉ lệ `failed` + `unknown` (không rõ kết quả) > 10 % (mặc định; Q-53 vẫn mở); tenant chỉ hạ được ngưỡng (tối thiểu 5 %).
- [ ] Tài khoản gửi không ở trạng thái kết nối được (`disconnected`, `taken_over`, …, hoặc gỡ) → mọi campaign `running` của tài khoản tự tạm dừng lý do `channel_down`; tenant bị tạm ngưng → mọi campaign của tenant tự tạm dừng lý do `tenant_suspended` (Q-19 (a)). Không tự chạy lại khi kênh/tenant trở lại.
- [ ] Khi tự tạm dừng: không đưa thêm người nhận vào hàng đợi; tin campaign đang chờ trong hàng đợi không gửi (kiểm trước khi gọi kênh) và người nhận trở về `pending`.
- [ ] Người có `campaign.approve` phủ cơ sở bấm "Tiếp tục" sau khi xem lý do; người nhận còn `pending` được đánh giá lại toàn bộ quy tắc.
- [ ] Audit `campaign.stopped` (actor `system`, `reason`); thông báo/push (US-CMP-16); thẻ "Lưu ý hôm nay" trên Tổng quan.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-12: Tạm dừng, tiếp tục, hủy thủ công

**Là** Quản lý, **tôi muốn** tạm dừng, tiếp tục hoặc hủy campaign của cơ sở mình, **để** xử lý khi phát hiện nội dung sai hay tình huống bất thường.

**Tiêu chí nghiệm thu**
- [ ] Tạm dừng: `campaign.create` hoặc `campaign.approve` phủ cơ sở; có hiệu lực ≤ 5 giây (tin đã vào hàng đợi không gửi nữa, trừ tin đang gọi kênh).
- [ ] Tiếp tục sau tạm dừng thủ công: người đã tạm dừng hoặc người có `campaign.approve`; sau tự tạm dừng: chỉ `campaign.approve` (US-CMP-11). Campaign đã bị sửa sau duyệt về Chờ duyệt và chỉ chạy tiếp sau khi duyệt lại theo US-CMP-04; không ai tự tiếp tục được campaign đã sửa.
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

## S7: campaign chạy liên tục, báo cáo

Quy ước S7 (thêm vào quy ước chung ở đầu file, không thay):
- **Phụ thuộc S6 chưa xong** (`tasks/S6.md`, 26/11/2026): S6-13 (web trình tạo campaign, phần g–i) đang chạy, S6-15 (bộ test S6: ma trận quyền, ưu tiên hàng đợi, đua điều phối, quy tắc bảo vệ đầu-cuối) và S6-16 (soát ảnh) còn `todo`. Story S7 **không** giả định các phần đó đã có: task S7 chạm điều phối/quy tắc bảo vệ phụ thuộc S6-15 xanh; task web S7 mở rộng trình tạo phụ thuộc S6-13 `done`. Cổng sprint S6 đỏ thì không bắt đầu task S7 phụ thuộc.
- "Campaign chạy liên tục" = loại `event`, `drip`, `reactivation` (mã đã có trong `audit-entry.ts`, S6 trả 422 `CAMPAIGN_KIND_UNAVAILABLE`). Chúng dùng **chung** máy trạng thái, luồng duyệt (US-CMP-04), quy tắc bảo vệ (US-CMP-05…09, -11), hàng đợi (US-CMP-10) và phạm vi (`permissions.md` §7.6) của S6; không có đường điều phối hay đường gửi thứ hai.
- Mỗi lần một khách được đưa vào campaign chạy liên tục là một **lượt** (US-CMP-21); quy tắc bảo vệ kiểm ở server **hai lần cho mỗi tin** của lượt (lúc đưa vào hàng đợi và ngay trước khi gọi kênh), không phải một lần lúc khách vào chuỗi.
- Nguồn kích hoạt chỉ là dữ liệu đã có trong CRM của tenant (sự kiện outbox, hồ sơ khách, lịch hẹn); không có kích hoạt từ danh sách nhập ngoài, khách tạo bằng import (US-CUS-12) **không** kích hoạt "Khách mới" (Q-62).
- Campaign tắt theo gói cho spa thật (Q-57 (a), `tasks/S6.md` dòng Cổng) áp nguyên cho S7.
- Test và smoke chỉ dùng `FakeChannel`/SDK giả, đồng hồ giả cho mốc ngày; không gọi Zalo thật (bất biến 10).

## US-CMP-17: Campaign theo sự kiện "Lịch hẹn hoàn thành"

**Là** Quản lý, **tôi muốn** tự gửi tin hỏi thăm sau X giờ/ngày khi khách hoàn thành một dịch vụ, **để** chăm sóc sau liệu trình đều đặn (brief §10 "Hỏi thăm da 1 ngày sau peel").

**Tiêu chí nghiệm thu**
- [ ] Tạo campaign `event` với kích hoạt `appointment_completed`: chọn cơ sở + tài khoản Zalo `active` của cơ sở, một hoặc nhiều dịch vụ của cơ sở (hoặc "mọi dịch vụ"), độ trễ 1 giờ – 30 ngày, nội dung theo luật US-CMP-03 (chữ + biến S6; ảnh theo US-CMP-26). Bộ lọc segment tuỳ chọn để thu hẹp.
- [ ] Kích hoạt từ sự kiện outbox `appointment.completed` (payload `appointmentId`, `customerId`, `serviceId`, `branchId` đã có); chỉ lịch của **đúng cơ sở** campaign; consumer idempotent theo `(campaign_id, appointment_id)`: sự kiện giao hai lần, worker khởi động lại → một lượt.
- [ ] Lịch hoàn thành **trước** lúc campaign được kích hoạt (duyệt/lên lịch) không tạo lượt (không gửi bù quá khứ). Lịch bị chuyển khỏi `completed` trước mốc gửi (sửa nhầm) → lượt `skipped` lý do mã.
- [ ] Khách lặp lại sự kiện: theo Q-58 (đề xuất: tối đa một lượt mỗi khách mỗi campaign).
- [ ] Mốc gửi = `completed_at` + độ trễ; rơi ngoài khung giờ thì theo US-CMP-05, quá hạn hiệu lực thì theo Q-59. Lỗi consumer không làm hỏng chuyển trạng thái lịch hẹn (chạy sau commit qua outbox).
- [ ] Test bảng: trễ 1 giờ / 1 ngày qua nửa đêm UTC, dịch vụ không khớp, cơ sở khác, khách đã gộp (lượt tính theo hồ sơ giữ lại), opt-out sau khi vào lượt.

**Ưu tiên:** Must · **Ước lượng:** L

## US-CMP-18: Campaign theo sự kiện "Sinh nhật" và "Khách mới"

**Là** Quản lý, **tôi muốn** gửi lời chúc sinh nhật và tin chào khách mới tự động, **để** khách cảm thấy được quan tâm (brief §10).

**Tiêu chí nghiệm thu**
- [ ] Kích hoạt `birthday`: job hằng ngày theo `Asia/Ho_Chi_Minh` chọn khách có `birth_date` trùng ngày/tháng (29/02 theo Q-62), gửi từ đầu khung giờ; mỗi khách tối đa một lượt mỗi năm mỗi campaign.
- [ ] Kích hoạt `new_customer`: theo định nghĩa của Q-62 (đề xuất: hồ sơ mới nguồn `zalo`, `booking`, `manual`, sau lúc campaign kích hoạt, gửi sau độ trễ 1 giờ – 7 ngày); khách nguồn import **không bao giờ** kích hoạt. Cần sự kiện outbox `customer.created` mới (hiện chỉ có audit).
- [ ] Người nhận vẫn phải có hội thoại 1–1 trên đúng tài khoản gửi (`no_thread`, Q-50 (a)); khách chỉ có SĐT không được tra `findUser` để gửi.
- [ ] Không gửi bù: job chạy lại cùng ngày, hoặc chạy trễ sau sự cố, không tạo lượt trùng (khóa idempotent theo `(campaign_id, customer_id, năm)` / `(campaign_id, customer_id)`); bỏ lỡ cả ngày thì không gửi chúc muộn.
- [ ] Đổi `birth_date` không tạo lượt thứ hai trong cùng năm; ngày sinh không đưa vào log, audit, payload job.

**Ưu tiên:** Should · **Ước lượng:** M

## US-CMP-19: Chuỗi nhiều bước (drip)

**Là** Quản lý, **tôi muốn** tạo chuỗi tin cách nhau X ngày cho khách vào phân khúc, **để** chăm sóc theo hành trình (brief §10 "Ngày 1 hỏi thăm → ngày 7 nhắc dưỡng → ngày 25 mời buổi tiếp").

**Tiêu chí nghiệm thu**
- [ ] Campaign `drip`: 2–5 bước, mỗi bước có nội dung riêng và khoảng cách so với bước trước (0–60 ngày; bước 1 tính từ lúc vào chuỗi). Điểm vào: khách **vào** segment động sau lúc campaign kích hoạt (đánh giá lại tối thiểu mỗi ngày), hoặc một sự kiện của US-CMP-17/-18.
- [ ] Mỗi bước là một tin riêng qua hàng đợi `send-<channel_account_id>` ưu tiên `campaign`, đi qua **đủ** quy tắc bảo vệ hai lần; bước bị `skipped` vì tần suất/hội thoại mở xử lý theo Q-59, không làm lệch mốc các bước sau.
- [ ] Dừng chuỗi của khách theo Q-60 (đề xuất: khi opt-out, trả lời, đặt lịch qua link, không còn trong segment, hoặc hồ sơ bị gộp vào hồ sơ đang ở chuỗi); dừng ghi lý do mã trên lượt.
- [ ] Sửa nội dung/khoảng cách khi đang chạy đưa campaign về Chờ duyệt (luật US-CMP-03, -04); lượt đang dở dùng bản chụp đã duyệt cho tới khi duyệt lại.
- [ ] Hiển thị sơ đồ bước như demo (`Campaigns.tsx`, "Ngày 0 · Chào mừng → Ngày 2 · …"), số khách đang ở từng bước.

**Ưu tiên:** Must · **Ước lượng:** L

## US-CMP-20: Tái kích hoạt khách lâu chưa quay lại

**Là** Chủ sở hữu, **tôi muốn** tự mời lại khách đã lâu chưa đến, **để** kéo khách ngủ đông quay lại (brief §10 "Khách 60 ngày chưa đến").

**Tiêu chí nghiệm thu**
- [ ] Campaign `reactivation` với N ngày (30–365, mặc định 60) theo định nghĩa Q-61 (đề xuất: lịch hẹn `completed` gần nhất cách ≥ N ngày, không có lịch `pending`/`confirmed` tương lai, không có lịch `proposed`/`checked_in`/`in_progress` còn mở bất kể giờ bắt đầu; khách chưa từng hoàn thành lịch không thuộc nhóm này).
- [ ] Job hằng ngày đánh giá; mỗi khách tối đa một lượt mỗi campaign trong 90 ngày (Q-61); khách có lịch mới sau khi vào lượt mà tin chưa gửi → `skipped`.
- [ ] Bộ lọc segment tuỳ chọn (nhãn, hạng…) để thu hẹp; xem trước trả số khách đủ điều kiện và số còn lại sau loại trừ an toàn như US-CMP-01.
- [ ] Nạp dần như US-CMP-10 (một ngày có thể tới hàng nghìn khách: không chiếm hàng đợi, phần dư `pending`), chịu hạn mức người nhận theo gói của US-CMP-03 tính theo **ngày**.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-21: Lượt người nhận, vòng đời và idempotent của campaign chạy liên tục

**Là** Chủ sở hữu, **tôi muốn** campaign chạy liên tục không bao giờ gửi trùng và dừng được ngay, **để** không có khách nào bị nhắn lặp hay nhắn sau khi tôi đã dừng.

**Tiêu chí nghiệm thu**
- [ ] Mỗi lượt có khóa idempotent theo nguồn (`appointment_id`, năm sinh nhật, ngày vào segment, bước drip); mỗi tin có `external_message_id` UUID v5 theo `(campaign_id, lượt, bước)`. Hiện unique `(tenant_id, campaign_id, customer_id)` của `campaign_recipients` (migration 0069) chỉ cho một tin mỗi khách: S7 cần migration mới (không sửa 0069) và cập nhật `erd.md` quyết định 42.
- [ ] Test đua: hai worker, sự kiện trùng, job hằng ngày chạy hai lần, worker chết giữa chừng → mỗi (lượt, bước) tối đa một tin; trần tần suất US-CMP-06 vẫn đúng khi broadcast và drip cùng nhắm một khách.
- [ ] Vòng đời: Nháp → Chờ duyệt → Đang chạy ↔ Tạm dừng/Tự tạm dừng → Kết thúc/Đã hủy; ngày kết thúc theo Q-69 (đề xuất: bắt buộc, ≤ 90 ngày, gia hạn cần duyệt lại). Tạm dừng có hiệu lực ≤ 5 giây cho mọi lượt; khi tạm dừng **không** tạo lượt mới và không gửi bù sự kiện xảy ra trong lúc dừng.
- [ ] Hạn mức theo gói: campaign chạy liên tục tính vào trần 5 campaign `scheduled`/`running` mỗi cơ sở của US-CMP-03.
- [ ] Tự tạm dừng (US-CMP-11) áp cho từng campaign chạy liên tục (cửa sổ 20 tin gần nhất), kênh rớt/tenant tạm ngưng dừng mọi campaign của tài khoản/tenant.
- [ ] Phạm vi: mọi route lượt/người nhận lọc qua campaign theo `permissions.md` §7.6 (403 thiếu quyền, 404 ngoài phạm vi/tenant khác, 4 ca); không route nào nhận danh sách SĐT/Zalo ID.

**Ưu tiên:** Must · **Ước lượng:** L

## US-CMP-22: Link đặt lịch có mã campaign và lịch phát sinh

**Là** Chủ sở hữu, **tôi muốn** biết campaign nào đem lại lịch hẹn, **để** đánh giá hiệu quả (brief §10 "số lịch hẹn phát sinh trong 7 ngày sau tin, gắn qua link đặt lịch có mã campaign").

**Tiêu chí nghiệm thu**
- [ ] Mọi loại campaign dùng `{link_dat_lich}` tạo link có token của S4 ghi `booking_links.campaign_id` (đã có, migration 0070) cho đúng khách + cơ sở; lịch tạo qua link có `appointments.booking_link_id` (đã có).
- [ ] "Lịch phát sinh" theo Q-63 (đề xuất: chỉ lịch tạo qua link có `campaign_id`, tạo trong 7 ngày kể từ `message_sent_at` của tin chứa link; đếm thêm số đã `completed`); không tính lịch nhân viên tạo tay.
- [ ] Link quá hạn/thu hồi vẫn không mở được (luật S4); khách đặt qua link của campaign khác thì tính cho campaign của link đó.
- [ ] Truy vấn số lịch phát sinh chạy dưới RLS + phạm vi campaign; p95 < 300 ms cho campaign 5.000 người nhận (index `booking_links_campaign_idx` đã có).

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-23: Báo cáo campaign

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** xem số tin đã gửi, lỗi, tỉ lệ trả lời và lịch phát sinh của từng campaign, **để** biết campaign nào nên làm tiếp (brief §10 "Báo cáo").

**Tiêu chí nghiệm thu**
- [ ] Chi tiết campaign (và từng bước drip) hiện: người nhận dự kiến, Đã gửi, Lỗi (theo mã), Bỏ qua (theo lý do), Đang chờ, Đã trả lời + tỉ lệ (Q-64), Lịch phát sinh + đã hoàn thành (US-CMP-22). "Đã xem" không có (Q-33).
- [ ] Số liệu lấy từ nguồn gốc (`campaign_recipients`, `messages.send_status`, tin vào, `booking_links`/`appointments`), không nhân bản lệch; khoảng ngày nhập/hiển thị `Asia/Ho_Chi_Minh`.
- [ ] Quyền xem theo Q-65 (đề xuất: chỉ `campaign.create`/`campaign.approve` phủ cơ sở, `report.view` không đủ); thiếu → 403, campaign ngoài phạm vi → 404; tổng của nhiều campaign chỉ tính campaign trong phạm vi.
- [ ] Báo cáo chỉ là số tổng hợp: không tên khách, SĐT hay nội dung tin trả lời; danh sách người nhận vẫn theo US-CMP-13 (tên theo `customer.view`, SĐT luôn che). Không xuất file người nhận ở S7 (Q-65).
- [ ] Tab "Phản hồi" của chi tiết campaign (chủ dự án yêu cầu 28/12/2026; là danh sách, không phải báo cáo): khách đã trả lời theo cách tính Q-64 kèm tin đầu tiên, tên theo `customer.view`, SĐT luôn che; nội dung và link `?tin=` chỉ cho người xem được hội thoại; hộp chat cuộn tới và đánh dấu đúng tin đó.
- [ ] Trang Báo cáo/Tổng quan: chỉ số "Lịch từ campaign" như demo (`Dashboard.tsx`) cho người có quyền theo Q-65; người không có quyền không thấy ô này (không hiện 0).
- [ ] Cập nhật realtime theo US-CMP-16 (gộp ≤ 1 sự kiện / 2 giây / campaign).

**Ưu tiên:** Must · **Ước lượng:** M

## US-CMP-24: Trình tạo campaign cho sự kiện, drip, tái kích hoạt

**Là** Quản lý, **tôi muốn** tạo ba loại campaign mới bằng cùng trình tạo theo bước của S6, **để** không phải học giao diện khác.

**Tiêu chí nghiệm thu**
- [ ] Phụ thuộc S6-13 `done`. Bước "Loại" mở Theo sự kiện / Drip / Tái kích hoạt (S6 hiện "Sắp có"); các bước theo demo `Campaigns.tsx` trong khung `wireframes/app-shell.md`; chỗ khác demo ghi `open-questions.md`.
- [ ] Bước "Quy tắc bảo vệ" chỉ đọc, hiện thêm luật lượt (Q-58), luật dừng chuỗi (Q-60), ngày kết thúc (Q-69).
- [ ] Xem trước dùng khách mẫu theo luật US-CMP-03; ảnh 1280/390 px cạnh demo (`definition-of-done.md` §7).
- [ ] Mọi kiểm ở giao diện chỉ là gợi ý; server từ chối cùng mã lỗi khi gọi API trực tiếp (test API).

**Ưu tiên:** Must · **Ước lượng:** L

## US-CMP-25: Thông báo cho campaign chạy liên tục

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** được báo khi campaign chạy liên tục sắp hết hạn, đã kết thúc hoặc tự tạm dừng, **để** quyết định gia hạn hay dừng.

**Tiêu chí nghiệm thu**
- [ ] Dùng lại kind S6 (`campaign_auto_paused`, `campaign_decided`, `campaign_pending_approval`); thêm `campaign_ending` (3 ngày trước ngày kết thúc) và `campaign_ended`. Người nhận tính bằng hàm phạm vi campaign lúc gửi; mở thông báo kiểm lại quyền (mất quyền → 404).
- [ ] Không thông báo theo từng lượt/người nhận (tránh ngập push); payload chỉ id + mã; chế độ riêng tư không hiện tên campaign trên màn hình khóa.

**Ưu tiên:** Should · **Ước lượng:** S

## US-CMP-26: Ảnh trong tin campaign gửi một lần (Q-56, chủ dự án chốt 26/12/2026)

**Là** Quản lý, **tôi muốn** gửi kèm một ảnh trong tin campaign, **để** ưu đãi trực quan hơn (brief §10 "text, ảnh").

**Tiêu chí nghiệm thu**
[Quyết định 26/12/2026](../decisions/2026-12-26-campaign-image.md).

- [x] Chỉ campaign `broadcast`; loại chạy liên tục vẫn chỉ chữ (CHECK ở DB, API từ chối).
- [x] Ảnh đi qua `sendContentSchema` kiểu `image` (chừa `zalo_oa`), chỉ `apps/zalo-gateway` gọi zca-js; ảnh JPEG/PNG ≤ 5 MB, kiểm loại theo nội dung, bỏ EXIF, key `tenants/<tenant_id>/campaign/…`; một ảnh, gửi **cùng một tin** với nội dung (chú thích).
- [x] Tin có ảnh vẫn qua hàng đợi theo tài khoản, tính một tin trong rate limiter; gửi lại giữ một tin, một ảnh; echo về trước hay sau đều ghép đúng tin; test với `FakeChannel` và SDK giả.
- [x] Đổi/gỡ ảnh theo luật sửa nội dung và duyệt lại; audit chỉ ghi đã đổi; khác tenant / ngoài phạm vi → 404.
- [ ] Kiểm gửi ảnh kèm chú thích qua zca-js 2.2.0 trên **tài khoản Zalo thử nghiệm** (chưa làm).

**Ưu tiên:** Could · **Ước lượng:** M

## US-CMP-27: Trạng thái kết bạn và khách chưa có hội thoại (xét lại sau PoC, Q-49, Q-50)

**Là** Chủ sở hữu, **tôi muốn** campaign phân biệt khách đã kết bạn với Zalo của cơ sở, **để** áp hạn mức thấp chỉ cho người chưa kết bạn.

**Tiêu chí nghiệm thu**
- [ ] **Chỉ làm khi chủ dự án xét lại Q-49/Q-50 sau PoC** (cần số đo Q-01 và kiểm `getAllFriends`/`findUser` trên tài khoản thử nghiệm); trước đó giữ hành vi S6: mọi khách "chưa rõ", khách không có hội thoại `skipped` `no_thread`.
- [ ] Khi mở theo Q-49 (a): cờ kết bạn lưu theo identity `zalo_uid` **kèm `channel_account_id`**, không suy ra cho tài khoản khác, không gộp uid giữa hai tài khoản (Q-07); một hồ sơ có thể có nhiều `zalo_uid` (mỗi tài khoản một, S15-14); vẫn cần hội thoại trên đúng tài khoản gửi; `listFriends` tối đa 1 lần/ngày/tài khoản.
- [ ] Nếu Q-50 chọn (b)/(c): `findUser` chỉ từng khách có trong CRM, trong hạn mức 30 lần/giờ của ADR 0001 (A16), không bao giờ tra hàng loạt từ file import; uid tìm được lưu cho đúng tài khoản tra.

**Ưu tiên:** Could · **Ước lượng:** L

## US-CMP-28: Theo dõi cổng giai đoạn 4 "không tài khoản pilot nào bị hạn chế"

**Là** chủ dự án, **tôi muốn** có số liệu sức khỏe tài khoản Zalo trong thời gian chạy campaign pilot, **để** quyết định qua cổng §14.

**Tiêu chí nghiệm thu**
- [ ] Super Admin thấy theo từng tài khoản pilot (từ `platform_channel_health`, không thêm quyền đọc chéo tenant): số lần rớt/`taken_over` 24 giờ, số campaign tự tạm dừng (bảng này không có dữ liệu campaign: cách đếm theo Q-70), không có tên khách/tin.
- [ ] Tiêu chí qua cổng theo Q-68; kết luận "không bị hạn chế" là **chủ dự án xác nhận** trên thiết bị/tài khoản Zalo thật của spa pilot và ghi `OWNER-REPORT.md`, cook không tự kết luận.

**Ưu tiên:** Must · **Ước lượng:** S

## US-CMP-29: Campaign toàn spa, chọn Zalo

**Là** Quản lý, **tôi muốn** tạo campaign tới khách toàn spa và chọn Zalo gửi, **để** chăm sóc cả khách đã nhắn vào Zalo dùng chung.

**Tiêu chí nghiệm thu**
- [ ] Campaign chọn một hoặc nhiều Zalo (M11).
- [ ] Chủ sở hữu chọn được mọi Zalo; Quản lý chỉ chọn Zalo thuộc danh sách các cơ sở trong phạm vi `campaign.create` của mình (Q1 của ADR 0003, chờ chủ dự án) (M11).
- [ ] Đối tượng = khách trong phạm vi `customer.view` của người tạo; Quản lý là toàn spa (A13).
- [ ] Mỗi khách tối đa một lượt mỗi campaign, gửi qua hội thoại 1-1 gần nhất trên các Zalo đã chọn (A13; M11).
- [ ] Khách không có hội thoại trên các Zalo đã chọn → bỏ qua với lý do `no_thread` (M11).
- [ ] Giữ mọi quy tắc bảo vệ: khung giờ, tần suất tối đa, opt-out, bỏ khách đang chat hoặc vừa nhắn tay trong 24h, hạn mức theo từng Zalo, trần campaign 150/giờ, tự tạm dừng khi lỗi vượt ngưỡng (A16; bất biến 6).
- [ ] Nhóm Zalo không là đích gửi (M11).

**Ghi chú:** task S15-08; ADR 0003. Wireframe `campaigns.md` mục "S15: chọn Zalo cho campaign".
**Ưu tiên:** Must · **Ước lượng:** L

## US-CMP-30: Campaign khách mới không theo cơ sở chính

**Là** Quản lý, **tôi muốn** campaign khách mới chạy theo Zalo khách nhắn, **để** khách mới của Zalo dùng chung cũng được chào.

**Tiêu chí nghiệm thu**
- [ ] Trigger `new_customer` nhận khách có hội thoại 1-1 trên một Zalo đã chọn của campaign, không xét cơ sở chính (M11, M19).
- [ ] Hồ sơ tạm bị gộp vào hồ sơ khác → lượt tính theo hồ sơ giữ lại, không gửi trùng (M15).

**Ghi chú:** task S15-08; ADR 0003.
**Ưu tiên:** Should · **Ước lượng:** S

## US-CMP-31: Chọn tay khách thêm/loại trong segment

**Là** Quản lý, **tôi muốn** thêm hoặc loại thủ công một số khách khỏi segment, **để** chọn đúng nhóm khách cho campaign mà không phải dựng bộ lọc phức tạp.

**Tiêu chí nghiệm thu**
- [ ] Bộ lọc v2 có `includeCustomerIds` và `excludeCustomerIds`: mỗi danh sách là mảng uuid ≤ 200 id, không trùng trong một danh sách, không giao nhau giữa hai danh sách; filter v1 vẫn đọc và chạy như cũ.
- [ ] Danh sách khách thêm tay không bao giờ bỏ qua quy tắc bảo vệ: khách đã gộp, `zalo_sync`, opt-out, tần suất, khung giờ, vừa chat tay trong 24h và hạn mức khách chưa kết bạn vẫn bị kiểm/loại như mọi khách khác.
- [ ] Mọi id được kiểm thuộc tenant và trong phạm vi `customer.view` của người ghi; sai tenant, ngoài phạm vi hoặc id đã gộp → 404.
- [ ] Snapshot campaign chép cả hai danh sách lúc duyệt (`filter_version = 2`); sửa segment sau khi duyệt không đổi campaign đã duyệt.
- [ ] Bộ lọc rỗng + danh sách thêm khác rỗng nghĩa là chỉ những khách được liệt kê (không rơi về cả tenant); hai danh sách đều rỗng cho kết quả như v1.
- [ ] Xem trước trả số tổng, số khách thêm được, số khách bị loại và số còn lại; chip khách chọn tay hiển thị tên, SĐT luôn che theo quyền.

**Ghi chú:** Q-86 còn Mở, mặc định (a); task S18-06, S18-07. **Ưu tiên:** Should · **Ước lượng:** M

## Ngoài phạm vi S7

- A/B test campaign, ZNS / Zalo OA, báo cáo sâu (Phase 2, brief §1).
- Gửi cho số lạ hoặc danh sách nhập ngoài CRM (bất biến 6); kích hoạt campaign từ file import.
- Xuất file danh sách người nhận campaign (Q-65); "Đã xem" (Q-33).
- Tin xác nhận opt-out cho khách (Q-51 (4)); nới quy tắc bảo vệ ngoài biên Q-55.

## Câu hỏi mở

- Q-01 (hạn mức campaign tin/giờ, tin/ngày, khách chưa kết bạn): còn mở, đo ở PoC; S6 dùng mặc định thận trọng, chỉ siết.
- Q-09 (khách chấp nhận kết bạn, `friend_event` ADD): chờ PoC; S6 không dùng.
- Q-33 ("Đã xem"): S6 không hiện.
- Mới (S6, 24/11): Q-49 trạng thái kết bạn, Q-50 người nhận không có hội thoại trên tài khoản gửi, Q-51 opt-out (từ khóa, phạm vi, nhận lại, tin xác nhận), Q-52 luồng duyệt mặc định, Q-53 ngưỡng tự tạm dừng, Q-54 định nghĩa "hội thoại mở" và 24h, Q-55 tenant chỉnh quy tắc trong biên nào, Q-56 nội dung (ảnh, link đặt lịch), Q-57 bật campaign cho spa thật theo gói khi Q-01 chưa đo. Chi tiết và đề xuất ở `open-questions.md`.
- Q-49, Q-50, Q-56: S7 xét lại sau PoC (US-CMP-26, -27); nội dung câu hỏi giữ nguyên, chủ dự án quyết.
- Mới (S7, 26/11): Q-58 lượt lặp lại mỗi khách, Q-59 tin bị chặn bởi quy tắc bảo vệ thì bỏ hay dời, Q-60 dừng chuỗi drip, Q-61 định nghĩa tái kích hoạt, Q-62 sinh nhật/khách mới, Q-63 lịch phát sinh, Q-64 tỉ lệ trả lời, Q-65 quyền xem báo cáo campaign và xuất người nhận, Q-68 đo cổng giai đoạn 4, Q-69 ngày kết thúc campaign chạy liên tục, Q-70 Super Admin đếm campaign tự tạm dừng (thêm khi lập `tasks/S7.md`). Import/export: Q-66, Q-67 (CUS). **Chủ dự án chốt 26/11/2026: Q-58…Q-70 làm theo đề xuất.**
