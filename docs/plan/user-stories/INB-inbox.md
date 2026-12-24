# INB — Hộp chat Zalo

Brief: §6 (luồng nhận, đảm bảo không mất tin, luồng gửi, tính năng hộp chat), §12 (Chat), §13 · Phase: 1 · Sprint: S2 (phần nhận/gửi/xem), S3 (chỉ định, ghi chú, quick reply, SLA); S15 (US-INB-18…20) · Trạng thái: S2 đã làm; S3 (US-INB-09…17) nháp · Cập nhật: 2026-11-08

Quy ước chung: quyền và phạm vi theo `permissions.md` (§2, §5, §7.1). `chat.view` / `chat.send` có phạm vi `all` / `branch` / `assigned`; phạm vi `branch` theo `branch_id` của tài khoản Zalo nhận tin; `assigned` theo người phụ trách khách (`permissions.md` §7.1 mục 1). Hàng chờ "chưa phân công" xem bằng quyền `chat.queue` (P-03 (a)). Mọi danh sách, sự kiện realtime đều lọc theo quyền + phạm vi ở server (bất biến 2); ngoài phạm vi hoặc tenant khác → 404. Zalo `uid` luôn lưu kèm `channel_account_id` và không bao giờ so khớp giữa hai tài khoản; khách giữa hai tài khoản chỉ khớp theo `globalId` trong cùng tenant (bất biến 5; Q-07 đã kiểm 07/12/2026, A17, S15-14): hồ sơ tạm sạch tự gộp, còn lại ghi xung đột, không gộp ngầm. Test dùng `FakeChannel`. Lưu UTC, hiển thị `Asia/Ho_Chi_Minh`.

Phạm vi S2 của hồ sơ khách là **tối thiểu**: một khách được tạo cho mỗi Zalo ID mới trong một tài khoản kênh (tên Zalo, cơ sở chính = cơ sở của tài khoản) (tới S15-11, xem US-INB-18). Từ S15-14, khách ingest tạo là hồ sơ tạm (`provisional = true`); UID mới có `globalId` đã có chủ trong tenant thì gắn vào hồ sơ đó, không tạo khách. Hồ sơ đầy đủ, gộp trùng theo SĐT, panel hồ sơ là S3 (module CUS).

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
- [ ] Panel hồ sơ khách: S2 chỉ hiện tên Zalo, cơ sở chính, tài khoản Zalo nhận tin; hồ sơ đầy đủ, lịch hẹn, ghi chú là S3–S4 (tới S15-11, xem US-INB-18).

**Ưu tiên:** Must · **Ước lượng:** M

## US-INB-06: Gửi tin văn bản qua hàng đợi theo tài khoản

**Là** nhân viên có `chat.send`, **tôi muốn** trả lời khách bằng tin văn bản ngay trong hộp chat, **để** không phải dùng điện thoại của cơ sở.

**Tiêu chí nghiệm thu**
- [ ] Bấm gửi → tin hiện ngay trạng thái "Đang gửi" (optimistic UI) → chuyển "Đã gửi" hoặc "Lỗi" theo kết quả thật, cập nhật realtime.
- [ ] Server kiểm `chat.send` + phạm vi trên hội thoại; ghi tin trạng thái `queued` và job gửi vào hàng đợi **theo tài khoản Zalo** trong cùng transaction (outbox); không có đường nào gọi gateway trực tiếp (bất biến 6, test).
- [ ] Hàng đợi tuần tự (một tin một lúc mỗi tài khoản), giãn cách ≥ 2 giây + ngẫu nhiên < 1 giây giữa hai tin, giữ qua khởi động lại; không trần tin/giờ, tin/ngày chung (A16, S15-13; cấu hình chỉ siết, đặt lại trần được), ưu tiên chat tay > nhắc lịch > campaign (test thứ tự).
- [ ] Gửi lại cùng một yêu cầu (mất mạng, bấm hai lần) với cùng khóa idempotency → một tin (test).
- [ ] Kết quả `rate_limited` / `temporary` / `not_connected`: tin giữ "Đang chờ gửi" và tự thử lại có giới hạn; `blocked` / `invalid_recipient`: "Lỗi", không tự thử lại; `unknown` (có thể đã tới khách): "Không rõ kết quả", không tự gửi lại, nút "Gửi lại" tạo tin mới sau khi xác nhận.
- [ ] Tài khoản Zalo đã gỡ: từ chối (`CHANNEL_ACCOUNT_REMOVED`). Tài khoản cần người kết nối lại (`qr_required`, `taken_over`, `blocked`, hoặc `disconnected` do QR bị từ chối/hết hạn hay lỗi kết thúc): từ chối ngay (`CHANNEL_ACCOUNT_DISCONNECTED`), ô soạn giải thích và giữ chữ (chủ dự án chốt 23/12/2026). `disconnected` tạm thời và `connecting`: vẫn nhận vào hàng đợi (gửi khi nối lại, có hạn chờ cấu hình).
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

## Chỉ định, ghi chú, tin mẫu, SLA (S3)

Quy ước S3: "người phụ trách" là dòng `customer_assignees` của khách (`erd.md` mục 9); hội thoại 1–1 thuộc phạm vi `assigned` của mọi người phụ trách khách đó. "Chưa phân công" = khách chưa có người phụ trách loại `sale` (`erd.md` quyết định 11). Người **được tự gán** khi nhắn trả lời đầu tiên: người có `chat.queue` ở cơ sở của hội thoại, **hoặc** `chat.view` ở `branch`/`all` phủ cơ sở đó (chủ dự án 02/11). Mọi lần gán, đổi, gỡ ghi audit cùng transaction (`permissions.md` §7.1 mục 6).

## US-INB-09: Tự gán người phụ trách khi nhắn trả lời đầu tiên

**Là** Sale (có `chat.queue` ở cơ sở), **tôi muốn** trả lời ngay một khách lạ trong tab "Chưa phân công" và tự thành người phụ trách, **để** không phải chờ Quản lý chia khách.

**Tiêu chí nghiệm thu**
- [ ] Given hội thoại 1–1 trong hàng chờ của cơ sở B và Sale có `chat.queue` ở B When Sale gửi tin đầu tiên Then trong **cùng transaction** với dòng tin `queued`: thêm `customer_assignees (kind = sale, assigned_by = null)` cho Sale, ghi audit, outbox `customer.assignees_changed`; hội thoại rời tab "Chưa phân công" của mọi người khác qua realtime.
- [ ] Given hai Sale cùng gửi tin đầu tiên gần như cùng lúc Then chỉ **một** người thành người phụ trách (khóa dòng `customers`, `INSERT … WHERE NOT EXISTS` người phụ trách `sale`); tin của người kia vẫn được gửi, người đó không thành người phụ trách (test đua 20 lần song song → đúng 1 dòng `sale`).
- [ ] Người có `chat.view` ở `branch`/`all` (Chủ sở hữu, Quản lý, Bác sỹ theo template) gửi tin đầu tiên trong hàng chờ cũng được tự gán như Sale (chủ dự án 02/11).
- [ ] Người chỉ có `chat.view`/`chat.send` `assigned` mà **không** có `chat.queue` gửi tới hội thoại hàng chờ → 404 (không thấy hội thoại).
- [ ] Sau khi đã có người phụ trách `sale`, Sale khác chỉ có `assigned` + `chat.queue` mở hội thoại đó → 404, không còn trong danh sách của họ.
- [ ] Tin đi từ điện thoại Zalo của spa (`other_device`) hoặc tin campaign **không** tự gán ai.
- [ ] Không có nút "Nhận" (chủ dự án 02/11).

**Ghi chú:** quyền `chat.send` + (`chat.queue` hoặc `chat.view` `branch`/`all`) tại cơ sở của hội thoại; tự gán chỉ gán cho **chính người gửi** (không leo thang, `permissions.md` §7.1). Audit `customer.assignee_added` với `mode = auto`.
**Ưu tiên:** Must · **Ước lượng:** M

## US-INB-10: Quản lý chỉ định và chuyển người phụ trách

**Là** Quản lý (có `chat.assign` ở cơ sở), **tôi muốn** gán, đổi, gỡ người phụ trách (Sale, KTV, bác sỹ) của một khách, **để** chia việc và chuyển khách khi nhân viên nghỉ.

**Tiêu chí nghiệm thu**
- [ ] Panel khách trong hộp chat có mục "Người phụ trách": danh sách người phụ trách hiện tại theo loại (Sale / KTV / Bác sỹ); người có `chat.assign` phủ cơ sở của hội thoại thấy nút thêm/đổi/gỡ, người khác chỉ xem.
- [ ] Chỉ chọn được nhân viên `active` có gán role ở cơ sở đó **và** sẽ xem được hội thoại sau khi được gán (có `chat.view`); chọn người khác → 422 `ASSIGNEE_NOT_ELIGIBLE`.
- [ ] "Chuyển" = gỡ người cũ + thêm người mới trong một transaction; audit `customer.assignee_removed` + `customer.assignee_added` (`mode = manual`, actor, loại); không ghi tên/SĐT khách vào audit.
- [ ] Người bị gỡ mất quyền xem ngay ở request kế tiếp và không nhận realtime/push của khách đó nữa (test); người mới nhận hội thoại trong danh sách qua realtime và một thông báo "Bạn được giao khách" (US-PUSH-03).
- [ ] Thiếu `chat.assign` → 403; khách/hội thoại ngoài phạm vi `chat.assign` → 404.
- [ ] Gỡ người phụ trách `sale` cuối cùng → hội thoại quay lại tab "Chưa phân công".

**Ghi chú:** brief §5 ("Chỉ định / chuyển hội thoại cho nhân viên": Chủ sở hữu, Quản lý). Người phụ trách gắn với **khách** (mọi hội thoại 1–1 của khách đi theo), không gắn từng hội thoại.
**Ưu tiên:** Must · **Ước lượng:** M

## US-INB-11: Ghi chú nội bộ trong hội thoại

**Là** Sale hoặc KTV, **tôi muốn** để lại ghi chú trong hội thoại mà khách không thấy, **để** đồng nghiệp nắm bối cảnh khi tiếp khách.

**Tiêu chí nghiệm thu**
- [ ] Ô soạn có chế độ "Nội bộ"; ghi chú hiện xen giữa các tin theo thời gian, nền khác hẳn tin nhắn, nhãn "Ghi chú nội bộ · khách không thấy".
- [ ] Ghi chú **không bao giờ** đi qua hàng đợi gửi hay gateway (test kiến trúc: đường ghi chú không tạo job `message.send`).
- [ ] Ai xem được hội thoại thì xem được ghi chú; tạo ghi chú cần `chat.send` trong phạm vi (cùng điều kiện với trả lời khách, kể cả hội thoại hàng chờ với `chat.queue`); tạo ghi chú **không** tự gán người phụ trách.
- [ ] 1–4000 ký tự; không sửa sau khi lưu; tác giả xóa được ghi chú của mình trong 15 phút (xóa mềm, hiện "Ghi chú đã xóa").
- [ ] Nội dung ghi chú không có trong log, audit, payload push khi tenant bật riêng tư.
- [ ] Ghi chú mới phát realtime tới người đang xem được hội thoại (cùng hàm phạm vi).

**Ghi chú:** bảng `internal_notes` (brief §12). Không phải dữ liệu da/sức khỏe: ghi chú chuyên môn của bác sỹ nằm ở hồ sơ da (US-CUS-10).
**Ưu tiên:** Must · **Ước lượng:** M

## US-INB-12: @mention đồng nghiệp trong ghi chú

**Là** Sale, **tôi muốn** gõ `@` để nhắc tên một đồng nghiệp trong ghi chú nội bộ, **để** họ được báo và vào xem hội thoại.

**Tiêu chí nghiệm thu**
- [ ] Gõ `@` hiện danh sách gợi ý **chỉ gồm** nhân viên `active` đang xem được hội thoại này (cùng hàm phạm vi với API); tìm theo tên.
- [ ] Server kiểm lại từng người được nhắc lúc lưu; người không xem được hội thoại → 422 `MENTION_NOT_ALLOWED`, ghi chú không lưu (không lộ hội thoại cho người ngoài phạm vi).
- [ ] Người được nhắc nhận thông báo trong app (chuông) và Web Push loại `mention` (US-PUSH-03); bấm mở đúng hội thoại, cuộn tới ghi chú.
- [ ] Tối đa 10 người mỗi ghi chú; nhắc chính mình không tạo thông báo.
- [ ] Người được nhắc bị mất quyền trước khi đọc → thông báo trong app không còn mở được hội thoại (404) và không lộ nội dung.

**Ghi chú:** bảng `notifications` (brief §12) giữ thông báo trong app; chỉ id và mã loại, không chép nội dung ghi chú.
**Ưu tiên:** Should · **Ước lượng:** M

## US-INB-13: Tin nhắn mẫu (quick reply) có biến

**Là** Sale, **tôi muốn** chèn tin nhắn mẫu có biến `{ten_khach}`, `{gio_hen}` vào ô soạn, **để** trả lời nhanh và đúng giọng của spa.

**Tiêu chí nghiệm thu**
- [ ] Nút "Tin mẫu" trong ô soạn mở danh sách tin mẫu của tenant và của cơ sở của hội thoại; tìm theo tiêu đề; chọn → chèn vào ô soạn (nhân viên sửa được trước khi gửi).
- [ ] Biến `{ten_khach}` thay bằng tên hiển thị của khách (đã che SĐT nếu tên là SĐT và user thiếu `customer.phone.full`); `{gio_hen}` thay bằng giờ lịch hẹn sắp tới khi module lịch hẹn có (S4); chưa có dữ liệu → để trống và báo "Chưa có lịch hẹn" trước khi gửi. Biến lạ giữ nguyên chữ.
- [ ] Gửi tin mẫu là gửi tin thường: qua hàng đợi theo tài khoản, ưu tiên `manual` (bất biến 6).
- [ ] Quản lý tin mẫu (thêm, sửa, xóa; 1–2000 ký tự, tối đa 200 mẫu mỗi tenant): Chủ sở hữu cho toàn spa, Quản lý cho cơ sở của mình (quyền theo `tasks/S3.md` S3-08); người khác chỉ dùng.
- [ ] Thay đổi tin mẫu ghi audit `quick_reply.changed` (chỉ id, không nội dung).

**Ghi chú:** bảng `quick_replies` (brief §12). Tin mẫu không chứa SĐT hay dữ liệu da/sức khỏe (giao diện nhắc).
**Ưu tiên:** Must · **Ước lượng:** S

## US-INB-14: Cảnh báo SLA hội thoại chưa trả lời

**Là** Quản lý, **tôi muốn** được báo khi một hội thoại chưa ai trả lời quá X phút, **để** không để khách chờ lâu.

**Tiêu chí nghiệm thu**
- [ ] Ngưỡng X cấu hình theo tenant (mặc định theo Q-06); đồng hồ chạy từ tin khách đầu tiên chưa được trả lời (`last_inbound_at` sau lần trả lời cuối của spa); trả lời từ hệ thống hoặc từ điện thoại (`other_device`) đều dừng đồng hồ; hội thoại "Xong" không tính.
- [ ] Quá X phút: dòng hội thoại hiện nhãn "Quá hạn trả lời" (cập nhật realtime), lọc được "Quá hạn"; một thông báo (trong app + push loại `sla`) cho người phụ trách của khách và Quản lý (`chat.assign`) của cơ sở; khách lạ chưa ai nhận thì báo Quản lý (`permissions.md` §7.1 mục 3).
- [ ] Mỗi lần vượt ngưỡng chỉ báo một lần mỗi người (không lặp mỗi phút); job hẹn giờ idempotent theo `(conversation_id, mốc tin khách)`.
- [ ] Tin lấy bù sau khi gateway kết nối lại không kích hoạt cảnh báo cho tin cũ hơn ngưỡng tính từ lúc lưu (không bão cảnh báo, giống quy tắc push).
- [ ] Người nhận cảnh báo chỉ là người **đang** xem được hội thoại (cùng hàm phạm vi).

**Ghi chú:** Q-06 (ngưỡng, giờ áp dụng). Giờ im lặng của từng nhân viên áp cho push, không áp cho nhãn trong app.
**Ưu tiên:** Should · **Ước lượng:** M

## US-INB-15: Báo cáo thời gian phản hồi

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** xem thời gian phản hồi đầu tiên theo cơ sở và theo nhân viên, **để** đánh giá chất lượng chăm sóc.

**Tiêu chí nghiệm thu**
- [ ] Theo khoảng ngày (mặc định 7 ngày, giờ `Asia/Ho_Chi_Minh`): số hội thoại có tin khách, tỉ lệ được trả lời trong ngưỡng SLA, trung vị và p90 thời gian phản hồi đầu tiên; nhóm theo cơ sở và theo người trả lời.
- [ ] Quyền `report.view`: `all` toàn chuỗi, `branch` cơ sở được gán, `own` chỉ số liệu của chính mình (brief §5 "Báo cáo").
- [ ] Không có tên/SĐT khách hay nội dung tin trong báo cáo.
- [ ] Truy vấn p95 < 300 ms với 10.000 hội thoại / 1 triệu tin dữ liệu thử.

**Ưu tiên:** Could · **Ước lượng:** M

## US-INB-16: Xem nội dung gốc tin bị thu hồi

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** xem nội dung gốc của tin khách đã thu hồi khi cần đối chiếu, **để** giải quyết tranh chấp.

**Tiêu chí nghiệm thu**
- [ ] Chỉ Chủ sở hữu và Quản lý (Q-10, 08/11; Quản lý theo phạm vi cơ sở); mỗi lần xem ghi audit `message.recalled_viewed` (id tin, không nội dung).
- [ ] Người khác vẫn chỉ thấy "Tin nhắn đã bị thu hồi"; API danh sách tin không bao giờ trả nội dung gốc.

**Ghi chú:** Q-10 đã trả lời (08/11): Chủ sở hữu và Quản lý.
**Ưu tiên:** Could · **Ước lượng:** S

## US-INB-17: Lọc theo người phụ trách, nhãn và panel khách đầy đủ

**Là** Quản lý, **tôi muốn** lọc hộp chat theo người phụ trách, nhãn khách, "Chưa đọc", "Quá hạn", và thấy tóm tắt hồ sơ khách bên phải, **để** chăm sóc đúng người.

**Tiêu chí nghiệm thu**
- [ ] Lọc ở server: người phụ trách (một nhân viên / "Chưa phân công"), nhãn khách, chưa đọc của tôi, quá hạn SLA; kết hợp được với cơ sở, tài khoản, trạng thái của S2; tổng và bộ đếm chỉ trong phạm vi.
- [ ] Panel khách: tên, SĐT (che theo quyền), nhãn, người phụ trách (US-INB-10), ghi chú khách, nút "Xem hồ sơ khách hàng" (US-CUS-02); chỗ để S4: lịch hẹn sắp tới, nút "Gửi link đặt lịch".
- [ ] Panel **không** hiện dữ liệu da/sức khỏe (chỉ ở hồ sơ, có log mỗi lần xem).

**Ưu tiên:** Should · **Ước lượng:** S

## US-INB-18: Hộp chat theo Zalo mà cơ sở được dùng

**Là** nhân viên chat theo cơ sở, **tôi muốn** thấy hội thoại của mọi Zalo mà cơ sở mình được dùng, **để** chăm sóc cả khách nhắn vào Zalo dùng chung.

**Tiêu chí nghiệm thu**
- [ ] Nhân viên có phạm vi `branch` thấy hội thoại của mọi Zalo trong danh sách của cơ sở mình (M4).
- [ ] Zalo dùng chung nhiều cơ sở → hội thoại chung, không thuộc riêng cơ sở nào (A8).
- [ ] Người chỉ ở cơ sở ngoài danh sách của Zalo mở hội thoại → 404; không nhận realtime/push của hội thoại đó (M5).
- [ ] Sale/KTV giữ phạm vi `assigned` và hàng chờ như S3 (A14).
- [ ] Trả lời đi đúng Zalo của hội thoại, qua hàng đợi của Zalo đó (M2; bất biến 6).
- [ ] Mỗi dòng hội thoại hiện nhãn kênh (tên Zalo) thay nhãn cơ sở (A8).
- [ ] Tin mẫu trong hội thoại = tin mẫu toàn spa + tin mẫu của các cơ sở trong danh sách của Zalo mà người dùng phủ (M12).

**Ghi chú:** task S15-04; ADR 0003. Wireframe `inbox.md` mục "S15: nhãn kênh và hàng chờ Zalo dùng chung".
**Ưu tiên:** Must · **Ước lượng:** L

## US-INB-19: Hàng chờ Zalo dùng chung

**Là** Sale có `chat.queue`, **tôi muốn** thấy khách lạ nhắn Zalo dùng chung trong hàng chờ của cơ sở mình, **để** nhận khách ngay dù Zalo không riêng của cơ sở nào.

**Tiêu chí nghiệm thu**
- [ ] Khách lạ nhắn Zalo dùng chung → hội thoại vào hàng chờ "Chưa phân công" của mọi cơ sở trong danh sách của Zalo (M4).
- [ ] Sale có `chat.queue` ở bất kỳ cơ sở nào trong danh sách thấy hội thoại và nhận push `queue` (M5).
- [ ] Người nhắn đầu tiên tự được gán phụ trách như `permissions.md` §7.1 mục 2b (A14).
- [ ] SLA quá hạn báo Quản lý phủ ít nhất 1 cơ sở trong danh sách của Zalo (M5).
- [ ] Báo cáo thời gian phản hồi nhóm theo Zalo (M8).

**Ghi chú:** task S15-04; ADR 0003.
**Ưu tiên:** Must · **Ước lượng:** M

## US-INB-20: Tin tự động và link đặt lịch khi nhiều cơ sở

**Là** Quản lý, **tôi muốn** tin tự động của lịch hẹn và link đặt lịch đi đúng Zalo khi nhiều cơ sở dùng chung Zalo, **để** khách nhận tin trên Zalo đang chat với spa.

**Tiêu chí nghiệm thu**
- [ ] Tin xác nhận, nhắc, đề xuất giờ khác, từ chối của lịch ở một cơ sở chọn hội thoại theo thứ tự (1)–(4) của M10 (A15; M10).
- [ ] Không có hội thoại phù hợp → lịch hiện nhãn "Chưa báo khách", không gửi (M10).
- [ ] Zalo của hội thoại đang mất kết nối → tin vẫn xếp vào hàng đợi của Zalo đó, không đổi sang Zalo khác (M10; bất biến 6).
- [ ] Gửi link đặt lịch từ hội thoại của Zalo thuộc từ 2 cơ sở → chọn cơ sở trong (danh sách của Zalo ∩ phạm vi `appointment.create`); Zalo thuộc một cơ sở → tự chọn (M7).
- [ ] Không gọi `findUser` để tìm hội thoại cho tin tự động (M10).

**Ghi chú:** task S15-05; ADR 0003.
**Ưu tiên:** Must · **Ước lượng:** M

## Ngoài phạm vi S2 (đã viết story ở S3: US-INB-09…17, `PUSH-push.md`, `CUS-customer.md`)

- Chỉ định / chuyển hội thoại, tự gán khi sale trả lời đầu tiên (không có nút "Nhận") (Q-20, `permissions.md` §7.1), báo sale "đang trực" (Q-26).
- Ghi chú nội bộ, @mention, quick reply có biến, SLA và báo cáo thời gian phản hồi.
- Web Push theo quyền, gộp thông báo, chế độ riêng tư màn hình khóa (Q-13).
- Hồ sơ khách đầy đủ, gộp trùng, timeline; xem nội dung gốc tin bị thu hồi (Q-10); xóa hội thoại (`conversation.delete`).
- Gửi ảnh/tệp, trả lời trích dẫn.

**Vẫn ngoài phạm vi S3** (backlog, chưa xếp sprint): xóa hội thoại (`conversation.delete`), gửi ảnh/tệp, trả lời trích dẫn, nút "Gửi link đặt lịch" (S4).

## Câu hỏi mở

- Q-06 (ngưỡng SLA, US-INB-14), Q-07, Q-10 (US-INB-16), Q-19 (đã có); Q-22 (tin trong nhóm Zalo), Q-23 (thời gian giữ sự kiện thô), Q-26 ("đang trực" trước khi có ca làm) trong `open-questions.md`.
