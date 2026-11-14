# BKG — Đặt lịch qua link + duyệt

Brief: §8 (luồng, trạng thái, cấu hình theo cơ sở), §9 (khả dụng, tài nguyên, kỹ năng, khóa lạc quan), §5 (quyền lịch hẹn), §11 (sự kiện `appointment.completed`), §12 (Dịch vụ & lịch), §13 · Phase: 1 · Sprint: S4 (US-BKG-01…18); S5 (nhắc lịch 24h/2h, ca làm, lưới kéo-thả, "lịch của tôi hôm nay", KTV bấm "đã nhận") · Trạng thái: nháp · Cập nhật: 2026-11-14

Quy ước chung:
- Quyền theo `permissions.md` §2: `appointment.view` (`own`/`assigned`/`branch`/`all`), `appointment.create` (`assigned`/`branch`/`all`; Sale `assigned` "nháp"), `appointment.approve` (`branch`/`all`). Phạm vi lịch hẹn (chi tiết `permissions.md` §7.2, viết ở S4-01): `all` mọi lịch; `branch` lịch có `branch_id` trong cơ sở được gán; `assigned` lịch của khách mình phụ trách (`customer_assignees`); `own` lịch mình là người làm được gán. Thiếu quyền → 403; ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi (bất biến 2). Quyền cấu hình (dịch vụ, phòng/giường, giờ mở cửa, kỹ năng) và quyền chuyển trạng thái tại spa chờ **Q-40**; khi chưa chốt dùng mặc định an toàn ghi ở Q-40.
- Trạng thái theo brief §8 (mã: `pending` Chờ duyệt, `proposed` Đề xuất giờ khác, `confirmed` Đã xác nhận, `rejected` Từ chối, `checked_in` Đã check-in, `in_progress` Đang làm, `completed` Hoàn thành, `cancelled` Đã hủy, `no_show` Vắng mặt). Cạnh chuyển thêm của demo chờ **Q-37**. Mọi lần đổi trạng thái ghi `appointment_status_history` (append-only) và outbox `appointment.<trạng thái>` trong cùng transaction.
- Giờ lưu UTC, hiển thị và nhập theo `Asia/Ho_Chi_Minh` (bất biến 10). Sửa lịch dùng khóa lạc quan theo `version` (409 `VERSION_CONFLICT`).
- Mọi tin Zalo gửi khách (link đặt lịch, tin xác nhận, kết quả) đi qua hàng đợi `send-<channel_account_id>` (bất biến 6). Không gửi tới khách không có trong CRM.
- Không log SĐT đầy đủ, tên khách, token link, ghi chú của khách. Trang công khai không bao giờ trả dữ liệu khách ngoài phần điền sẵn của Q-42.
- Tự duyệt: thiết kế sẵn, **mặc định tắt** (brief §8, §14 "Quyết định đã chốt"); mọi lịch qua người duyệt.
- Giai đoạn này mọi gói `max_branches = 1` (Q-27 hoãn), nhưng mọi bảng có `branch_id` và mọi truy vấn lọc theo cơ sở như khi có nhiều cơ sở.

## US-BKG-01: Danh mục dịch vụ

**Là** Chủ sở hữu (hoặc Quản lý, theo Q-40), **tôi muốn** khai báo dịch vụ của spa và cơ sở nào làm dịch vụ nào, **để** khách và nhân viên chỉ chọn được dịch vụ có thật với thời lượng đúng.

**Tiêu chí nghiệm thu**
- [ ] Dịch vụ thuộc tenant: tên (1–120 ký tự, không trùng trong tenant khi đang dùng), nhóm, mô tả ngắn, thời lượng (5–600 phút, bước 5), thời gian dọn phòng (0–120 phút), cần bác sỹ (có/không), loại tài nguyên cần (phòng / giường / máy / không cần), giá tham khảo (tùy chọn, VNĐ, chỉ hiển thị), thứ tự, trạng thái `active`/`archived` (không xóa cứng vì lịch cũ tham chiếu).
- [ ] Bật/tắt dịch vụ theo cơ sở; cơ sở được ghi đè thời lượng và thời gian dọn phòng (brief §8 "thời lượng từng dịch vụ" theo cơ sở); không ghi đè thì dùng giá trị của tenant.
- [ ] Dịch vụ `archived` không hiện ở form đặt lịch mới; lịch cũ vẫn hiện đúng tên.
- [ ] Tối đa 300 dịch vụ mỗi tenant; danh sách đọc được bởi mọi người có `appointment.view` hoặc `appointment.create`.
- [ ] Audit `service.changed` (id, hành động, mã trường đổi), cùng transaction.

**Ghi chú:** gói liệu trình nhiều buổi chờ **Q-35** (không làm khi còn mở). Định mức vật tư `service_bom` là Phase 2 (§11).
**Ưu tiên:** Must · **Ước lượng:** M

## US-BKG-02: Phòng/giường/máy và giờ mở cửa của cơ sở

**Là** Chủ sở hữu (hoặc Quản lý cơ sở, theo Q-40), **tôi muốn** khai báo giờ mở cửa và phòng/giường/máy của cơ sở, **để** hệ thống không nhận quá sức chứa.

**Tiêu chí nghiệm thu**
- [ ] Giờ mở cửa theo thứ trong tuần (0–2 khoảng mỗi ngày, ví dụ 08:00–12:00, 13:00–20:00; ngày không có khoảng = đóng cửa), giờ địa phương `Asia/Ho_Chi_Minh`; ngày đóng cửa đặc biệt (lễ, sửa chữa) theo ngày.
- [ ] Tài nguyên: tên, loại (phòng / giường / máy), trạng thái `active`/`archived`; mỗi tài nguyên phục vụ một lịch tại một thời điểm.
- [ ] Đặt trước tối thiểu (mặc định 60 phút) và tối đa (mặc định 14 ngày, như demo) theo cơ sở.
- [ ] Ngừng dùng tài nguyên còn lịch tương lai `pending`/`proposed`/`confirmed` → 409 `RESOURCE_IN_USE` kèm số lịch bị ảnh hưởng (chỉ đếm, không tên khách).
- [ ] Audit `branch.booking_settings_changed`, `resource.changed`.

**Ưu tiên:** Must · **Ước lượng:** M

## US-BKG-03: Nhân viên làm được dịch vụ nào

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** gắn dịch vụ cho từng KTV/bác sỹ ở cơ sở, **để** chỉ gợi ý và gán người làm được (brief §9 "Kỹ năng").

**Tiêu chí nghiệm thu**
- [ ] Gán/gỡ cặp (nhân viên, dịch vụ) tại cơ sở; nhân viên phải `active` và có gán role ở cơ sở đó.
- [ ] Dịch vụ "cần bác sỹ": chỉ gán được cho nhân viên được đánh dấu bác sỹ ở hồ sơ kỹ năng; gán người làm không có kỹ năng → 422 `PERFORMER_NOT_QUALIFIED`.
- [ ] Nhân viên bị khóa hoặc gỡ khỏi cơ sở thì không còn được gợi ý; lịch tương lai của họ hiện cảnh báo "Người làm không còn khả dụng" cho người duyệt.
- [ ] Audit `staff_skill.changed`.

**Ghi chú:** S5 dùng lại bảng này cho lưới lịch; S4 làm phần dữ liệu và API tối thiểu.
**Ưu tiên:** Must · **Ước lượng:** S

## US-BKG-04: Tính khung giờ còn trống

**Là** khách hoặc nhân viên đặt lịch, **tôi muốn** chỉ thấy khung giờ còn làm được, **để** không đặt trùng.

**Tiêu chí nghiệm thu**
- [ ] Khung giờ bắt đầu theo bước 15 phút trong giờ mở cửa; khung hợp lệ khi `[bắt đầu, bắt đầu + thời lượng + dọn phòng)` nằm trọn trong một khoảng mở cửa, không phải ngày đóng cửa, cách hiện tại ≥ đặt trước tối thiểu và ≤ đặt trước tối đa.
- [ ] Còn ít nhất một tài nguyên đúng loại rảnh trong cả khoảng (nếu dịch vụ cần tài nguyên), và ít nhất một người làm có kỹ năng rảnh (hoặc đúng người khách chọn, nếu có).
- [ ] "Bận" gồm: lịch `pending`, `proposed` (trong thời gian giữ giờ đề xuất, Q-43), `confirmed`, `checked_in`, `in_progress`, và giữ chỗ 15 phút còn hạn. Không tính `rejected`, `cancelled`, `no_show`, `completed` đã qua.
- [ ] Trước S5: không trừ ca làm/nghỉ (Q-44); S5 cắm thêm nguồn "ca làm − nghỉ" vào cùng hàm mà không đổi giao diện hàm.
- [ ] Hàm thuần, test dạng bảng: biên giờ mở cửa, dọn phòng chạm lịch sau, hai khoảng mở cửa trong ngày, ngày đóng cửa, giữ chỗ hết hạn, đổi giờ mùa (không có ở VN nhưng hàm không giả định offset cố định ngoài `Asia/Ho_Chi_Minh`).
- [ ] API trả danh sách khung giờ của một ngày ≤ 300 ms p95 với 50 tài nguyên, 30 người làm, 500 lịch/ngày.

**Ưu tiên:** Must · **Ước lượng:** L

## US-BKG-05: Gửi link đặt lịch từ hội thoại

**Là** Sale (khách được chỉ định) hoặc Quản lý, **tôi muốn** bấm "Gửi link đặt lịch" trong hội thoại, **để** khách tự chọn giờ (brief §8 bước 1, §6 panel khách).

**Tiêu chí nghiệm thu**
- [ ] Cần `appointment.create` phủ khách **và** `chat.send` trong phạm vi hội thoại; hội thoại phải là 1–1 có khách (nhóm Zalo → 422 `BOOKING_LINK_NOT_ALLOWED`).
- [ ] Hệ thống tạo link có token ngẫu nhiên ≥ 32 byte gắn (khách, cơ sở của hội thoại), hết hạn sau 7 ngày; DB chỉ lưu digest SHA-256 của token, token chỉ có trong nội dung tin gửi đi.
- [ ] Link nằm trên host của tenant (`<slug>.<TENANT_ROOT_DOMAIN>` hoặc tên miền riêng mặc định), đường dẫn công khai cố định.
- [ ] Tin chứa link gửi bằng `POST /api/conversations/:id/messages` thường (hàng đợi theo tài khoản, ưu tiên `manual`); người gửi được tự gán như tin chat tay (US-INB-09).
- [ ] Một khách có tối đa 3 link còn hạn mỗi cơ sở; tạo link thứ 4 thu hồi link cũ nhất.
- [ ] Audit `booking_link.created` (id link, khách, cơ sở; không token).

**Ưu tiên:** Must · **Ước lượng:** M

## US-BKG-06: Khách mở link đặt lịch

**Là** Khách, **tôi muốn** mở link không cần đăng nhập, thấy thông tin của mình đã điền sẵn và chọn cơ sở, dịch vụ, ngày, giờ, KTV/bác sỹ mong muốn (tùy chọn) và ghi chú, **để** đặt lịch nhanh trên điện thoại (brief §8 bước 2).

**Tiêu chí nghiệm thu**
- [ ] Trang SSR trên host của tenant; tenant chỉ suy từ `Host` (`lookup_tenant`), không bao giờ từ tham số; token của tenant khác, sai, hết hạn hay đã thu hồi → cùng một trang "Link không hợp lệ hoặc đã hết hạn" (cùng mã HTTP, cùng thân).
- [ ] Điền sẵn theo **Q-42** (mặc định: tên hiển thị + SĐT che). Không hiện lịch sử, nhãn, ghi chú, người phụ trách, dữ liệu da/sức khỏe hay bất kỳ khách nào khác.
- [ ] Danh sách dịch vụ đang bật ở cơ sở, thời lượng, giá tham khảo theo Q-42 (3); người làm có kỹ năng chỉ hiện tên hiển thị.
- [ ] Ba bước như demo: Dịch vụ → Thời gian → Thông tin; khung giờ đã kín làm mờ; tiếng Việt, mobile-first, bàn phím dùng được, tương phản AA.
- [ ] Phản hồi có `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`; token không có trong log ứng dụng hay log truy cập (che trong đường dẫn).
- [ ] Rate limit theo IP và theo token (đọc khung giờ, giữ chỗ, gửi); vượt → 429 kèm `Retry-After`, trang hiện "Bạn thao tác quá nhanh, thử lại sau ít phút".
- [ ] Trang công khai của tenant chỉ mở khi cờ tenant bật (Q-44); tắt thì link hiện "Spa tạm ngừng đặt lịch trực tuyến, vui lòng nhắn Zalo".
- [ ] Tenant `suspended`: trang hiện như tắt; không tạo được giữ chỗ hay lịch.

**Ghi chú:** link chung không token (demo `/book/<cơ sở>`) chờ **Q-38**, không làm khi còn mở.
**Ưu tiên:** Must · **Ước lượng:** L

## US-BKG-07: Giữ chỗ 15 phút và gửi yêu cầu

**Là** Khách, **tôi muốn** giờ tôi chọn được giữ trong lúc điền thông tin, **để** không bị người khác đặt mất (brief §8 bước 3).

**Tiêu chí nghiệm thu**
- [ ] Chọn giờ → server giữ chỗ 15 phút (tài nguyên + người làm được chọn hoặc gợi ý); mỗi token tối đa một giữ chỗ còn hạn, chọn giờ khác thì thay giữ chỗ cũ; trang đếm ngược theo mốc hết hạn của server.
- [ ] Hai khách chọn cùng khung cuối cùng cùng lúc → đúng một giữ chỗ thành công, người kia nhận 409 `SLOT_TAKEN` và danh sách giờ cập nhật (test đua song song thật trên Postgres).
- [ ] Gửi yêu cầu khi giữ chỗ còn hạn → tạo lịch `pending` (nguồn `booking_link`, cơ sở, dịch vụ, giờ, người làm mong muốn, ghi chú ≤ 500 ký tự, xác nhận ô đồng ý theo Q-42 (4)) và xóa giữ chỗ trong cùng transaction; hết hạn → 409 `HOLD_EXPIRED`, quay lại chọn giờ.
- [ ] Mỗi token tối đa một lịch `pending`/`proposed` đang mở; thêm → 409 `BOOKING_ALREADY_OPEN` kèm câu "Spa đã nhận yêu cầu của bạn".
- [ ] Gửi lặp (bấm hai lần, mạng chập) với cùng khóa idempotency → một lịch.
- [ ] Audit `appointment.created` (actor `anonymous`, nguồn `booking_link`, id link); outbox `appointment.pending`.
- [ ] Trang cảm ơn: tóm tắt dịch vụ · ngày giờ · cơ sở, nhãn "Chờ nhân viên xác nhận".

**Ưu tiên:** Must · **Ước lượng:** L

## US-BKG-08: Nhân viên tạo lịch hẹn

**Là** Sale, Quản lý hoặc Chủ sở hữu, **tôi muốn** tạo lịch cho khách từ hội thoại, hồ sơ khách hoặc trang Lịch hẹn, **để** đặt hộ khách nhắn hỏi (brief §8 cuối).

**Tiêu chí nghiệm thu**
- [ ] Cần `appointment.create` phủ khách (Sale: khách được chỉ định); KTV/Bác sỹ trong template không tạo được → 403.
- [ ] Form theo demo `AppointmentForm`: khách, cơ sở, dịch vụ, người làm, ngày, giờ (chỉ khung trống của US-BKG-04), ghi chú nội bộ.
- [ ] Trạng thái sau khi tạo theo **Q-39** (mặc định an toàn: `pending`).
- [ ] Khung giờ vừa bị lấy → 409 `SLOT_TAKEN`, form giữ dữ liệu đã nhập.
- [ ] Audit `appointment.created` (actor user, nguồn `staff`); outbox `appointment.pending` (hoặc `appointment.confirmed` khi Q-39 (b)).

**Ưu tiên:** Must · **Ước lượng:** M

## US-BKG-09: Duyệt lịch và gán người làm

**Là** Quản lý hoặc Chủ sở hữu, **tôi muốn** xem lịch chờ duyệt cùng lịch trống của người làm và bấm duyệt + gán người, **để** chốt lịch nhanh (brief §8 bước 4).

**Tiêu chí nghiệm thu**
- [ ] Cần `appointment.approve` phủ cơ sở của lịch; ngoài phạm vi → 404.
- [ ] Màn duyệt hiện người làm có kỹ năng kèm trạng thái rảnh/bận ở khung đó (từ US-BKG-04) và tài nguyên được chọn; duyệt bắt buộc có người làm và tài nguyên (khi dịch vụ cần), kiểm lại khả dụng trong transaction (không tính chính lịch này).
- [ ] `pending` → `confirmed` với `version` khớp; hai người duyệt cùng lúc → một thành công, người kia 409 `VERSION_CONFLICT`.
- [ ] Duyệt thành công: lịch sử trạng thái, audit `appointment.status_changed`, outbox `appointment.confirmed`, tin Zalo cho khách (US-BKG-12), push cho người làm (US-BKG-13).

**Ưu tiên:** Must · **Ước lượng:** M

## US-BKG-10: Đề xuất giờ khác và khách xác nhận lại

**Là** Quản lý, **tôi muốn** đề xuất giờ khác khi giờ khách chọn không làm được; **là** Khách, **tôi muốn** bấm xác nhận giờ mới qua link (brief §8 bước 4, 5).

**Tiêu chí nghiệm thu**
- [ ] Cần `appointment.approve`; giờ đề xuất phải trống (US-BKG-04); `pending` → `proposed`, lưu giờ đề xuất riêng với giờ gốc, giữ giờ đề xuất theo Q-43 (mặc định 24 giờ).
- [ ] Tin Zalo kèm link xác nhận (token riêng cho lịch này, hết hạn khi hết thời gian giữ hoặc khi lịch rời `proposed`).
- [ ] Khách mở link: thấy dịch vụ, cơ sở, giờ đề xuất; bấm "Xác nhận giờ mới" → kiểm lại khả dụng → `confirmed` (giờ hẹn = giờ đề xuất, người làm theo đề xuất); hết chỗ → báo "Giờ này vừa kín, spa sẽ liên hệ lại", lịch giữ `proposed`, push Quản lý.
- [ ] `proposed` → `cancelled` khi Quản lý hủy hoặc theo quy tắc hết hạn của Q-43 (hệ thống, lý do `proposal_expired`).
- [ ] Không có cạnh nào khác ngoài bảng brief (Q-37).

**Ưu tiên:** Must · **Ước lượng:** M

## US-BKG-11: Từ chối kèm lý do

**Là** Quản lý, **tôi muốn** từ chối yêu cầu kèm lý do, **để** khách biết và nhả chỗ ngay.

**Tiêu chí nghiệm thu**
- [ ] Cần `appointment.approve`; lý do chọn từ danh sách (hết chỗ, dịch vụ tạm ngưng, không phù hợp, khác) + ghi chú tùy chọn ≤ 300 ký tự; `pending` → `rejected`.
- [ ] Lý do gửi khách là câu theo mã lý do; ghi chú nội bộ không gửi khách.
- [ ] Chỗ được nhả ngay (US-BKG-04 không tính `rejected`).

**Ưu tiên:** Must · **Ước lượng:** S

## US-BKG-12: Tin Zalo cho khách về yêu cầu đặt lịch

**Là** Khách, **tôi muốn** nhận tin Zalo khi spa nhận yêu cầu và khi có kết quả, **để** không phải hỏi lại (brief §8 bước 3, 5).

**Tiêu chí nghiệm thu**
- [ ] Sự kiện `appointment.pending` (nguồn link), `confirmed`, `proposed`, `rejected` → một tin vào hội thoại 1–1 của khách trên tài khoản Zalo của cơ sở, qua hàng đợi `send-<channel_account_id>`, ưu tiên và nội dung theo **Q-41**; hiện trong hộp chat với nhãn "Tin tự động"; không tự gán người phụ trách.
- [ ] Mỗi (lịch, sự kiện) gửi tối đa một tin (idempotent khi consumer chạy lại).
- [ ] Không có hội thoại 1–1 hoặc tài khoản Zalo của cơ sở đã gỡ → không gửi, lịch hiện "Chưa báo khách"; tài khoản đang mất kết nối → tin nằm hàng đợi như tin thường.
- [ ] Nội dung không chứa SĐT, ghi chú nội bộ hay dữ liệu da/sức khỏe; giờ hiển thị theo `Asia/Ho_Chi_Minh`.

**Ưu tiên:** Must · **Ước lượng:** M

## US-BKG-13: Thông báo cho người duyệt và người làm

**Là** Quản lý, **tôi muốn** nhận push khi có lịch chờ duyệt; **là** KTV/bác sỹ, **tôi muốn** nhận push khi được gán lịch (brief §8 bước 4, 6).

**Tiêu chí nghiệm thu**
- [ ] Lịch `pending` mới → thông báo trong app + push loại `appointment_pending` cho người có `appointment.approve` phủ cơ sở; người làm được gán khi `confirmed` (hoặc đổi người) → loại `appointment_assigned` cho đúng người đó.
- [ ] Người nhận tính bằng **cùng** hàm phạm vi lịch hẹn của API danh sách; người vừa mất quyền không nhận (test âm).
- [ ] Payload chỉ có `kind` + id; chế độ riêng tư tenant bật → chữ chung (bất biến 7); bấm mở đúng lịch hẹn (Service Worker dựng URL từ `kind` + UUID).
- [ ] Realtime: danh sách lịch và số chờ duyệt trên menu cập nhật cho người có quyền xem lịch đó; người ngoài phạm vi không nhận sự kiện.

**Ưu tiên:** Must · **Ước lượng:** M

## US-BKG-14: Trạng thái tại spa

**Là** Quản lý, lễ tân hoặc KTV/bác sỹ được gán, **tôi muốn** đánh dấu check-in, đang làm, hoàn thành (kèm ghi chú buổi làm) hoặc vắng mặt, **để** theo dõi buổi làm (brief §8 bước 8).

**Tiêu chí nghiệm thu**
- [ ] Chỉ các cạnh của bảng brief §8 (Q-37); cạnh không hợp lệ → 409 `INVALID_TRANSITION` kèm trạng thái hiện tại; quyền theo **Q-40** (2).
- [ ] Hoàn thành: KTV/bác sỹ được gán ghi chú buổi làm qua luồng ghi chú chuyên môn đã có (`customer_clinical_notes.kind = session_note`, gắn `appointment_id`; cần `customer.clinical.note` và đồng ý hiệu lực như S3-12, thiếu thì vẫn hoàn thành được nhưng không ghi chú).
- [ ] `completed` phát outbox `appointment.completed` (id lịch, khách, dịch vụ, cơ sở) cho campaign theo sự kiện (S7) và kho (Phase 2); S4 chưa có consumer.
- [ ] Hủy (`cancelled`) cần lý do; `no_show` chỉ sau giờ bắt đầu.
- [ ] Mọi chuyển ghi lịch sử (người, lúc, từ → tới, lý do), audit `appointment.status_changed`.

**Ưu tiên:** Must · **Ước lượng:** M

## US-BKG-15: Trang Lịch hẹn

**Là** Quản lý, Sale hoặc KTV, **tôi muốn** xem lịch hẹn theo ngày (cột người làm), theo tuần và tab "Chờ duyệt", mở chi tiết và lịch sử trạng thái, **để** nắm lịch trong phạm vi của mình.

**Tiêu chí nghiệm thu**
- [ ] Theo demo `Appointments`: tiêu đề, nút "Tạo lịch hẹn" (chỉ khi có `appointment.create`), tab Theo ngày / Theo tuần / Chờ duyệt, chọn ngày; chi tiết dạng hộp thoại (sheet trên mobile) có lịch sử và nút theo quyền.
- [ ] Danh sách lọc theo phạm vi `appointment.view` ở server (4 ca); KTV `own` chỉ thấy lịch mình làm; tab Chờ duyệt chỉ hiện với `appointment.approve`.
- [ ] Tên khách theo `customer.view` (không xem được khách → hiện "Khách" và không mở hồ sơ); SĐT luôn qua component che.
- [ ] Khoảng truy vấn tối đa 7 ngày mỗi lần; ≤ 300 ms p95 với 500 lịch/ngày.
- [ ] Menu "Lịch hẹn" có số chờ duyệt trong phạm vi (server tính); mobile có mục "Lịch" ở thanh dưới.

**Ưu tiên:** Must · **Ước lượng:** L

## US-BKG-16: Lịch hẹn trên hồ sơ khách và hộp chat

**Là** nhân viên đang chat hoặc xem hồ sơ, **tôi muốn** thấy lịch hẹn sắp tới và lịch sử lịch hẹn của khách, **để** tư vấn đúng.

**Tiêu chí nghiệm thu**
- [ ] Panel khách trong hộp chat: "Lịch hẹn sắp tới" (tối đa 3), nút "Tạo lịch hẹn", "Gửi link đặt lịch" (theo quyền US-BKG-05, -08).
- [ ] Hồ sơ khách: tab Lịch sử có lịch hẹn (nguồn mục timeline mới, không sửa lõi timeline S3-13); chỉ lịch người xem thấy được theo `appointment.view`.
- [ ] Biến tin mẫu `{gio_hen}` lấy giờ lịch `confirmed` gần nhất trong tương lai mà người gửi xem được; không có → cờ "Chưa có lịch hẹn" như S3-08.

**Ưu tiên:** Should · **Ước lượng:** M

## US-BKG-17: Sửa và dời lịch

**Là** Quản lý, **tôi muốn** đổi giờ, người làm hoặc tài nguyên của lịch đã xác nhận, **để** xử lý thay đổi mà không tạo lịch mới.

**Tiêu chí nghiệm thu**
- [ ] Cần `appointment.approve` phủ cơ sở (Sale theo Q-40 chỉ sửa ghi chú lịch `pending` mình tạo); kiểm khả dụng không tính chính lịch này; khóa lạc quan `version`.
- [ ] Đổi người làm → push `appointment_assigned` cho người mới; người cũ thôi nhận sự kiện của lịch đó (nếu mất phạm vi `own`).
- [ ] Không đổi được cơ sở hay khách của lịch (hủy rồi tạo mới).
- [ ] Đổi giờ lịch `confirmed` không gửi tin Zalo tự động ở S4 (nhân viên nhắn tay); ghi chú vào Q-41 nếu cần.
- [ ] Audit `appointment.updated` (mã trường đổi).

**Ưu tiên:** Should · **Ước lượng:** M

## US-BKG-18: Tự duyệt (thiết kế sẵn, tắt)

**Là** Chủ sở hữu, **tôi muốn** hệ thống có sẵn quy tắc tự duyệt (khách quen, khung còn trống, dịch vụ không cần bác sỹ), **để** bật sau mà không phải làm lại (brief §8, §14).

**Tiêu chí nghiệm thu**
- [ ] Hàm thuần quyết định "đủ điều kiện tự duyệt" có test bảng; cờ cấu hình theo cơ sở **mặc định tắt** và giao diện không có công tắc ở S4.
- [ ] Khi tắt, mọi lịch qua người duyệt (test hồi quy: đủ điều kiện vẫn `pending`).

**Ưu tiên:** Could · **Ước lượng:** S

## Ngoài phạm vi S4

- Nhắc lịch 24h/2h, ca làm, nghỉ/đổi ca, lưới kéo-thả, "lịch của tôi hôm nay", KTV bấm "đã nhận", tự nhận lịch chưa gán (S5, SHF/BKG).
- Gói liệu trình nhiều buổi (Q-35), link chung không token (Q-38), mã campaign trên link (S7), thanh toán/đặt cọc (ngoài Phase 1).

## Câu hỏi mở

Q-35, Q-37, Q-38, Q-39, Q-40, Q-41, Q-42, Q-43, Q-44 (`open-questions.md`). Q-29 (Tổng quan: "Lịch hẹn hôm nay", "Lịch chờ duyệt") dùng dữ liệu S4 nhưng xếp S5.
